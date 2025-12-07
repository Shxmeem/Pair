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
const port = process.env.PORT || 3000; // Render's port
let session;
const msgRetryCounterCache = new NodeCache();
const mutex = new Mutex();
app.use(express.static(path.join(__dirname, 'static')));
app.use(express.json());

// Function to properly serialize the session for Baileys
function serializeAuthState(state) {
    const serialized = JSON.parse(JSON.stringify(state, (key, value) => {
        if (value && value.type === 'Buffer' && Array.isArray(value.data)) {
            return {
                type: 'Buffer',
                data: Buffer.from(value.data).toString('base64')
            };
        }
        if (value instanceof Buffer) {
            return {
                type: 'Buffer',
                data: value.toString('base64')
            };
        }
        return value;
    }));
    return serialized;
}

function cleanNumber(num) {
    return (num || '').replace(/\D+/g, '');
}

async function connector(Num, res) {
    return new Promise(async (resolve, reject) => {
        const sessionDir = './session';

        // Start fresh at the beginning of a run to avoid stale creds/keys mismatches
        // Note: we will NOT delete sessionDir on restart-required closes.
        if (fs.existsSync(sessionDir)) {
            fs.rmSync(sessionDir, { recursive: true, force: true });
        }
        fs.mkdirSync(sessionDir, { recursive: true });

        const { state, saveCreds } = await useMultiFileAuthState(sessionDir);
        const { version: waVersion, isLatest } = await fetchLatestBaileysVersion();
        console.log(`ℹ️ Using WA v${waVersion.join('.')}, isLatest: ${isLatest}`);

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
            keepAliveIntervalMs: 10000,
            generateHighQualityLinkPreview: true
        });

        let pairingRequested = false;
        let connectionTimeout;
        let isResolved = false;
        let restarting = false;

        session.ev.on('creds.update', saveCreds);

        // AstroBridge-style: request pairing code immediately after socket creation if not registered
        try {
            if (!session.authState.creds.registered) {
                const phone = cleanNumber(Num);
                if (phone.length < 10) {
                    throw new Error('Invalid phone number format');
                }
                await delay(500); // small handshake delay
                const code = await session.requestPairingCode(phone);
                const formatted = `${code.slice(0, 4)}-${code.slice(4)}`;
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
            }
        } catch (error) {
            console.error('❌ Pairing code error:', error);
            if (!res.headersSent) {
                res.status(500).json({ error: 'Failed to get pairing code', details: error.message });
            }
            return reject(error);
        }

        session.ev.on('connection.update', async (update) => {
            const { connection, lastDisconnect, qr, isNewLogin, receivedPendingNotifications } = update;

            console.log('🔌 Connection update:', connection);

            if (connection === 'open') {
                clearTimeout(connectionTimeout);
                if (isResolved) return;
                isResolved = true;

                try {
                    // Wait for connection to stabilize
                    await delay(3000);

                    // Send confirmation message
                    await session.sendMessage(
                        session.user.id,
                        { text: '✅ Session generated successfully! Preparing session data...' }
                    );

                    await delay(1500);

                    // Reload the auth state to get fully populated keys
                    const { state: updatedState } = await useMultiFileAuthState(sessionDir);

                    console.log('🔑 Keys loaded:', Object.keys(updatedState.keys).length);

                    const completeSessionData = {
                        creds: updatedState.creds,
                        keys: updatedState.keys
                    };

                    const serializedSession = serializeAuthState(completeSessionData);
                    const sessionJSON = JSON.stringify(serializedSession, null, 2);

                    // Send session data as JSON
                    await session.sendMessage(
                        session.user.id,
                        { text: `*Session Data:*\n\n\`\`\`json\n${sessionJSON}\n\`\`\`` }
                    );

                    console.log('📦 Session data sent successfully');

                    // Return session data via API response (if not already sent)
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
                    // Cleanup after delay (end the socket and clean session dir)
                    setTimeout(async () => {
                        console.log('🧹 Cleaning up session directory...');
                        if (fs.existsSync(sessionDir)) {
                            fs.rmSync(sessionDir, { recursive: true, force: true });
                            console.log('✅ Session directory cleaned up');
                        }
                        if (session) {
                            try { session.end(); } catch {}
                            console.log('🔚 Session ended');
                        }
                    }, 10000);
                }
            } else if (connection === 'close') {
                clearTimeout(connectionTimeout);
                const reason = lastDisconnect?.error?.output?.statusCode;
                console.log('❌ Connection closed, reason:', reason, lastDisconnect?.error?.message);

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

                if (restartReasons.has(reason)) {
                    // Do not treat as fatal; schedule a restart without deleting sessionDir
                    if (!restarting) {
                        restarting = true;
                        console.log('🔁 Restarting client due to stream error...');
                        await delay(3000);
                        try {
                            const { state: s2, saveCreds: save2 } = await useMultiFileAuthState(sessionDir);
                            const { version: v2 } = await fetchLatestBaileysVersion();
                            session = makeWASocket({
                                version: v2,
                                auth: {
                                    creds: s2.creds,
                                    keys: makeCacheableSignalKeyStore(s2.keys, pino().child({ level: 'fatal' }))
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
                            session.ev.on('creds.update', save2);
                            restarting = false;
                        } catch (e) {
                            console.error('❌ Failed to restart client:', e);
                        }
                    }
                    // If we already sent a pairing code or response, avoid erroring the HTTP request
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

                if (resetReasons.has(reason)) {
                    // Fatal: requires relogin
                    if (!res.headersSent) {
                        res.status(500).json({
                            error: 'Session reset required. Please relogin and request a new pairing code.',
                            reason
                        });
                    }
                    return reject(new Error(`Connection reset: ${reason}`));
                }

                if (isResolved) return;
                isResolved = true;

                if (!res.headersSent) {
                    let errorMessage = 'Connection failed';
                    if (reason === 515) {
                        errorMessage = 'Stream errored (restart required). Client will attempt restart.';
                    } else if (reason === 401) {
                        errorMessage = 'Authentication failed. Please try again.';
                    }
                    res.status(500).json({ error: errorMessage, reason });
                }
                reject(new Error(`Connection closed: ${reason}`));
            }
            // Pairing code request path retained from your original (QR fallback)
            else if (qr && !pairingRequested) {
                console.log('📟 QR code received');
                pairingRequested = true;
                if (!res.headersSent) {
                    res.json({
                        qr,
                        message: 'Scan the QR code with WhatsApp',
                        instructions: 'Open WhatsApp > Settings > Linked Devices > Link a Device > Scan QR Code'
                    });
                }
            } else if (connection === 'connecting') {
                // Keep your timeout behavior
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

    // Validate phone number format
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
