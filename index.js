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
        let keysSynced = false;
        let hasSentPairingResponse = false;
        let currentSocket = null;

        const { sock: sessionSock, state } = await startSocket(sessionDir, rawNum, res);
        session = sessionSock;
        currentSocket = sessionSock;

        // Listen for messages to detect sync
        session.ev.on('messages.upsert', async (m) => {
            if (!keysSynced && m.messages && m.messages.length > 0) {
                console.log('📨 Message received, keys might be syncing...');
                keysSynced = true;
            }
        });

        // AstroBridge-style: request pairing code immediately if not registered
        try {
            if (!state.creds.registered) {  // Check state.creds instead of session.authState.creds
                const phone = cleanNumber(rawNum);
                if (phone.length < 10) throw new Error('Invalid phone number');

                await delay(2000); // Give time for initial connection
                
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

        session.ev.on('connection.update', async (update) => {
            const { connection, lastDisconnect, qr, receivedPendingNotifications } = update;
            const status = lastDisconnect?.error?.output?.statusCode;
            console.log('🔌 Connection update:', connection);

            if (connection === 'open') {
                clearTimeout(connectionTimeout);
                if (isResolved) return;
                
                console.log('✅ Connected successfully!');
                
                try {
                    // Wait a moment for initial setup
                    await delay(3000);
                    
                    // Send confirmation message
                    await session.sendMessage(
                        session.user.id,
                        { text: '✅ Session generated successfully! Preparing session data...' }
                    );

                    // Wait for key synchronization
                    console.log('⏳ Waiting for key synchronization (10 seconds)...');
                    await delay(10000);
                    
                    // Check if keys are syncing by sending a ping
                    try {
                        await session.sendMessage(
                            session.user.id,
                            { text: '🔑 Syncing encryption keys...' }
                        );
                        await delay(3000);
                    } catch (e) {
                        console.log('⚠️ Message send failed, waiting more for sync...');
                        await delay(7000);
                    }
                    
                    // Reload auth state to get fully populated keys
                    console.log('🔍 Reloading auth state for complete keys...');
                    const { state: updatedState } = await useMultiFileAuthState(sessionDir);
                    
                    // Debug: Log keys structure
                    const keyCount = Object.keys(updatedState.keys).length;
                    console.log('🔑 Total keys loaded:', keyCount);
                    
                    // Get COMPLETE session data
                    const completeSessionData = {
                        creds: updatedState.creds,
                        keys: updatedState.keys
                    };
                    
                    // Verify we have session data
                    if (!completeSessionData.creds || !completeSessionData.keys || keyCount === 0) {
                        console.warn('⚠️ Session data appears incomplete, waiting more...');
                        await delay(5000);
                        // Try one more time
                        const { state: finalState } = await useMultiFileAuthState(sessionDir);
                        completeSessionData.creds = finalState.creds;
                        completeSessionData.keys = finalState.keys;
                    }
                    
                    // Serialize properly
                    const serializedSession = serializeAuthState(completeSessionData);
                    
                    // Send session data as JSON
                    const sessionJSON = JSON.stringify(serializedSession, null, 2);
                    await session.sendMessage(
                        session.user.id,
                        { 
                            text: `*Session Data:*\n\n\`\`\`json\n${sessionJSON}\n\`\`\`` 
                        }
                    );
                    
                    console.log('📦 Session data sent successfully');
                    
                    // Send session via API response
                    if (!res.headersSent) {
                        res.json({
                            success: true,
                            session: serializedSession,
                            message: 'Session generated successfully'
                        });
                    }
                    
                    isResolved = true;
                    resolve(serializedSession);
                    
                    // Cleanup after longer delay (45 seconds)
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
                    }, 45000);
                    
                } catch (error) {
                    console.error('❌ Error during session generation:', error);
                    if (!res.headersSent) {
                        res.status(500).json({
                            error: 'Failed to generate session',
                            details: error.message
                        });
                    }
                    isResolved = true;
                    reject(error);
                }
            } 
            else if (connection === 'close') {
                clearTimeout(connectionTimeout);

                console.log('❌ Connection closed, reason:', status, lastDisconnect?.error?.message);

                // Handle 515 error - stream error (common after pairing)
                if (status === 515) {
                    console.log('🔄 515 Stream error detected - this is normal after pairing');
                    
                    if (!restarting) {
                        restarting = true;
                        
                        // Wait a bit before restarting
                        await delay(3000);
                        
                        try {
                            console.log('🔁 Attempting to reconnect with existing session...');
                            
                            // Don't clear session directory - keep the auth state
                            const restarted = await startSocket(sessionDir, rawNum, res, true);
                            session = restarted.sock;
                            currentSocket = restarted.sock;
                            restarting = false;
                            
                            // Don't request pairing code again if we already did
                            if (hasSentPairingResponse) {
                                console.log('✅ Already sent pairing code, continuing with session...');
                                // The connection should open automatically with saved credentials
                                return;
                            }
                            
                        } catch (e) {
                            console.error('❌ Failed to restart client:', e);
                            restarting = false;
                        }
                    }
                    
                    // If we already sent the pairing response, don't send error
                    if (!res.headersSent && !hasSentPairingResponse && !isResolved) {
                        res.status(200).json({
                            success: true,
                            message: 'Pairing code sent. Please enter it in WhatsApp to continue.'
                        });
                        isResolved = true;
                        resolve({ pairingCodeSent: true });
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
                            currentSocket = restarted.sock;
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

                if (!res.headersSent && !isResolved) {
                    let errorMessage = 'Connection failed';
                    if (status === 401) {
                        errorMessage = 'Authentication failed. Please try again.';
                    }
                    res.status(500).json({ error: errorMessage, reason: status });
                    isResolved = true;
                }
            } 
            else if (connection === 'connecting') {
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
                    }, 180000); // 3 minutes timeout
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
