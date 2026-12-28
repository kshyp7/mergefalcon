/**
 * Records the demo video and takes the screenshots in docs/media/, from demo mode
 * (made-up repositories and a stand-in GitHub: nothing leaves this machine).
 *
 *   npm run build && npm run demo:record
 *
 * Needs Playwright's Chromium (npx playwright install chromium). ffmpeg, if installed, turns the
 * recording into an MP4; otherwise the WebM is kept.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { chromium, type Locator, type Page } from 'playwright';
import { startDemo } from './demoServer.ts';

const OUT = path.resolve('docs/media');
const SIZE = { width: 1280, height: 800 };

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
  process.env['MERGEFALCON_POLL_MS'] = '700'; // the stand-in GitHub needs no long waits
  const videoDir = fs.mkdtempSync(path.join(OUT, '.video-'));
  const demo = await startDemo(3101);
  console.log(`Demo running at ${demo.url}`);
  const browser = await chromium.launch({ channel: 'chromium', headless: true });
  const context = await browser.newContext({ viewport: SIZE, deviceScaleFactor: 1, recordVideo: { dir: videoDir, size: SIZE } });
  await context.addInitScript(OVERLAY);
  const page = await context.newPage();

  try {
    const dialog = page.getByRole('dialog');

    // 1. Dashboard
    await page.goto(demo.url);
    await page.getByText('Acme Shop').first().waitFor();
    await caption(page, 'MergeFalcon: create and merge many GitHub pull requests, across all your repositories.', 3400);
    await shot(page, '01-dashboard');

    // 2. Project
    await click(page, page.getByRole('button', { name: 'Open Acme Shop' }), 1500);
    await caption(page, 'A project is a group of repositories, and the branches you merge into.', 2600);
    await shot(page, '02-project');
    await click(page, page.getByRole('button', { name: /Add repositories/ }), 1500);
    await page.getByRole('heading', { name: 'Environment' }).evaluate((el) => window.scrollTo({ top: el.getBoundingClientRect().top + window.scrollY - 110 }));
    await caption(page, 'Pick repositories from your GitHub account. No folders and no git setup.', 3000);
    await shot(page, '03-environment');
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'smooth' }));
    await page.waitForTimeout(800);

    // 3. Create pull requests
    await click(page, page.getByRole('button', { name: 'Create pull requests' }), 1300);
    await caption(page, 'Create pull requests in bulk: tick repositories, source branches and targets.', 300);
    const pick = async (field: RegExp, options: string[]) => {
      const box = dialog.getByLabel(field).first();
      await click(page, box, 500);
      for (const name of options) await click(page, page.getByRole('option', { name }).first(), 350);
      await click(page, box, 400); // closes the list
    };
    await pick(/^Repositories/, ['acme/shop-web']);
    await pick(/^Source branches/, ['chore/logging', 'feature/dark-mode', 'fix/tax-rounding']);
    await dialog.getByRole('button', { name: /^Create 3 pull requests$/ }).scrollIntoViewIfNeeded();
    await caption(page, 'You see every pull request before it is created.', 3000);
    await dialog.getByLabel(/^Repositories/).first().scrollIntoViewIfNeeded();
    await shot(page, '04-create-pull-requests');
    await click(page, dialog.getByRole('button', { name: /^Create 3 pull requests$/ }), 600);
    await waitForRun(page);
    await caption(page, 'Created. Nothing was merged.', 2600);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(800);

    // 4. Merge pull requests
    await click(page, page.getByRole('button', { name: 'Merge pull requests' }).first(), 1500);
    await dialog.getByText('conflicts', { exact: true }).waitFor();
    await caption(page, 'All open pull requests, by repository. The ones with conflicts are tagged.', 3200);
    await click(page, dialog.getByRole('button', { name: /^Select all \(/ }), 700);
    await shot(page, '05-merge-pull-requests');
    await caption(page, 'They merge in the order you tick them. The arrow opens one on GitHub, to review it.', 3200);
    await click(page, dialog.getByRole('button', { name: /^Merge 8/ }), 900);
    await caption(page, 'Nothing is merged before you confirm the full list.', 2800);
    await shot(page, '06-confirm');
    await click(page, dialog.getByRole('button', { name: /^Yes, merge all 8$/ }), 600);
    await caption(page, 'Each one is checked again just before its turn. GitHub does the merging, so its rules still apply.', 400);
    await waitForRun(page);
    await caption(page, 'Conflicts and missing approvals are skipped and listed for you. The others are merged.', 4200);
    await shot(page, '07-run-result');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(700);

    // 5. Activity and settings
    await page.getByRole('heading', { name: 'Activity' }).scrollIntoViewIfNeeded();
    await caption(page, 'Every run is kept with its log, only on your computer.', 2600);
    await shot(page, '08-activity');
    await click(page, page.getByRole('link', { name: 'Settings', exact: true }), 1200);
    await caption(page, 'Sign in with the GitHub CLI. It is set up for you, and MergeFalcon never sees your token.', 3400);
    await shot(page, '09-github-login');
    await caption(page, 'MergeFalcon: free, open source, and runs only on your machine.', 3200);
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
