/**
 * Automated merges, pull requests and AI reviews across the git repositories of a project.
 *
 * A "source" is a branch on origin or a GitHub pull request link. Repositories that don't have
 * the source are skipped, so one project can hold a frontend, a backend and several services.
 *
 * Per repository:
 *   fetch → check both branches on origin → open (or reuse) a GitHub PR → analyse the changes →
 *   merge the source into the target in a temporary worktree → resolve conflicts with AI →
 *   validate → commit → push the target branch → GitHub marks the PR as merged.
 *
 * The work happens in a throwaway `git worktree`, so the user's own checkout (current branch,
 * uncommitted files) is never touched. Nothing is pushed unless every check passed, and the push
 * is a normal fast-forward push: it never forces.
 */
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { MergeStep, PrReview, RepoMergeResult, ResolvedConflict, ReviewFinding } from './projectStore.ts';

export const MAX_CONFLICT_FILES = 25;
const MAX_CONFLICT_FILE_CHARS = 60_000;
const MAX_DIFF_CHARS = 16_000;
const MAX_REVIEW_DIFF_CHARS = 60_000;
/** What redactSecrets puts in place of a secret. */
const MASKED_SECRET_RE = /\[REDACTED_(?:PRIVATE_KEY|KEY)\]|AKIA_REDACTED/g;
const CONFLICT_MARKER_RE = /^(<{7}( |$)|={7}$|>{7}( |$)|\|{7}( |$))/m;

// ---------------------------------------------------------------- git plumbing

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Environment for git and the test command: the key that encrypts saved secrets stays in this process. */
function childEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  delete env['CONFIG_ENCRYPTION_KEY'];
  return env;
}

/** Hides credentials saved inside a URL, e.g. https://user:token@github.com/… */
export function stripUrlCredentials(text: string): string {
  return text.replace(/(https?:\/\/)[^/\s@]+@/gi, '$1');
}

/**
 * Git hooks are always off. With core.hooksPath inside the repository (husky and similar), the
 * hooks come from the branch being merged, so a pull request could run its own code here.
 */
const NO_HOOKS = ['-c', 'core.hooksPath=/dev/null'];
/** File names as they are (café.txt), not quoted and escaped. */
const PLAIN_NAMES = ['-c', 'core.quotePath=false'];

export function git(cwd: string, args: string[], opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<GitResult> {
  return new Promise((resolve) => {
    execFile(
      'git',
      [...NO_HOOKS, ...PLAIN_NAMES, ...args],
      {
        cwd,
        timeout: opts.timeoutMs ?? 120_000,
        signal: opts.signal,
        maxBuffer: 32 * 1024 * 1024,
        // Never stop to ask for a password or open an editor: fail instead.
        env: childEnv({ GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true', GIT_MERGE_AUTOEDIT: 'no' }),
      },
      (err, stdout, stderr) => {
        const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0;
        resolve({ code, stdout: String(stdout), stderr: stripUrlCredentials(String(stderr)) });
      }
    );
  });
}

// ---------------------------------------------------------------- cancelling

export class RunCancelledError extends Error {
  constructor() {
    super('You cancelled this run.');
  }
}

function stopIfCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new RunCancelledError();
}

/** Waits for `work` (the AI, the GitHub window), but no longer than until the run is cancelled. */
async function untilCancelled<T>(signal: AbortSignal | undefined, work: Promise<T>): Promise<T> {
  if (!signal) return work;
  let onAbort = () => {};
  const cancelled = new Promise<never>((_, reject) => {
    onAbort = () => reject(new RunCancelledError());
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  work.catch(() => undefined); // it may still fail after nobody waits for it
  try {
    return await Promise.race([work, cancelled]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

async function gitOk(cwd: string, args: string[], what: string, opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<string> {
  const r = await git(cwd, args, opts);
  stopIfCancelled(opts?.signal);
  if (r.code !== 0) {
    throw new Error(`${what} failed: ${(r.stderr || r.stdout).trim().split('\n').slice(-3).join(' ') || `exit ${r.code}`}`);
  }
  return r.stdout;
}

export function isValidBranchName(branch: string): boolean {
  if (!branch || branch.length > 200) return false;
  if (branch.startsWith('-') || branch.endsWith('.') || branch.includes('..') || branch === '@') return false;
  if (branch.split('/').some((part) => !part || part.startsWith('.') || part.endsWith('.lock'))) return false;
  // Letters of any language and the punctuation git allows, except characters that are special to a shell.
  return /^[\p{L}\p{M}\p{N}._/#+@=%-]+$/u.test(branch);
}

export function hasConflictMarkers(content: string): boolean {
  return CONFLICT_MARKER_RE.test(content);
}

/** owner/repo for a GitHub remote URL (https or ssh), else null. */
export function parseGithubRemote(url: string): { owner: string; repo: string } | null {
  const m = url.trim().match(/^(?:https:\/\/(?:[^@/]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/);
  return m ? { owner: m[1], repo: m[2] } : null;
}

// ---------------------------------------------------------------- repository discovery

export interface DiscoveredRepo {
  /** Relative to the project folder; '.' for the folder itself. */
  path: string;
  name: string;
  remoteUrl: string;
}

function isGitRepo(dir: string): boolean {
  return fs.existsSync(path.join(dir, '.git'));
}

/** Git repositories in the project folder: the folder itself and up to two levels below it. */
export async function discoverRepositories(projectPath: string): Promise<DiscoveredRepo[]> {
  const found: string[] = [];
  const skip = new Set(['node_modules', '.git', 'vendor', 'Pods', 'build', 'dist', '.next', 'target']);
  const walk = (dir: string, depth: number) => {
    if (isGitRepo(dir)) found.push(dir);
    if (depth >= 2) return;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.isDirectory() && !e.name.startsWith('.') && !skip.has(e.name)) walk(path.join(dir, e.name), depth + 1);
    }
  };
  walk(projectPath, 0);
  const repos: DiscoveredRepo[] = [];
  for (const dir of found.slice(0, 50)) {
    const rel = path.relative(projectPath, dir) || '.';
    const remote = await git(dir, ['remote', 'get-url', 'origin'], { timeoutMs: 5000 });
    repos.push({
      path: rel,
      name: rel === '.' ? path.basename(projectPath) : rel,
      remoteUrl: remote.code === 0 ? stripUrlCredentials(remote.stdout.trim()) : '',
    });
  }
  return repos;
}

/** Resolves a stored relative repo path, refusing anything that escapes the project folder. */
export function resolveRepoPath(projectPath: string, rel: string): string {
  const abs = path.resolve(projectPath, rel);
  const relCheck = path.relative(projectPath, abs);
  if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
    throw new Error(`Repository "${rel}" is outside the project folder.`);
  }
  return abs;
}

/** Branch names on origin for the given repositories (optionally fetching first). */
export async function listRemoteBranches(repoPaths: string[], fetchFirst: boolean): Promise<string[]> {
  const all = new Set<string>();
  for (const repo of repoPaths) {
    if (fetchFirst) await git(repo, ['fetch', 'origin', '--prune', '--quiet'], { timeoutMs: 30_000 });
    const r = await git(repo, ['for-each-ref', '--format=%(refname:strip=3)', 'refs/remotes/origin/'], { timeoutMs: 10_000 });
    if (r.code !== 0) continue;
    for (const b of r.stdout.split('\n').map((s) => s.trim())) if (b && b !== 'HEAD') all.add(b);
  }
  return [...all].sort();
}

// ---------------------------------------------------------------- GitHub pull requests

/** Opens pull requests on GitHub. MergeFalcon uses the signed-in browser (server/githubBrowser.ts). */
export interface PullRequestProvider {
  ensurePullRequest: (p: {
    owner: string;
    repo: string;
    source: string;
    target: string;
    title: string;
    body: string;
    log: (level: MergeStep['level'], message: string) => void;
  }) => Promise<{ number: number; url: string; created: boolean }>;
  isMerged: (owner: string, repo: string, number: number) => Promise<boolean | null>;
  /** The open pull request for source → target, if there is one (never creates one). */
  findOpenPullRequest: (owner: string, repo: string, source: string, target: string) => Promise<{ number: number; url: string } | null>;
  /** Posts a comment on a pull request. False when it could not be posted. */
  commentOnPullRequest: (owner: string, repo: string, number: number, body: string) => Promise<boolean>;
  /** Open pull requests, oldest first, optionally only those into `target`. */
  /** The branch a pull request merges into on GitHub; null when it can't tell. */
  pullRequestTarget?: (owner: string, repo: string, number: number) => Promise<string | null>;
  listOpenPullRequests?: (owner: string, repo: string, target?: string) => Promise<OpenPullRequest[]>;
}

export interface OpenPullRequest {
  number: number;
  url: string;
  title: string;
  author: string;
  source: string;
  target: string;
  draft: boolean;
}

/** GitHub refuses pull request descriptions and comments over 65,536 characters. */
export const MAX_GITHUB_BODY = 65_000;
const MAX_DIFF_STAT_CHARS = 8_000;

/** The file list, cut in the middle when a change touches very many files; the totals line is kept. */
export function shortDiffStat(stat: string): string {
  if (stat.length <= MAX_DIFF_STAT_CHARS) return stat;
  const lines = stat.split('\n');
  const shown: string[] = [];
  let size = 0;
  for (const line of lines.slice(0, -1)) {
    if ((size += line.length + 1) > MAX_DIFF_STAT_CHARS) break;
    shown.push(line);
  }
  return [...shown, ` … and ${lines.length - 1 - shown.length} more files`, lines[lines.length - 1]].join('\n');
}

function prBody(source: string, target: string, analysis: string, mergingNow: boolean): string {
  return [
    mergingNow
      ? `Opened by MergeFalcon to merge \`${source}\` into \`${target}\`. MergeFalcon merges it, resolving any conflicts with AI, and pushes \`${target}\`; GitHub then marks this pull request as merged. If the AI is not confident about a conflict, it opens a pull request for review instead.`
      : `Opened by MergeFalcon: \`${source}\` into \`${target}\`.`,
    analysis ? `### Changes\n\n${analysis}` : '',
  ].filter(Boolean).join('\n\n');
}

// ---------------------------------------------------------------- AI hooks

export interface ConflictContext {
  file: string;
  sourceBranch: string;
  targetBranch: string;
  conflicted: string;
  base: string | null;
  target: string | null;
  source: string | null;
  sourceCommits: string[];
  targetCommits: string[];
  projectContext: string;
}

export interface ConflictResolution {
  resolvedContent: string;
  explanation: string;
  confidence: string;
}

export interface ChangeSummaryContext {
  sourceBranch: string;
  targetBranch: string;
  commits: string[];
  diffStat: string;
  diff: string;
  projectContext: string;
}

export interface ReviewContext extends ChangeSummaryContext {
  /** The diff was cut to fit; the review covers only what was sent. */
  truncated: boolean;
}

export interface MergeAi {
  resolveConflict: (ctx: ConflictContext) => Promise<ConflictResolution>;
  summarizeChanges: (ctx: ChangeSummaryContext) => Promise<string>;
  reviewChanges: (ctx: ReviewContext) => Promise<Omit<PrReview, 'truncated'>>;
}

// ---------------------------------------------------------------- validation

/** Checks a resolved file: no conflict markers, and well-formed when the type is easy to check. */
export async function validateResolvedFile(worktree: string, file: string, content: string): Promise<string | null> {
  if (hasConflictMarkers(content)) return 'conflict markers are still in the file';
  const ext = path.extname(file).toLowerCase();
  if (ext === '.json' && !file.endsWith('tsconfig.json') && !file.endsWith('.jsonc')) {
    try {
      JSON.parse(content);
    } catch (e) {
      return `not valid JSON (${e instanceof Error ? e.message : 'parse error'})`;
    }
  }
  if (['.js', '.mjs', '.cjs'].includes(ext)) {
    const r = await runChecker(process.execPath, ['--check', path.join(worktree, file)]);
    if (r.code !== 0) return `JavaScript syntax error: ${firstLines(r.stderr)}`;
    return null;
  }
  const checker = SYNTAX_CHECKERS[ext];
  if (checker) {
    const r = await runChecker(checker.cmd, checker.args(path.join(worktree, file)));
    if (r.missing) return null; // the tool isn't installed here: skip, the test command still runs
    if (r.code !== 0) return `${checker.name} syntax error: ${firstLines(r.stderr || r.stdout)}`;
  }
  return null;
}

// parse_stream only parses. load_stream would also build the Ruby objects a file asks for (!ruby/object), which can run code.
const YAML_PARSE = 'YAML.parse_stream(File.read(ARGV[0]))';

/** Syntax checks that need a language tool; skipped when the tool isn't installed. */
const SYNTAX_CHECKERS: Record<string, { name: string; cmd: string; args: (file: string) => string[] }> = {
  '.py': { name: 'Python', cmd: 'python3', args: (f) => ['-I', '-c', 'import ast,sys; ast.parse(open(sys.argv[1], encoding="utf-8").read(), sys.argv[1])', f] },
  '.php': { name: 'PHP', cmd: 'php', args: (f) => ['-l', f] },
  '.rb': { name: 'Ruby', cmd: 'ruby', args: (f) => ['-c', f] },
  '.sh': { name: 'Shell', cmd: 'sh', args: (f) => ['-n', f] },
  '.bash': { name: 'Bash', cmd: 'bash', args: (f) => ['-n', f] },
  '.yml': { name: 'YAML', cmd: 'ruby', args: (f) => ['-ryaml', '-e', YAML_PARSE, f] },
  '.yaml': { name: 'YAML', cmd: 'ruby', args: (f) => ['-ryaml', '-e', YAML_PARSE, f] },
};

function firstLines(text: string): string {
  return text.trim().split('\n').slice(0, 4).join(' ');
}

function runChecker(cmd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string; missing: boolean }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 20_000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      const e = err as (Error & { code?: unknown }) | null;
      resolve({ code: e ? 1 : 0, stdout: String(stdout), stderr: String(stderr), missing: e?.code === 'ENOENT' });
    });
  });
}

// ---------------------------------------------------------------- sources

/** What to merge, open or review: a branch on origin, or an existing GitHub pull request. */
export type SourceSpec =
  | { kind: 'branch'; branch: string }
  | { kind: 'pr'; owner: string; repo: string; number: number };

const PR_URL_RE = /^https:\/\/github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/pull\/(\d{1,9})(?:[/?#].*)?$/;

/** A branch name, or a pull request link like https://github.com/acme/shop/pull/12. */
export function parseSourceSpec(text: string): SourceSpec | null {
  const t = text.trim();
  const m = t.match(PR_URL_RE);
  if (m) return { kind: 'pr', owner: m[1], repo: m[2], number: Number(m[3]) };
  return isValidBranchName(t) ? { kind: 'branch', branch: t } : null;
}

export function sourceLabel(s: SourceSpec): string {
  return s.kind === 'branch' ? s.branch : `${s.owner}/${s.repo}#${s.number}`;
}

// ---------------------------------------------------------------- shared steps

type Log = (level: MergeStep['level'], message: string) => void;

interface Prepared {
  src: string;
  tgt: string;
  ghRepo: { owner: string; repo: string } | null;
  /** For messages: the branch name, or "pull request #12". */
  name: string;
  prNumber?: number;
  prUrl?: string;
  upToDate: boolean;
}

async function show(worktree: string, spec: string): Promise<string | null> {
  const r = await git(worktree, ['show', spec]);
  return r.code === 0 ? r.stdout : null;
}

async function subjects(cwd: string, range: string, file?: string): Promise<string[]> {
  const args = ['log', '--format=%s', '-n', '30', range];
  if (file) args.push('--', file);
  const r = await git(cwd, args);
  return r.code === 0 ? r.stdout.split('\n').filter(Boolean) : [];
}

/** Fetches and resolves source and target. `{ skip }` when the source isn't in this repository. */
async function prepareRepository(repoPath: string, source: SourceSpec, target: string, log: Log, signal?: AbortSignal): Promise<Prepared | { skip: string }> {
  if (!fs.existsSync(path.join(repoPath, '.git'))) throw new Error('This folder is not a git repository.');
  // The URL as configured (not rewritten by url.*.insteadOf), to recognise GitHub repositories.
  const remote = await git(repoPath, ['config', '--get', 'remote.origin.url']);
  if (remote.code !== 0) throw new Error('The repository has no "origin" remote.');
  const ghRepo = parseGithubRemote(remote.stdout.trim());

  if (source.kind === 'pr') {
    const same = ghRepo && ghRepo.owner.toLowerCase() === source.owner.toLowerCase() && ghRepo.repo.toLowerCase() === source.repo.toLowerCase();
    if (!same) return { skip: `${sourceLabel(source)} belongs to another repository` };
  }

  log('info', 'Fetching the latest changes from origin');
  await gitOk(repoPath, ['fetch', 'origin', '--prune'], 'git fetch', { timeoutMs: 180_000, signal });

  const tgt = `refs/remotes/origin/${target}`;
  let src: string;
  let name: string;
  const prepared: Partial<Prepared> = {};
  if (source.kind === 'branch') {
    src = `refs/remotes/origin/${source.branch}`;
    name = source.branch;
    if ((await git(repoPath, ['rev-parse', '--verify', '--quiet', src])).code !== 0) {
      return { skip: `no branch "${source.branch}" in this repository` };
    }
  } else {
    src = `refs/mergefalcon/pull/${source.number}`;
    name = `pull request #${source.number}`;
    const f = await git(repoPath, ['fetch', 'origin', `+refs/pull/${source.number}/head:${src}`], { timeoutMs: 120_000, signal });
    stopIfCancelled(signal);
    if (f.code !== 0) throw new Error(`Pull request #${source.number} was not found on GitHub.`);
    prepared.prNumber = source.number;
    prepared.prUrl = `https://github.com/${ghRepo!.owner}/${ghRepo!.repo}/pull/${source.number}`;
  }
  if ((await git(repoPath, ['rev-parse', '--verify', '--quiet', tgt])).code !== 0) {
    throw new Error(`Branch "${target}" does not exist on origin.`);
  }
  const upToDate = (await git(repoPath, ['merge-base', '--is-ancestor', src, tgt])).code === 0;
  return { ...prepared, src, tgt, ghRepo, name, upToDate };
}

/** Commits and diff stat, plus an AI summary when the project has AI change analysis turned on. */
async function describeChanges(
  repoPath: string,
  prep: Prepared,
  target: string,
  opts: { ai: MergeAi | null; aiAnalysis: boolean; projectContext: string; signal?: AbortSignal },
  log: Log
): Promise<{ commits: string[]; diffStat: string; text: string }> {
  const commits = await subjects(repoPath, `${prep.tgt}..${prep.src}`);
  const diffStat = shortDiffStat((await git(repoPath, ['diff', '--stat', `${prep.tgt}...${prep.src}`])).stdout.trim());
  log('info', `${commits.length} commit(s). ${diffStat.split('\n').pop()?.trim() ?? ''}`);
  const plain = `${commits.length} commit(s):\n${commits.slice(0, 15).map((c) => `- ${c}`).join('\n')}\n\n${diffStat}`;
  if (!opts.ai || !opts.aiAnalysis) return { commits, diffStat, text: plain };
  try {
    const diff = (await git(repoPath, ['diff', `${prep.tgt}...${prep.src}`])).stdout.slice(0, MAX_DIFF_CHARS);
    const text = await untilCancelled(opts.signal, opts.ai.summarizeChanges({
      sourceBranch: prep.name, targetBranch: target, commits, diffStat, diff, projectContext: opts.projectContext,
    }));
    log('info', 'AI analysed the changes');
    return { commits, diffStat, text };
  } catch (e) {
    stopIfCancelled(opts.signal);
    log('warning', `AI analysis skipped: ${e instanceof Error ? e.message : 'error'}`);
    return { commits, diffStat, text: plain };
  }
}

function baseResult(label: string, source: SourceSpec): RepoMergeResult {
  return { repo: label, source: sourceLabel(source), status: 'failed', conflicts: [] };
}

function skipped(result: RepoMergeResult, reason: string, log: Log): RepoMergeResult {
  result.status = 'skipped';
  result.skippedReason = reason;
  log('info', `Skipped: ${reason}`);
  return result;
}

/** Adds a warning when the pull request merges into another branch on GitHub than this run does. */
async function checkPullRequestTarget(
  result: RepoMergeResult,
  source: SourceSpec,
  target: string,
  provider: PullRequestProvider | null,
  log: Log,
  signal?: AbortSignal
): Promise<void> {
  if (source.kind !== 'pr' || !provider?.pullRequestTarget) return;
  const actual = await untilCancelled(signal, provider.pullRequestTarget(source.owner, source.repo, source.number).catch(() => null));
  if (!actual) return log('info', `Could not check which branch pull request #${source.number} merges into on GitHub`);
  if (actual === target) return;
  result.prTarget = actual;
  log('warning', `Pull request #${source.number} merges into ${actual} on GitHub, not ${target}`);
}

function failed(result: RepoMergeResult, e: unknown, log: Log): RepoMergeResult {
  result.status = 'failed';
  result.error = e instanceof Error ? e.message : String(e);
  if (e instanceof RunCancelledError && result.resolutionBranch) result.error += ` The branch ${result.resolutionBranch} is already on origin; no pull request was opened from it.`;
  log('error', result.error);
  return result;
}

// ---------------------------------------------------------------- the merge

/**
 * A queue in Human approval mode never moves the target, so the merges of earlier sources are kept
 * here: the next source is merged on top of them, and conflicts between the sources show up.
 */
export interface MergeStack {
  /** The last merge commit; null until a source has been merged. */
  commit: string | null;
  /** What to merge first to land `commit`: earlier sources, or the AI-resolved pull request that holds them. */
  sources: string[];
}

export interface MergeRepoParams {
  repoPath: string;
  repoLabel: string;
  source: SourceSpec;
  targetBranch: string;
  projectContext: string;
  ai: MergeAi | null;
  /** Send the diff to the AI for a change summary (off: AI is used only for conflicts). */
  aiAnalysis: boolean;
  pullRequests: PullRequestProvider | null;
  /**
   * 'review' (default): nothing is pushed to the target. AI-resolved conflicts go to a new branch
   * and pull request for a person to approve and merge on GitHub. 'direct': push the merge to the target.
   */
  mode: MergeMode;
  /**
   * What earlier sources in this run add to the target without being pushed to it. In direct mode it
   * stays empty until one has to wait for a person; the sources after it then wait too.
   */
  stack?: MergeStack;
  /** Shell command run on the merged result before anything is pushed (e.g. "npm ci && npm test"). */
  testCommand?: string;
  /** GitHub usernames to mention for review on the pull requests MergeFalcon opens. */
  reviewers?: string[];
  /** Aborted when the user cancels the run. A push that has started is always finished. */
  signal?: AbortSignal;
  log: Log;
}

export type MergeMode = 'review' | 'direct';

const TEST_TIMEOUT_MS = 15 * 60_000;

const runningTests = new Set<() => void>();

/** Stops test commands that are still running; called when the server stops. */
export function stopRunningTests(): void {
  for (const stop of runningTests) stop();
}

/** Runs the project's test command in the merged worktree. Throws (nothing pushed) when it fails. */
async function runTestCommand(worktree: string, command: string, log: Log, signal?: AbortSignal): Promise<void> {
  stopIfCancelled(signal);
  log('info', `Running the test command on the merged result: ${command}`);
  const out = await new Promise<{ code: number; output: string; timedOut: boolean }>((resolve) => {
    // Its own process group, so stopping it also stops what it started (npm, test runners, servers).
    const child = spawn('/bin/sh', ['-c', command], { cwd: worktree, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: childEnv({ CI: '1', GIT_TERMINAL_PROMPT: '0' }) });
    let output = '';
    let timedOut = false;
    const keep = (chunk: Buffer) => {
      output = (output + String(chunk)).slice(-64_000);
    };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    const stop = () => {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch {
        // already gone
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, TEST_TIMEOUT_MS);
    runningTests.add(stop);
    signal?.addEventListener('abort', stop, { once: true });
    const finish = (code: number) => {
      clearTimeout(timer);
      runningTests.delete(stop);
      signal?.removeEventListener('abort', stop);
      resolve({ code, output: output.trim(), timedOut });
    };
    child.on('error', (e) => {
      output += e.message;
      finish(1);
    });
    child.on('close', (code) => finish(code ?? 1));
  });
  stopIfCancelled(signal);
  if (out.code === 0) {
    log('success', 'Test command passed');
    return;
  }
  const tail = out.output.split('\n').filter(Boolean).slice(-15).join('\n');
  if (tail) log('error', tail);
  throw new Error(
    out.timedOut
      ? 'The test command took longer than 15 minutes. Nothing was pushed.'
      : `The test command failed on the merged result (exit ${out.code}). Nothing was pushed.`
  );
}

function reviewerLine(reviewers: string[] | undefined): string {
  return reviewers?.length ? `\n\nPlease review: ${reviewers.map((r) => `@${r}`).join(' ')}` : '';
}

function branchSlug(text: string): string {
  return text.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'source';
}

function stamp(): string {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-');
}

const MAX_RESOLUTION_DIFF_CHARS = 20_000;

async function fileDiff(worktree: string, from: string, file: string): Promise<string> {
  const r = await git(worktree, ['--literal-pathspecs', 'diff', '--no-color', '--no-ext-diff', '--no-textconv', from, 'HEAD', '--', file]);
  // Only the hunks: the lines before the first @@ repeat the file name.
  const hunks = r.stdout.slice(Math.max(0, r.stdout.search(/^@@ /m))).trimEnd();
  if (hunks.length <= MAX_RESOLUTION_DIFF_CHARS) return hunks;
  return `${hunks.slice(0, hunks.lastIndexOf('\n', MAX_RESOLUTION_DIFF_CHARS))}\n… the rest is too long to show here`;
}

function addToStack(stack: MergeStack | undefined, commit: string, name: string): void {
  if (!stack) return;
  stack.commit = commit;
  stack.sources.push(name);
}

export async function mergeRepository(p: MergeRepoParams): Promise<RepoMergeResult> {
  const { repoPath, targetBranch: target, log } = p;
  const result = baseResult(p.repoLabel, p.source);
  let worktree: string | null = null;
  let mode: MergeMode = p.mode === 'direct' && p.stack?.commit ? 'review' : p.mode;

  try {
    const prep = await prepareRepository(repoPath, p.source, target, log, p.signal);
    if ('skip' in prep) return skipped(result, prep.skip, log);
    const { src, tgt, ghRepo, name } = prep;
    result.prNumber = prep.prNumber;
    result.prUrl = prep.prUrl;
    if (prep.upToDate) {
      log('success', `${target} already contains every commit from ${name}; nothing to merge`);
      result.status = 'up_to_date';
      return result;
    }
    await checkPullRequestTarget(result, p.source, target, p.pullRequests, log, p.signal);
    if (result.prTarget && mode === 'direct') {
      throw new Error(`${name} merges into ${result.prTarget} on GitHub, so it was not pushed to ${target}. Choose ${result.prTarget} as the target, or change the pull request's target on GitHub.`);
    }

    // 1. Describe the changes
    result.analysis = (await describeChanges(repoPath, prep, target, p, log)).text;

    // 2. Pull request (required for GitHub repositories)
    if (p.source.kind === 'pr') {
      log('info', `Merging existing pull request #${p.source.number}`);
    } else if (ghRepo) {
      if (!p.pullRequests) throw new Error('Sign in to GitHub in Settings > GitHub login, then run the merge again.');
      log('info', 'Opening the pull request on GitHub');
      let pr: { number: number; url: string; created: boolean };
      try {
        pr = await untilCancelled(p.signal, p.pullRequests.ensurePullRequest({
          owner: ghRepo.owner, repo: ghRepo.repo, source: p.source.branch, target,
          title: `Merge ${p.source.branch} into ${target}`,
          body: prBody(p.source.branch, target, result.analysis, mode === 'direct') + (mode === 'review' ? reviewerLine(p.reviewers) : ''),
          log,
        }));
      } catch (e) {
        stopIfCancelled(p.signal);
        throw new Error(`The pull request could not be opened, so nothing was merged: ${e instanceof Error ? e.message : 'unknown error'}`);
      }
      result.prNumber = pr.number;
      result.prUrl = pr.url;
      log('success', `${pr.created ? 'Created' : 'Using open'} pull request #${pr.number}`);
    } else {
      log('info', 'Origin is not on GitHub, so there is no pull request. Merging with git only.');
    }

    // 3. Merge in a throwaway worktree
    stopIfCancelled(p.signal);
    worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'mergefalcon-merge-'));
    const stacked = mode === 'review' && p.stack?.commit ? p.stack : null;
    const earlier = stacked ? stacked.sources.join(', ') : '';
    await gitOk(repoPath, ['worktree', 'add', '--detach', worktree, stacked?.commit ?? tgt], 'Creating a temporary worktree');
    const identity: string[] = [];
    if (!(await git(worktree, ['config', 'user.email'])).stdout.trim()) {
      identity.push('-c', 'user.name=MergeFalcon', '-c', 'user.email=mergefalcon@localhost');
    }
    const message = p.source.kind === 'pr' ? `Merge pull request #${p.source.number} into ${target}` : `Merge branch '${p.source.branch}' into ${target}`;
    if (stacked && (await git(worktree, ['merge-base', '--is-ancestor', tgt, 'HEAD'])).code !== 0) {
      // Someone pushed to the target while the queue was running.
      const catchUp = await git(worktree, [...identity, 'merge', '--no-edit', '-m', `Merge ${target} into the queue`, tgt]);
      if (catchUp.code !== 0) throw new Error(`${target} changed while this queue ran, and conflicts with ${earlier}. Run the queue again.`);
    }
    const start = (await gitOk(worktree, ['rev-parse', 'HEAD'], 'Reading the starting commit')).trim();
    log('info', `Merging ${name} into ${target}`);
    if (stacked) log('info', `On top of ${earlier}, which came first in this queue`);
    const merge = await git(worktree, [...identity, 'merge', '--no-ff', '--no-edit', '-m', message, src]);

    if (merge.code !== 0) {
      const unmerged = (await git(worktree, ['diff', '--name-only', '--diff-filter=U', '-z'])).stdout.split('\0').filter(Boolean);
      if (unmerged.length === 0) throw new Error(`git merge failed: ${(merge.stderr || merge.stdout).trim()}`);
      log('warning', `${unmerged.length} file(s) conflict: ${unmerged.join(', ')}`);
      if (!p.ai) throw new Error('Conflicts need AI to resolve. Add and activate an AI provider in Settings, then run the merge again.');
      if (unmerged.length > MAX_CONFLICT_FILES) {
        throw new Error(`${unmerged.length} conflicting files is more than MergeFalcon resolves automatically (${MAX_CONFLICT_FILES}). Merge this one by hand.`);
      }

      const mergeBase = (await git(worktree, ['merge-base', start, src])).stdout.trim();
      for (const file of unmerged) {
        // Reading or writing a link would follow it, possibly to a file outside the repository.
        if (!fs.lstatSync(path.join(worktree, file)).isFile()) {
          throw new Error(`${file} is a symbolic link or submodule, not a regular file; resolve it by hand.`);
        }
        const conflicted = fs.readFileSync(path.join(worktree, file), 'utf8');
        if (conflicted.includes('\0')) throw new Error(`${file} is a binary file; resolve it by hand.`);
        if (conflicted.length > MAX_CONFLICT_FILE_CHARS) throw new Error(`${file} is too large to resolve automatically.`);
        const [base, ours, theirs] = await Promise.all([show(worktree, `:1:${file}`), show(worktree, `:2:${file}`), show(worktree, `:3:${file}`)]);
        if (ours === null || theirs === null) {
          throw new Error(`${file} was deleted on one branch and changed on the other; decide by hand whether to keep it.`);
        }
        log('info', `AI is resolving ${file}`);
        const resolution = await untilCancelled(p.signal, p.ai.resolveConflict({
          file, sourceBranch: name, targetBranch: target, conflicted, base, target: ours, source: theirs,
          sourceCommits: await subjects(worktree, `${mergeBase}..${src}`, file),
          targetCommits: await subjects(worktree, `${mergeBase}..${start}`, file),
          projectContext: p.projectContext,
        }));
        let content = resolution.resolvedContent;
        const masked = content.match(MASKED_SECRET_RE)?.find((m) => !ours.includes(m) && !theirs.includes(m));
        if (masked) throw new Error(`${file} contains a secret that was hidden from the AI, so the AI can't write this file correctly. Resolve it by hand. Nothing was pushed.`);
        if (conflicted.endsWith('\n') && !content.endsWith('\n')) content += '\n';
        fs.writeFileSync(path.join(worktree, file), content);
        const problem = await validateResolvedFile(worktree, file, content);
        if (problem) throw new Error(`AI resolution of ${file} failed validation: ${problem}. Nothing was pushed.`);
        await gitOk(worktree, ['add', '--', file], `Staging ${file}`);
        const kept: ResolvedConflict['kept'] = content === ours ? 'target' : content === theirs ? 'source' : 'both';
        result.conflicts.push({ file, explanation: resolution.explanation, confidence: resolution.confidence, kept });
        log('success', `Resolved ${file} (${resolution.confidence} confidence)`);
        if (kept === 'target') {
          log('warning', `${file}: the AI kept ${target}'s version unchanged. ${name}'s change to this file was not added, because the AI judged ${target} already covers it. Check the explanation below.`);
        } else if (kept === 'source') {
          log('warning', `${file}: the AI took ${name}'s version as is. ${target}'s own change to this file was replaced. Check the explanation below.`);
        }
      }

      const left = (await git(worktree, ['diff', '--name-only', '--diff-filter=U'])).stdout.trim();
      if (left) throw new Error(`Still unresolved: ${left.replace(/\n/g, ', ')}`);
      await gitOk(worktree, [...identity, 'commit', '--no-edit', '-m', `${message}\n\nConflicts resolved by MergeFalcon AI:\n${result.conflicts.map((c) => `- ${c.file}`).join('\n')}`], 'Committing the merge');
      for (const c of result.conflicts) {
        c.diff = { againstTarget: await fileDiff(worktree, start, c.file), againstSource: await fileDiff(worktree, src, c.file) };
      }
      const unsure = result.conflicts.filter((c) => !/^(high|medium)$/i.test(c.confidence.trim()));
      if (mode === 'direct' && unsure.length) {
        mode = 'review';
        log('warning', `The AI is not confident about ${unsure.map((c) => c.file).join(', ')}, so this is not pushed to ${target}. It waits for a person instead.`);
      }
    }

    // 4. Validate the whole merge result
    const markerCheck = await git(worktree, ['grep', '-l', '-E', '^(<{7}|>{7}) ', 'HEAD', '--']);
    const markerFiles = markerCheck.stdout.split('\n').filter(Boolean).map((l) => l.replace(/^HEAD:/, ''));
    const newMarkers = markerFiles.filter((f) => result.conflicts.some((c) => c.file === f));
    if (newMarkers.length) throw new Error(`Conflict markers left in ${newMarkers.join(', ')}. Nothing was pushed.`);
    log('success', 'Validation passed');
    if ((await git(worktree, ['diff', '--quiet', tgt, 'HEAD'])).code === 0) {
      result.noFileChanges = true;
      log('warning', `This merge changes no files in ${target}: everything ${name} adds is already there in some form. It only records the merge in history, so GitHub shows "0 files changed" for the merge commit.`);
    }
    if (p.testCommand?.trim()) await runTestCommand(worktree, p.testCommand.trim(), log, p.signal);
    result.mergeCommit = (await gitOk(worktree, ['rev-parse', 'HEAD'], 'Reading the merge commit')).trim();
    const inOrder = stacked ? ` Merge ${earlier} first.` : '';

    // 5a. Human approval: nothing goes to the target. A person merges on GitHub.
    stopIfCancelled(p.signal);
    if (mode === 'review') {
      if (p.mode === 'direct') result.heldForReview = true;
      if (result.conflicts.length === 0) {
        result.status = 'awaiting_review';
        if (stacked) result.mergeAfter = [...stacked.sources];
        log('success', result.prNumber
          ? `No conflicts. Pull request #${result.prNumber} is ready for your review: merge it on GitHub when you're happy.${inOrder}`
          : `No conflicts. ${name} merges cleanly into ${target}; merge it in your git host when you're happy.${inOrder}`);
        if (result.prTarget) log('warning', `Change the target of pull request #${result.prNumber} to ${target} on GitHub first, or merging it changes ${result.prTarget}.`);
        addToStack(p.stack, result.mergeCommit, name);
        return result;
      }
      const branch = `mergefalcon/${branchSlug(target)}-from-${branchSlug(p.source.kind === 'pr' ? `pr-${p.source.number}` : p.source.branch)}-${stamp()}`;
      log('info', `Pushing the AI-resolved merge to a new branch ${branch} (${target} is not touched)`);
      const pushBranch = await git(worktree, ['push', 'origin', `HEAD:refs/heads/${branch}`], { timeoutMs: 180_000 });
      if (pushBranch.code !== 0) throw new Error(`git push failed: ${(pushBranch.stderr || pushBranch.stdout).trim().split('\n').slice(-3).join(' ')}`);
      result.resolutionBranch = branch;
      if (ghRepo && p.pullRequests) {
        const explain = result.conflicts
          .map((c) => `- \`${c.file}\` (${c.confidence} confidence${c.kept === 'both' ? '' : c.kept === 'target' ? `, kept ${target}'s version` : `, took ${name}'s version`}): ${c.explanation}`)
          .join('\n');
        const pr = await untilCancelled(p.signal, p.pullRequests.ensurePullRequest({
          owner: ghRepo.owner, repo: ghRepo.repo, source: branch, target,
          title: `Merge ${name} into ${target} (conflicts resolved by AI, needs review)`,
          body: [
            `MergeFalcon merged ${result.prUrl ? `${name} (${result.prUrl})` : `\`${name}\``} into \`${target}\` and the AI resolved ${result.conflicts.length} conflicting file(s). **Review the resolutions before merging.** Merging this pull request also completes ${result.prNumber ? `#${result.prNumber}` : 'the original change'}.`,
            stacked ? `**This also contains ${earlier}**, which came first in the same queue. Merge that first, or merge only this pull request to land everything together.` : '',
            `### AI resolutions\n\n${explain}`,
            p.testCommand?.trim() ? `Test command passed on this result: \`${p.testCommand.trim()}\`` : 'No test command is set for this project, so only syntax checks ran. Run your tests before merging.',
          ].filter(Boolean).join('\n\n') + reviewerLine(p.reviewers),
          log,
        }));
        result.resolutionPrNumber = pr.number;
        result.resolutionPrUrl = pr.url;
        log('success', `Opened pull request #${pr.number} with the AI resolution. Review it and merge on GitHub.`);
      } else {
        log('success', `Open a merge request from ${branch} into ${target} in your git host to review and merge it.`);
      }
      result.status = 'awaiting_review';
      if (stacked) result.includes = [...stacked.sources];
      // The original pull request still conflicts on GitHub: what comes next waits on the resolved one, which holds everything so far.
      if (p.stack) p.stack.sources = [];
      addToStack(p.stack, result.mergeCommit, result.resolutionPrNumber ? `pull request #${result.resolutionPrNumber}` : branch);
      return result;
    }

    // 5b. Direct: push the merged target branch (never forced)
    log('info', `Pushing ${target} to origin`);
    const push = await git(worktree, ['push', 'origin', `HEAD:refs/heads/${target}`], { timeoutMs: 180_000 });
    if (push.code !== 0) {
      const why = (push.stderr || push.stdout).trim();
      if (/non-fast-forward|fetch first/i.test(why)) {
        throw new Error(`Someone pushed to ${target} while this merge ran. Run the merge again to include their changes.`);
      }
      if (/protected branch|GH006|required status|review/i.test(why)) {
        throw new Error(`GitHub refused a direct push to the protected branch ${target}. Switch the project to "Human approval" mode (Environment tab) so the merge goes through a pull request.`);
      }
      throw new Error(`git push failed: ${why.split('\n').slice(-3).join(' ')}`);
    }
    log('success', `Pushed merge ${result.mergeCommit.slice(0, 8)} to ${target}`);
    result.status = 'merged';

    // 6. GitHub closes the PR as merged once the target contains its commits
    if (p.pullRequests && ghRepo && result.prNumber) {
      for (let i = 0; i < 4 && !result.prMerged; i++) {
        await new Promise((r) => setTimeout(r, i === 0 ? 1500 : 3000));
        result.prMerged = Boolean(await p.pullRequests.isMerged(ghRepo.owner, ghRepo.repo, result.prNumber).catch(() => null));
      }
      log(result.prMerged ? 'success' : 'info', result.prMerged
        ? `Pull request #${result.prNumber} is marked merged`
        : `Pull request #${result.prNumber} will show as merged once GitHub catches up`);
    }
    return result;
  } catch (e) {
    return failed(result, e, log);
  } finally {
    if (worktree) {
      await git(repoPath, ['worktree', 'remove', '--force', worktree]);
      fs.rmSync(worktree, { recursive: true, force: true });
      await git(repoPath, ['worktree', 'prune']);
    }
  }
}

// ---------------------------------------------------------------- pull request only

export interface OpenPrParams {
  repoPath: string;
  repoLabel: string;
  sourceBranch: string;
  targetBranch: string;
  projectContext: string;
  ai: MergeAi | null;
  aiAnalysis: boolean;
  pullRequests: PullRequestProvider | null;
  signal?: AbortSignal;
  log: Log;
}

/** Opens (or finds) the pull request source → target. Merges and pushes nothing. */
export async function openPullRequest(p: OpenPrParams): Promise<RepoMergeResult> {
  const source: SourceSpec = { kind: 'branch', branch: p.sourceBranch };
  const result = baseResult(p.repoLabel, source);
  const { log, targetBranch: target } = p;
  try {
    const prep = await prepareRepository(p.repoPath, source, target, log, p.signal);
    if ('skip' in prep) return skipped(result, prep.skip, log);
    if (!prep.ghRepo) throw new Error('This repository is not on GitHub, so there is no pull request to open.');
    if (prep.upToDate) {
      log('success', `${target} already contains every commit from ${p.sourceBranch}; no pull request needed`);
      result.status = 'up_to_date';
      return result;
    }
    if (!p.pullRequests) throw new Error('Sign in to GitHub in Settings > GitHub login first.');
    result.analysis = (await describeChanges(p.repoPath, prep, target, p, log)).text;
    log('info', 'Opening the pull request on GitHub');
    stopIfCancelled(p.signal);
    const pr = await untilCancelled(p.signal, p.pullRequests.ensurePullRequest({
      owner: prep.ghRepo.owner, repo: prep.ghRepo.repo, source: p.sourceBranch, target,
      title: `Merge ${p.sourceBranch} into ${target}`, body: prBody(p.sourceBranch, target, result.analysis, false), log,
    }));
    result.prNumber = pr.number;
    result.prUrl = pr.url;
    result.status = 'pr_opened';
    log('success', `${pr.created ? 'Created' : 'Already open:'} pull request #${pr.number}`);
    return result;
  } catch (e) {
    return failed(result, e, log);
  }
}

// ---------------------------------------------------------------- AI review

export interface ReviewParams {
  repoPath: string;
  repoLabel: string;
  source: SourceSpec;
  targetBranch: string;
  projectContext: string;
  ai: MergeAi;
  pullRequests: PullRequestProvider | null;
  /** Also post the review as a comment on the open pull request. */
  postComment: boolean;
  signal?: AbortSignal;
  log: Log;
}

export function reviewMarkdown(review: PrReview, source: string, target: string): string {
  const icon: Record<ReviewFinding['severity'], string> = { High: '🔴', Medium: '🟠', Low: '🟡' };
  const lines = [`## MergeFalcon AI review: ${review.verdict}`, '', `\`${source}\` → \`${target}\``, '', review.summary];
  if (review.findings.length) {
    lines.push('', '### Findings');
    for (const f of review.findings) {
      lines.push('', `${icon[f.severity] ?? '•'} **${f.severity}: ${f.title}**${f.file ? ` (\`${f.file}${f.line ? `:${f.line}` : ''}\`)` : ''}`, '', f.detail);
      if (f.suggestion) lines.push('', `Suggestion: ${f.suggestion}`);
    }
  } else {
    lines.push('', 'No issues found.');
  }
  if (review.truncated) lines.push('', '_The diff was too large to review in full; only the first part was reviewed._');
  return lines.join('\n');
}

/** AI review of source → target. Merges and pushes nothing. */
export async function reviewRepository(p: ReviewParams): Promise<RepoMergeResult> {
  const result = baseResult(p.repoLabel, p.source);
  const { log, targetBranch: target } = p;
  try {
    const prep = await prepareRepository(p.repoPath, p.source, target, log, p.signal);
    if ('skip' in prep) return skipped(result, prep.skip, log);
    result.prNumber = prep.prNumber;
    result.prUrl = prep.prUrl;
    if (prep.upToDate) {
      log('success', `${target} already contains every commit from ${prep.name}; nothing to review`);
      result.status = 'up_to_date';
      return result;
    }
    const commits = await subjects(p.repoPath, `${prep.tgt}..${prep.src}`);
    const diffStat = shortDiffStat((await git(p.repoPath, ['diff', '--stat', `${prep.tgt}...${prep.src}`])).stdout.trim());
    const fullDiff = (await git(p.repoPath, ['diff', `${prep.tgt}...${prep.src}`])).stdout;
    const truncated = fullDiff.length > MAX_REVIEW_DIFF_CHARS;
    log('info', `AI is reviewing ${commits.length} commit(s). ${diffStat.split('\n').pop()?.trim() ?? ''}${truncated ? ' (large diff: only the first part is reviewed)' : ''}`);
    const review = await untilCancelled(p.signal, p.ai.reviewChanges({
      sourceBranch: prep.name, targetBranch: target, commits, diffStat,
      diff: fullDiff.slice(0, MAX_REVIEW_DIFF_CHARS), truncated, projectContext: p.projectContext,
    }));
    result.review = { ...review, truncated };
    result.status = 'reviewed';
    const high = review.findings.filter((f) => f.severity === 'High').length;
    log(high ? 'warning' : 'success', `Review: ${review.verdict}, ${review.findings.length} finding(s)${high ? `, ${high} high` : ''}`);

    if (p.postComment) {
      if (!prep.ghRepo) {
        log('info', 'Not a GitHub repository, so the review is only shown here.');
      } else if (!p.pullRequests) {
        log('warning', 'Sign in to GitHub (Settings > GitHub login) to post reviews on pull requests. The review is shown here.');
      } else {
        const { owner, repo } = prep.ghRepo;
        const pr = prep.prNumber
          ? { number: prep.prNumber, url: prep.prUrl! }
          : await p.pullRequests.findOpenPullRequest(owner, repo, (p.source as { branch: string }).branch, target).catch(() => null);
        if (!pr) {
          log('info', `No open pull request for ${prep.name} → ${target}, so the review is only shown here.`);
        } else {
          result.prNumber = pr.number;
          result.prUrl = pr.url;
          log('info', `Posting the review on pull request #${pr.number}`);
          const posted = await p.pullRequests.commentOnPullRequest(owner, repo, pr.number, reviewMarkdown(result.review, prep.name, target)).catch(() => false);
          result.reviewPosted = posted;
          log(posted ? 'success' : 'warning', posted
            ? `Posted the review on pull request #${pr.number}`
            : `Could not post on pull request #${pr.number} automatically. The review is shown here; copy it if you want it on GitHub.`);
        }
      }
    }
    return result;
  } catch (e) {
    return failed(result, e, log);
  }
}

// ---------------------------------------------------------------- clean up

/**
 * The mergefalcon/* branches on origin whose commits are all in one of the environment branches
 * (their pull request was merged). Deletes them unless dryRun. Never touches any other branch.
 */
export async function cleanupResolutionBranches(
  repoPath: string,
  environmentBranches: string[],
  dryRun: boolean
): Promise<{ merged: string[]; kept: string[]; deleted: string[]; error?: string }> {
  const out = { merged: [] as string[], kept: [] as string[], deleted: [] as string[] };
  const fetched = await git(repoPath, ['fetch', '--prune', 'origin'], { timeoutMs: 120_000 });
  if (fetched.code !== 0) return { ...out, error: `git fetch failed: ${(fetched.stderr || fetched.stdout).trim().split('\n').pop()}` };
  const refs = await git(repoPath, ['for-each-ref', '--format=%(refname:lstrip=3)', 'refs/remotes/origin/mergefalcon/']);
  const branches = refs.stdout.split('\n').map((b) => b.trim()).filter((b) => b.startsWith('mergefalcon/') && isValidBranchName(b));
  for (const branch of branches) {
    let merged = false;
    for (const env of environmentBranches) {
      if ((await git(repoPath, ['merge-base', '--is-ancestor', `refs/remotes/origin/${branch}`, `refs/remotes/origin/${env}`])).code === 0) {
        merged = true;
        break;
      }
    }
    (merged ? out.merged : out.kept).push(branch);
  }
  if (!dryRun) {
    for (const branch of out.merged) {
      const del = await git(repoPath, ['push', 'origin', '--delete', `refs/heads/${branch}`], { timeoutMs: 120_000 });
      if (del.code === 0) out.deleted.push(branch);
    }
  }
  return out;
}
