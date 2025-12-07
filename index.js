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
const config = require('./config');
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

async function requestPairCodeWhenReady(sock, phone, res, setResolved) {
    // wait for websocket to be open (readyState 1)
    let attempts = 0;
    while ((!sock.ws || sock.ws.readyState !== 1) && attempts < 10) {
        await delay(300);
        attempts++;
    }
    if (!sock.ws || sock.ws.readyState !== 1) {
        throw new Error('Socket not open for pairing code');
    }

    const code = await sock.requestPairingCode(phone);
    const formatted = code?.slice(0, 4) + '-' + code?.slice(4);

    if (!res.headersSent) {
        res.json({
            success: true,
            code,
            formatted_code: formatted,
            message: 'Enter this code in WhatsApp: Linked Devices > Link a Device',
            instructions: 'Open WhatsApp > Settings > Linked Devices > Link a Device > Enter Code'
        });
    }

    // only mark resolved for the HTTP request (not the whole socket lifecycle)
    setResolved?.();
}

async function connector(rawNum, res) {
    return new Promise(async (resolve, reject) => {
        const sessionDir = './session';

        // Always start with a fresh auth state to avoid stale creds/key mismatches
        if (fs.existsSync(sessionDir)) {
            fs.rmSync(sessionDir, { recursive: true, force: true });
        }
        fs.mkdirSync(sessionDir, { recursive: true });

        const { state, saveCreds } = await useMultiFileAuthState(sessionDir);
        const { version: waVersion } = await fetchLatestBaileysVersion();

        session = makeWASocket({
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
            keepAliveIntervalMs: 10000
        });

        let isResolved = false;
        let connectionTimeout;
        let pairingRequested = false;

        const markResolved = () => { isResolved = true; };

        session.ev.on('creds.update', saveCreds);

        session.ev.on('connection.update', async (update) => {
            const { connection, lastDisconnect } = update;
            console.log('🔌 Connection update:', connection);

            if (connection === 'open') {
                clearTimeout(connectionTimeout);
                if (isResolved) return;
                isResolved = true;

                try {
                    await delay(5000);
                    await session.sendMessage(
                        session.user.id,
                        { text: '✅ Session generated successfully! Preparing session data...' }
                    );

                    await delay(2000);
                    const { state: updatedState } = await useMultiFileAuthState(sessionDir);
                    const completeSessionData = {
                        creds: updatedState.creds,
                        keys: updatedState.keys
                    };
                    const serializedSession = serializeAuthState(completeSessionData);
                    const sessionJSON = JSON.stringify(serializedSession, null, 2);

                    await session.sendMessage(
                        session.user.id,
                        { text: `*Session Data:*\n\n\`\`\`json\n${sessionJSON}\n\`\`\`` }
                    );

                    if (!res.headersSent) {
                        res.json({
                            success: true,
                            session: serializedSession,
                            message: 'Session generated successfully'
                        });
                    }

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
                } finally {
                    setTimeout(() => {
                        console.log('🧹 Cleaning up session directory...');
                        if (fs.existsSync(sessionDir)) {
                            fs.rmSync(sessionDir, { recursive: true, force: true });
                            console.log('✅ Session directory cleaned up');
                        }
                        if (session) {
                            session.end();
                            console.log('🔚 Session ended');
                        }
                    }, 10000);
                }
            } else if (connection === 'close') {
                clearTimeout(connectionTimeout);
                const reason = lastDisconnect?.error?.output?.statusCode;
                console.log('❌ Connection closed, reason:', reason, lastDisconnect?.error?.message);

                if (isResolved) return;
                isResolved = true;

                if (!res.headersSent) {
                    let errorMessage = 'Connection failed';
                    if (reason === 515) {
                        errorMessage = 'Pairing code expired or was not used in time. Please try again.';
                    } else if (reason === 401) {
                        errorMessage = 'Authentication failed. Please try again.';
                    }
                    res.status(500).json({ error: errorMessage, reason });
                }
                reject(new Error(`Connection closed: ${reason}`));
            } else if (connection === 'connecting') {
                // Fire pairing request once WS is ready
                if (!pairingRequested && !state.creds.registered) {
                    pairingRequested = true;
                    console.log('📱 Requesting pairing code for:', rawNum);
                    const phone = cleanNumber(rawNum);

                    try {
                        await requestPairCodeWhenReady(session, phone, res, () => { /* leave socket unresolved */ });
                    } catch (error) {
                        console.error('❌ Pairing code error:', error);
                        clearTimeout(connectionTimeout);
                        if (!isResolved && !res.headersSent) {
                            res.status(500).json({
                                error: 'Failed to get pairing code',
                                details: error.message
                            });
                        }
                        if (!isResolved) isResolved = true;
                        return reject(error);
                    }
                }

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
