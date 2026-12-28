import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

/** A stand-in for the GitHub CLI: tests never start the real one, which may be signed in. */
export const FAKE_GH = path.resolve(import.meta.dirname, 'fixtures/fakeGh.mjs');

/** Isolated env for every test process: temp SQLite dir and a stand-in gh. */
export function prepareTestEnv(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mergefalcon-test-'));
  process.env['MERGEFALCON_DATA_DIR'] = dir;
  process.env['MERGEFALCON_VITE_CACHE'] = 'node_modules/.vite-test';
  process.env['MERGEFALCON_GH_PATH'] = FAKE_GH;
  process.env['FAKE_GH_HOME'] = fs.mkdtempSync(path.join(os.tmpdir(), 'mergefalcon-fake-gh-'));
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
