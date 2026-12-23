import type express from 'express';

/**
 * MergeFalcon runs on one machine for whoever sits at it, so there is no sign-in.
 * What still matters: other websites open in the same browser can send requests to
 * http://localhost. This guard refuses them, with no setup and no screens:
 *
 * 1. Host check (DNS rebinding): a page on evil.example that re-points its DNS to 127.0.0.1
 *    still sends `Host: evil.example`, so only loopback names and the app's own host pass.
 * 2. Origin check (CSRF): every state-changing /api request must come from the app's own page.
 *
 * Together with binding to 127.0.0.1 (server.ts), only this machine's own MergeFalcon page can
 * change projects, AI settings or start merges.
 */

const LOOPBACK_NAMES = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

export function getAppUrl(): string {
  const raw = process.env['APP_URL'] || `http://localhost:${process.env['PORT'] || 3000}`;
  return raw.replace(/\/+$/, '');
}

/**
 * The app's own page: the address the request itself was sent to (localGuard has already checked
 * that Host), or APP_URL on any loopback name (localhost, 127.0.0.1, [::1]) with the same port.
 */
export function isAllowedRequestOrigin(originHeader: string | undefined, hostHeader?: string): boolean {
  if (!originHeader) return false;
  if (hostHeader && isAllowedHostHeader(hostHeader) && originHeader.toLowerCase() === `http://${hostHeader.toLowerCase()}`) return true;
  const expectedOrigin = new URL(getAppUrl()).origin;
  if (originHeader === expectedOrigin) return true;
  const loopback = new Set(['localhost', '127.0.0.1', '[::1]']);
  try {
    const expected = new URL(expectedOrigin);
    const incoming = new URL(originHeader);
    return (
      loopback.has(expected.hostname) &&
      loopback.has(incoming.hostname) &&
      incoming.protocol === expected.protocol &&
      expected.port === incoming.port
    );
  } catch {
    return false;
  }
}

export function isAllowedHostHeader(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  let hostname: string;
  try {
    hostname = new URL(`http://${hostHeader}`).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (LOOPBACK_NAMES.has(hostname)) return true;
  const allowed = new Set<string>();
  try {
    allowed.add(new URL(getAppUrl()).hostname.toLowerCase());
  } catch {
    // ignore
  }
  for (const extra of (process.env['ALLOWED_HOSTS'] ?? '').split(',')) {
    const h = extra.trim().toLowerCase();
    if (h) allowed.add(h);
  }
  return allowed.has(hostname);
}

export function localGuard(req: express.Request, res: express.Response, next: express.NextFunction): void {
  if (!isAllowedHostHeader(req.headers.host)) {
    res.status(421).json({ error: 'Unexpected Host header.' });
    return;
  }
  const lowerPath = req.path.toLowerCase();
  const method = req.method.toUpperCase();
  const isSafeMethod = method === 'GET' || method === 'HEAD' || method === 'OPTIONS';
  if ((lowerPath.startsWith('/api/') || lowerPath === '/api') && !isSafeMethod && !isAllowedRequestOrigin(req.headers.origin, req.headers.host)) {
    res.status(403).json({ error: 'Forbidden origin' });
    return;
  }
  next();
}
