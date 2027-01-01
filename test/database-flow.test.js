import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import bcrypt from "bcryptjs";
import { SCHEMA_VERSION, databasePath, openDatabase, verifyDatabase } from "../database.js";
import { backupFile, checkFile, restoreBackup } from "../database-maintenance.js";
import { fixture, client, waitFor, password } from "../test-support/fixture.js";

function temporaryDirectory(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tasker-database-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function readAll(db, sql) {
  return db.prepare(sql).all().map(row => ({ ...row }));
}

// The exact unversioned schema used by Tasker before Day 2.
function seedLegacy(dataDir) {
  const db = new DatabaseSync(databasePath(dataDir));
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
    CREATE TABLE users (
      id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL
    );
    CREATE TABLE sessions (
      id_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE subjects (
      id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL, UNIQUE(user_id, name)
    );
    CREATE TABLE tasks (
      id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL, date TEXT NOT NULL, subject TEXT NOT NULL DEFAULT 'General',
      repeat TEXT NOT NULL DEFAULT 'none', done INTEGER NOT NULL DEFAULT 0,
      next_created INTEGER NOT NULL DEFAULT 0, CHECK(repeat IN ('none', 'daily', 'weekly'))
    );
  `);
  const hash = bcrypt.hashSync(password, 4);
  db.prepare("INSERT INTO users VALUES (7, ?, ?), (9, ?, ?)").run("legacy@example.test", hash, "other@example.test", hash);
  db.prepare("INSERT INTO sessions VALUES ('legacy-session', 7, ?)").run(Date.now() + 86400000);
  db.exec(`
    INSERT INTO subjects VALUES (20, 7, 'Databases'), (21, 9, 'Databases'), (22, 9, 'Other only');
    INSERT INTO tasks VALUES
      (30, 7, 'Legacy assignment', '2027-01-03', 'Databases', 'daily', 1, 1),
      (31, 7, 'Historical assignment', '2027-01-04', 'Deleted subject', 'none', 0, 0),
      (32, 7, 'General assignment', '2027-01-05', 'General', 'none', 0, 0),
      (33, 7, 'Other label', '2027-01-06', 'Other only', 'none', 0, 0),
      (34, 9, 'Other private assignment', '2027-01-07', 'Databases', 'weekly', 0, 0);
  `);
  return db;
}

test("fresh schema enforces owner-scoped subject foreign keys and preserves labels on delete", t => {
  const db = openDatabase(temporaryDirectory(t));
  try {
    assert.equal(verifyDatabase(db), SCHEMA_VERSION);
    db.exec(`
      INSERT INTO users VALUES (1, 'one@example.test', 'hash'), (2, 'two@example.test', 'hash');
      INSERT INTO subjects VALUES (10, 1, 'Math'), (20, 2, 'Math');
      INSERT INTO tasks (id, user_id, name, date, subject, subject_id)
      VALUES (100, 1, 'Own task', '2027-01-01', 'Math', 10);
    `);
    assert.throws(() => db.exec("INSERT INTO tasks (user_id,name,date,subject,subject_id) VALUES (1,'Cross-owner','2027-01-01','Math',20)"), /FOREIGN KEY/);
    assert.throws(() => db.exec("UPDATE tasks SET subject_id=20 WHERE id=100"), /FOREIGN KEY/);
    assert.throws(() => db.exec("UPDATE tasks SET subject_id=999 WHERE id=100"), /FOREIGN KEY/);
    db.exec("DELETE FROM subjects WHERE id=10");
    assert.deepEqual(readAll(db, "SELECT id, subject, subject_id FROM tasks"), [
      { id: 100, subject: "Math", subject_id: null }
    ]);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM subjects WHERE user_id=2").get().n, 1);
    db.exec("INSERT INTO tasks (id,user_id,name,date,subject,subject_id) VALUES (101,2,'Private','2027-01-01','Math',20)");
    db.exec("DELETE FROM users WHERE id=2");
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE user_id=2").get().n, 0);
    assert.equal(verifyDatabase(db), SCHEMA_VERSION);
  } finally { db.close(); }
});

test("legacy migration preserves all IDs, users, sessions, labels and task flags; restart is idempotent", t => {
  const data = temporaryDirectory(t);
  const old = seedLegacy(data);
  const previous = {
    users: readAll(old, "SELECT * FROM users ORDER BY id"),
    sessions: readAll(old, "SELECT * FROM sessions ORDER BY id_hash"),
    subjects: readAll(old, "SELECT * FROM subjects ORDER BY id"),
    tasks: readAll(old, "SELECT * FROM tasks ORDER BY id")
  };
  old.close();
  const db = openDatabase(data);
  try {
    assert.equal(verifyDatabase(db), SCHEMA_VERSION);
    assert.deepEqual(readAll(db, "SELECT * FROM users ORDER BY id"), previous.users);
    assert.deepEqual(readAll(db, "SELECT * FROM sessions ORDER BY id_hash"), previous.sessions);
    assert.deepEqual(readAll(db, "SELECT * FROM subjects ORDER BY id"), previous.subjects);
    const migrated = readAll(db, "SELECT * FROM tasks ORDER BY id");
    assert.deepEqual(migrated.map(({ subject_id, ...row }) => row), previous.tasks);
    assert.deepEqual(migrated.map(x => x.subject_id), [20, null, null, null, 21]);
  } finally { db.close(); }
  const snapshots = fs.readdirSync(path.join(data, "backups"));
  assert.equal(snapshots.length, 1);
  const snapshotFile = path.join(data, "backups", snapshots[0]);
  assert.equal(checkFile(snapshotFile), 0);
  const snapshot = new DatabaseSync(snapshotFile, { readOnly: true });
  try { assert.deepEqual(readAll(snapshot, "SELECT * FROM tasks ORDER BY id"), previous.tasks); }
  finally { snapshot.close(); }
  const restarted = openDatabase(data);
  try {
    assert.equal(verifyDatabase(restarted), SCHEMA_VERSION);
    assert.equal(restarted.prepare("SELECT COUNT(*) AS n FROM tasks").get().n, 5);
  } finally { restarted.close(); }
  assert.deepEqual(fs.readdirSync(path.join(data, "backups")), snapshots);
});

test("migration failure rolls back schema changes and retains the pre-migration snapshot", t => {
  const data = temporaryDirectory(t);
  const old = seedLegacy(data);
  old.exec("CREATE INDEX subjects_owner_id_idx ON subjects(name)");
  const original = readAll(old, "SELECT * FROM tasks ORDER BY id");
  old.close();
  assert.throws(() => openDatabase(data), /already exists/);
  const unchanged = new DatabaseSync(databasePath(data), { readOnly: true });
  try {
    assert.equal(verifyDatabase(unchanged), 0);
    assert.deepEqual(readAll(unchanged, "SELECT * FROM tasks ORDER BY id"), original);
    assert.equal(unchanged.prepare("SELECT COUNT(*) AS n FROM sqlite_schema WHERE name='tasks_v1'").get().n, 0);
  } finally { unchanged.close(); }
  const [backup] = fs.readdirSync(path.join(data, "backups"));
  assert.equal(checkFile(path.join(data, "backups", backup)), 0);
});

test("backup includes WAL data; recovery preserves records, invalidates old sessions and cannot overwrite", t => {
  const root = temporaryDirectory(t);
  const data = path.join(root, "active");
  const db = openDatabase(data);
  try {
    db.exec(`
      INSERT INTO users VALUES (1, 'backed-up@example.test', 'hash');
      INSERT INTO sessions VALUES ('old-session', 1, 9999999999999);
      INSERT INTO subjects VALUES (2, 1, 'Database');
      INSERT INTO tasks (id,user_id,name,date,subject,subject_id)
      VALUES (3,1,'Saved','2027-01-01','Database',2);
    `);
    const snapshot = path.join(root, "snapshot.db");
    backupFile(databasePath(data), snapshot);
    assert.equal(checkFile(snapshot), SCHEMA_VERSION);
    assert.throws(() => backupFile(databasePath(data), snapshot), /already exists/);
    db.exec("DELETE FROM tasks WHERE id=3");
    const restoreDir = path.join(root, "recovery");
    const recoveredFile = restoreBackup(snapshot, restoreDir);
    const recovery = new DatabaseSync(recoveredFile, { readOnly: true });
    try {
      assert.equal(verifyDatabase(recovery), SCHEMA_VERSION);
      assert.deepEqual(readAll(recovery, "SELECT name, subject_id FROM tasks"), [{ name: "Saved", subject_id: 2 }]);
      assert.equal(recovery.prepare("SELECT COUNT(*) AS n FROM users").get().n, 1);
      assert.equal(recovery.prepare("SELECT COUNT(*) AS n FROM sessions").get().n, 0);
    } finally { recovery.close(); }
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tasks").get().n, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sessions").get().n, 1);
    assert.throws(() => restoreBackup(snapshot, data), /not empty/);
    assert.throws(() => restoreBackup(snapshot, restoreDir), /not empty/);
    const originalSnapshot = new DatabaseSync(snapshot, { readOnly: true });
    try { assert.equal(originalSnapshot.prepare("SELECT COUNT(*) AS n FROM sessions").get().n, 1); }
    finally { originalSnapshot.close(); }
  } finally { db.close(); }
});

test("unknown schema versions and invalid backups are rejected without overwriting data", t => {
  const root = temporaryDirectory(t);
  const data = path.join(root, "data");
  const db = openDatabase(data);
  db.exec("PRAGMA user_version=99");
  db.close();
  assert.throws(() => openDatabase(data), /Unsupported Tasker database version/);
  assert.throws(() => checkFile(databasePath(data)), /Unsupported Tasker database version/);
  const bad = path.join(root, "invalid.db");
  fs.writeFileSync(bad, "not a database");
  assert.throws(() => restoreBackup(bad, path.join(root, "recovery")));
  assert.ok(!fs.existsSync(databasePath(path.join(root, "recovery"))));
  const altered = path.join(root, "altered");
  const incomplete = openDatabase(altered);
  incomplete.exec("DROP TRIGGER subjects_keep_task_history");
  incomplete.close();
  assert.throws(() => openDatabase(altered), /subject relationship is missing/);
  const corrupt = path.join(root, "bad-reference");
  const broken = openDatabase(corrupt);
  broken.exec("PRAGMA foreign_keys=OFF");
  broken.exec("INSERT INTO tasks (id,user_id,name,date,subject,subject_id) VALUES (10,999,'Invalid owner','2027-01-01','Invalid',999)");
  broken.close();
  assert.throws(() => openDatabase(corrupt), /foreign key check failed/);
  const readOnly = new DatabaseSync(databasePath(data), { readOnly: true });
  try { assert.equal(readOnly.prepare("PRAGMA user_version").get().user_version, 99); }
  finally { readOnly.close(); }
});

test("legacy account can log in after server migration and API writes real subject IDs", async t => {
  const { base } = await fixture(t, data => seedLegacy(data).close());
  const c = await client(t, base);
  await c.login("legacy@example.test");
  await waitFor(() => c.$("taskList").textContent.includes("Legacy assignment"));
  assert.ok(!c.$("taskList").textContent.includes("Other private assignment"));
  const request = (url, method, body) => c.request(url, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const before = await (await c.request("/api/tasks")).json();
  assert.equal(before.find(x => x.id === 30).subjectId, 20);
  assert.equal(before.find(x => x.id === 31).subjectId, null);
  const created = await request("/api/tasks", "POST", { name: "New task", date: "2027-01-09", subject: "Databases", repeat: "weekly" });
  assert.equal(created.status, 201);
  const task = await created.json();
  assert.equal(task.subjectId, 20);
  const denied = await request("/api/tasks", "POST", { name: "Not mine", date: "2027-01-09", subject: "Other only", repeat: "none" });
  assert.equal(denied.status, 400);
  const completed = await request("/api/tasks/" + task.id, "PATCH", { done: true });
  assert.equal(completed.status, 200);
  assert.equal((await completed.json()).subjectId, 20);
  const next = (await (await c.request("/api/tasks")).json()).find(x => x.name === "New task" && !x.done);
  assert.equal(next.subjectId, 20);
  assert.equal((await c.request("/api/subjects/20", { method: "DELETE" })).status, 204);
  const detached = (await (await c.request("/api/tasks")).json()).find(x => x.id === task.id);
  assert.equal(detached.subjectId, null);
  assert.equal(detached.subject, "Databases");
  const recreated = await (await request("/api/subjects", "POST", { name: "Databases" })).json();
  const replacement = await (await request("/api/tasks", "POST", { name: "New catalog task", date: "2027-01-10", subject: "Databases", repeat: "none" })).json();
  assert.equal(replacement.subjectId, recreated.id);
  assert.equal((await (await c.request("/api/tasks")).json()).find(x => x.id === task.id).subjectId, null);
});
