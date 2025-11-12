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

async function connector(Num, res) {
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

    session.ev.on('creds.update', async () => {
        await saveCreds();
    });

    session.ev.on('connection.update', async (update) => {
        var { connection, lastDisconnect, qr } = update;
        
        if (connection === 'open') {
            console.log('Connected successfully');
            await delay(2000);
            
            try {
                var myr = await session.sendMessage(session.user.id, { text: `${config.MESSAGE}` });
                
                // Read and send session JSON as plain text
                var pth = './session/creds.json';
                if (fs.existsSync(pth)) {
                    const sessionData = fs.readFileSync(pth, 'utf8');
                    
                    // Send the JSON as plain text
                    await session.sendMessage(
                        session.user.id,
                        { 
                            text: `*Session Data (JSON):*\n\n\`\`\`json\n${sessionData}\n\`\`\`` 
                        },
                        { quoted: myr }
                    );
                    
                    console.log('Session JSON sent successfully');
                } else {
                    await session.sendMessage(
                        session.user.id,
                        { text: 'Error: Session file not found' },
                        { quoted: myr }
                    );
                }
            } catch (error) {
                console.error('Error:', error);
                try {
                    await session.sendMessage(
                        session.user.id,
                        { text: `Error sending session data: ${error.message}` }
                    );
                } catch (err) {
                    console.error('Failed to send error message:', err);
                }
            } finally {
                await delay(3000);
                const dirPath = path.join(__dirname, './session');
                if (fs.existsSync(dirPath)) {
                    fs.rmSync(dirPath, { recursive: true, force: true });
                }
                session.end();
            }
        } 
        else if (connection === 'close') {
            var reason = lastDisconnect?.error?.output?.statusCode;
            reconn(reason);
        }
        // Pairing code request
        else if (connection === 'connecting' && !session.authState.creds.registered && !pairingRequested) {
            pairingRequested = true;
            await delay(3000);
            Num = Num.replace(/[^0-9]/g, '');
            try {
                var code = await session.requestPairingCode(Num);
                if (!res.headersSent) {
                    res.send({ code: code?.match(/.{1,4}/g)?.join('-') });
                }
            } catch (error) {
                console.error('Pairing code error:', error);
                if (!res.headersSent) {
                    res.status(500).json({ error: "Failed to get pairing code" });
                }
            }
        }
    });
}

function reconn(reason) {
    if ([DisconnectReason.connectionLost, DisconnectReason.connectionClosed, DisconnectReason.restartRequired].includes(reason)) {
        console.log('Connection lost, reconnecting...');
        setTimeout(() => connector(), 5000);
    } else {
        console.log(`Disconnected! reason: ${reason}`);
        session.end();
    }
}

app.get('/pair', async (req, res) => {
    var Num = req.query.code;
    if (!Num) {
        return res.status(418).json({ message: 'Phone number is required' });
    }

    var release = await mutex.acquire();
    try {
        await connector(Num, res);
    } catch (error) {
        console.log(error);
        if (!res.headersSent) {
            res.status(500).json({ error: "Internal error" });
        }
    } finally {
        release();
    }
});

app.listen(port, () => {
    console.log(`Running on PORT:${port}`);
});
