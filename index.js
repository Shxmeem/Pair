const express = require('express');
const fs = require('fs');
const path = require('path');
const { setTimeout: delay } = require('timers/promises');

const app = express();
const port = process.env.PORT || 3000;
let session;

app.use(express.static(path.join(__dirname, 'static')));
app.use(express.json());

// ---- Built-in replacements for node-cache / async-mutex / pino ----

// Baileys only needs get/set/del/flushAll on its retry cache
const msgRetryCounterCache = {
    store: new Map(),
    get(key) { return this.store.get(key); },
    set(key, value) { this.store.set(key, value); },
    del(key) { this.store.delete(key); },
    flushAll() { this.store.clear(); }
};

// Simple promise-chain lock: one pairing at a time
let lockTail = Promise.resolve();
function acquireLock() {
    let release;
    const next = new Promise((r) => (release = r));
    const prev = lockTail;
    lockTail = prev.then(() => next);
    return prev.then(() => release);
}

// Silent logger (Baileys requires an object with these methods)
const noop = () => {};
const silentLogger = {
    level: 'silent',
    child: () => silentLogger,
    trace: noop,
    debug: noop,
    info: noop,
    warn: noop,
    error: noop,
    fatal: noop
};

// -------------------------------------------------------------------

function cleanNumber(num) {
    return (num || '').replace(/\D+/g, '');
}

let baileysPromise;
function loadBaileys() {
    // Dynamic import works for both CJS and ESM builds of baileys
    return (baileysPromise ??= import('baileys'));
}

async function startSocket(sessionDir, isRestart = false) {
    const {
        default: makeWASocket,
        useMultiFileAuthState,
        Browsers,
        makeCacheableSignalKeyStore,
        fetchLatestBaileysVersion
    } = await loadBaileys();

    const { state, saveCreds } = await useMultiFileAuthState(sessionDir);
    const { version: waVersion, isLatest } = await fetchLatestBaileysVersion();
    console.log(`ℹ️ Using WA v${waVersion.join('.')}, isLatest: ${isLatest}`);

    if (isRestart) {
        console.log('🔄 RESTARTING socket with existing session data...');
    }

    const sock = makeWASocket({
        version: waVersion,
        auth: {
            creds: state.creds,
            keys: makeCacheableSignalKeyStore(state.keys, silentLogger)
        },
        logger: silentLogger,
        browser: Browsers.macOS('Safari'),
        markOnlineOnConnect: false,
        printQRInTerminal: false,
        msgRetryCounterCache,
        connectTimeoutMs: 60000,
        keepAliveIntervalMs: 10000,
        generateHighQualityLinkPreview: true
    });

    sock.ev.on('creds.update', saveCreds);

    return { sock, state };
}

async function connector(rawNum, res) {
    const { DisconnectReason } = await loadBaileys();

    return new Promise(async (resolve, reject) => {
        const sessionDir = './session';

        // Fresh auth state to avoid stale creds/keys mismatches
        fs.rmSync(sessionDir, { recursive: true, force: true });
        fs.mkdirSync(sessionDir, { recursive: true });

        let isResolved = false;
        let connectionTimeout;
        let restarting = false;
        let pairingRequested = false;
        let hasSentPairingResponse = false;

        const { sock: sessionSock, state } = await startSocket(sessionDir);
        session = sessionSock;

        try {
            if (!state.creds.registered) {
                const phone = cleanNumber(rawNum);
                if (phone.length < 10) throw new Error('Invalid phone number');

                await delay(2000); // Give time for connection

                console.log('📱 Requesting pairing code for:', phone);
                const code = await session.requestPairingCode(phone);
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
                    hasSentPairingResponse = true;
                }
                pairingRequested = true;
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

        async function sendCredsAndDisconnect() {
            try {
                console.log('📤 Preparing to send creds.json...');

                // Wait for credentials to be fully saved
                await delay(3000);

                const credsPath = path.join(sessionDir, 'creds.json');
                if (!fs.existsSync(credsPath)) {
                    throw new Error('creds.json file not found');
                }

                const credsJson = JSON.parse(fs.readFileSync(credsPath, 'utf8'));

                console.log('📄 creds.json loaded successfully');
                console.log('🔑 Keys in creds:', Object.keys(credsJson));

                await session.sendMessage(
                    session.user.id,
                    { text: '✅ Session authenticated successfully! Sending session data...' }
                );

                await delay(1000);

                const sessionJSON = JSON.stringify(credsJson, null, 2);
                await session.sendMessage(
                    session.user.id,
                    { text: `*Session Data:*\n\n\`\`\`json\n${sessionJSON}\n\`\`\`` }
                );

                console.log('📦 creds.json sent successfully');

                if (!res.headersSent) {
                    res.json({
                        success: true,
                        session: credsJson,
                        message: 'Session generated successfully'
                    });
                }

                isResolved = true;
                resolve(credsJson);

                console.log('🔌 Disconnecting websocket...');
                session?.end();
                console.log('✅ Websocket disconnected');

                setTimeout(() => {
                    console.log('🧹 Cleaning up session directory...');
                    fs.rmSync(sessionDir, { recursive: true, force: true });
                    console.log('✅ Session directory cleaned up');
                }, 5000);

            } catch (error) {
                console.error('❌ Error sending creds.json:', error);
                if (!res.headersSent) {
                    res.status(500).json({
                        error: 'Failed to send session data',
                        details: error.message
                    });
                }
                isResolved = true;
                reject(error);
            }
        }

        session.ev.on('connection.update', async (update) => {
            const { connection, lastDisconnect, qr } = update;
            const status = lastDisconnect?.error?.output?.statusCode;
            console.log('🔌 Connection update:', connection);

            if (connection === 'open') {
                clearTimeout(connectionTimeout);
                if (isResolved) return;

                console.log('✅ Connected successfully!');
                await sendCredsAndDisconnect();

            } else if (connection === 'close') {
                clearTimeout(connectionTimeout);

                console.log('❌ Connection closed, reason:', status, lastDisconnect?.error?.message);

                // 515 is NORMAL after the user enters the pairing code
                if (status === 515) {
                    console.log('🔄 515 Stream error detected - user entered pairing code, restarting...');

                    if (!restarting) {
                        restarting = true;
                        await delay(5000);

                        try {
                            console.log('🔁 Attempting to reconnect with session...');

                            const restarted = await startSocket(sessionDir, true);
                            session = restarted.sock;
                            restarting = false;

                            console.log('✅ Reconnected, waiting for user authentication...');

                            session.ev.on('connection.update', async ({ connection: newConn }) => {
                                if (newConn === 'open' && !isResolved) {
                                    console.log('✅ User authenticated successfully!');
                                    await sendCredsAndDisconnect();
                                }
                            });

                        } catch (e) {
                            console.error('❌ Failed to restart client:', e);
                            restarting = false;

                            if (!res.headersSent && !isResolved) {
                                res.status(500).json({
                                    error: 'Failed to reconnect after pairing',
                                    details: e.message
                                });
                                isResolved = true;
                            }
                        }
                    }

                    return;
                }

                const restartReasons = new Set([
                    DisconnectReason.restartRequired,
                    DisconnectReason.connectionLost,
                    DisconnectReason.connectionClosed,
                    DisconnectReason.connectionReplaced
                ]);

                const resetReasons = new Set([
                    DisconnectReason.badSession,
                    DisconnectReason.multideviceMismatch,
                    DisconnectReason.loggedOut
                ]);

                if (restartReasons.has(status)) {
                    if (!restarting) {
                        restarting = true;
                        console.log('🔁 Restarting client...');
                        await delay(3000);
                        try {
                            const restarted = await startSocket(sessionDir, true);
                            session = restarted.sock;
                            restarting = false;
                        } catch (e) {
                            console.error('❌ Failed to restart client:', e);
                        }
                    }
                    return;
                }

                if (resetReasons.has(status)) {
                    if (!res.headersSent && !isResolved) {
                        res.status(500).json({
                            error: 'Session reset required. Please relogin and request a new pairing code.',
                            reason: status
                        });
                        isResolved = true;
                    }
                    return reject(new Error(`Connection reset: ${status}`));
                }

                if (!res.headersSent && !isResolved && !hasSentPairingResponse) {
                    const errorMessage = status === 401
                        ? 'Authentication failed. Please try again.'
                        : 'Connection failed';
                    res.status(500).json({ error: errorMessage, reason: status });
                    isResolved = true;
                }
            } else if (connection === 'connecting') {
                if (qr && !pairingRequested && !hasSentPairingResponse) {
                    console.log('📟 QR code received');
                    if (!res.headersSent) {
                        res.json({
                            qr,
                            message: 'Scan the QR code with WhatsApp',
                            instructions: 'Open WhatsApp > Settings > Linked Devices > Link a Device > Scan QR Code'
                        });
                        hasSentPairingResponse = true;
                    }
                }

                if (!connectionTimeout && !hasSentPairingResponse) {
                    connectionTimeout = setTimeout(() => {
                        if (isResolved) return;
                        isResolved = true;
                        console.log('⏰ Pairing timeout');
                        if (!res.headersSent) {
                            res.status(408).json({ error: 'Pairing timeout - please try again' });
                        }
                        reject(new Error('Pairing timeout'));
                    }, 180000); // 3 minutes
                }
                console.log('🔄 Connecting...');
            }
        });
    });
}

app.get('/pair', async (req, res) => {
    const num = req.query.number || req.query.code;
    if (!num) {
        return res.status(400).json({
            error: 'Phone number is required',
            example: '/pair?number=1234567890'
        });
    }

    if (cleanNumber(num).length < 10) {
        return res.status(400).json({
            error: 'Invalid phone number format',
            example: '1234567890 or +1234567890'
        });
    }

    const release = await acquireLock();
    try {
        console.log(`🔐 Starting pairing process for: ${num}`);
        await connector(num, res);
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
