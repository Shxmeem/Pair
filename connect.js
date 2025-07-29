// connect.js
// Retrieves Baileys session from PostgreSQL using a session ID like PREFIX~<32charHex>

const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const config = require('./config.js');

const prefix = config.PREFIX;
const output = './session/';

if (!config.DATABASE_URL) {
    throw new Error('DATABASE_URL is not set in config.js');
}

const pool = new Pool({ connectionString: config.DATABASE_URL });

/**
 * saveCreds
 * Loads a session from the PostgreSQL DB and saves it to ./session/creds.json
 * 
 * @param {string} sessionId - Expected format: PREFIX~<32charHex>, e.g., TRAXIE-DEV~abcd1234abcd1234abcd1234abcd1234
 */
async function saveCreds(sessionId) {
    if (!sessionId.startsWith(prefix + '~')) {
        throw new Error(`Session ID must start with "${prefix}~"`);
    }

    const suffix = sessionId.split('~')[1];

    if (!/^[a-fA-F0-9]{32}$/.test(suffix)) {
        throw new Error(`Invalid suffix. Must be exactly 32 hexadecimal characters: "${suffix}"`);
    }

    const res = await pool.query(
        'SELECT data FROM sessions WHERE suffix = $1',
        [suffix]
    );

    if (res.rowCount === 0) {
        throw new Error(`No session found in DB for suffix ${suffix}`);
    }

    const sessionData = res.rows[0].data;

    if (!fs.existsSync(output)) {
        fs.mkdirSync(output, { recursive: true });
    }

    const filepath = path.join(output, 'creds.json');
    fs.writeFileSync(filepath, JSON.stringify(sessionData, null, 2), 'utf-8');
}

module.exports = { saveCreds };
