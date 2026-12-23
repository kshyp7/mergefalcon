import 'dotenv/config';
import express from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  activateAiProvider,
  deleteAiProvider,
  getAiProviderInternalById,
  isEncryptionKeyConfigured,
  listAiProvidersPublic,
  upsertAiProvider,
  type AiProviderType,
} from './server/appStore.ts';
import { assertAiBaseUrlAllowed, getActiveAiStatus, runStructuredAiWithConfig } from './server/aiProvider.ts';
import { localGuard } from './server/localGuard.ts';
import { stopRunningTests } from './server/gitMerge.ts';
import { registerProjectRoutes, type ProjectRouteDeps } from './server/projectRoutes.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env['PORT']) || 3000;
// Loopback by default: only this machine can reach the server.
const HOST = process.env['HOST']?.trim() || '127.0.0.1';

const VALID_PROVIDERS = new Set<AiProviderType>(['gemini', 'openai', 'anthropic', 'openai_compatible']);

function clampString(value: unknown, maxLen: number): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxLen);
}

function handleApiError(res: express.Response, err: unknown, fallbackMsg: string): void {
  const statusCandidate =
    typeof err === 'object' && err !== null && 'status' in err
      ? Number((err as { status?: number }).status)
      : 500;
  const status =
    Number.isFinite(statusCandidate) && statusCandidate >= 400 && statusCandidate < 600
      ? statusCandidate
      : 500;
  const message = err instanceof Error ? err.message : fallbackMsg;
  console.error('[MergeFalcon API error]', status, message);
  res.status(status).json({ error: message || fallbackMsg });
}

export async function createApp(
  options: { frontend?: boolean; projectDeps?: ProjectRouteDeps } = {}
): Promise<express.Express> {
  const app = express();
  app.set('case sensitive routing', true);
  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));
  app.use(localGuard);

  app.get('/api/health', (_req, res) => {
    const aiStatus = getActiveAiStatus();
    res.json({
      ok: true,
      aiConfigured: aiStatus.configured,
      aiProvider: aiStatus.provider,
      aiModel: aiStatus.model,
      encryptionKeyConfigured: isEncryptionKeyConfigured(),
    });
  });

  // --- Projects: dashboard, playbook configuration and the automated git merge ---
  registerProjectRoutes(app, options.projectDeps);

  // --- Dynamic AI Provider Settings (Keys encrypted & stored in SQLite DB) ---
  app.get('/api/ai-settings', (_req, res) => {
    res.json({
      providers: listAiProvidersPublic(),
      active: getActiveAiStatus(),
      encryptionKeyConfigured: isEncryptionKeyConfigured(),
    });
  });

  app.post('/api/ai-settings', async (req, res) => {
    try {
      const providerRaw = String(req.body?.provider ?? '') as AiProviderType;
      if (!VALID_PROVIDERS.has(providerRaw)) {
        res.status(400).json({ error: 'Please select a valid AI provider.' });
        return;
      }
      const label = clampString(req.body?.label, 80) || providerRaw;
      const model = clampString(req.body?.model, 120);
      const apiKey = typeof req.body?.apiKey === 'string' ? req.body.apiKey.trim().slice(0, 500) : '';
      const rawBaseUrl = clampString(req.body?.baseUrl, 240);
      const baseUrl =
        providerRaw === 'openai_compatible' ? await assertAiBaseUrlAllowed(rawBaseUrl) : '';
      const isActive = req.body?.isActive !== false;

      if (!model) {
        res.status(400).json({ error: 'Model name is required.' });
        return;
      }
      if (providerRaw === 'openai_compatible' && !baseUrl) {
        res.status(400).json({ error: 'Base URL is required for OpenAI-compatible providers.' });
        return;
      }

      const saved = upsertAiProvider({
        provider: providerRaw,
        label,
        model,
        baseUrl,
        apiKey,
        isActive,
      });


      res.status(201).json({
        provider: saved,
        active: getActiveAiStatus(),
      });
    } catch (err) {
      handleApiError(res, err, 'Failed to save AI provider configuration.');
    }
  });

  app.put('/api/ai-settings/:id', async (req, res) => {
    try {
      const id = clampString(req.params.id, 60);
      const providerRaw = String(req.body?.provider ?? '') as AiProviderType;
      if (!VALID_PROVIDERS.has(providerRaw)) {
        res.status(400).json({ error: 'Please select a valid AI provider.' });
        return;
      }
      const label = clampString(req.body?.label, 80) || providerRaw;
      const model = clampString(req.body?.model, 120);
      const apiKey = typeof req.body?.apiKey === 'string' ? req.body.apiKey.trim().slice(0, 500) : '';
      const rawBaseUrl = clampString(req.body?.baseUrl, 240);
      const baseUrl =
        providerRaw === 'openai_compatible' ? await assertAiBaseUrlAllowed(rawBaseUrl) : '';
      const isActive = Boolean(req.body?.isActive);

      if (!model) {
        res.status(400).json({ error: 'Model name is required.' });
        return;
      }
      if (providerRaw === 'openai_compatible' && !baseUrl) {
        res.status(400).json({ error: 'Base URL is required for OpenAI-compatible providers.' });
        return;
      }

      const saved = upsertAiProvider({
        id,
        provider: providerRaw,
        label,
        model,
        baseUrl,
        apiKey: apiKey || undefined,
        isActive,
      });

      res.json({
        provider: saved,
        active: getActiveAiStatus(),
      });
    } catch (err) {
      handleApiError(res, err, 'Failed to update AI provider configuration.');
    }
  });

  app.post('/api/ai-settings/:id/activate', (req, res) => {
    const id = clampString(req.params.id, 60);
    const updated = activateAiProvider(id);
    if (!updated) {
      res.status(404).json({ error: 'AI provider configuration not found.' });
      return;
    }
    res.json({
      provider: updated,
      active: getActiveAiStatus(),
    });
  });

  app.post('/api/ai-settings/:id/test', async (req, res) => {
    try {
      const id = clampString(req.params.id, 60);
      const cfg = getAiProviderInternalById(id);
      if (!cfg) {
        res.status(404).json({ error: 'AI provider configuration not found.' });
        return;
      }
      const start = performance.now();
      const result = await runStructuredAiWithConfig(
        cfg,
        'Respond strictly with a JSON object confirming connectivity.',
        'Return {"status":"ok","message":"connected"}',
        {
          type: 'object',
          properties: {
            status: { type: 'string' },
            message: { type: 'string' },
          },
          required: ['status', 'message'],
        }
      );
      const latencyMs = Math.round(performance.now() - start);
      res.json({
        ok: true,
        provider: cfg.provider,
        model: cfg.model,
        latencyMs,
        response: result,
      });
    } catch (err) {
      handleApiError(res, err, 'Connection test failed.');
    }
  });

  app.delete('/api/ai-settings/:id', (req, res) => {
    const id = clampString(req.params.id, 60);
    const deleted = deleteAiProvider(id);
    if (!deleted) {
      res.status(404).json({ error: 'AI provider configuration not found.' });
      return;
    }
    res.json({ ok: true, active: getActiveAiStatus() });
  });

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
      server: {
        middlewareMode: true,
        // Only the frontend's own files. Vite would otherwise serve the whole project folder,
        // including data/ (the database and the saved GitHub session), and to any localhost page.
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
  // Test commands run in their own process group, so Ctrl+C doesn't reach them by itself.
  for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.once(name, () => {
      stopRunningTests();
      process.exit(0);
    });
  }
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
