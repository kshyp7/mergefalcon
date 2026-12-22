import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyAddress, normalizeHost, resolveAllowedHost } from '../server/netGuard.ts';

test('classifies blocked, private and public addresses', () => {
  const blocked = [
    '169.254.169.254',
    '169.254.0.1',
    '0.0.0.0',
    '100.100.100.200',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    'fe80::1',
    'fd00:ec2::254',
    '::ffff:169.254.169.254',
    '::ffff:a9fe:a9fe',
    '64:ff9b::a9fe:a9fe',
    '2002:a9fe:a9fe::1',
  ];
  for (const ip of blocked) assert.equal(classifyAddress(ip), 'blocked', ip);

  const priv = ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '100.64.0.1', '::1', 'fd12:3456::1', '::ffff:127.0.0.1', '::ffff:7f00:1'];
  for (const ip of priv) assert.equal(classifyAddress(ip), 'private', ip);

  for (const ip of ['8.8.8.8', '172.32.0.1', '2606:4700:4700::1111']) {
    assert.equal(classifyAddress(ip), 'public', ip);
  }
});

test('normalizes brackets, case and trailing dots', () => {
  assert.equal(normalizeHost('[FD00:EC2::254]'), 'fd00:ec2::254');
  assert.equal(normalizeHost('Metadata.Google.Internal.'), 'metadata.google.internal');
});

const fakeResolver = (map: Record<string, string[]>) => async (host: string) => {
  if (!(host in map)) throw new Error('ENOTFOUND');
  return map[host];
};

test('regression: metadata reached via brackets, trailing dot or mapped IPv6 is refused', async () => {
  for (const host of ['[fd00:ec2::254]', 'metadata.google.internal.', '[::ffff:a9fe:a9fe]', '169.254.169.254']) {
    await assert.rejects(
      resolveAllowedHost(host, { allowlistEnv: 'TEST_ALLOW', purpose: 'Test' }),
      /blocked/i,
      host
    );
  }
});

test('regression: a DNS name that resolves to an internal address is refused', async () => {
  const resolver = fakeResolver({ 'evil.example': ['169.254.169.254'], 'intranet.example': ['10.0.0.5'] });
  await assert.rejects(
    resolveAllowedHost('evil.example', { allowlistEnv: 'TEST_ALLOW', purpose: 'Test', resolver }),
    /blocked/i
  );
  await assert.rejects(
    resolveAllowedHost('intranet.example', { allowlistEnv: 'TEST_ALLOW', purpose: 'Test', resolver }),
    /private network/i
  );
});

test('any blocked address among several DNS answers fails the whole host', async () => {
  const resolver = fakeResolver({ 'mixed.example': ['8.8.8.8', '169.254.169.254'] });
  await assert.rejects(
    resolveAllowedHost('mixed.example', { allowlistEnv: 'TEST_ALLOW', purpose: 'Test', resolver }),
    /blocked/i
  );
});

test('private hosts pass only when allowlisted; metadata never does', async () => {
  process.env['TEST_ALLOW'] = 'localhost, db.internal, 169.254.169.254';
  const resolver = fakeResolver({ localhost: ['127.0.0.1'], 'db.internal': ['10.0.0.7'] });
  const local = await resolveAllowedHost('localhost', { allowlistEnv: 'TEST_ALLOW', purpose: 'Test', resolver });
  assert.equal(local.address, '127.0.0.1');
  const db = await resolveAllowedHost('DB.internal.', { allowlistEnv: 'TEST_ALLOW', purpose: 'Test', resolver });
  assert.equal(db.address, '10.0.0.7');
  await assert.rejects(
    resolveAllowedHost('169.254.169.254', { allowlistEnv: 'TEST_ALLOW', purpose: 'Test' }),
    /blocked/i
  );
  delete process.env['TEST_ALLOW'];
});

test('public hosts are allowed and the resolved IP is returned for pinning', async () => {
  const resolver = fakeResolver({ 'api.example': ['93.184.216.34'] });
  const res = await resolveAllowedHost('api.example', { allowlistEnv: 'TEST_ALLOW', purpose: 'Test', resolver });
  assert.deepEqual(res, { host: 'api.example', address: '93.184.216.34' });
});

test('re-review N3: mapped 0.0.0.0, ::ffff:0:1 and Teredo are blocked', () => {
  for (const ip of ['::ffff:0.0.0.0', '::ffff:0:1', '::ffff:0:0', '2001:0:4136:e378:8000:63bf:3fff:fdd2']) {
    assert.equal(classifyAddress(ip), 'blocked', ip);
  }
});

test('re-review N4: pinnedFetch connects to the checked IP, not whatever DNS says now', async () => {
  const http = await import('node:http');
  const { pinnedFetch } = await import('../server/netGuard.ts');
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ host: req.headers.host, path: req.url }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const { port } = server.address() as { port: number };
  try {
    // "rebind.invalid" can never resolve; the request still lands on the pinned address.
    const res = await pinnedFetch(`http://rebind.invalid:${port}/v1/chat/completions`, { method: 'POST', headers: {}, body: '{}' }, '127.0.0.1');
    assert.equal(res.status, 200);
    const body = (await res.json()) as { host: string; path: string };
    assert.equal(body.host, `rebind.invalid:${port}`);
    assert.equal(body.path, '/v1/chat/completions');
  } finally {
    server.close();
  }
});

test('pinnedFetch never follows redirects', async () => {
  const http = await import('node:http');
  const { pinnedFetch } = await import('../server/netGuard.ts');
  const server = http.createServer((_req, res) => {
    res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data' });
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const { port } = server.address() as { port: number };
  try {
    const res = await pinnedFetch(`http://api.example:${port}/x`, { method: 'POST', headers: {} }, '127.0.0.1');
    assert.equal(res.status, 302);
    assert.equal(res.ok, false);
  } finally {
    server.close();
  }
});
