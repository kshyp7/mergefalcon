/**
 * Demo mode: MergeFalcon with made-up repositories and a stand-in GitHub.
 * Nothing leaves this machine, and no GitHub account is needed.
 *
 *   npm run demo        → http://127.0.0.1:3100
 *
 * Everything lives in a temporary folder that is deleted when the demo stops.
 * Also used by scripts/demo/record.ts to make the screenshots and the video.
 */
import fs from 'node:fs';
import type { Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sampleGithub } from './sampleGithub.ts';

export interface Demo {
  url: string;
  close: () => Promise<void>;
}

export async function startDemo(port = 3100): Promise<Demo> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mergefalcon-demo-'));
  process.env['MERGEFALCON_DATA_DIR'] = root;
  process.env['APP_URL'] = `http://127.0.0.1:${port}`;
  process.env['NODE_ENV'] ??= 'production';
  process.env['DISABLE_HMR'] = 'true';

  const { createProject, saveProject } = await import('../../server/projectStore.ts');
  const { createApp } = await import('../../server.ts');
  saveProject({ ...createProject('Acme Shop'), branches: ['development', 'staging', 'main'], repositories: ['acme/shop-api', 'acme/shop-web'] });

  const app = await createApp({ projectDeps: { github: sampleGithub(500), githubSignedIn: () => true } });
  const server: Server = await new Promise((resolve, reject) => {
    const s = app.listen(port, '127.0.0.1', () => resolve(s));
    s.on('error', reject);
  });
  return {
    url: `http://127.0.0.1:${port}`,
    close: async () => {
      await new Promise((r) => server.close(r));
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

const isEntryPoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntryPoint) {
  startDemo(Number(process.env['PORT'] ?? 3100))
    .then((d) => {
      console.log(`MergeFalcon demo is running: ${d.url}`);
      console.log('Made-up repositories and a stand-in GitHub: nothing leaves this machine. Press Ctrl+C to stop.');
      const stop = () => void d.close().then(() => process.exit(0));
      process.on('SIGINT', stop);
      process.on('SIGTERM', stop);
    })
    .catch((e) => {
      if (e?.code === 'EADDRINUSE') console.error('The demo port is already in use. Stop the other demo, or choose another port: PORT=3101 npm run demo');
      else console.error('Could not start the demo:', e);
      process.exit(1);
    });
}
