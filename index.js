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
            keepAliveIntervalMs: 10000
        });

        let pairingRequested = false;
        let connectionTimeout;
        let isResolved = false;
        let qrGenerated = false;

        session.ev.on('creds.update', saveCreds);

        session.ev.on('connection.update', async (update) => {
            var { connection, lastDisconnect, qr } = update;
            
            console.log('🔌 Connection update:', connection);
            
            if (connection === 'open') {
                console.log('✅ Connected successfully');
                clearTimeout(connectionTimeout);
                
                if (isResolved) return;
                isResolved = true;
                
                try {
                    await delay(3000); // Wait for connection to stabilize
                    
                    await session.sendMessage(
                        session.user.id, 
                        { text: '✅ Session generated successfully! Preparing session data...' }
                    );

                    await delay(2000);
                    
                    const { state: updatedState } = await useMultiFileAuthState(sessionDir);
                    
                    console.log('🔑 Keys loaded:', Object.keys(updatedState.keys).length);
                    
                    const completeSessionData = {
                        creds: updatedState.creds,
                        keys: updatedState.keys
                    };
                    
                    const serializedSession = serializeAuthState(completeSessionData);
                    const sessionJSON = JSON.stringify(serializedSession, null, 2);
                    
                    await session.sendMessage(
                        session.user.id,
                        { 
                            text: `*Session Data:*\n\n\`\`\`json\n${sessionJSON}\n\`\`\`` 
                        }
                    );
                    
                    console.log('📦 Session data sent successfully');
                    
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
                    }
                    
                    res.status(500).json({ 
                        error: errorMessage, 
                        reason: reason 
                    });
                }
                reject(new Error(`Connection closed: ${reason}`));
            }
            // Handle QR code
            else if (qr && !pairingRequested && !qrGenerated) {
                console.log('📟 QR code received');
                qrGenerated = true;
                if (!res.headersSent) {
                    res.json({ 
                        qr: qr,
                        message: 'Scan the QR code with WhatsApp',
                        instructions: 'Open WhatsApp > Settings > Linked Devices > Link a Device > Scan QR Code'
                    });
                }
            }
            // Handle connection state for pairing code
            else if (connection === 'connecting' && Num && !state.creds.registered && !pairingRequested && !qrGenerated) {
                console.log('🔄 Connecting - will request pairing code...');
                
                // Wait a moment for the connection to initialize
                setTimeout(async () => {
                    if (pairingRequested || qrGenerated || isResolved) return;
                    
                    pairingRequested = true;
                    console.log('📱 Requesting pairing code for:', Num);
                    
                    // Set timeout for pairing request
                    connectionTimeout = setTimeout(() => {
                        if (isResolved) return;
                        isResolved = true;
                        console.log('⏰ Pairing timeout');
                        if (!res.headersSent) {
                            res.status(408).json({ error: "Pairing timeout - please try again" });
                        }
                        reject(new Error("Pairing timeout"));
                    }, 120000);
                    
                    try {
                        // Wait for socket to be ready
                        await delay(3000);
                        
                        // Clean the number
                        const cleanNum = Num.replace(/[^0-9]/g, '');
                        const formattedNum = cleanNum.startsWith('+') ? cleanNum : '+' + cleanNum;
                        
                        console.log('🔢 Requesting pairing code for number:', formattedNum);
                        var code = await session.requestPairingCode(formattedNum);
                        console.log('✅ Pairing code generated:', code);
                        
                        if (!res.headersSent) {
                            res.json({ 
                                success: true,
                                code: code,
                                formatted_code: code?.match(/.{1,4}/g)?.join('-'),
                                message: 'Enter this code in WhatsApp: Linked Devices > Link a Device',
                                instructions: 'Open WhatsApp > Settings > Linked Devices > Link a Device > Enter Code'
                            });
                        }
                    } catch (error) {
                        console.error('❌ Pairing code error:', error);
                        clearTimeout(connectionTimeout);
                        if (isResolved) return;
                        isResolved = true;
                        
                        // If pairing fails, fall back to QR code
                        if (!res.headersSent) {
                            res.json({
                                error: "Pairing code request failed, please try QR code instead",
                                details: error.message
                            });
                        }
                        reject(error);
                    }
                }, 2000); // Wait 2 seconds before attempting to request pairing code
            }
        });
    });
}

app.get('/pair', async (req, res) => {
    var Num = req.query.number || req.query.code;
    if (!Num) {
        return res.status(400).json({ 
            error: 'Phone number is required',
            example: '/pair?number=1234567890'
        });
    }

    const cleanNum = Num.replace(/[^0-9]/g, '');
    if (cleanNum.length < 10) {
        return res.status(400).json({ 
            error: 'Invalid phone number format',
            example: '1234567890 or +1234567890'
        });
    }

    var release = await mutex.acquire();
    try {
        console.log(`🔐 Starting pairing process for: ${Num}`);
        await connector(Num, res);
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
