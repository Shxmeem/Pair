// index_fixed.js
// Fixed WhatsApp session generator using Baileys
// - preserves session until keys are synced
// - waits for key sync after `open`
// - supports optional reset via ?reset=true
// - exports full creds + keys

const express = require('express');
const fs = require('fs');
const pino = require('pino');
const NodeCache = require('node-cache');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  delay,
  Browsers,
  makeCacheableSignalKeyStore,
  DisconnectReason,
  fetchLatestBaileysVersion
} = require('baileys');
const { Mutex } = require('async-mutex');
const path = require('path');

const app = express();
const port = process.env.PORT || 3000;
let session;
const msgRetryCounterCache = new NodeCache();
const mutex = new Mutex();

app.use(express.static(path.join(__dirname, 'static')));
app.use(express.json());

function serializeAuthState(state) {
  const serialized = JSON.parse(
    JSON.stringify(state, (key, value) => {
      if (value && value.type === 'Buffer' && Array.isArray(value.data)) {
        return { type: 'Buffer', data: Buffer.from(value.data).toString('base64') };
      }
      if (value instanceof Buffer) {
        return { type: 'Buffer', data: value.toString('base64') };
      }
      return value;
    })
  );
  return serialized;
}

function cleanNumber(num) {
  return (num || '').replace(/\D+/g, '');
}

function getDisconnectStatus(err) {
  const boomStatus = err?.output?.statusCode;
  const code = err?.code || err?.status;
  return boomStatus ?? code ?? null;
}

async function startSocket(sessionDir, opts = {}) {
  const { state, saveCreds } = await useMultiFileAuthState(sessionDir);
  const { version: waVersion, isLatest } = await fetchLatestBaileysVersion();
  console.log(`ℹ️ Using WA v${waVersion.join('.')}, isLatest: ${isLatest}`);

  const sock = makeWASocket({
    version: waVersion,
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, pino().child({ level: 'fatal' }))
    },
    logger: pino({ level: 'error' }),
    browser: Browsers.macOS('Safari'),
    markOnlineOnConnect: false,
    printQRInTerminal: false,
    msgRetryCounterCache,
    connectTimeoutMs: 60000,
    keepAliveIntervalMs: opts.keepAliveIntervalMs ?? 20000,
    generateHighQualityLinkPreview: true
  });

  // ensure creds + key writes are saved
  sock.ev.on('creds.update', saveCreds);
  // This event helps ensure auth-state writes get flushed
  sock.ev.on('auth-state.update', async () => {
    try {
      await saveCreds();
    } catch (e) {
      // non-fatal
    }
  });

  return { sock, state, saveCreds };
}

async function connector(rawNum, res, options = {}) {
  return new Promise(async (resolve, reject) => {
    const sessionDir = path.resolve('./session');

    // Optional reset flag (clears stale session before starting)
    if (options.reset === true) {
      if (fs.existsSync(sessionDir)) {
        console.log('🧹 Reset requested: removing existing session directory');
        try {
          fs.rmSync(sessionDir, { recursive: true, force: true });
        } catch (e) {
          console.warn('⚠️ Failed to remove session dir during reset:', e.message);
        }
      }
    }

    // make sure session dir exists so Baileys can use it
    fs.mkdirSync(sessionDir, { recursive: true });

    let isResolved = false;
    let connectionTimeout;
    let restarting = false;

    const { sock: sessionSock, state, saveCreds } = await startSocket(sessionDir, options);
    session = sessionSock;

    // defensive attach - helper to attach handlers to a sock instance
    const attachHandlers = (sockInstance) => {
      try { sockInstance.ev.removeAllListeners?.('connection.update'); } catch (_) {}

      sockInstance.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect } = update;
        const status = getDisconnectStatus(lastDisconnect?.error);

        if (connection) console.log('🔌 Connection update:', connection);
        else console.log('🔌 Connection update (no state):', { status });

        if (connection === 'open') {
          clearTimeout(connectionTimeout);
          if (isResolved) return;

          isResolved = true; // mark as resolved so pairing responses don't duplicate

          try {
            // Wait for Baileys to sync keys and write files to disk.
            // 5-8s is generally enough; adjust if you observe missing keys.
            console.log('⏳ Waiting for key sync (7s)...');
            await delay(7000);

            // Force any outstanding credential/key writes to flush
            try { await saveCreds(); } catch (e) { /* non-fatal */ }

            // Reload the state from disk to capture all keys
            const { state: updatedState } = await useMultiFileAuthState(sessionDir);

            const completeSessionData = {
              creds: updatedState.creds,
              keys: updatedState.keys
            };

            const serializedSession = serializeAuthState(completeSessionData);
            const sessionJSON = JSON.stringify(serializedSession, null, 2);

            // try to notify the user on WhatsApp (best-effort)
            try {
              await sockInstance.sendMessage(sockInstance.user.id, { text: '✅ Session generated successfully! Preparing session data...' });
              await delay(1200);
              await sockInstance.sendMessage(sockInstance.user.id, { text: `*Session Data:*

\`\`\`json
${sessionJSON}
\`\`\`` });
            } catch (e) {
              // non-fatal if send fails on some clients
            }

            if (!res.headersSent) {
              res.json({ success: true, session: serializedSession, message: 'Session generated successfully' });
            }

            // schedule cleanup (optional). if user requested persistent session, skip cleanup.
            if (!options.persistent) {
              setTimeout(() => {
                try {
                  if (fs.existsSync(sessionDir)) {
                    fs.rmSync(sessionDir, { recursive: true, force: true });
                    console.log('🧹 Session directory cleaned up (post-export)');
                  }
                } catch (e) {
                  console.warn('⚠️ Failed to cleanup session dir:', e.message);
                }
                try { session?.end?.(); } catch (_) {}
              }, 10000);
            }

            resolve(serializedSession);
          } catch (error) {
            console.error('❌ Error during session generation:', error);
            if (!res.headersSent) {
              res.status(500).json({ error: 'Failed to generate session', details: error.message });
            }
            reject(error);
          }

        } else if (connection === 'close') {
          clearTimeout(connectionTimeout);

          const streamErroredCode = 515;
          const restartReasons = new Set([
            DisconnectReason.restartRequired,
            DisconnectReason.connectionLost,
            DisconnectReason.connectionClosed,
            DisconnectReason.connectionReplaced,
            streamErroredCode
          ]);

          const resetReasons = new Set([
            DisconnectReason.badSession,
            DisconnectReason.multideviceMismatch,
            DisconnectReason.loggedOut,
            401
          ]);

          console.log('❌ Connection closed, status:', status, 'message:', lastDisconnect?.error?.message);

          if (restartReasons.has(status)) {
            if (!restarting) {
              restarting = true;
              console.log('🔁 Restarting client due to transient disconnect...');
              await delay(3000);
              try {
                const restarted = await startSocket(sessionDir, options);
                session = restarted.sock;
                restarting = false;
                attachHandlers(session);
              } catch (e) {
                console.error('❌ Failed to restart client:', e);
              }
            }

            if (!res.headersSent && !isResolved) {
              res.status(200).json({ success: true, message: 'Client restarted after transient error. Use the previously provided pairing code.' });
              isResolved = true;
              resolve({ restarted: true });
            }
            return;
          }

          if (resetReasons.has(status)) {
            if (!res.headersSent) {
              res.status(500).json({ error: 'Session reset required. Please relogin and request a new pairing code.', reason: status });
            }
            return reject(new Error(`Connection reset: ${status}`));
          }

          if (!res.headersSent && !isResolved) {
            let errorMessage = 'Connection failed';
            if (status === streamErroredCode) errorMessage = 'Stream errored (restart required). Client will attempt restart.';
            else if (status === 401) errorMessage = 'Authentication failed. Please try again.';
            res.status(500).json({ error: errorMessage, reason: status });
            isResolved = true;
          }

        } else if (connection === 'connecting') {
          if (!connectionTimeout) {
            connectionTimeout = setTimeout(() => {
              if (isResolved) return;
              isResolved = true;
              console.log('⏰ Pairing timeout');
              if (!res.headersSent) res.status(408).json({ error: 'Pairing timeout - please try again' });
              reject(new Error('Pairing timeout'));
            }, options.pairingTimeoutMs ?? 120000);
          }
          console.log('🔄 Connecting...');
        }
      });
    };

    attachHandlers(session);

    // If the account is not yet registered, request a pairing code immediately (best-effort)
    try {
      if (!session.authState?.creds?.registered) {
        const phone = cleanNumber(rawNum);
        if (phone.length < 10) throw new Error('Invalid phone number');

        await delay(500);
        const code = await session.requestPairingCode(phone.startsWith('+') ? phone : `+${phone}`);
        const formatted = code?.slice(0, 4) + '-' + code?.slice(4);

        console.log('✅ Pairing code generated:', formatted);
        if (!res.headersSent) {
          res.json({ success: true, code, formatted_code: formatted, message: 'Enter this code in WhatsApp: Linked Devices > Link a Device', instructions: 'Open WhatsApp > Settings > Linked Devices > Link a Device > Enter Code' });
        }
        // keep promise open; resolution happens in connection.update -> 'open'
      }
    } catch (error) {
      console.error('❌ Pairing code error:', error);
      if (!res.headersSent) {
        res.status(500).json({ error: 'Failed to get pairing code', details: error.message });
      }
      return reject(error);
    }
  });
}

app.get('/pair', async (req, res) => {
  const Num = req.query.number || req.query.code;
  if (!Num) return res.status(400).json({ error: 'Phone number is required', example: '/pair?number=1234567890' });

  const cleanNum = cleanNumber(Num);
  if (cleanNum.length < 10) return res.status(400).json({ error: 'Invalid phone number format', example: '1234567890 or +1234567890' });

  // options: reset (clear existing session), persistent (don't cleanup session dir), pairingTimeoutMs
  const opts = {
    reset: req.query.reset === 'true',
    persistent: req.query.persistent === 'true',
    pairingTimeoutMs: req.query.timeout ? parseInt(req.query.timeout, 10) : undefined
  };

  const release = await mutex.acquire();
  try {
    console.log(`🔐 Starting pairing process for: ${Num} (reset=${opts.reset}, persistent=${opts.persistent})`);
    await connector(Num, res, opts);
  } catch (error) {
    console.error('💥 Pairing error:', error);
    if (!res.headersSent) res.status(500).json({ error: 'Internal server error', details: error.message });
  } finally {
    release();
  }
});

app.get('/health', (req, res) => {
  res.json({ status: 'OK', timestamp: new Date().toISOString(), service: 'WhatsApp Session Generator' });
});

app.get('/', (req, res) => {
  res.json({ message: 'WhatsApp Session Generator API', endpoints: { pair: 'GET /pair?number=PHONE_NUMBER[&reset=true]', health: 'GET /health' }, usage: 'Send a GET request to /pair with your phone number to generate a session' });
});

app.listen(port, () => {
  console.log(`🚀 Server running on PORT:${port}`);
  console.log(`📱 Pairing endpoint: http://localhost:${port}/pair?number=YOUR_NUMBER`);
  console.log(`❤️  Health check: http://localhost:${port}/health`);
});
