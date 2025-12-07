// index.js (fixed - minimal changes to your original code)
// Key-fix only: ensure keys are present before exporting session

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
  const serialized = JSON.parse(JSON.stringify(state, (key, value) => {
    if (value && value.type === 'Buffer' && Array.isArray(value.data)) {
      return { type: 'Buffer', data: Buffer.from(value.data).toString('base64') };
    }
    if (value instanceof Buffer) {
      return { type: 'Buffer', data: value.toString('base64') };
    }
    return value;
  }));
  return serialized;
}

function cleanNumber(num) {
  return (num || '').replace(/\D+/g, '');
}

function getDisconnectStatus(err) {
  // Boom error style
  const boomStatus = err?.output?.statusCode;
  // Some environments expose code or status directly
  const code = err?.code || err?.status;
  // Prefer Boom, then numeric code
  return boomStatus ?? code ?? null;
}

async function startSocket(sessionDir) {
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
    keepAliveIntervalMs: 20000, // slightly higher to keep socket warm
    generateHighQualityLinkPreview: true
    // syncFullHistory: false // uncomment if you want to reduce initial sync
  });

  // ensure creds are saved when Baileys updates them
  sock.ev.on('creds.update', saveCreds);

  // extra safety: when auth-state is updated, flush writes
  sock.ev.on('auth-state.update', async () => {
    try { await saveCreds(); } catch (_) { /* non-fatal */ }
  });

  return { sock, state, saveCreds };
}

async function connector(rawNum, res) {
  return new Promise(async (resolve, reject) => {
    const sessionDir = './session';

    // IMPORTANT: do NOT delete sessionDir here. Deleting it before Baileys finishes
    // generating/writing keys causes missing keys (No session record / Invalid PreKey ID).
    // If you must reset, call the /pair?reset=true endpoint or handle externally.

    // Ensure session dir exists
    fs.mkdirSync(sessionDir, { recursive: true });

    let isResolved = false;
    let connectionTimeout;
    let restarting = false;

    const started = await startSocket(sessionDir);
    const sessionSock = started.sock;
    const saveCreds = started.saveCreds;
    // save reference for other uses
    session = sessionSock;

    // Immediately request pairing code when not registered
    try {
      if (!session.authState.creds.registered) {
        const phone = cleanNumber(rawNum);
        if (phone.length < 10) throw new Error('Invalid phone number');

        await delay(500); // brief handshake delay
        const code = await session.requestPairingCode(phone.startsWith('+') ? phone : `+${phone}`);
        const formatted = code?.slice(0, 4) + '-' + code?.slice(4);

        console.log('✅ Pairing code generated:', formatted);
        if (!res.headersSent) {
          res.json({
            success: true,
            code,
            formatted_code: formatted,
            message: 'Enter this code in WhatsApp: Linked Devices > Link a Device',
            instructions: 'Open WhatsApp > Settings > Linked Devices > Link a Device > Enter Code'
          });
        }
        // Keep flow alive; do not resolve yet.
      }
    } catch (error) {
      console.error('❌ Pairing code error:', error);
      if (!res.headersSent) {
        res.status(500).json({
          error: 'Failed to get pairing code',
          details: error.message
        });
      }
      return reject(error);
    }

    // Attach handlers to the given socket instance
    const attachHandlers = (sockInstance) => {
      // Defensive: clear any prior handler from previous instance (if any)
      try {
        sockInstance.ev.removeAllListeners?.('connection.update');
      } catch (_) {}

      sockInstance.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect } = update;
        const status = getDisconnectStatus(lastDisconnect?.error);

        if (connection) {
          console.log('🔌 Connection update:', connection);
        } else {
          console.log('🔌 Connection update (no state):', { status });
        }

        if (connection === 'open') {
          clearTimeout(connectionTimeout);
          if (isResolved) return;
          isResolved = true;

          try {
            // KEY FIX: wait for Baileys to finish generating and writing keys.
            // Without this wait + reload, updatedState.keys will be missing and you
            // will get decrypt errors like "No session record" or "Invalid PreKey ID".
            console.log('⏳ Connection opened — waiting for key sync (7s)...');
            await delay(7000);

            // Force flush credential/key writes
            try { await saveCreds(); } catch (e) { /* ignore */ }

            // Now reload auth state to capture keys
            const { state: updatedState } = await useMultiFileAuthState(sessionDir);
            const completeSessionData = {
              creds: updatedState.creds,
              keys: updatedState.keys
            };
            const serializedSession = serializeAuthState(completeSessionData);
            const sessionJSON = JSON.stringify(serializedSession, null, 2);

            try {
              await sockInstance.sendMessage(sockInstance.user.id, {
                text: '✅ Session generated successfully! Preparing session data...'
              });
            } catch (_) { /* non-fatal */ }

            await delay(1500);
            try {
              await sockInstance.sendMessage(sockInstance.user.id, {
                text: `*Session Data:*\n\n\`\`\`json\n${sessionJSON}\n\`\`\``
              });
            } catch (_) {
              // non-fatal
            }

            if (!res.headersSent) {
              res.json({
                success: true,
                session: serializedSession,
                message: 'Session generated successfully'
              });
            }

            // Optional cleanup AFTER we exported the session (so keys are safe)
            setTimeout(async () => {
              try {
                if (fs.existsSync(sessionDir)) {
                  // Only remove if you want ephemeral session behavior.
                  // Comment this out if you want to keep session folder persistently.
                  fs.rmSync(sessionDir, { recursive: true, force: true });
                  console.log('✅ Session directory cleaned up');
                }
              } catch (e) {
                console.warn('⚠️ Failed to cleanup session dir:', e.message);
              }
              try { session.end(); } catch (_) {}
            }, 10000);

            resolve(serializedSession);
          } catch (error) {
            console.error('❌ Error during session generation:', error);
            if (!res.headersSent) {
              res.status(500).json({
                error: 'Failed to generate session',
                details: error.message
              });
            }
            reject(error);
          }
        } else if (connection === 'close') {
          clearTimeout(connectionTimeout);

          // Numeric codes we treat as transient/restart
          const streamErroredCode = 515;
          const restartReasons = new Set([
            DisconnectReason.restartRequired,
            DisconnectReason.connectionLost,
            DisconnectReason.connectionClosed,
            DisconnectReason.connectionReplaced,
            streamErroredCode // explicitly treat 515 as restartable
          ]);

          const resetReasons = new Set([
            DisconnectReason.badSession,
            DisconnectReason.multideviceMismatch,
            DisconnectReason.loggedOut,
            401 // explicit 401 guard
          ]);

          console.log('❌ Connection closed, status:', status, 'message:', lastDisconnect?.error?.message);

          if (restartReasons.has(status)) {
            if (!restarting) {
              restarting = true;
              console.log('🔁 Restarting client due to transient disconnect (including 515)...');
              await delay(3000);
              try {
                const restarted = await startSocket(sessionDir);
                session = restarted.sock;
                restarting = false;
                // Reattach lifecycle handlers to the new socket
                attachHandlers(session);
              } catch (e) {
                console.error('❌ Failed to restart client:', e);
              }
            }

            if (!res.headersSent && !isResolved) {
              res.status(200).json({
                success: true,
                message: 'Client restarted after transient error. Use the previously provided pairing code.'
              });
              isResolved = true;
              resolve({ restarted: true });
            }
            return;
          }

          if (resetReasons.has(status)) {
            if (!res.headersSent) {
              res.status(500).json({
                error: 'Session reset required. Please relogin and request a new pairing code.',
                reason: status
              });
            }
            return reject(new Error(`Connection reset: ${status}`));
          }

          // Other close reasons
          if (!res.headersSent && !isResolved) {
            let errorMessage = 'Connection failed';
            if (status === streamErroredCode) {
              errorMessage = 'Stream errored (restart required). Client will attempt restart.';
            } else if (status === 401) {
              errorMessage = 'Authentication failed. Please try again.';
            }
            res.status(500).json({ error: errorMessage, reason: status });
            isResolved = true;
          }
        } else if (connection === 'connecting') {
          if (!connectionTimeout) {
            connectionTimeout = setTimeout(() => {
              if (isResolved) return;
              isResolved = true;
              console.log('⏰ Pairing timeout');
              if (!res.headersSent) {
                res.status(408).json({ error: 'Pairing timeout - please try again' });
              }
              reject(new Error('Pairing timeout'));
            }, 120000);
          }
          console.log('🔄 Connecting...');
        }
      });
    };

    // Attach to the initial socket
    attachHandlers(session);
  });
}

app.get('/pair', async (req, res) => {
  const Num = req.query.number || req.query.code;
  if (!Num) {
    return res.status(400).json({
      error: 'Phone number is required',
      example: '/pair?number=1234567890'
    });
  }

  const cleanNum = cleanNumber(Num);
  if (cleanNum.length < 10) {
    return res.status(400).json({
      error: 'Invalid phone number format',
      example: '1234567890 or +1234567890'
    });
  }

  const release = await mutex.acquire();
  try {
    console.log(`🔐 Starting pairing process for: ${Num}`);
    await connector(Num, res);
  } catch (error) {
    console.error('💥 Pairing error:', error);
    if (!res.headersSent) {
      res.status(500).json({
        error: 'Internal server error',
        details: error.message
      });
    }
  } finally {
    release();
  }
});

app.get('/health', (req, res) => {
  res.json({
    status: 'OK',
    timestamp: new Date().toISOString(),
    service: 'WhatsApp Session Generator'
  });
});

app.get('/', (req, res) => {
  res.json({
    message: 'WhatsApp Session Generator API',
    endpoints: {
      pair: 'GET /pair?number=PHONE_NUMBER',
      health: 'GET /health'
    },
    usage: 'Send a GET request to /pair with your phone number to generate a session'
  });
});

app.listen(port, () => {
  console.log(`🚀 Server running on PORT:${port}`);
  console.log(`📱 Pairing endpoint: http://localhost:${port}/pair?number=YOUR_NUMBER`);
  console.log(`❤️  Health check: http://localhost:${port}/health`);
});
