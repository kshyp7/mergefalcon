import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const DATA_DIR = process.env['MERGEFALCON_DATA_DIR']?.trim()
  ? path.resolve(process.env['MERGEFALCON_DATA_DIR'].trim())
  : path.resolve(import.meta.dirname, '..', 'data');

let database: DatabaseSync | null = null;

export function getAppDb(): DatabaseSync {
  if (database) return database;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const db = new DatabaseSync(path.join(DATA_DIR, 'mergefalcon.db'));
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      path TEXT NOT NULL,
      data_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS merge_runs (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      data_json TEXT NOT NULL,
      started_at TEXT NOT NULL
    );
    -- Held the GitHub token before MergeFalcon signed in with the GitHub CLI.
    DROP TABLE IF EXISTS app_secrets;
  `);
  // The browser session earlier versions signed in with: nothing uses it, and it could act as the user.
  for (const old of ['github-browser', 'github-session.json']) fs.rmSync(path.join(DATA_DIR, old), { recursive: true, force: true });
  return (database = db);
}
