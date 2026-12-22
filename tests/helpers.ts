import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

/** Isolated env for every test process: temp SQLite dir and a fixed encryption key. */
export function prepareTestEnv(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mergefalcon-test-'));
  process.env['MERGEFALCON_DATA_DIR'] = dir;
  process.env['CONFIG_ENCRYPTION_KEY'] = 'test-encryption-passphrase-1234';
  delete process.env['AI_ALLOWED_PRIVATE_HOSTS'];
  return dir;
}

export interface TestServer {
  base: string;
  origin: string;
  close: () => Promise<void>;
  /** fetch with the app's Origin header and JSON body support. */
  call: (
    method: string,
    route: string,
    opts?: { body?: unknown; cookie?: string; origin?: string | null; headers?: Record<string, string> }
  ) => Promise<{ status: number; body: any; setCookie: string[] }>;
}

export async function startTestServer(): Promise<TestServer> {
  const { createApp } = await import('../server.ts');
  return startTestServerFromApp(await createApp({ frontend: false }));
}

export async function startTestServerFromApp(app: import('express').Express): Promise<TestServer> {
  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}`;
  const origin = `http://localhost:${port}`;
  process.env['APP_URL'] = origin;

  const call: TestServer['call'] = async (method, route, opts = {}) => {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    if (opts.origin !== null) headers['Origin'] = opts.origin ?? origin;
    if (opts.cookie) headers['Cookie'] = opts.cookie;
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${base}${route}`, {
      method,
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      redirect: 'manual',
    });
    const text = await res.text();
    let body: any = text;
    try {
      body = JSON.parse(text);
    } catch {
      // not JSON
    }
    return { status: res.status, body, setCookie: res.headers.getSetCookie() };
  };

  return {
    base,
    origin,
    call,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
