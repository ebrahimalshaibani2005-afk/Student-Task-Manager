import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { backupName, createBackup, databasePath, verifyDatabase } from "./database.js";

function withSource(file, work) {
  const resolved = path.resolve(file);
  if (!fs.statSync(resolved).isFile()) throw new Error("Source is not a database file");
  const db = new DatabaseSync(resolved, { readOnly: true });
  try {
    verifyDatabase(db);
    return work(db);
  } finally { db.close(); }
}

export function checkFile(file = databasePath()) {
  return withSource(file, db => verifyDatabase(db));
}

export function backupFile(source, destination) {
  return withSource(source, db => createBackup(db, destination));
}

export function restoreBackup(source, newDataDir) {
  const target = databasePath(newDataDir);
  // Restore to a new location only; never replace the running database or WAL.
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    if (fs.existsSync(target + suffix)) throw new Error("Restore target is not empty: " + target);
  }
  return withSource(source, db => createBackup(db, target, { clearSessions: true }));
}

function main(args) {
  const [command, ...values] = args;
  const file = databasePath();
  if (command === "backup" && values.length <= 1) {
    const target = values[0] || backupName(path.dirname(file), "tasker-manual");
    console.log("Verified backup created:", backupFile(file, target));
  } else if (command === "check" && values.length <= 1) {
    console.log("Database integrity OK; schema version:", checkFile(values[0] || file));
  } else if (command === "restore" && values.length === 2) {
    console.log("Verified database restored to:", restoreBackup(values[0], values[1]));
    console.log("Source database unchanged. Start Tasker with the new DATA_DIR; users must log in again.");
  } else {
    throw new Error("Usage: database-maintenance.js backup [snapshot.db] | check [database.db] | restore snapshot.db NEW_DATA_DIR");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try { main(process.argv.slice(2)); }
  catch (error) {
    console.error("Database maintenance failed:", error.message);
    process.exitCode = 1;
  }
}
