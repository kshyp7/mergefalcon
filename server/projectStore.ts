import crypto from 'node:crypto';
import { getAppDb } from './appStore.ts';

export interface Project {
  id: string;
  name: string;
  /** The branches this project merges into. */
  branches: string[];
  /** "owner/name" on GitHub. */
  repositories: string[];
  createdAt: string;
  updatedAt: string;
}

export interface MergeStep {
  at: string;
  repo: string;
  level: 'info' | 'success' | 'warning' | 'error';
  message: string;
}

export const RUN_KINDS = ['merge_prs', 'create_merge', 'pull_requests'] as const;
export type RunKind = (typeof RUN_KINDS)[number];

export interface RepoMergeResult {
  repo: string;
  /** The branch or pull request this result is for. */
  source?: string;
  target?: string;
  status: 'running' | 'pr_opened' | 'merged' | 'up_to_date' | 'conflict' | 'blocked' | 'failed';
  /** How far it got. 1: no conflicts, 2: checks and approvals passed, 3: merged. */
  stage?: number;
  prUrl?: string;
  prNumber?: number;
  prMerged?: boolean;
  prTitle?: string;
  mergeCommit?: string;
  error?: string;
}

export interface MergeRun {
  id: string;
  projectId: string;
  kind: RunKind;
  /** Branches or "owner/name#12", in the order they run. */
  sources: string[];
  /** For display: every target, joined. */
  targetBranch: string;
  status: 'running' | 'succeeded' | 'failed';
  /** Stopped by the user before it finished (status is 'failed'). */
  cancelled?: boolean;
  steps: MergeStep[];
  results: RepoMergeResult[];
  startedAt: string;
  finishedAt: string | null;
}

type Row = Record<string, unknown>;

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []);

function rowToProject(row: Row): Project {
  let data: Row = {};
  try {
    data = JSON.parse(String(row['data_json'])) as Row;
  } catch {
    // damaged: the project opens empty and can be set up again
  }
  return {
    id: String(row['id']),
    name: String(row['name']),
    branches: strings(data['branches']),
    // Projects of earlier versions had a folder, and repositories inside it: those have to be picked again on GitHub.
    repositories: row['path'] ? [] : strings(data['repositories']),
    createdAt: String(row['created_at']),
    updatedAt: String(row['updated_at']),
  };
}

export function listProjects(): Project[] {
  return (getAppDb().prepare('SELECT * FROM projects ORDER BY created_at DESC').all() as Row[]).map(rowToProject);
}

export function getProject(id: string): Project | null {
  const row = getAppDb().prepare('SELECT * FROM projects WHERE id = ?').get(id) as Row | undefined;
  return row ? rowToProject(row) : null;
}

export function createProject(name: string): Project {
  const now = new Date().toISOString();
  const project: Project = { id: crypto.randomUUID(), name, branches: [], repositories: [], createdAt: now, updatedAt: now };
  getAppDb().prepare("INSERT INTO projects (id, name, path, created_at, updated_at) VALUES (?, ?, '', ?, ?)").run(project.id, name, now, now);
  return project;
}

export function saveProject(project: Project): Project {
  const updated = { ...project, updatedAt: new Date().toISOString() };
  const { id, name, branches, repositories, updatedAt } = updated;
  // Patched, not replaced: what earlier versions saved in a project stays in the database.
  getAppDb()
    .prepare("UPDATE projects SET name = ?, path = '', data_json = json_patch(CASE WHEN json_valid(data_json) THEN data_json ELSE '{}' END, ?), updated_at = ? WHERE id = ?")
    .run(name, JSON.stringify({ branches, repositories }), updatedAt, id);
  return updated;
}

export function deleteProject(id: string): boolean {
  return Number(getAppDb().prepare('DELETE FROM projects WHERE id = ?').run(id).changes) > 0;
}

/** What still has to be filled in before anything can run. Empty = complete. */
export function missingConfiguration(p: Project): string[] {
  return [p.repositories.length === 0 && 'At least one repository', p.branches.length === 0 && 'At least one environment branch'].filter((m) => m !== false);
}

export function saveMergeRun(run: MergeRun): void {
  getAppDb()
    .prepare(
      `INSERT INTO merge_runs (id, project_id, data_json, started_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET data_json = excluded.data_json`
    )
    .run(run.id, run.projectId, JSON.stringify(run), run.startedAt);
}

/** Runs of the kinds this version has; earlier versions saved others. */
const KNOWN_RUN = `json_extract(data_json, '$.kind') IN (${RUN_KINDS.map((k) => `'${k}'`).join(', ')})`;

export function getMergeRun(projectId: string, runId: string): MergeRun | null {
  const row = getAppDb().prepare(`SELECT data_json FROM merge_runs WHERE id = ? AND project_id = ? AND ${KNOWN_RUN}`).get(runId, projectId) as { data_json: string } | undefined;
  return row ? (JSON.parse(row.data_json) as MergeRun) : null;
}

export function listMergeRuns(projectId: string, limit = 20): MergeRun[] {
  const rows = getAppDb().prepare(`SELECT data_json FROM merge_runs WHERE project_id = ? AND ${KNOWN_RUN} ORDER BY started_at DESC LIMIT ?`).all(projectId, limit) as { data_json: string }[];
  return rows.map((r) => JSON.parse(r.data_json) as MergeRun);
}

/** Runs left "running" by a server that stopped in the middle. */
export function markInterruptedRuns(): void {
  const rows = getAppDb().prepare("SELECT data_json FROM merge_runs WHERE json_extract(data_json, '$.status') = 'running'").all() as { data_json: string }[];
  for (const { data_json } of rows) {
    const run = JSON.parse(data_json) as MergeRun;
    run.status = 'failed';
    run.finishedAt = new Date().toISOString();
    for (const r of run.results) if (r.status === 'running') Object.assign(r, { status: 'failed', error: 'The server stopped before this finished.' });
    run.steps.push({ at: run.finishedAt, repo: '', level: 'error', message: 'The server stopped before this run finished. What GitHub had already created or merged stays.' });
    saveMergeRun(run);
  }
}
