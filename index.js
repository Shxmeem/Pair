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

async function startSocket(sessionDir, rawNum, res) {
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
        keepAliveIntervalMs: 10000,
        generateHighQualityLinkPreview: true
    });

    sock.ev.on('creds.update', saveCreds);

    return { sock, state };
}

async function connector(rawNum, res) {
    return new Promise(async (resolve, reject) => {
        const sessionDir = './session';

        // Fresh auth state to avoid stale creds/keys mismatches
        if (fs.existsSync(sessionDir)) {
            fs.rmSync(sessionDir, { recursive: true, force: true });
        }
        fs.mkdirSync(sessionDir, { recursive: true });

        let isResolved = false;
        let connectionTimeout;
        let restarting = false;
        let pairingRequested = false;

        const { sock: sessionSock, state } = await startSocket(sessionDir, rawNum, res);
        session = sessionSock;

        // AstroBridge-style: request pairing code immediately if not registered
        try {
            if (!state.creds.registered) {  // Use state.creds, not session.authState.creds
                const phone = cleanNumber(rawNum);
                if (phone.length < 10) throw new Error('Invalid phone number');

                await delay(500);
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

        session.ev.on('connection.update', async (update) => {
            const { connection, lastDisconnect, qr } = update;
            const status = lastDisconnect?.error?.output?.statusCode;
            console.log('🔌 Connection update:', connection);

            if (connection === 'open') {
                clearTimeout(connectionTimeout);
                if (isResolved) return;
                isResolved = true;

                try {
                    await delay(3000);
                    await session.sendMessage(
                        session.user.id,
                        { text: '✅ Session generated successfully! Preparing session data...' }
                    );

                    await delay(1500);
                    
                    // CRITICAL: Load the COMPLETE session state including keys
                    const { state: updatedState } = await useMultiFileAuthState(sessionDir);
                    
                    console.log('🔑 Keys loaded:', Object.keys(updatedState.keys).length);
                    
                    // IMPORTANT: Merge ALL keys into the creds object like your example
                    // Create a complete session object with ALL data
                    const completeSessionData = {
                        // Copy all creds properties
                        ...updatedState.creds,
                        // Merge ALL keys from the keys object into the creds
                        // This includes: 'pre-key', 'session', 'sender-key', 'app-state-sync-key', etc.
                        ...Object.keys(updatedState.keys).reduce((acc, keyType) => {
                            acc[keyType] = updatedState.keys[keyType];
                            return acc;
                        }, {})
                    };
                    
                    // Serialize the complete session data
                    const serializedSession = serializeAuthState(completeSessionData);
                    
                    // Send session data as JSON
                    const sessionJSON = JSON.stringify(serializedSession, null, 2);
                    
                    // Debug: Check what we're sending
                    console.log('📊 Session data includes keys:', Object.keys(serializedSession).filter(k => 
                        ['pre-key', 'session', 'sender-key', 'app-state-sync-key'].includes(k)
                    ));
                    
                    await session.sendMessage(
                        session.user.id,
                        { 
                            text: `*Session Data:*\n\n\`\`\`json\n${sessionJSON}\n\`\`\`` 
                        }
                    );

                    // Also send via API response
                    if (!res.headersSent) {
                        res.json({
                            success: true,
                            session: serializedSession,
                            message: 'Session generated successfully'
                        });
                    }

                    resolve(serializedSession);
                    
                    // Cleanup after delay
                    setTimeout(async () => {
                        console.log('🧹 Cleaning up session directory...');
                        const dirPath = path.join(__dirname, './session');
                        if (fs.existsSync(dirPath)) {
                            fs.rmSync(dirPath, { recursive: true, force: true });
                            console.log('✅ Session directory cleaned up');
                        }
                        if (session) {
                            session.end();
                            console.log('🔚 Session ended');
                        }
                    }, 10000);
                    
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

                // Restart-required reasons (AstroBridge behavior)
                const restartReasons = new Set([
                    DisconnectReason.restartRequired,
                    DisconnectReason.connectionLost,
                    DisconnectReason.connectionClosed,
                    DisconnectReason.connectionReplaced
                ]);

                // Reset-required reasons (need relogin)
                const resetReasons = new Set([
                    DisconnectReason.badSession,
                    DisconnectReason.multideviceMismatch,
                    DisconnectReason.loggedOut
                ]);

                console.log('❌ Connection closed, reason:', status, lastDisconnect?.error?.message);

                if (restartReasons.has(status)) {
                    // Do not treat as fatal; schedule a restart
                    if (!restarting) {
                        restarting = true;
                        console.log('🔁 Restarting client due to stream error (515 or similar)...');
                        await delay(3000);
                        try {
                            const restarted = await startSocket(sessionDir, rawNum, res);
                            session = restarted.sock;
                            restarting = false;
                            // Note: we do not re-request the pairing code; user already has it.
                        } catch (e) {
                            console.error('❌ Failed to restart client:', e);
                        }
                    }
                    // Do NOT reject if we have already sent the pairing code or a response
                    if (!res.headersSent && !isResolved) {
                        res.status(200).json({
                            success: true,
                            message: 'Client restarted after stream error. Use the previously provided pairing code.'
                        });
                        isResolved = true;
                        resolve({ restarted: true });
                    }
                    return;
                }

                if (resetReasons.has(status)) {
                    // Fatal: requires relogin
                    if (!res.headersSent) {
                        res.status(500).json({
                            error: 'Session reset required. Please relogin and request a new pairing code.',
                            reason: status
                        });
                    }
                    return reject(new Error(`Connection reset: ${status}`));
                }

                // Other close reasons: if not already responded, send an error
                if (!res.headersSent && !isResolved) {
                    let errorMessage = 'Connection failed';
                    if (status === 515) {
                        errorMessage = 'Stream errored (restart required). Client will attempt restart.';
                    } else if (status === 401) {
                        errorMessage = 'Authentication failed. Please try again.';
                    }
                    res.status(500).json({ error: errorMessage, reason: status });
                    isResolved = true;
                }
                // Do not reject if we already gave the code; allow flow to continue.
            } else if (connection === 'connecting') {
                // Handle QR code if no pairing was requested
                if (qr && !pairingRequested) {
                    console.log('📟 QR code received');
                    if (!res.headersSent) {
                        res.json({ 
                            qr: qr,
                            message: 'Scan the QR code with WhatsApp',
                            instructions: 'Open WhatsApp > Settings > Linked Devices > Link a Device > Scan QR Code'
                        });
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
