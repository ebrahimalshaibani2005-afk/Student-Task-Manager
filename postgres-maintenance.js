import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { verifyDatabase } from './database.js';
import { connectPostgres, verifyPostgres } from './data-store.js';

// The checked-in migration contains only static SQL, no procedural bodies.
const schema = await readFile(new URL('./postgres-schema.sql', import.meta.url), 'utf8');
export async function initializePostgres(store) {
  await store.transaction(async tx => {
    const tables = await tx.all("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'");
    if (tables.length) throw new Error('Initialization requires an empty dedicated database');
    for (const statement of schema.split(';').map(s => s.trim()).filter(Boolean)) await tx.all(statement);
    await verifyPostgres(tx);
  });
}

// Import from a verified, off-service SQLite backup; never change the backup.
// Explicitly refuse any nonempty destination. Password hashes and record IDs
// are preserved. Old session tokens are deliberately NOT transferred.
export async function importSQLite(store, sourcePath) {
  const source = new DatabaseSync(resolve(sourcePath), { readOnly: true });
  try {
    const version = verifyDatabase(source);
    const users = source.prepare('SELECT id,email,password_hash FROM users').all();
    const subjects = source.prepare('SELECT id,user_id,name FROM subjects').all();
    const tasks = version === 1 ? source.prepare('SELECT * FROM tasks').all() : source.prepare(`SELECT t.*, CASE WHEN t.subject = 'General' THEN NULL ELSE s.id END AS subject_id FROM tasks t LEFT JOIN subjects s ON s.user_id=t.user_id AND s.name=t.subject`).all();
    const groups = [['users',users],['subjects',subjects],['tasks',tasks]];
    await store.transaction(async tx => {
      await tx.all('LOCK TABLE users, subjects, tasks, sessions IN ACCESS EXCLUSIVE MODE');
      await verifyPostgres(tx);
      for (const table of ['users','subjects','tasks','sessions']) {
        if (Number((await tx.get('SELECT COUNT(*) AS n FROM ' + table)).n) !== 0) throw new Error('Import target must be empty');
      }
      for (const row of users) await tx.all('INSERT INTO users (id,email,password_hash) VALUES (?,?,?)', row.id,row.email,row.password_hash);
      for (const row of subjects) await tx.all('INSERT INTO subjects (id,user_id,name) VALUES (?,?,?)', row.id,row.user_id,row.name);
      for (const row of tasks) await tx.all('INSERT INTO tasks (id,user_id,name,date,subject,subject_id,repeat,done,next_created) VALUES (?,?,?,?,?,?,?,?,?)', row.id,row.user_id,row.name,row.date,row.subject,row.subject_id,row.repeat,row.done,row.next_created);
      for (const [table,rows] of groups) {
        const actual = Number((await tx.get('SELECT COUNT(*) AS n FROM ' + table)).n);
        if (actual !== rows.length) throw new Error('Import record count mismatch');
        // Identity sequence must follow explicit IDs. RESTART is transactional.
        const max = Number((await tx.get('SELECT COALESCE(MAX(id),0) AS max_id FROM ' + table)).max_id);
        if (!Number.isSafeInteger(max) || max >= 2147483647) throw new Error('Unsupported identity value');
        await tx.all('ALTER TABLE ' + table + ' ALTER COLUMN id RESTART WITH ' + (max + 1));
      }
    });
    return Object.fromEntries(groups.map(([table,rows]) => [table,rows.length]));
  } finally { source.close(); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, backup] = process.argv.slice(2);
  if (!['init','import'].includes(command) || (command === 'import' && !backup)) {
    console.error('Usage: pg:init or pg:import -- /path/to/verified-backup.db');
    process.exitCode = 1;
  } else {
    let store;
    try {
      const url = process.env.DATABASE_URL_UNPOOLED;
      if (!url || new URL(url).hostname.includes('-pooler')) throw new Error('A direct DATABASE_URL_UNPOOLED is required');
      store = await connectPostgres(url);
      if (command === 'init') { await initializePostgres(store); console.log('PostgreSQL schema v1 initialized'); }
      else console.log('Imported record counts:', await importSQLite(store, backup));
    } catch (error) {
      console.error('PostgreSQL maintenance failed:', error.code || error.name);
      process.exitCode = 1;
    } finally { if (store) await store.close(); }
  }
}
