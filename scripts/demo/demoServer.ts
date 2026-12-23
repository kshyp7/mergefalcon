/**
 * Demo mode: MergeFalcon with sample repositories, a stand-in AI and a stand-in GitHub.
 * Nothing leaves this machine, and no AI key or GitHub account is needed.
 *
 *   npm run demo        → http://127.0.0.1:3100
 *
 * Everything lives in a temporary folder that is deleted when the demo stops.
 * Also used by scripts/demo/record.ts to make the screenshots and the video.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import { stopRunningTests, type MergeAi, type OpenPullRequest, type PullRequestProvider } from '../../server/gitMerge.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function sh(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
}

function write(repo: string, file: string, content: string, message: string): void {
  fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  fs.writeFileSync(path.join(repo, file), content);
  sh(repo, 'add', file);
  sh(repo, 'commit', '-q', '-m', message);
}

const PRICING_BASE = `export function priceWithTax(amount) {
  return Math.round(amount * 1.18 * 100) / 100;
}
`;

interface DemoRepo {
  name: string;
  slug: string;
  origin: string;
  clone: string;
}

/** A bare "origin" and a clone inside the project folder, presented as git@github.com:acme/<slug>.git. */
function makeRepo(root: string, project: string, name: string, slug: string): DemoRepo {
  const origin = path.join(root, 'origins', `${slug}.git`);
  fs.mkdirSync(origin, { recursive: true });
  sh(origin, 'init', '-q', '--bare', '-b', 'main');
  const clone = path.join(project, name);
  execFileSync('git', ['clone', '-q', origin, clone], { stdio: 'ignore' });
  sh(clone, 'config', 'user.email', 'demo@example.com');
  sh(clone, 'config', 'user.name', 'Demo Developer');
  sh(clone, 'config', 'commit.gpgsign', 'false');
  return { name, slug, origin, clone };
}

function pretendGithub(r: DemoRepo): void {
  const url = `git@github.com:acme/${r.slug}.git`;
  sh(r.clone, 'remote', 'set-url', 'origin', url);
  sh(r.clone, 'config', `url.${r.origin}.insteadOf`, url);
}

function seedRepositories(root: string, project: string): { api: DemoRepo; web: DemoRepo } {
  fs.mkdirSync(project, { recursive: true });

  const api = makeRepo(root, project, 'api', 'shop-api');
  const a = api.clone;
  write(a, 'README.md', '# Shop API\n', 'Initial commit');
  write(a, 'src/pricing.js', PRICING_BASE, 'Add price with tax');
  write(a, 'src/orders.js', 'export function createOrder(items) {\n  return { items, status: "new" };\n}\n', 'Add orders');
  write(a, 'config/settings.json', '{\n  "currency": "INR",\n  "taxRate": 0.18\n}\n', 'Add settings');
  sh(a, 'push', '-q', 'origin', 'HEAD:main');
  sh(a, 'checkout', '-q', '-b', 'development');
  sh(a, 'push', '-q', 'origin', 'development');
  sh(a, 'push', '-q', 'origin', 'development:staging');

  sh(a, 'checkout', '-q', '-b', 'feature/payments');
  write(a, 'src/payments.js', 'export async function charge(order, card) {\n  if (!card) throw new Error("Card required");\n  return { orderId: order.id, status: "paid" };\n}\n', 'Add card payments');
  sh(a, 'push', '-q', 'origin', 'feature/payments');

  sh(a, 'checkout', '-q', 'development');
  sh(a, 'checkout', '-q', '-b', 'feature/discounts');
  write(a, 'src/pricing.js', `${PRICING_BASE}
export function applyDiscount(amount, percent) {
  if (percent < 0 || percent > 50) throw new Error("Discount must be 0-50%");
  return Math.round(amount * (1 - percent / 100) * 100) / 100;
}
`, 'Add discount codes (max 50%)');
  write(a, 'config/settings.json', '{\n  "currency": "INR",\n  "taxRate": 0.18,\n  "maxDiscountPercent": 50\n}\n', 'Configure the discount limit');
  sh(a, 'push', '-q', 'origin', 'feature/discounts');

  sh(a, 'checkout', '-q', 'development');
  sh(a, 'checkout', '-q', '-b', 'feature/logging');
  write(a, 'src/log.js', 'export const log = (msg, data = {}) => console.log(JSON.stringify({ at: new Date().toISOString(), msg, ...data }));\n', 'Add structured logging');
  sh(a, 'push', '-q', 'origin', 'feature/logging');

  // Meanwhile development moved on and touched the same lines: this makes the discount branch conflict.
  sh(a, 'checkout', '-q', 'development');
  write(a, 'src/pricing.js', `${PRICING_BASE}
export const FREE_SHIPPING_OVER = 999;
export const shippingFor = (amount) => (amount >= FREE_SHIPPING_OVER ? 0 : 49);
`, 'Free shipping over 999');
  write(a, 'config/settings.json', '{\n  "currency": "INR",\n  "taxRate": 0.18,\n  "freeShippingOver": 999\n}\n', 'Configure free shipping');
  sh(a, 'push', '-q', 'origin', 'development');

  const web = makeRepo(root, project, 'web', 'shop-web');
  const w = web.clone;
  write(w, 'README.md', '# Shop Web\n', 'Initial commit');
  write(w, 'src/Checkout.jsx', 'export function Checkout({ total }) {\n  return <button>Pay {total}</button>;\n}\n', 'Checkout button');
  sh(w, 'push', '-q', 'origin', 'HEAD:main');
  sh(w, 'checkout', '-q', '-b', 'development');
  sh(w, 'push', '-q', 'origin', 'development');
  sh(w, 'push', '-q', 'origin', 'development:staging');
  sh(w, 'checkout', '-q', '-b', 'feature/payments');
  write(w, 'src/CardForm.jsx', 'export function CardForm({ onPay }) {\n  return <form onSubmit={onPay}><input name="card" /></form>;\n}\n', 'Card form for payments');
  sh(w, 'push', '-q', 'origin', 'feature/payments');
  sh(w, 'checkout', '-q', 'development');

  pretendGithub(api);
  pretendGithub(web);

  // GitHub keeps each pull request's commits as refs/pull/<n>/head: same here.
  for (const [n, branch] of [[12, 'feature/payments'], [13, 'feature/discounts'], [14, 'feature/logging']] as const) {
    sh(api.origin, 'update-ref', `refs/pull/${n}/head`, `refs/heads/${branch}`);
  }
  sh(web.origin, 'update-ref', 'refs/pull/5/head', 'refs/heads/feature/payments');
  return { api, web };
}

const OPEN_PRS: Record<string, Omit<OpenPullRequest, 'url'>[]> = {
  'shop-api': [
    { number: 12, title: 'Card payments', author: 'priya', source: 'feature/payments', target: 'development', draft: false },
    { number: 13, title: 'Discount codes (max 50%)', author: 'arjun', source: 'feature/discounts', target: 'development', draft: false },
    { number: 14, title: 'Structured logging', author: 'meera', source: 'feature/logging', target: 'development', draft: false },
  ],
  'shop-web': [{ number: 5, title: 'Card form for payments', author: 'priya', source: 'feature/payments', target: 'development', draft: false }],
};

function demoGithub(): PullRequestProvider {
  let next = 20;
  const opened = new Map<string, { number: number; url: string }>();
  return {
    async ensurePullRequest(p) {
      await sleep(700);
      const key = `${p.owner}/${p.repo} ${p.source}->${p.target}`;
      const found = opened.get(key) ?? (OPEN_PRS[p.repo] ?? []).filter((x) => x.source === p.source && x.target === p.target).map((x) => ({ number: x.number, url: `https://github.com/${p.owner}/${p.repo}/pull/${x.number}` }))[0];
      if (found) {
        p.log('info', `Using the open pull request #${found.number}`);
        return { ...found, created: false };
      }
      const pr = { number: next++, url: `https://github.com/${p.owner}/${p.repo}/pull/${next - 1}` };
      opened.set(key, pr);
      p.log('success', `Opened pull request #${pr.number} (demo GitHub)`);
      return { ...pr, created: true };
    },
    async isMerged() {
      return true;
    },
    async findOpenPullRequest(owner, repo, source, target) {
      const x = (OPEN_PRS[repo] ?? []).find((pr) => pr.source === source && pr.target === target);
      return x ? { number: x.number, url: `https://github.com/${owner}/${repo}/pull/${x.number}` } : null;
    },
    async pullRequestTarget(_owner, repo, number) {
      return (OPEN_PRS[repo] ?? []).find((pr) => pr.number === number)?.target ?? null;
    },
    async commentOnPullRequest() {
      await sleep(500);
      return true;
    },
    async listOpenPullRequests(owner, repo, target) {
      await sleep(600);
      return (OPEN_PRS[repo] ?? [])
        .filter((x) => !target || x.target === target)
        .map((x) => ({ ...x, url: `https://github.com/${owner}/${repo}/pull/${x.number}` }));
    },
  };
}

/** A stand-in AI with realistic answers, so the demo needs no API key. */
function demoAi(): MergeAi {
  return {
    async resolveConflict(ctx) {
      await sleep(1800);
      const base = ctx.base ?? '';
      const target = ctx.target ?? '';
      const source = ctx.source ?? '';
      if (ctx.file.endsWith('.json')) {
        const merged = { ...JSON.parse(base || '{}'), ...JSON.parse(target || '{}'), ...JSON.parse(source || '{}') };
        return {
          resolvedContent: `${JSON.stringify(merged, null, 2)}\n`,
          explanation: `${ctx.targetBranch} added "freeShippingOver" and ${ctx.sourceBranch} added "maxDiscountPercent" to the same object. They are independent settings, so both are kept.`,
          confidence: 'High',
        };
      }
      // Both sides appended to the same base: keep the target's addition, then the source's.
      const extra = source.startsWith(base) ? source.slice(base.length) : source;
      return {
        resolvedContent: target.replace(/\n*$/, '\n') + extra.replace(/^\n*/, '\n'),
        explanation: `${ctx.targetBranch} added free shipping and ${ctx.sourceBranch} added discount codes after priceWithTax. The features don't depend on each other, so both are kept, with the target's code first.`,
        confidence: 'High',
      };
    },
    async summarizeChanges(ctx) {
      await sleep(900);
      return `Adds ${ctx.commits.length} commit(s). Low risk: new code only, no existing behaviour changes.`;
    },
    async reviewChanges(ctx) {
      await sleep(2200);
      if (ctx.diff.includes('applyDiscount')) {
        return {
          verdict: 'Comment',
          summary: 'Adds discount codes with a 50% cap. The logic is correct; two small points before merging.',
          findings: [
            { severity: 'Medium', file: 'src/pricing.js', line: '6', title: 'Discount is applied before tax with no test', detail: 'applyDiscount rounds on its own; combined with priceWithTax the total can be off by one paisa.', suggestion: 'Add a test for priceWithTax(applyDiscount(x, p)) and round once, at the end.' },
            { severity: 'Low', file: 'config/settings.json', line: '5', title: 'Limit is duplicated', detail: 'maxDiscountPercent in settings and the hard-coded 50 in code can drift apart.', suggestion: 'Read the limit from settings.' },
          ],
        };
      }
      return { verdict: 'Approve', summary: `Small, focused change (${ctx.commits.length} commit). No issues found.`, findings: [] };
    },
  };
}

export interface Demo {
  url: string;
  projectId: string;
  close: () => Promise<void>;
}

export async function startDemo(port = 3100): Promise<Demo> {
  // A short path (no user name in it): it shows on the project card and in the screenshots.
  const root = fs.mkdtempSync(path.join(process.env['MERGEFALCON_DEMO_DIR'] ?? (process.platform === 'win32' ? os.tmpdir() : '/tmp'), 'mergefalcon-demo-'));
  process.env['MERGEFALCON_DATA_DIR'] = path.join(root, 'data');
  process.env['CONFIG_ENCRYPTION_KEY'] ??= 'mergefalcon-demo-encryption-key';
  process.env['APP_URL'] = `http://127.0.0.1:${port}`;
  process.env['NODE_ENV'] ??= 'production';
  process.env['DISABLE_HMR'] = 'true';

  const projectDir = path.join(root, 'acme-shop');
  seedRepositories(root, projectDir);

  const { upsertAiProvider } = await import('../../server/appStore.ts');
  const { createProject, saveProject } = await import('../../server/projectStore.ts');
  const { createApp } = await import('../../server.ts');

  // Shown in Settings as configured; never called (the demo AI above answers instead).
  upsertAiProvider({ provider: 'openai', label: 'Demo AI (offline)', model: 'demo-model', baseUrl: '', apiKey: 'demo-key-not-real', isActive: true });

  const project = createProject('Acme Shop', projectDir);
  saveProject({
    ...project,
    techStack: 'Node.js API, React web app',
    familiarity: 'Strong',
    branches: ['development', 'staging', 'main'],
    repositories: ['api', 'web'],
    team: [
      { id: 'm1', name: 'Priya Shah', role: 'Owner', github: 'priya' },
      { id: 'm2', name: 'Arjun Mehta', role: 'Developer', github: 'arjun' },
      { id: 'm3', name: 'Meera Iyer', role: 'QA', github: 'meera' },
      { id: 'm4', name: 'Rohan Das', role: 'PM' },
    ],
    description:
      'Online shop: a Node.js API (api/) and a React web app (web/).\n\nRules for merges:\n- Prices are in INR and always include 18% tax.\n- Discounts never exceed 50%.\n- Never remove a setting from config/settings.json; add new keys instead.',
    mergeMode: 'review',
    // Runs in every repository of the project: check the syntax of every tracked .js file.
    testCommand: 'for f in $(git ls-files "*.js"); do node --check "$f" || exit 1; done',
    aiChangeAnalysis: false,
  });

  const app = await createApp({ projectDeps: { mergeAi: demoAi, pullRequests: demoGithub(), githubSignedIn: () => true } });
  const server: Server = await new Promise((resolve, reject) => {
    const s = app.listen(port, '127.0.0.1', () => resolve(s));
    s.on('error', reject);
  });
  return {
    url: `http://127.0.0.1:${port}`,
    projectId: project.id,
    close: async () => {
      stopRunningTests();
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
      console.log('Sample repositories, demo AI and demo GitHub: nothing leaves this machine. Press Ctrl+C to stop.');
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
