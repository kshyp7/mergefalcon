import 'dotenv/config';
import express from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import { localGuard } from './server/localGuard.ts';
import { registerProjectRoutes, type ProjectRouteDeps } from './server/projectRoutes.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env['PORT']) || 3000;
// Loopback by default: only this machine can reach the server.
const HOST = process.env['HOST']?.trim() || '127.0.0.1';

export async function createApp(
  options: { frontend?: boolean; projectDeps?: ProjectRouteDeps } = {}
): Promise<express.Express> {
  const app = express();
  app.set('case sensitive routing', true);
  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));
  app.use(localGuard);

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  // Projects, the GitHub sign-in, and creating and merging pull requests.
  registerProjectRoutes(app, options.projectDeps);

  // Unknown API paths are a 404, never the app's HTML page.
  app.use((req, res, next) => {
    if (!/^\/api(\/|$)/i.test(req.path)) {
      next();
      return;
    }
    res.status(404).json({ error: 'Not found.' });
  });

  // Errors before a route runs (e.g. a malformed body): JSON, never Express's page with file paths.
  app.use((err: { status?: number; type?: string }, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (res.headersSent) return next(err);
    const status = err.status && err.status >= 400 && err.status < 500 ? err.status : 500;
    if (status === 500) console.error('[MergeFalcon error]', err);
    res.status(status).json({ error: err.type === 'entity.too.large' ? 'The request is too large.' : status === 500 ? 'Something went wrong.' : 'The request could not be read.' });
  });

  // Mount Vite middleware in dev, or serve static dist in production
  const isProd = process.env['NODE_ENV'] === 'production';
  const distDir = path.resolve(__dirname, 'dist');

  if (options.frontend === false) {
    return app;
  }

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      // Tests use their own: sharing it breaks an app that is running (its page stays blank).
      cacheDir: process.env['MERGEFALCON_VITE_CACHE'] || 'node_modules/.vite',
      server: {
        middlewareMode: true,
        // Only the frontend's own files. Vite would otherwise serve the whole project folder,
        // including data/ (the database), and to any localhost page.
        cors: false,
        fs: { strict: true, allow: ['src', 'public', 'node_modules', 'index.html'].map((p) => path.join(__dirname, p)) },
        // Live-reload socket on this machine only (Vite would otherwise listen on every interface).
        hmr: process.env['DISABLE_HMR'] === 'true' ? false : { host: '127.0.0.1' },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else if (fs.existsSync(distDir)) {
    app.use(express.static(distDir));
    app.get(/.*/, (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  return app;
}

async function startServer(): Promise<void> {
  if (!['127.0.0.1', 'localhost', '::1'].includes(HOST)) {
    // There is no sign-in: on a network address anyone on the LAN could start merges.
    throw new Error(`HOST=${HOST} is not allowed. MergeFalcon has no sign-in and only runs on this machine (127.0.0.1).`);
  }
  // Take the port first: a second copy must stop here, before it touches the runs of the first one.
  let app: express.Express | null = null;
  const server = http.createServer((req, res) => {
    if (app) app(req, res);
    else res.writeHead(503, { 'Retry-After': '1' }).end('MergeFalcon is starting.');
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(PORT, HOST, resolve);
  });
  app = await createApp();
  console.log(`MergeFalcon is running on this machine only: http://localhost:${PORT}`);
}

const isEntryPoint = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isEntryPoint) {
  startServer().catch((err) => {
    if (err?.code === 'EADDRINUSE') {
      console.error(`Port ${PORT} is already in use. MergeFalcon may already be running: open http://localhost:${PORT}, or choose another port, for example PORT=3001 npm run dev`);
      process.exit(1);
    }
    console.error('Failed to start MergeFalcon server:', err);
    process.exit(1);
  });
}
