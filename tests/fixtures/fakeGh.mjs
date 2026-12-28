#!/usr/bin/env node
// Stands in for the GitHub CLI in tests: the same commands, output and exit codes, no GitHub.
// FAKE_GH_HOME holds its state: "user" (who is signed in), "answer" (what the person did with the code), "calls".
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const home = process.env.FAKE_GH_HOME;
const file = (name) => path.join(home, name);
const read = (name) => (fs.existsSync(file(name)) ? fs.readFileSync(file(name), 'utf8') : null);
fs.appendFileSync(file('calls'), `${JSON.stringify({ args, tokenInEnv: Boolean(process.env.GH_TOKEN || process.env.GITHUB_TOKEN) })}\n`);
const stop = (code, message) => {
  process.stderr.write(`${message}\n`);
  process.exit(code);
};

if (args[0] === '--version') {
  console.log('gh version 9.9.9 (test)');
} else if (args[0] === 'auth' && args[1] === 'login') {
  // "silent": how many more times GitHub never answers.
  const silent = Number(read('silent') ?? 0);
  if (silent > 0) {
    fs.writeFileSync(file('silent'), String(silent - 1));
    await new Promise((r) => setTimeout(r, 60_000));
  }
  process.stderr.write(read('prompt') ?? '\n! First copy your one-time code: AB12-CD34\nOpen this URL to continue in your web browser: https://github.com/login/device\n');
  while (read('answer') === null) await new Promise((r) => setTimeout(r, 25));
  if (read('answer') !== 'approve') stop(1, 'failed to authenticate via web browser: This user denied the request.');
  fs.writeFileSync(file('user'), 'octo');
} else if (args[0] === 'auth' && args[1] === 'logout') {
  fs.rmSync(file('user'));
} else if (args[0] === 'api') {
  if (read('offline')) stop(1, 'error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com');
  if (!read('user')) stop(4, 'To get started with GitHub CLI, please run:  gh auth login');
  const value = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
  const route = args.filter((a, i) => i > 0 && !a.startsWith('-') && !['--hostname', '--method', '-H', '--input', '--jq'].includes(args[i - 1]))[0];
  if (route === 'user') console.log(read('user'));
  else {
    const body = value('--input') === '-' ? fs.readFileSync(0, 'utf8') : undefined;
    const res = await fetch(`${process.env.FAKE_GITHUB_API}/${route}`, { method: value('--method'), body });
    process.stdout.write(`HTTP/2.0 ${res.status} ${res.statusText}\nContent-Type: application/json\r\nX-Test: a: b\r\n\r\n${await res.text()}`);
    if (!res.ok) stop(1, `gh: failed (HTTP ${res.status})`);
  }
} else stop(1, `unknown command ${args.join(' ')}`);
