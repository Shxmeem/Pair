// mega.js
// Replaces Mega storage with PostgreSQL storage using only suffix-based identifiers.

const { Pool } = require('pg');
const fs = require('fs');
const path = require('path');
const config = require('./config.js');
const crypto = require('crypto');

if (!config.DATABASE_URL) {
    console.error('DATABASE_URL is not set in config');
}

const pool = new Pool({
    connectionString: config.DATABASE_URL,
});

/**
 * Ensure the sessions table exists.
 * Structure: suffix TEXT PRIMARY KEY, data JSONB, created_at TIMESTAMP
 */
async function ensureTable() {
    const createTableSQL = `
    CREATE TABLE IF NOT EXISTS sessions (
        suffix TEXT PRIMARY KEY,
        data JSONB NOT NULL,
        created_at TIMESTAMP WITHOUT TIME ZONE DEFAULT NOW()
    );
    `;
    await pool.query(createTableSQL);
}

ensureTable()
    .then(() => {
        console.log('Sessions table is ready.');
    })
    .catch(err => {
        console.error('Error creating sessions table:', err);
    });

/**
 * Uploads session JSON to PostgreSQL.
 * Returns: PREFIX~32-char-hex-suffix
 *
 * @param {string} pth - path to session JSON file
 * @returns {Promise<string>} - full session ID string
 */
async function upload(pth) {
    let Json;
    try {
        Json = require(pth);
    } catch (err) {
        throw new Error(`Failed to read session file: ${err.message}`);
    }

    const suffix = crypto.randomBytes(16).toString('hex'); // 32 chars

    try {
        await pool.query(
            'INSERT INTO sessions (suffix, data) VALUES ($1, $2)',
            [suffix, Json]
        );
        return `${config.PREFIX}~${suffix}`; // <-- Now returns PREFIX~SUFFIX
    } catch (err) {
        throw new Error(`Failed to insert session into Postgres: ${err.message}`);
    }
}

module.exports = { upload };
