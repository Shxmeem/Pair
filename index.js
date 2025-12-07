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

async function startSocket(sessionDir, rawNum, res, isRestart = false) {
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
        let hasSentPairingResponse = false;

        const { sock: sessionSock, state } = await startSocket(sessionDir, rawNum, res);
        session = sessionSock;

        // AstroBridge-style: request pairing code immediately if not registered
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

        // Function to send creds.json and cleanup
        async function sendCredsAndDisconnect() {
            try {
                console.log('📤 Preparing to send creds.json...');
                
                // Wait for credentials to be fully saved
                await delay(3000);
                
                // Read the actual creds.json file
                const credsPath = path.join(sessionDir, 'creds.json');
                if (!fs.existsSync(credsPath)) {
                    throw new Error('creds.json file not found');
                }
                
                const credsContent = fs.readFileSync(credsPath, 'utf8');
                const credsJson = JSON.parse(credsContent);
                
                console.log('📄 creds.json loaded successfully');
                console.log('🔑 Keys in creds:', Object.keys(credsJson));
                
                // Send success message
                await session.sendMessage(
                    session.user.id,
                    { text: '✅ Session authenticated successfully! Sending session data...' }
                );
                
                await delay(1000);
                
                // Send the actual creds.json content as text
                const sessionJSON = JSON.stringify(credsJson, null, 2);
                await session.sendMessage(
                    session.user.id,
                    { 
                        text: `*Session Data:*\n\n\`\`\`json\n${sessionJSON}\n\`\`\`` 
                    }
                );
                
                console.log('📦 creds.json sent successfully');
                
                // Send via API response
                if (!res.headersSent) {
                    res.json({
                        success: true,
                        session: credsJson,
                        message: 'Session generated successfully'
                    });
                }
                
                isResolved = true;
                resolve(credsJson);
                
                // Immediately disconnect
                console.log('🔌 Disconnecting websocket...');
                if (session) {
                    session.end();
                    console.log('✅ Websocket disconnected');
                }
                
                // Cleanup session directory
                setTimeout(() => {
                    console.log('🧹 Cleaning up session directory...');
                    if (fs.existsSync(sessionDir)) {
                        fs.rmSync(sessionDir, { recursive: true, force: true });
                        console.log('✅ Session directory cleaned up');
                    }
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
                
                // Send creds.json and disconnect
                await sendCredsAndDisconnect();
                
            } else if (connection === 'close') {
                clearTimeout(connectionTimeout);
                
                console.log('❌ Connection closed, reason:', status, lastDisconnect?.error?.message);

                // Handle 515 error - this is NORMAL after user enters pairing code
                if (status === 515) {
                    console.log('🔄 515 Stream error detected - user entered pairing code, restarting...');
                    
                    if (!restarting) {
                        restarting = true;
                        
                        // Wait for reconnect
                        await delay(5000);
                        
                        try {
                            console.log('🔁 Attempting to reconnect with session...');
                            
                            // Restart with existing session data
                            const restarted = await startSocket(sessionDir, rawNum, res, true);
                            session = restarted.sock;
                            restarting = false;
                            
                            console.log('✅ Reconnected, waiting for user authentication...');
                            
                            // Setup new listeners for the restarted socket
                            session.ev.on('connection.update', async (newUpdate) => {
                                const { connection: newConn } = newUpdate;
                                
                                if (newConn === 'open') {
                                    console.log('✅ User authenticated successfully!');
                                    // Send creds.json and disconnect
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

                // Handle other disconnect reasons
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
                            const restarted = await startSocket(sessionDir, rawNum, res, true);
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
                    let errorMessage = 'Connection failed';
                    if (status === 401) {
                        errorMessage = 'Authentication failed. Please try again.';
                    }
                    res.status(500).json({ error: errorMessage, reason: status });
                    isResolved = true;
                }
            } else if (connection === 'connecting') {
                if (qr && !pairingRequested && !hasSentPairingResponse) {
                    console.log('📟 QR code received');
                    if (!res.headersSent) {
                        res.json({ 
                            qr: qr,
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
