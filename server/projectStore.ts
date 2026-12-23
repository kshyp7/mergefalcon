import crypto from 'node:crypto';
import { getAppDb } from './appStore.ts';

export const TEAM_ROLES = ['PM', 'Owner', 'Developer', 'DevOps', 'CEO', 'Director', 'QA'] as const;
export type TeamRole = (typeof TEAM_ROLES)[number];

export const FAMILIARITY_LEVELS = ['Strong', 'Moderate', 'Unfamiliar'] as const;
export type Familiarity = (typeof FAMILIARITY_LEVELS)[number] | '';

export interface TeamMember {
  id: string;
  name: string;
  role: TeamRole;
  /** GitHub username, mentioned for review on the pull requests MergeFalcon opens. */
  github?: string;
}

export interface Project {
  id: string;
  name: string;
  path: string;
  techStack: string;
  familiarity: Familiarity;
  branches: string[];
  /** Repositories inside the project folder, as paths relative to it ('.' is the folder itself). */
  repositories: string[];
  team: TeamMember[];
  description: string;
  /** Send diffs to the AI for change summaries. Off: AI is used only to resolve conflicts. */
  aiChangeAnalysis: boolean;
  /** 'review' (default): a person merges on GitHub. 'direct': MergeFalcon pushes the merge itself. */
  mergeMode: 'review' | 'direct';
  /** Run on the merged result before anything is pushed. Empty: syntax checks only. */
  testCommand: string;
  createdAt: string;
  updatedAt: string;
}

export type MergeRunStatus = 'running' | 'succeeded' | 'failed';

export interface MergeStep {
  at: string;
  repo: string;
  level: 'info' | 'success' | 'warning' | 'error';
  message: string;
}

/** What the resolved file changes, as a unified diff; empty when it changes nothing. */
export interface ResolutionDiff {
  againstTarget: string;
  againstSource: string;
}

export interface ResolvedConflict {
  file: string;
  explanation: string;
  confidence: string;
  /** What the resolved file kept: both sides, or exactly one branch's version. */
  kept?: 'both' | 'target' | 'source';
  /** Left out of the run list: load the run to see it. */
  diff?: ResolutionDiff;
}

export interface ReviewFinding {
  severity: 'High' | 'Medium' | 'Low';
  file: string;
  line: string;
  title: string;
  detail: string;
  suggestion: string;
}

export interface PrReview {
  verdict: 'Approve' | 'Comment' | 'Request changes';
  summary: string;
  findings: ReviewFinding[];
  truncated: boolean;
}

export type RunKind = 'merge' | 'pull_requests' | 'review';

export interface RepoMergeResult {
  repo: string;
  /** The branch or pull request this result is for. */
  source?: string;
  target?: string;
  status: 'merged' | 'up_to_date' | 'failed' | 'skipped' | 'pr_opened' | 'reviewed' | 'awaiting_review';
  /** Human-approval mode: the branch holding the AI-resolved merge, and its pull request. */
  resolutionBranch?: string;
  resolutionPrNumber?: number;
  resolutionPrUrl?: string;
  skippedReason?: string;
  review?: PrReview;
  reviewPosted?: boolean;
  prUrl?: string;
  prNumber?: number;
  prMerged?: boolean;
  mergeCommit?: string;
  /** The pull request's own target on GitHub, when it isn't the target of this run. */
  prTarget?: string;
  /** Direct push was on, but this one waits for a person: the AI was not confident, or it follows one that waits. */
  heldForReview?: boolean;
  /** Queue in Human approval mode: merge these on GitHub before this one. */
  mergeAfter?: string[];
  /** Queue in Human approval mode: earlier sources the AI-resolved branch already contains. */
  includes?: string[];
  analysis?: string;
  conflicts: ResolvedConflict[];
  /** The merge commit leaves the target's files exactly as they were (only history changes). */
  noFileChanges?: boolean;
  error?: string;
}

export interface MergeRun {
  id: string;
  projectId: string;
  kind: RunKind;
  /** Branches or pull request links, in the order they run. */
  sources: string[];
  /** Merges only: on a failure, 'stop' the queue or 'skip' to the next source. */
  onFailure?: 'stop' | 'skip';
  /** For display: the sources joined. */
  sourceBranch: string;
  targetBranch: string;
  status: MergeRunStatus;
  /** Stopped by the user before it finished (status is 'failed'). */
  cancelled?: boolean;
  steps: MergeStep[];
  results: RepoMergeResult[];
  startedAt: string;
  finishedAt: string | null;
}

let tablesReady = false;
function db() {
  const database = getAppDb();
  if (!tablesReady) {
    database.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        path TEXT NOT NULL,
        data_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS merge_runs (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        data_json TEXT NOT NULL,
        started_at TEXT NOT NULL
      );
    `);
    tablesReady = true;
  }
  return database;
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

function rowToProject(row: Record<string, unknown>): Project {
  let data: Record<string, unknown> = {};
  try {
    data = JSON.parse(String(row['data_json'] ?? '{}')) as Record<string, unknown>;
  } catch {
    data = {};
  }
  const familiarity = String(data['familiarity'] ?? '');
  return {
    id: String(row['id']),
    name: String(row['name']),
    path: String(row['path']),
    techStack: String(data['techStack'] ?? ''),
    familiarity: (FAMILIARITY_LEVELS as readonly string[]).includes(familiarity)
      ? (familiarity as Familiarity)
      : '',
    branches: asStringArray(data['branches']),
    repositories: asStringArray(data['repositories']),
    team: Array.isArray(data['team']) ? (data['team'] as TeamMember[]) : [],
    description: String(data['description'] ?? ''),
    aiChangeAnalysis: data['aiChangeAnalysis'] === true,
    mergeMode: data['mergeMode'] === 'direct' ? 'direct' : 'review',
    testCommand: String(data['testCommand'] ?? ''),
    createdAt: String(row['created_at']),
    updatedAt: String(row['updated_at']),
  };
}

function projectData(p: Project): string {
  return JSON.stringify({
    techStack: p.techStack,
    familiarity: p.familiarity,
    branches: p.branches,
    repositories: p.repositories,
    team: p.team,
    description: p.description,
    aiChangeAnalysis: p.aiChangeAnalysis,
    mergeMode: p.mergeMode,
    testCommand: p.testCommand,
  });
}

export function listProjects(): Project[] {
  const rows = db().prepare('SELECT * FROM projects ORDER BY created_at DESC').all() as Record<string, unknown>[];
  return rows.map(rowToProject);
}

export function getProject(id: string): Project | null {
  const row = db().prepare('SELECT * FROM projects WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  return row ? rowToProject(row) : null;
}

export function createProject(name: string, projectPath: string): Project {
  const now = new Date().toISOString();
  const project: Project = {
    id: crypto.randomUUID(),
    name,
    path: projectPath,
    techStack: '',
    familiarity: '',
    branches: [],
    repositories: [],
    team: [],
    description: '',
    aiChangeAnalysis: false,
    mergeMode: 'review',
    testCommand: '',
    createdAt: now,
    updatedAt: now,
  };
  db()
    .prepare('INSERT INTO projects (id, name, path, data_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(project.id, name, projectPath, projectData(project), now, now);
  return project;
}

export function saveProject(project: Project): Project {
  const updated = { ...project, updatedAt: new Date().toISOString() };
  db()
    .prepare('UPDATE projects SET name = ?, path = ?, data_json = ?, updated_at = ? WHERE id = ?')
    .run(updated.name, updated.path, projectData(updated), updated.updatedAt, updated.id);
  return updated;
}

export function deleteProject(id: string): boolean {
  const result = db().prepare('DELETE FROM projects WHERE id = ?').run(id);
  return Number(result.changes) > 0;
}

/** What still has to be filled in before the automated merge is offered. Empty = complete. */
/** Direct push is allowed only when the team knows the stack; otherwise a person must approve. */
export function effectiveMergeMode(p: Project): 'review' | 'direct' {
  return p.mergeMode === 'direct' && p.familiarity !== 'Unfamiliar' ? 'direct' : 'review';
}

export function missingConfiguration(p: Project): string[] {
  const missing: string[] = [];
  if (!p.techStack.trim()) missing.push('Tech stack');
  if (!p.familiarity) missing.push('Stack familiarity');
  if (p.branches.length === 0) missing.push('At least one environment branch');
  if (p.repositories.length === 0) missing.push('At least one repository');
  if (!p.description.trim()) missing.push('Project description');
  return missing;
}

export function saveMergeRun(run: MergeRun): void {
  db()
    .prepare(
      `INSERT INTO merge_runs (id, project_id, data_json, started_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET data_json = excluded.data_json`
    )
    .run(run.id, run.projectId, JSON.stringify(run), run.startedAt);
}

/** Runs saved before kinds and queues existed are single-branch merges. */
function parseRun(json: string): MergeRun {
  const run = JSON.parse(json) as MergeRun;
  run.kind ??= 'merge';
  run.sources ??= run.sourceBranch ? [run.sourceBranch] : [];
  return run;
}

export function getMergeRun(projectId: string, runId: string): MergeRun | null {
  const row = db()
    .prepare('SELECT data_json FROM merge_runs WHERE id = ? AND project_id = ?')
    .get(runId, projectId) as { data_json: string } | undefined;
  return row ? parseRun(row.data_json) : null;
}

export function listMergeRuns(projectId: string, limit = 20): MergeRun[] {
  const rows = db()
    .prepare('SELECT data_json FROM merge_runs WHERE project_id = ? ORDER BY started_at DESC LIMIT ?')
    .all(projectId, limit) as { data_json: string }[];
  // The list is loaded often and shows no code, so the diffs stay behind.
  return rows.map((r) => {
    const run = parseRun(r.data_json);
    for (const result of run.results) for (const c of result.conflicts) delete c.diff;
    return run;
  });
}

/** Runs left "running" by a server that stopped mid-merge. */
export function markInterruptedRuns(): void {
  const rows = db().prepare('SELECT data_json FROM merge_runs').all() as { data_json: string }[];
  for (const r of rows) {
    const run = JSON.parse(r.data_json) as MergeRun;
    if (run.status === 'running') {
      run.status = 'failed';
      run.finishedAt = new Date().toISOString();
      run.steps.push({ at: run.finishedAt, repo: '', level: 'error', message: 'The server stopped before this merge finished. Nothing was pushed after that point.' });
      saveMergeRun(run);
    }
  }
}
