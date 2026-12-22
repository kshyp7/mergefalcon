import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DATA_DIR = process.env['MERGEFALCON_DATA_DIR']?.trim()
  ? path.resolve(process.env['MERGEFALCON_DATA_DIR'].trim())
  : path.resolve(__dirname, '..', 'data');
const DB_PATH = path.resolve(DATA_DIR, 'mergefalcon.db');

export type AiProviderType =
  | 'gemini'
  | 'openai'
  | 'anthropic'
  | 'openai_compatible';

export interface PublicAiProviderConfig {
  id: string;
  provider: AiProviderType;
  label: string;
  model: string;
  baseUrl: string;
  hasApiKey: boolean;
  apiKeyMask: string;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface InternalAiProviderConfig {
  id: string;
  provider: AiProviderType;
  label: string;
  model: string;
  baseUrl: string;
  apiKey: string;
  isActive: boolean;
}


const globalRef = globalThis as typeof globalThis & {
  __mergefalconSqliteDb?: DatabaseSync;
  __mergefalconEphemeralEncKey?: Buffer;
};

const KDF_SALT = 'mergefalcon-config-encryption-v2';
const keyCache = new Map<string, Buffer>();

/**
 * Derives the AES-256 key from CONFIG_ENCRYPTION_KEY with scrypt (v2 payloads).
 * `legacy` returns the old plain SHA-256 derivation so payloads written by
 * earlier versions still decrypt; they are re-encrypted on the next save.
 */
function getEncryptionKey(legacy = false): { key: Buffer; persistent: boolean } {
  const configured = process.env['CONFIG_ENCRYPTION_KEY']?.trim();
  if (configured && configured.length >= 16) {
    const cacheKey = `${legacy ? 'l' : 's'}:${configured}`;
    let key = keyCache.get(cacheKey);
    if (!key) {
      key = legacy
        ? crypto.createHash('sha256').update(configured, 'utf8').digest()
        : crypto.scryptSync(configured, KDF_SALT, 32, { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
      keyCache.set(cacheKey, key);
    }
    return { key, persistent: true };
  }
  if (!globalRef.__mergefalconEphemeralEncKey) {
    globalRef.__mergefalconEphemeralEncKey = crypto.randomBytes(32);
  }
  return {
    key: globalRef.__mergefalconEphemeralEncKey,
    persistent: false,
  };
}

export function isEncryptionKeyConfigured(): boolean {
  const configured = process.env['CONFIG_ENCRYPTION_KEY']?.trim();
  return Boolean(configured && configured.length >= 16);
}

function encryptSecret(plain: string): string {
  if (!plain) return '';
  const { key } = getEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
  const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v2:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

function decryptSecret(payload: string): string {
  if (!payload) return '';
  const rawParts = payload.split(':');
  const isV2 = rawParts.length === 4 && rawParts[0] === 'v2';
  const parts = isV2 ? rawParts.slice(1) : rawParts;
  if (parts.length !== 3) return '';
  try {
    const [ivHex, tagHex, dataHex] = parts;
    const tag = Buffer.from(tagHex, 'hex');
    if (tag.length !== 16) throw new Error('Invalid auth tag length');
    const { key } = getEncryptionKey(!isV2);
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      key,
      Buffer.from(ivHex, 'hex'),
      { authTagLength: 16 }
    );
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(dataHex, 'hex')),
      decipher.final(),
    ]);
    return decrypted.toString('utf8');
  } catch {
    throw new Error(
      'Saved API key could not be decrypted. If the server restarted without CONFIG_ENCRYPTION_KEY, re-enter the API key in Settings.'
    );
  }
}

function maskKey(plain: string): string {
  if (!plain) return '';
  const tail = plain.slice(-4);
  return `••••${tail}`;
}

export function getAppDb(): DatabaseSync {
  if (globalRef.__mergefalconSqliteDb) {
    return globalRef.__mergefalconSqliteDb;
  }
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  const db = new DatabaseSync(DB_PATH);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;


    CREATE TABLE IF NOT EXISTS ai_providers (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      label TEXT NOT NULL,
      model TEXT NOT NULL,
      base_url TEXT NOT NULL DEFAULT '',
      api_key_encrypted TEXT NOT NULL,
      api_key_mask TEXT NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS app_secrets (
      name TEXT PRIMARY KEY,
      value_encrypted TEXT NOT NULL,
      mask TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  globalRef.__mergefalconSqliteDb = db;
  return db;
}

// --- Other secrets (e.g. the GitHub token), encrypted like the AI keys ---

export function setAppSecret(name: string, value: string): void {
  getAppDb()
    .prepare(
      `INSERT INTO app_secrets (name, value_encrypted, mask, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET value_encrypted = excluded.value_encrypted, mask = excluded.mask, updated_at = excluded.updated_at`
    )
    .run(name, encryptSecret(value), maskKey(value), new Date().toISOString());
}

/** The secret, or null when it isn't saved or can no longer be decrypted (e.g. the key changed). */
export function getAppSecret(name: string): string | null {
  const row = getAppDb().prepare('SELECT value_encrypted FROM app_secrets WHERE name = ?').get(name) as { value_encrypted: string } | undefined;
  if (!row) return null;
  try {
    return decryptSecret(row.value_encrypted) || null;
  } catch {
    return null;
  }
}

export function getAppSecretMask(name: string): string | null {
  const row = getAppDb().prepare('SELECT mask FROM app_secrets WHERE name = ?').get(name) as { mask: string } | undefined;
  return row?.mask ?? null;
}

export function deleteAppSecret(name: string): void {
  getAppDb().prepare('DELETE FROM app_secrets WHERE name = ?').run(name);
}

// --- AI Provider Settings (Encrypted API keys stored strictly in DB) ---
function mapAiProviderPublic(row: Record<string, unknown>): PublicAiProviderConfig {
  const mask = String(row['api_key_mask'] ?? '');
  return {
    id: String(row['id']),
    provider: String(row['provider']) as AiProviderType,
    label: String(row['label']),
    model: String(row['model']),
    baseUrl: String(row['base_url'] ?? ''),
    hasApiKey: Boolean(row['api_key_encrypted']),
    apiKeyMask: mask,
    isActive: Boolean(row['is_active']),
    createdAt: String(row['created_at']),
    updatedAt: String(row['updated_at']),
  };
}

export function listAiProvidersPublic(): PublicAiProviderConfig[] {
  const db = getAppDb();
  const rows = db
    .prepare(
      `SELECT id, provider, label, model, base_url, api_key_encrypted, api_key_mask, is_active, created_at, updated_at
       FROM ai_providers
       ORDER BY is_active DESC, updated_at DESC`
    )
    .all() as Record<string, unknown>[];
  return rows.map(mapAiProviderPublic);
}

export function getActiveAiProviderInternal(): InternalAiProviderConfig | null {
  const db = getAppDb();
  const row = db
    .prepare('SELECT * FROM ai_providers WHERE is_active = 1 LIMIT 1')
    .get() as Record<string, unknown> | undefined;
  if (!row) return null;
  const apiKey = decryptSecret(String(row['api_key_encrypted'] ?? ''));
  return {
    id: String(row['id']),
    provider: String(row['provider']) as AiProviderType,
    label: String(row['label']),
    model: String(row['model']),
    baseUrl: String(row['base_url'] ?? ''),
    apiKey,
    isActive: true,
  };
}

export function getAiProviderInternalById(id: string): InternalAiProviderConfig | null {
  const db = getAppDb();
  const row = db
    .prepare('SELECT * FROM ai_providers WHERE id = ?')
    .get(id) as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    id: String(row['id']),
    provider: String(row['provider']) as AiProviderType,
    label: String(row['label']),
    model: String(row['model']),
    baseUrl: String(row['base_url'] ?? ''),
    apiKey: decryptSecret(String(row['api_key_encrypted'] ?? '')),
    isActive: Boolean(row['is_active']),
  };
}

export function upsertAiProvider(input: {
  id?: string;
  provider: AiProviderType;
  label: string;
  model: string;
  baseUrl: string;
  apiKey?: string;
  isActive: boolean;
}): PublicAiProviderConfig {
  const db = getAppDb();
  const now = new Date().toISOString();

  if (input.id) {
    const current = db.prepare('SELECT provider, base_url FROM ai_providers WHERE id = ?').get(input.id) as
      | Record<string, unknown>
      | undefined;
    const hasKey = Boolean(input.apiKey && input.apiKey.trim());
    if (
      current &&
      !hasKey &&
      (String(current['provider']) !== input.provider || String(current['base_url'] ?? '') !== input.baseUrl)
    ) {
      // Checked before any write, so a refused edit leaves the active provider untouched.
      throw Object.assign(new Error('Re-enter the API key when changing the provider or base URL.'), {
        status: 400,
      });
    }
  }

  if (input.isActive) {
    db.prepare('UPDATE ai_providers SET is_active = 0').run();
  }

  if (input.id) {
    const existing = db
      .prepare('SELECT * FROM ai_providers WHERE id = ?')
      .get(input.id) as Record<string, unknown> | undefined;
    if (existing) {
      const hasNewKey = Boolean(input.apiKey && input.apiKey.trim());
      const endpointChanged =
        String(existing['provider']) !== input.provider ||
        String(existing['base_url'] ?? '') !== input.baseUrl;
      if (endpointChanged && !hasNewKey) {
        // Never send a stored key to a new destination without the user re-entering it.
        throw Object.assign(
          new Error('Re-enter the API key when changing the provider or base URL.'),
          { status: 400 }
        );
      }
      const encryptedKey = hasNewKey
        ? encryptSecret(input.apiKey!.trim())
        : String(existing['api_key_encrypted'] ?? '');
      const keyMask = hasNewKey
        ? maskKey(input.apiKey!.trim())
        : String(existing['api_key_mask'] ?? '');

      db.prepare(
        `UPDATE ai_providers
         SET provider = ?, label = ?, model = ?, base_url = ?, api_key_encrypted = ?, api_key_mask = ?, is_active = ?, updated_at = ?
         WHERE id = ?`
      ).run(
        input.provider,
        input.label,
        input.model,
        input.baseUrl,
        encryptedKey,
        keyMask,
        input.isActive ? 1 : 0,
        now,
        input.id
      );

      const updated = db
        .prepare('SELECT * FROM ai_providers WHERE id = ?')
        .get(input.id) as Record<string, unknown>;
      return mapAiProviderPublic(updated);
    }
  }

  if (!input.apiKey || !input.apiKey.trim()) {
    const err = new Error('API key is required when adding a new AI provider.') as Error & {
      status?: number;
    };
    err.status = 400;
    throw err;
  }

  const trimmedKey = input.apiKey.trim();
  const id = `ai_${crypto.randomBytes(8).toString('hex')}`;
  const countRow = db
    .prepare('SELECT COUNT(*) AS cnt FROM ai_providers')
    .get() as { cnt: number };
  const makeActive = input.isActive || Number(countRow?.cnt ?? 0) === 0;
  if (makeActive) {
    db.prepare('UPDATE ai_providers SET is_active = 0').run();
  }

  db.prepare(
    `INSERT INTO ai_providers (
      id, provider, label, model, base_url, api_key_encrypted, api_key_mask, is_active, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    input.provider,
    input.label,
    input.model,
    input.baseUrl,
    encryptSecret(trimmedKey),
    maskKey(trimmedKey),
    makeActive ? 1 : 0,
    now,
    now
  );

  const created = db
    .prepare('SELECT * FROM ai_providers WHERE id = ?')
    .get(id) as Record<string, unknown>;
  return mapAiProviderPublic(created);
}

export function activateAiProvider(id: string): PublicAiProviderConfig | null {
  const db = getAppDb();
  const existing = db
    .prepare('SELECT id FROM ai_providers WHERE id = ?')
    .get(id) as { id: string } | undefined;
  if (!existing) return null;
  db.prepare('UPDATE ai_providers SET is_active = 0').run();
  db.prepare('UPDATE ai_providers SET is_active = 1, updated_at = ? WHERE id = ?').run(
    new Date().toISOString(),
    id
  );
  const updated = db
    .prepare('SELECT * FROM ai_providers WHERE id = ?')
    .get(id) as Record<string, unknown>;
  return mapAiProviderPublic(updated);
}

export function deleteAiProvider(id: string): boolean {
  const db = getAppDb();
  const existing = db
    .prepare('SELECT is_active FROM ai_providers WHERE id = ?')
    .get(id) as { is_active: number } | undefined;
  if (!existing) return false;
  db.prepare('DELETE FROM ai_providers WHERE id = ?').run(id);
  if (existing.is_active) {
    const fallback = db
      .prepare('SELECT id FROM ai_providers ORDER BY updated_at DESC LIMIT 1')
      .get() as { id: string } | undefined;
    if (fallback) {
      db.prepare('UPDATE ai_providers SET is_active = 1 WHERE id = ?').run(fallback.id);
    }
  }
  return true;
}
