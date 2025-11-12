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
var port = 3000;
var session;
const msgRetryCounterCache = new NodeCache();
const mutex = new Mutex();
app.use(express.static(path.join(__dirname, 'static')));
app.use(express.json());

// Function to properly serialize the session for Baileys
function serializeAuthState(state) {
    // Deep clone and convert Buffers to base64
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
            fs.mkdirSync(sessionDir);
        }
        
        var { state, saveCreds } = await useMultiFileAuthState(sessionDir);

        const { version: waVersion, isLatest } = await fetchLatestBaileysVersion();

        session = makeWASocket({
            version: waVersion,
            auth: {
                creds: state.creds,
                keys: makeCacheableSignalKeyStore(state.keys, pino({ level: 'fatal' }).child({ level: 'fatal' }))
            },
            logger: pino({ level: 'fatal' }).child({ level: 'fatal' }),
            browser: Browsers.macOS("Safari"),
            markOnlineOnConnect: true,
            msgRetryCounterCache
        });

        let pairingRequested = false;
        let connectionTimeout;

        session.ev.on('creds.update', saveCreds);

        session.ev.on('connection.update', async (update) => {
            var { connection, lastDisconnect, qr } = update;
            
            if (connection === 'open') {
                console.log('Connected successfully');
                clearTimeout(connectionTimeout);
                
                try {
                    // Wait for connection to stabilize
                    await delay(3000);
                    
                    // Reload the auth state to get fully populated keys
                    const { state: updatedState } = await useMultiFileAuthState(sessionDir);
                    
                    console.log('Keys loaded:', Object.keys(updatedState.keys).length);
                    
                    // Get COMPLETE session data
                    const completeSessionData = {
                        creds: updatedState.creds,
                        keys: updatedState.keys
                    };
                    
                    // Serialize properly
                    const serializedSession = serializeAuthState(completeSessionData);
                    
                    // Send confirmation message
                    await session.sendMessage(
                        session.user.id, 
                        { text: '✅ Session generated successfully!' }
                    );
                    
                    // Send session data as JSON
                    const sessionJSON = JSON.stringify(serializedSession, null, 2);
                    await session.sendMessage(
                        session.user.id,
                        { 
                            text: `*Session Data:*\n\n\`\`\`json\n${sessionJSON}\n\`\`\`` 
                        }
                    );
                    
                    console.log('Session data sent successfully');
                    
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
                    console.error('Error during session generation:', error);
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
                        const dirPath = path.join(__dirname, './session');
                        if (fs.existsSync(dirPath)) {
                            fs.rmSync(dirPath, { recursive: true, force: true });
                            console.log('Session directory cleaned up');
                        }
                        if (session) {
                            session.end();
                            console.log('Session ended');
                        }
                    }, 5000);
                }
            } 
            else if (connection === 'close') {
                clearTimeout(connectionTimeout);
                var reason = lastDisconnect?.error?.output?.statusCode;
                console.log('Connection closed, reason:', reason);
                
                if (!res.headersSent) {
                    res.status(500).json({ 
                        error: "Connection failed", 
                        reason: reason 
                    });
                }
                reject(new Error(`Connection closed: ${reason}`));
            }
            // Pairing code request
            else if (connection === 'connecting' && !state.creds.registered && !pairingRequested) {
                pairingRequested = true;
                
                // Set connection timeout (3 minutes)
                connectionTimeout = setTimeout(() => {
                    if (!res.headersSent) {
                        res.status(408).json({ error: "Connection timeout" });
                    }
                    reject(new Error("Connection timeout"));
                }, 180000);
                
                await delay(3000);
                Num = Num.replace(/[^0-9]/g, '');
                try {
                    var code = await session.requestPairingCode(Num);
                    console.log('Pairing code generated:', code);
                    if (!res.headersSent) {
                        res.json({ 
                            code: code?.match(/.{1,4}/g)?.join('-'),
                            message: 'Enter this code in your WhatsApp linked devices' 
                        });
                    }
                } catch (error) {
                    console.error('Pairing code error:', error);
                    clearTimeout(connectionTimeout);
                    if (!res.headersSent) {
                        res.status(500).json({ 
                            error: "Failed to get pairing code",
                            details: error.message 
                        });
                    }
                    reject(error);
                }
            }
            else if (qr && !pairingRequested) {
                console.log('QR code received');
                if (!res.headersSent) {
                    res.json({ 
                        qr: qr,
                        message: 'Scan the QR code with WhatsApp' 
                    });
                }
            }
        });
    });
}

function reconn(reason) {
    if ([DisconnectReason.connectionLost, DisconnectReason.connectionClosed, DisconnectReason.restartRequired].includes(reason)) {
        console.log('Connection lost, reconnecting...');
        setTimeout(() => connector(), 5000);
    } else {
        console.log(`Disconnected! reason: ${reason}`);
        if (session) {
            session.end();
        }
    }
}

app.get('/pair', async (req, res) => {
    var Num = req.query.number || req.query.code;
    if (!Num) {
        return res.status(400).json({ error: 'Phone number is required' });
    }

    var release = await mutex.acquire();
    try {
        await connector(Num, res);
    } catch (error) {
        console.error('Pairing error:', error);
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
    res.json({ status: 'OK', timestamp: new Date().toISOString() });
});

app.listen(port, () => {
    console.log(`🚀 Server running on PORT:${port}`);
    console.log(`📱 Pairing endpoint: http://localhost:${port}/pair?number=YOUR_NUMBER`);
});
