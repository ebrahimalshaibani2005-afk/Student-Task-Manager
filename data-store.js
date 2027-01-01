import { openDatabase } from './database.js';

// All SQL is authored by the application; user values are always bound parameters.
// The sole SQL dialect difference in queries is placeholder numbering and row locks.
function postgresSQL(sql) {
  let index = 0;
  return sql.replace(/\?/g, () => '$' + ++index);
}
function operations(query, kind) {
  return {
    kind,
    all: (sql, ...args) => query(sql, args),
    get: async (sql, ...args) => (await query(sql, args))[0],
    // Serializes changes to one user's workspace in Postgres. SQLite uses its
    // write transaction lock. Called only inside a transaction.
    lockOwner: userId => query('SELECT id FROM users WHERE id = ?' + (kind === 'postgres' ? ' FOR UPDATE' : ''), [userId])
  };
}
export function sqliteStore(raw) {
  let tail = Promise.resolve();
  const enqueue = work => {
    const result = tail.then(work);
    tail = result.catch(() => {});
    return result;
  };
  const query = async (sql, args) => raw.prepare(sql).all(...args);
  return {
    ...operations((sql, args) => enqueue(() => query(sql, args)), 'sqlite'),
    transaction: work => enqueue(async () => {
      raw.exec('BEGIN IMMEDIATE');
      try {
        const result = await work(operations(query, 'sqlite'));
        raw.exec('COMMIT');
        return result;
      } catch (error) {
        raw.exec('ROLLBACK');
        throw error;
      }
    }),
    close: () => enqueue(() => raw.close())
  };
}
// Works with a pg Pool (via the transaction callback below), and with a real
// embedded PostgreSQL engine for isolated integration tests.
export function postgresStore(client, transaction, close) {
  const ops = connection => operations(async (sql, args) =>
    (await connection.query(postgresSQL(sql), args)).rows, 'postgres');
  return {
    ...ops(client),
    transaction: work => transaction(connection => work(ops(connection))),
    close
  };
}
export async function connectPostgres(url) {
  const { default: pg } = await import('pg');
  const connection = new URL(url);
  if (!['postgres:', 'postgresql:'].includes(connection.protocol)) throw new Error('Invalid DATABASE_URL protocol');
  // Enforce certificate verification for deployed connections, not merely encryption.
  connection.searchParams.set('sslmode', 'verify-full');
  const pool = new pg.Pool({ connectionString: connection.toString(), max: 5, idleTimeoutMillis: 10000, connectionTimeoutMillis: 15000 });
  pool.on('error', () => console.error('PostgreSQL idle connection error'));
  return postgresStore(pool, async work => {
    const connection = await pool.connect();
    try {
      await connection.query('BEGIN');
      const result = await work(connection);
      await connection.query('COMMIT');
      return result;
    } catch (error) {
      try { await connection.query('ROLLBACK'); } catch { /* release broken client */ }
      throw error;
    } finally { connection.release(); }
  }, () => pool.end());
}
export async function verifyPostgres(store) {
  const version = await store.get('SELECT version FROM tasker_schema_version');
  if (version?.version !== 1) throw new Error('Unsupported or missing Tasker PostgreSQL schema');
}
export async function openStore(env = process.env) {
  if (env.DATABASE_URL) {
    const db = await connectPostgres(env.DATABASE_URL);
    try { await verifyPostgres(db); return db; }
    catch (error) { await db.close(); throw error; }
  }
  // Render's ephemeral filesystem cannot safely store accounts. Disallow
  // automatic SQLite fallback in production unless an operator explicitly
  // confirms durable storage and sets DATA_DIR.
  if (env.NODE_ENV === 'production' && (env.SQLITE_PERSISTENT !== 'true' || !env.DATA_DIR)) {
    throw new Error('Persistent database required: set DATABASE_URL or explicitly configured durable SQLite storage');
  }
  return sqliteStore(openDatabase(env.DATA_DIR || './data'));
}
