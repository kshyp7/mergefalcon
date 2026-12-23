import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { prepareTestEnv } from './helpers.ts';

prepareTestEnv();
const store = await import('../server/appStore.ts');

function rawRow(id: string): Record<string, unknown> {
  return store.getAppDb().prepare('SELECT * FROM ai_providers WHERE id = ?').get(id) as Record<string, unknown>;
}

test('API keys are stored encrypted (v2, AES-256-GCM) and decrypt back', () => {
  const saved = store.upsertAiProvider({
    provider: 'openai',
    label: 'A',
    model: 'm',
    baseUrl: '',
    apiKey: 'sk-plain-text-should-not-be-stored',
    isActive: true,
  });
  const row = rawRow(saved.id);
  assert.match(String(row['api_key_encrypted']), /^v2:[0-9a-f]{24}:[0-9a-f]{32}:[0-9a-f]+$/);
  assert.ok(!String(row['api_key_encrypted']).includes('sk-plain'));
  assert.equal(store.getAiProviderInternalById(saved.id)?.apiKey, 'sk-plain-text-should-not-be-stored');
});

test('a tampered ciphertext or short auth tag is rejected', () => {
  const saved = store.upsertAiProvider({ provider: 'openai', label: 'B', model: 'm', baseUrl: '', apiKey: 'sk-tamper-test', isActive: false });
  const enc = String(rawRow(saved.id)['api_key_encrypted']);
  const [v, iv, tag, data] = enc.split(':');
  const flipped = `${v}:${iv}:${tag}:${(parseInt(data[0], 16) ^ 1).toString(16)}${data.slice(1)}`;
  const shortTag = `${v}:${iv}:${tag.slice(0, 8)}:${data}`;
  for (const bad of [flipped, shortTag]) {
    store.getAppDb().prepare('UPDATE ai_providers SET api_key_encrypted = ? WHERE id = ?').run(bad, saved.id);
    assert.throws(() => store.getAiProviderInternalById(saved.id));
  }
});

test('legacy (pre-v2, SHA-256 key) payloads still decrypt after the upgrade', () => {
  const saved = store.upsertAiProvider({ provider: 'openai', label: 'C', model: 'm', baseUrl: '', apiKey: 'placeholder', isActive: false });
  const legacyKey = crypto.createHash('sha256').update(process.env['CONFIG_ENCRYPTION_KEY']!, 'utf8').digest();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', legacyKey, iv);
  const data = Buffer.concat([cipher.update('sk-legacy-key', 'utf8'), cipher.final()]);
  const legacy = `${iv.toString('hex')}:${cipher.getAuthTag().toString('hex')}:${data.toString('hex')}`;
  store.getAppDb().prepare('UPDATE ai_providers SET api_key_encrypted = ? WHERE id = ?').run(legacy, saved.id);
  assert.equal(store.getAiProviderInternalById(saved.id)?.apiKey, 'sk-legacy-key');
});

test('regression: changing provider or base URL without a new key throws', () => {
  const saved = store.upsertAiProvider({ provider: 'openai', label: 'D', model: 'm', baseUrl: '', apiKey: 'sk-exfil-test', isActive: false });
  assert.throws(
    () =>
      store.upsertAiProvider({ id: saved.id, provider: 'openai_compatible', label: 'D', model: 'm', baseUrl: 'https://attacker.example', isActive: false }),
    /Re-enter the API key/
  );
  const withKey = store.upsertAiProvider({
    id: saved.id,
    provider: 'openai_compatible',
    label: 'D',
    model: 'm',
    baseUrl: 'https://api.example/v1',
    apiKey: 'sk-new-key',
    isActive: false,
  });
  assert.equal(store.getAiProviderInternalById(withKey.id)?.apiKey, 'sk-new-key');
});

test('re-review: a refused provider edit leaves the active provider active', () => {
  const active = store.upsertAiProvider({ provider: 'openai', label: 'Active', model: 'm', baseUrl: '', apiKey: 'sk-active', isActive: true });
  const other = store.upsertAiProvider({ provider: 'openai', label: 'Other', model: 'm', baseUrl: '', apiKey: 'sk-other', isActive: false });
  assert.throws(() =>
    store.upsertAiProvider({ id: other.id, provider: 'openai_compatible', label: 'Other', model: 'm', baseUrl: 'https://x.example', isActive: true })
  );
  const row = store.getAppDb().prepare('SELECT is_active FROM ai_providers WHERE id = ?').get(active.id) as Record<string, unknown>;
  assert.equal(Number(row['is_active']), 1);
});

test('without CONFIG_ENCRYPTION_KEY a key is made once and kept, and adding one later keeps old secrets readable', () => {
  const configured = process.env['CONFIG_ENCRYPTION_KEY'];
  const file = path.join(store.DATA_DIR, 'encryption.key');
  const save = (label: string) => store.upsertAiProvider({ provider: 'openai', label, model: 'm', baseUrl: '', apiKey: `sk-${label}`, isActive: false }).id;
  try {
    const early = save('early');
    process.env['CONFIG_ENCRYPTION_KEY'] = '';
    assert.equal(store.isEncryptionKeyConfigured(), true);
    const own = save('own');
    const key = fs.readFileSync(file, 'utf8');
    assert.match(key, /^[0-9a-f]{64}\n$/);
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal((globalThis as Record<string, unknown>)['__mergefalconEphemeralEncKey'], undefined, 'nothing depends on a key that is lost on restart');
    assert.throws(() => store.getAiProviderInternalById(early), /Re-enter the API key/);

    process.env['CONFIG_ENCRYPTION_KEY'] = configured;
    assert.equal(store.getAiProviderInternalById(own)?.apiKey, 'sk-own');
    assert.equal(store.getAiProviderInternalById(early)?.apiKey, 'sk-early');
    assert.equal(fs.readFileSync(file, 'utf8'), key);
  } finally {
    process.env['CONFIG_ENCRYPTION_KEY'] = configured;
  }
});
