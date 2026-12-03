const { Pool } = require('pg');
const C = require('./config');

const pool = new Pool({ connectionString: C.databaseUrl, ssl: C.dbSsl ? { rejectUnauthorized: false } : undefined, max: C.vercel ? 3 : 10, idleTimeoutMillis: C.vercel ? 10000 : 30000 });

const q = (text, params) => pool.query(text, params);
const one = async (text, params) => (await pool.query(text, params)).rows[0] || null;
const all = async (text, params) => (await pool.query(text, params)).rows;

// Run fn(client) inside a transaction.
async function tx(fn) {
  const c = await pool.connect();
  try { await c.query('BEGIN'); const r = await fn(c); await c.query('COMMIT'); return r; }
  catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; }
  finally { c.release(); }
}

module.exports = { pool, q, one, all, tx };
