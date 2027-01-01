import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

export const SCHEMA_VERSION = 1;
const TABLE_COLUMNS = {
  users: ["id", "email", "password_hash"],
  sessions: ["id_hash", "user_id", "expires_at"],
  subjects: ["id", "user_id", "name"],
  tasks: ["id", "user_id", "name", "date", "subject", "repeat", "done", "next_created"]
};

const BASE_SCHEMA = `
  CREATE TABLE users (
    id INTEGER PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL
  );
  CREATE TABLE sessions (
    id_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE subjects (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    UNIQUE(user_id, name)
  );
`;

// The subject label is kept for historical tasks; the nullable ID identifies
// an active subject owned by the same user. General has no subject ID.
function taskSchema(table) {
  return `
    CREATE TABLE ${table} (
      id INTEGER PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      date TEXT NOT NULL,
      subject TEXT NOT NULL DEFAULT 'General',
      repeat TEXT NOT NULL DEFAULT 'none',
      done INTEGER NOT NULL DEFAULT 0,
      next_created INTEGER NOT NULL DEFAULT 0,
      subject_id INTEGER,
      CHECK(repeat IN ('none', 'daily', 'weekly')),
      FOREIGN KEY (user_id, subject_id) REFERENCES subjects(user_id, id)
    );
  `;
}

const INDEXES_AND_TRIGGERS = `
  CREATE INDEX tasks_user_date_idx ON tasks(user_id, date, id);
  CREATE INDEX tasks_user_subject_idx ON tasks(user_id, subject_id);
  CREATE INDEX sessions_user_idx ON sessions(user_id);
  CREATE INDEX sessions_expiry_idx ON sessions(expires_at);
  CREATE TRIGGER subjects_keep_task_history
  BEFORE DELETE ON subjects
  BEGIN
    UPDATE tasks SET subject_id = NULL
    WHERE user_id = OLD.user_id AND subject_id = OLD.id;
  END;
`;

export function databasePath(dataDir = process.env.DATA_DIR || "./data") {
  return path.join(path.resolve(dataDir), "tasker.db");
}

function schemaVersion(db) {
  return Number(db.prepare("PRAGMA user_version").get().user_version);
}

function tables(db) {
  return db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all().map(row => row.name);
}

// Refuse unfamiliar schemas rather than guessing how to migrate their data.
function assertLayout(db, version) {
  if (![0, SCHEMA_VERSION].includes(version)) throw new Error("Unsupported Tasker database version: " + version);
  const known = Object.keys(TABLE_COLUMNS).sort();
  if (tables(db).join(",") !== known.join(",")) throw new Error("Unexpected Tasker database tables");
  for (const [table, columns] of Object.entries(TABLE_COLUMNS)) {
    const expected = version === 1 && table === "tasks" ? [...columns, "subject_id"] : columns;
    const actual = db.prepare("PRAGMA table_info(" + table + ")").all().map(col => col.name);
    if (actual.sort().join(",") !== [...expected].sort().join(",")) {
      throw new Error("Unexpected columns in Tasker table " + table);
    }
  }
  if (version === SCHEMA_VERSION) {
    const references = db.prepare("PRAGMA foreign_key_list(tasks)").all();
    const ownerRef = references.find(row => row.table === "subjects" && row.from === "user_id" && row.to === "user_id");
    const idRef = references.find(row => row.table === "subjects" && row.from === "subject_id" && row.to === "id");
    const detachTrigger = db.prepare("SELECT name FROM sqlite_schema WHERE type='trigger' AND name='subjects_keep_task_history'").get();
    if (!ownerRef || !idRef || ownerRef.id !== idRef.id || !detachTrigger) {
      throw new Error("Tasker subject relationship is missing or incomplete");
    }
  }
}

export function verifyDatabase(db) {
  const version = schemaVersion(db);
  assertLayout(db, version);
  const integrity = db.prepare("PRAGMA integrity_check").all();
  if (integrity.length !== 1 || integrity[0].integrity_check !== "ok") {
    throw new Error("SQLite integrity check failed");
  }
  if (db.prepare("PRAGMA foreign_key_check").all().length) {
    throw new Error("SQLite foreign key check failed");
  }
  return version;
}

// VACUUM INTO uses SQLite's own consistent snapshot mechanism, including
// committed WAL data. A staged file is checked before it is published.
export function createBackup(db, destination, { clearSessions = false } = {}) {
  const target = path.resolve(destination);
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  if (fs.existsSync(target)) throw new Error("Backup destination already exists: " + target);
  const staging = fs.mkdtempSync(path.join(path.dirname(target), ".tasker-snapshot-"));
  const file = path.join(staging, "snapshot.db");
  try {
    db.prepare("VACUUM INTO ?").run(file);
    fs.chmodSync(file, 0o600);
    const snapshot = new DatabaseSync(file, { readOnly: !clearSessions });
    try {
      verifyDatabase(snapshot);
      // A restored point-in-time database must not resurrect revoked sessions.
      if (clearSessions) {
        snapshot.exec("DELETE FROM sessions;");
        verifyDatabase(snapshot);
      }
    } finally { snapshot.close(); }
    // Flush the validated snapshot before publishing it. A hard link
    // publishes atomically and never overwrites an existing backup.
    const handle = fs.openSync(file, "r+");
    try { fs.fsyncSync(handle); } finally { fs.closeSync(handle); }
    fs.linkSync(file, target);
    return target;
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

export function backupName(dataDir, prefix = "tasker") {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return path.join(path.resolve(dataDir), "backups", prefix + "-" + stamp + "-" + randomUUID() + ".db");
}

function transaction(db, work) {
  db.exec("BEGIN IMMEDIATE");
  try {
    work();
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function createCurrentSchema(db) {
  transaction(db, () => {
    db.exec(BASE_SCHEMA);
    db.exec("CREATE UNIQUE INDEX subjects_owner_id_idx ON subjects(user_id, id)");
    db.exec(taskSchema("tasks"));
    db.exec(INDEXES_AND_TRIGGERS);
    db.exec("PRAGMA user_version = " + SCHEMA_VERSION);
    verifyDatabase(db);
  });
}

function migrateLegacy(db, dataDir) {
  verifyDatabase(db);
  // A verified, non-overwriting snapshot is mandatory before the schema changes.
  const backup = createBackup(db, backupName(dataDir, "tasker-before-v1"));
  transaction(db, () => {
    // Re-check the version after acquiring the write lock.
    if (schemaVersion(db) !== 0) throw new Error("Database changed during migration; retry startup.");
    assertLayout(db, 0);
    db.exec("CREATE UNIQUE INDEX subjects_owner_id_idx ON subjects(user_id, id)");
    db.exec(taskSchema("tasks_v1"));
    db.exec(`
      INSERT INTO tasks_v1 (id, user_id, name, date, subject, repeat, done, next_created, subject_id)
      SELECT t.id, t.user_id, t.name, t.date, t.subject, t.repeat, t.done, t.next_created,
        CASE WHEN t.subject = 'General' THEN NULL ELSE s.id END
      FROM tasks t LEFT JOIN subjects s
        ON s.user_id = t.user_id AND s.name = t.subject;
      DROP TABLE tasks;
      ALTER TABLE tasks_v1 RENAME TO tasks;
    `);
    db.exec(INDEXES_AND_TRIGGERS);
    db.exec("PRAGMA user_version = " + SCHEMA_VERSION);
    verifyDatabase(db);
  });
  return backup;
}

export function openDatabase(dataDir = process.env.DATA_DIR || "./data") {
  const file = databasePath(dataDir);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const isNew = !fs.existsSync(file);
  const db = new DatabaseSync(file);
  try {
    if (isNew) fs.chmodSync(file, 0o600);
    db.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    const version = schemaVersion(db);
    if (version === 0 && tables(db).length === 0) {
      createCurrentSchema(db);
    } else if (version === 0) {
      assertLayout(db, 0);
      migrateLegacy(db, path.dirname(file));
    } else {
      verifyDatabase(db);
    }
    db.exec("PRAGMA journal_mode = WAL;");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
