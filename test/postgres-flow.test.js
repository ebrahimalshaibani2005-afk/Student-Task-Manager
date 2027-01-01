import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { PGlite } from '@electric-sql/pglite';
import { createApp } from '../app.js';
import { openStore, postgresStore, verifyPostgres } from '../data-store.js';
import { client, waitFor } from '../test-support/fixture.js';
const schema = await readFile(new URL('../postgres-schema.sql', import.meta.url), 'utf8');
const json = (body, method = 'POST') => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

// Real PostgreSQL WASM, not a SQL mock. Dedicated temporary storage only.
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'tasker-pg-'));
  let engine, store, server, base;
  async function stop() {
    if (server) { await new Promise(resolve => server.close(resolve)); server = null; }
    if (engine) { await engine.close(); engine = null; }
  }
  t.after(async () => { await stop(); await rm(dir, { recursive: true, force: true }); });
  async function start(first = false) {
    engine = new PGlite(dir);
    await engine.waitReady;
    if (first) await engine.exec(schema);
    store = postgresStore(engine, work => engine.transaction(work), () => engine.close());
    await verifyPostgres(store);
    server = createApp(store).listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = 'http://127.0.0.1:' + server.address().port;
  }
  await start(true);
  return { get base() { return base; }, get store() { return store; }, restart: async () => { await stop(); await start(); } };
}

test('PostgreSQL: signup, logout, login, account and tasks persist over engine and app restart', async t => {
  const f = await fixture(t);
  let c = await client(t, f.base);
  await c.signup('postgres-persist@example.test');
  assert.equal((await c.request('/api/subjects', json({ name: 'Database Systems' }))).status, 201);
  const create = await c.request('/api/tasks', json({ name: 'Persistent task', date: '2027-01-05', subject: 'Database Systems', repeat: 'none' }));
  assert.equal(create.status, 201);
  const task = await create.json();
  assert.equal(typeof task.id, 'number');
  assert.equal(typeof task.subjectId, 'number');
  await c.logout();
  assert.equal((await c.request('/api/me')).status, 401);
  await f.restart();
  c = await client(t, f.base);
  await c.login('postgres-persist@example.test');
  await waitFor(() => c.$('taskList').textContent.includes('Persistent task'));
  assert.deepEqual(await (await c.request('/api/tasks')).json(), [task]);
  await c.logout();
  await c.signup('postgres-other@example.test');
  assert.deepEqual(await (await c.request('/api/tasks')).json(), []);
  assert.equal((await c.request('/api/tasks/' + task.id, { method: 'DELETE' })).status, 404);
  assert.equal((await c.request('/api/tasks/not-an-id', { method: 'DELETE' })).status, 404);
});

test('PostgreSQL: duplicate subjects, ownership, historical labels and at-most-once recurrence', async t => {
  const f = await fixture(t);
  const c = await client(t, f.base);
  await c.signup('postgres-owner@example.test');
  const responses = await Promise.all([c.request('/api/subjects', json({ name: 'Algorithms' })), c.request('/api/subjects', json({ name: 'Algorithms' }))]);
  assert.deepEqual(responses.map(r => r.status).sort(), [201, 409]);
  const subject = await responses.find(r => r.status === 201).json();
  const task = await (await c.request('/api/tasks', json({ name: 'Practice', date: '2027-01-05', subject: subject.name, repeat: 'daily' }))).json();
  await c.logout();
  await c.signup('postgres-stranger@example.test');
  const other = await (await c.request('/api/me')).json();
  await assert.rejects(() => f.store.all('INSERT INTO tasks (user_id,name,date,subject,subject_id) VALUES (?,?,?,?,?)', other.user.id, 'Impossible', '2027-01-05', subject.name, subject.id), { code: '23503' });
  await c.logout();
  await c.login('postgres-owner@example.test');
  assert.equal((await c.request('/api/subjects/' + subject.id, { method: 'DELETE' })).status, 204);
  const [a,b] = await Promise.all([c.request('/api/tasks/' + task.id, json({ done: true }, 'PATCH')), c.request('/api/tasks/' + task.id, json({ done: true }, 'PATCH'))]);
  assert.equal(a.status, 200); assert.equal(b.status, 200);
  const list = await (await c.request('/api/tasks')).json();
  assert.equal(list.length, 2);
  assert.equal(list[1].date, '2027-01-06');
  assert.equal(list[1].subject, 'Algorithms');
  assert.equal(list[1].subjectId, null);
  assert.equal((await c.request('/api/tasks', json({ name: 'New', date: '2027-01-05', subject: 'Algorithms', repeat: 'none' }))).status, 400);
});

test('production fails closed instead of creating an ephemeral database', async () => {
  await assert.rejects(openStore({ NODE_ENV: 'production' }), /Persistent database required/);
});

test('verified SQLite export imports into an empty PostgreSQL target; IDs, hashes and labels preserved; sessions not revived', async t => {
  const { openDatabase, databasePath } = await import('../database.js');
  const { initializePostgres, importSQLite } = await import('../postgres-maintenance.js');
  const data = await mkdtemp(join(tmpdir(), 'tasker-import-'));
  t.after(() => rm(data, { recursive: true, force: true }));
  const sqlite = openDatabase(data);
  sqlite.exec("INSERT INTO users (id,email,password_hash) VALUES (10,'legacy@example.test','synthetic-hash'); INSERT INTO subjects (id,user_id,name) VALUES (15,10,'Legacy'); INSERT INTO tasks (id,user_id,name,date,subject,subject_id) VALUES (20,10,'Original','2027-01-05','Legacy',15); INSERT INTO sessions (id_hash,user_id,expires_at) VALUES ('old-test-token',10,9999999999999);");
  sqlite.close();
  const raw = new PGlite(); await raw.waitReady;
  t.after(() => raw.close());
  const store = postgresStore(raw, work => raw.transaction(work), () => raw.close());
  await initializePostgres(store);
  await assert.rejects(() => initializePostgres(store), /empty dedicated database/);
  assert.deepEqual(await importSQLite(store, databasePath(data)), { users: 1, subjects: 1, tasks: 1 });
  assert.equal((await store.get('SELECT password_hash FROM users WHERE id = ?', 10)).password_hash, 'synthetic-hash');
  assert.equal((await store.get('SELECT subject_id FROM tasks WHERE id = ?', 20)).subject_id, 15);
  assert.equal(Number((await store.get('SELECT COUNT(*) AS n FROM sessions')).n), 0);
  await assert.rejects(() => importSQLite(store, databasePath(data)), /target must be empty/);
  const fresh = await store.get('INSERT INTO users (email,password_hash) VALUES (?,?) RETURNING id', 'fresh@example.test', 'synthetic-hash');
  assert.equal(fresh.id, 11);
});
