/**
 * Records the demo video and takes the screenshots in docs/media/, from demo mode
 * (sample repositories, demo AI, demo GitHub: nothing leaves this machine).
 *
 *   npm run build && npm run demo:record
 *
 * Needs Playwright's Chromium (npm run setup:browser). ffmpeg, if installed, turns the
 * recording into an MP4; otherwise the WebM is kept.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { chromium, type Locator, type Page } from 'playwright';
import { startDemo } from './demoServer.ts';

const OUT = path.resolve('docs/media');
const SIZE = { width: 1280, height: 800 };
const started = Date.now();

/** A visible cursor, click ripples and a caption bar: video only, hidden for screenshots. */
const OVERLAY = `
(() => {
  const css = document.createElement('style');
  css.textContent = \`
    #demo-cursor { position: fixed; z-index: 2147483647; width: 18px; height: 18px; margin: -9px 0 0 -9px; border-radius: 50%;
      background: rgba(255,182,39,.45); border: 2px solid #FFB627; box-shadow: 0 0 0 2px #0B2E2C; pointer-events: none; transition: left .08s linear, top .08s linear; }
    .demo-ripple { position: fixed; z-index: 2147483646; width: 40px; height: 40px; margin: -20px 0 0 -20px; border-radius: 50%;
      border: 3px solid #FFB627; pointer-events: none; animation: demo-ripple .5s ease-out forwards; }
    @keyframes demo-ripple { from { transform: scale(.3); opacity: 1 } to { transform: scale(1.4); opacity: 0 } }
    #demo-caption { position: fixed; z-index: 2147483645; left: 50%; bottom: 28px; transform: translateX(-50%); max-width: 1000px;
      padding: 12px 22px; border-radius: 14px; background: #FFF6E0; color: #0B2E2C; font: 600 19px/1.4 system-ui, sans-serif;
      box-shadow: 0 10px 30px rgba(0,0,0,.25); text-align: center; pointer-events: none; transition: opacity .25s; }
    #demo-caption:empty { opacity: 0 }
    html.demo-clean #demo-cursor, html.demo-clean #demo-caption, html.demo-clean .demo-ripple { display: none !important }
  \`;
  const add = () => {
    if (document.getElementById('demo-cursor')) return;
    document.head.appendChild(css);
    const c = document.createElement('div'); c.id = 'demo-cursor'; c.style.left = '-50px'; c.style.top = '-50px';
    const cap = document.createElement('div'); cap.id = 'demo-caption';
    document.body.append(c, cap);
    addEventListener('mousemove', (e) => { c.style.left = e.clientX + 'px'; c.style.top = e.clientY + 'px'; }, true);
    addEventListener('mousedown', (e) => {
      const r = document.createElement('div'); r.className = 'demo-ripple';
      r.style.left = e.clientX + 'px'; r.style.top = e.clientY + 'px';
      document.body.appendChild(r); setTimeout(() => r.remove(), 600);
    }, true);
    const saved = sessionStorage.getItem('demo-caption'); if (saved) cap.textContent = saved;
  };
  if (document.body) add(); else addEventListener('DOMContentLoaded', add);
})();
`;

async function caption(page: Page, text: string, holdMs = 2600): Promise<void> {
  await page.evaluate((t) => {
    sessionStorage.setItem('demo-caption', t);
    const el = document.getElementById('demo-caption');
    if (el) el.textContent = t;
  }, text);
  await page.waitForTimeout(holdMs);
}

async function shot(page: Page, name: string, target?: Locator): Promise<void> {
  await page.evaluate(() => document.documentElement.classList.add('demo-clean'));
  await page.waitForTimeout(150);
  const file = path.join(OUT, `${name}.png`);
  // Element shots for cards; full-window shots otherwise (dialogs included, so they keep their context).
  if (target) await target.screenshot({ path: file });
  else await page.screenshot({ path: file });
  console.log(`  ${((Date.now() - started) / 1000).toFixed(1)}s`);
  await page.evaluate(() => document.documentElement.classList.remove('demo-clean'));
  console.log(`  screenshot ${path.relative(process.cwd(), file)}`);
}

async function click(page: Page, target: Locator, pauseMs = 700): Promise<void> {
  await target.scrollIntoViewIfNeeded();
  const box = await target.boundingBox();
  if (box) await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 18 });
  await page.waitForTimeout(250);
  await target.click();
  await page.waitForTimeout(pauseMs);
}

async function waitForRun(page: Page): Promise<void> {
  // Running: the dialog shows a spinner. Finished: no spinner left.
  await page.waitForTimeout(1500);
  await page.waitForFunction(() => !document.querySelector('[role="dialog"] .animate-spin'), undefined, { timeout: 120_000, polling: 300 });
  await page.waitForTimeout(800);
}

async function main(): Promise<void> {
  fs.mkdirSync(OUT, { recursive: true });
  const videoDir = fs.mkdtempSync(path.join(OUT, '.video-'));
  const demo = await startDemo(3101);
  console.log(`Demo running at ${demo.url}`);
  const browser = await chromium.launch({ channel: 'chromium', headless: true });
  const context = await browser.newContext({ viewport: SIZE, deviceScaleFactor: 1, recordVideo: { dir: videoDir, size: SIZE } });
  await context.addInitScript(OVERLAY);
  const page = await context.newPage();

  try {
    // 1. Dashboard
    await page.goto(demo.url);
    await page.getByText('Acme Shop').first().waitFor();
    await caption(page, 'MergeFalcon: merge many pull requests across repositories, with AI fixing the conflicts.', 3200);
    await shot(page, '01-dashboard');

    // 2. Project setup
    await caption(page, 'Each project is a playbook: stack, environment branches, repositories, team and rules.', 800);
    await click(page, page.getByText('Acme Shop').first(), 1500);
    await shot(page, '02-project-environment');
    const safety = page.locator('fieldset', { hasText: 'Merge safety' });
    await safety.scrollIntoViewIfNeeded();
    await page.mouse.move(400, 500, { steps: 10 });
    await caption(page, 'Human approval is the default: MergeFalcon never pushes to your branch. A test command must pass first.', 3600);
    await shot(page, '03-merge-safety', safety);

    await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'smooth' }));
    await page.waitForTimeout(500);
    await click(page, page.getByRole('tab', { name: 'Teams' }).or(page.getByRole('button', { name: 'Teams' })).first(), 900);
    await caption(page, 'Team members with a GitHub username are asked to review what the AI resolved.', 2600);
    await shot(page, '04-teams');
    await click(page, page.getByRole('tab', { name: 'Project Description' }).or(page.getByRole('button', { name: 'Project Description' })).first(), 900);
    await caption(page, 'The AI reads the project rules before it resolves a conflict.', 2600);
    await shot(page, '05-description');

    // 3. Merge queue from open pull requests
    await click(page, page.getByRole('button', { name: 'Complete Git Merge' }).first(), 1000);
    await caption(page, 'Pick the open pull requests from GitHub. No copy-pasting links.', 600);
    await click(page, page.getByRole('button', { name: /Pick from open pull requests/ }), 1800);
    await shot(page, '06-pick-pull-requests');
    await click(page, page.getByRole('button', { name: /Select all/ }), 500);
    await click(page, page.getByRole('button', { name: /in this order/ }), 900);
    await caption(page, 'Four pull requests in two repositories, merged in order into development.', 2600);
    await shot(page, '07-merge-queue');
    await caption(page, 'Start the queue…', 300);
    await click(page, page.getByRole('button', { name: /^Merge \d+ in order$/ }), 1000);
    await caption(page, 'Each one: fetch, open the pull request, merge in a temporary worktree, validate, run the tests.', 400);
    await waitForRun(page);
    await caption(page, 'Done. The conflict in #13 was resolved by the AI and validated. Nothing was pushed to development.', 3200);
    await shot(page, '08-run-result');
    const conflictCard = page.getByRole('dialog').getByText('src/pricing.js').first();
    if (await conflictCard.count()) {
      await conflictCard.scrollIntoViewIfNeeded();
      await page.waitForTimeout(400);
      await caption(page, 'For every file: what each branch intended, the confidence, and a new pull request to approve.', 3600);
      await shot(page, '09-conflict-resolution');
    }
    await page.keyboard.press('Escape');
    await page.waitForTimeout(800);

    // 4. AI review
    await click(page, page.getByRole('button', { name: 'AI review' }).first(), 900);
    await click(page, page.getByRole('button', { name: /Pick from open pull requests/ }), 1600);
    await click(page, page.getByRole('dialog').getByText('Discount codes (max 50%)'), 400);
    await click(page, page.getByRole('button', { name: /in this order/ }), 600);
    const repoSelect = page.locator('#review-repo');
    if (await repoSelect.count()) await repoSelect.selectOption({ label: 'api' }).catch(() => undefined);
    await caption(page, 'AI review: findings by severity, with a fix for each. Post them on GitHub only if you want.', 400);
    await click(page, page.getByRole('dialog').getByRole('button', { name: /^Review( \d+)?$/ }), 800);
    await waitForRun(page);
    await page.waitForTimeout(1500);
    await shot(page, '10-ai-review');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(700);

    // 5. Activity and settings
    await page.getByText('Activity').scrollIntoViewIfNeeded();
    await caption(page, 'Every run is kept with its full log, under Activity.', 2400);
    await shot(page, '11-activity');
    await click(page, page.getByRole('button', { name: 'Settings' }).or(page.getByRole('link', { name: 'Settings' })).first(), 1200);
    const gh = page.locator('section', { hasText: 'GitHub login' });
    await gh.scrollIntoViewIfNeeded();
    await caption(page, 'Connect GitHub with a browser sign-in or a fine-grained token. Keys are encrypted on your machine.', 3400);
    await shot(page, '12-github-login', gh);
    await caption(page, 'MergeFalcon: open source, runs only on your machine. npm run demo to try it in a minute.', 3400);
  } finally {
    const video = page.video();
    await context.close();
    await browser.close();
    await demo.close();
    if (video) {
      const webm = path.join(OUT, 'mergefalcon-demo.webm');
      fs.renameSync(await video.path(), webm);
      try {
        execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', webm, '-c:v', 'libx264', '-preset', 'slow', '-crf', '30', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', path.join(OUT, 'mergefalcon-demo.mp4')]);
        execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-ss', '3', '-i', webm, '-frames:v', '1', path.join(OUT, 'video-poster.png')]);
        fs.rmSync(webm);
        console.log('  video docs/media/mergefalcon-demo.mp4');
      } catch {
        console.log('  video docs/media/mergefalcon-demo.webm (install ffmpeg for an MP4)');
      }
    }
    fs.rmSync(videoDir, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
