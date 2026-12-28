export interface Project {
  id: string;
  name: string;
  /** The branches this project merges into. */
  branches: string[];
  /** "owner/name" on GitHub. */
  repositories: string[];
  createdAt: string;
  updatedAt: string;
  /** Setup items still missing before pull requests can be created or merged. */
  missing: string[];
}

export interface GithubRepository {
  fullName: string;
  private: boolean;
  canPush: boolean;
}

export interface MergeStep {
  at: string;
  repo: string;
  level: 'info' | 'success' | 'warning' | 'error';
  message: string;
}

export type RunKind = 'merge_prs' | 'create_merge' | 'pull_requests';

export interface RepoMergeResult {
  repo: string;
  source?: string;
  target?: string;
  status: 'running' | 'pr_opened' | 'merged' | 'up_to_date' | 'conflict' | 'blocked' | 'failed';
  /** 1 no conflicts, 2 checks and approvals passed, 3 merged. */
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
  sources: string[];
  targetBranch: string;
  status: 'running' | 'succeeded' | 'failed';
  /** Stopped by the user before it finished (status is 'failed'). */
  cancelled?: boolean;
  steps: MergeStep[];
  results: RepoMergeResult[];
  startedAt: string;
  finishedAt: string | null;
}
