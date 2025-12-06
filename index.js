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

var app = express();
var port = process.env.PORT || 3000;
var session;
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

async function connector(Num, res) {
    return new Promise(async (resolve, reject) => {
        var sessionDir = './session';
        if (!fs.existsSync(sessionDir)) {
            fs.mkdirSync(sessionDir, { recursive: true });
        }
        
        var { state, saveCreds } = await useMultiFileAuthState(sessionDir);

        const { version: waVersion } = await fetchLatestBaileysVersion();

        session = makeWASocket({
            version: waVersion,
            auth: {
                creds: state.creds,
                keys: makeCacheableSignalKeyStore(state.keys, pino().child({ level: 'fatal' }))
            },
            logger: pino({ level: 'error' }),
            browser: Browsers.macOS("Safari"),
            markOnlineOnConnect: false,
            printQRInTerminal: false,
            msgRetryCounterCache,
            connectTimeoutMs: 60000,
            keepAliveIntervalMs: 10000,
            generateHighQualityLinkPreview: true,
            syncFullHistory: false,
            linkPreviewImageThumbnailWidth: 192
        });

        let pairingRequested = false;
        let pairingCodeGenerated = false;
        let connectionTimeout;
        let isResolved = false;

        session.ev.on('creds.update', saveCreds);

        session.ev.on('connection.update', async (update) => {
            var { connection, lastDisconnect, qr, isNewLogin, receivedPendingNotifications } = update;
            
            console.log('🔌 Connection update:', connection);
            
            if (connection === 'open') {
                console.log('✅ Connected successfully');
                clearTimeout(connectionTimeout);
                
                if (isResolved) return;
                isResolved = true;
                
                try {
                    // Wait for connection to stabilize
                    await delay(5000);
                    
                    // Send confirmation message
                    await session.sendMessage(
                        session.user.id, 
                        { text: '✅ Session generated successfully! Preparing session data...' }
                    );

                    // Wait a bit more for all data to sync
                    await delay(2000);
                    
                    // Reload the auth state to get fully populated keys
                    const { state: updatedState } = await useMultiFileAuthState(sessionDir);
                    
                    console.log('🔑 Keys loaded:', Object.keys(updatedState.keys).length);
                    
                    // Get COMPLETE session data
                    const completeSessionData = {
                        creds: updatedState.creds,
                        keys: updatedState.keys
                    };
                    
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
                    
                    // Return session data via API response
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
                            error: "Failed to generate session", 
                            details: error.message 
                        });
                    }
                    reject(error);
                } finally {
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
                }
            } 
            else if (connection === 'close') {
                clearTimeout(connectionTimeout);
                var reason = lastDisconnect?.error?.output?.statusCode;
                console.log('❌ Connection closed, reason:', reason, lastDisconnect?.error?.message);
                
                if (isResolved) return;
                isResolved = true;
                
                if (!res.headersSent) {
                    let errorMessage = "Connection failed";
                    if (reason === 515) {
                        errorMessage = "Pairing code expired or was not used in time. Please try again.";
                    } else if (reason === 401) {
                        errorMessage = "Authentication failed. Please try again.";
                    } else if (reason === 403) {
                        errorMessage = "Phone number is already registered. Try using QR code instead.";
                    }
                    
                    res.status(500).json({ 
                        error: errorMessage, 
                        reason: reason 
                    });
                }
                reject(new Error(`Connection closed: ${reason}`));
            }
            // Handle QR code scenario
            else if (qr && !pairingRequested) {
                console.log('📟 QR code received');
                if (!res.headersSent) {
                    res.json({ 
                        qr: qr,
                        message: 'Scan the QR code with WhatsApp',
                        instructions: 'Open WhatsApp > Settings > Linked Devices > Link a Device > Scan QR Code'
                    });
                }
            }
            // Handle pairing code request - this is where we request Baileys pairing code
            else if (connection === 'connecting' && !state.creds.registered && !pairingRequested && !pairingCodeGenerated) {
                console.log('📱 Phone number provided, attempting to use pairing code method...');
                
                // Validate the number format
                let phoneNumber = Num;
                if (!phoneNumber) {
                    console.log('❌ No phone number provided for pairing');
                    if (!res.headersSent) {
                        res.status(400).json({ 
                            error: "Phone number is required for pairing code method" 
                        });
                    }
                    return;
                }
                
                // Clean the number
                phoneNumber = phoneNumber.replace(/[^0-9+]/g, '');
                if (!phoneNumber.startsWith('+')) {
                    phoneNumber = '+' + phoneNumber;
                }
                
                console.log('🔢 Processing phone number for pairing:', phoneNumber);
                
                // Set connection timeout (3 minutes for pairing)
                connectionTimeout = setTimeout(() => {
                    if (isResolved) return;
                    isResolved = true;
                    console.log('⏰ Pairing timeout');
                    if (!res.headersSent) {
                        res.status(408).json({ error: "Pairing timeout - please try again" });
                    }
                    reject(new Error("Pairing timeout"));
                }, 180000);
                
                try {
                    // Request pairing code using Baileys method
                    console.log('🔐 Requesting pairing code from Baileys...');
                    const code = await session.requestPairingCode(phoneNumber);
                    
                    console.log('✅ Baileys pairing code generated:', code);
                    
                    pairingRequested = true;
                    pairingCodeGenerated = true;
                    
                    if (!res.headersSent) {
                        res.json({ 
                            success: true,
                            code: code,
                            formatted_code: code?.match(/.{1,4}/g)?.join('-'),
                            phone_number: phoneNumber,
                            message: 'Enter this code in WhatsApp: Linked Devices > Link a Device',
                            instructions: 'Open WhatsApp > Settings > Linked Devices > Link a Device > Enter Code',
                            note: 'This code expires in 2 minutes'
                        });
                    }
                    
                    console.log('⏳ Waiting for user to enter pairing code...');
                    
                } catch (error) {
                    console.error('❌ Failed to get pairing code from Baileys:', error);
                    clearTimeout(connectionTimeout);
                    
                    if (isResolved) return;
                    isResolved = true;
                    
                    let errorMessage = "Failed to get pairing code";
                    let statusCode = 500;
                    
                    if (error.message.includes('already registered')) {
                        errorMessage = "Phone number is already registered. Try using QR code method instead.";
                        statusCode = 400;
                    } else if (error.message.includes('invalid phone number')) {
                        errorMessage = "Invalid phone number format";
                        statusCode = 400;
                    } else if (error.message.includes('rate limit')) {
                        errorMessage = "Rate limited. Please try again later.";
                        statusCode = 429;
                    }
                    
                    if (!res.headersSent) {
                        res.status(statusCode).json({ 
                            error: errorMessage,
                            details: error.message,
                            suggestion: "Try using the QR code method or verify the phone number format"
                        });
                    }
                    reject(error);
                }
            }
            else if (connection === 'connecting') {
                console.log('🔄 Connecting...');
            }
        });
        
        // Additional event listener for pairing errors
        session.ev.on('messaging-history.set', async (update) => {
            console.log('📚 Messaging history set update:', update);
        });
    });
}

app.get('/pair', async (req, res) => {
    var Num = req.query.number || req.query.phone;
    if (!Num) {
        return res.status(400).json({ 
            error: 'Phone number is required',
            example: '/pair?number=+1234567890',
            note: 'Include country code (e.g., +1 for US, +91 for India)'
        });
    }

    // Validate phone number format
    const cleanNum = Num.replace(/[^0-9+]/g, '');
    if (!cleanNum.replace('+', '').match(/^[0-9]{10,15}$/)) {
        return res.status(400).json({ 
            error: 'Invalid phone number format',
            example: '+1234567890 or 1234567890',
            note: 'Must be 10-15 digits after country code'
        });
    }

    var release = await mutex.acquire();
    try {
        console.log(`🔐 Starting pairing process for: ${cleanNum}`);
        await connector(cleanNum, res);
    } catch (error) {
        console.error('💥 Pairing error:', error);
        if (!res.headersSent) {
            res.status(500).json({ 
                error: "Internal server error",
                details: error.message 
            });
        }
    } finally {
        release();
    }
});

// Alternative endpoint that explicitly uses pairing code
app.get('/pair-code', async (req, res) => {
    var Num = req.query.number || req.query.phone;
    if (!Num) {
        return res.status(400).json({ 
            error: 'Phone number is required for pairing code',
            example: '/pair-code?number=+1234567890'
        });
    }

    // Add some delay to prevent rate limiting
    await delay(1000);
    
    var release = await mutex.acquire();
    try {
        console.log(`🔢 Starting pairing code process for: ${Num}`);
        await connector(Num, res);
    } catch (error) {
        console.error('💥 Pairing code error:', error);
        if (!res.headersSent) {
            res.status(500).json({ 
                error: "Failed to generate pairing code",
                details: error.message 
            });
        }
    } finally {
        release();
    }
});

// QR code only endpoint
app.get('/qr', async (req, res) => {
    var release = await mutex.acquire();
    try {
        console.log(`📱 Starting QR code generation process`);
        await connector(null, res); // Pass null to trigger QR code mode
    } catch (error) {
        console.error('💥 QR code error:', error);
        if (!res.headersSent) {
            res.status(500).json({ 
                error: "Failed to generate QR code",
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
        service: 'WhatsApp Session Generator',
        endpoints: {
            pair: '/pair?number=PHONE_NUMBER',
            pair_code: '/pair-code?number=PHONE_NUMBER',
            qr: '/qr',
            health: '/health'
        }
    });
});

app.get('/', (req, res) => {
    res.json({
        message: 'WhatsApp Session Generator API',
        endpoints: {
            pair: 'GET /pair?number=PHONE_NUMBER (auto-detects method)',
            pair_code: 'GET /pair-code?number=PHONE_NUMBER (pairing code only)',
            qr: 'GET /qr (QR code only)',
            health: 'GET /health'
        },
        usage: 'Send a GET request to /pair with your phone number to generate a session',
        examples: {
            pairing_code: 'http://localhost:3000/pair?number=+1234567890',
            qr_code: 'http://localhost:3000/qr'
        }
    });
});

app.listen(port, () => {
    console.log(`🚀 Server running on PORT:${port}`);
    console.log(`📱 Pairing endpoint: http://localhost:${port}/pair?number=+1234567890`);
    console.log(`🔢 Pairing code endpoint: http://localhost:${port}/pair-code?number=+1234567890`);
    console.log(`📟 QR code endpoint: http://localhost:${port}/qr`);
    console.log(`❤️  Health check: http://localhost:${port}/health`);
});
