export type StackFamiliarity = 'Strong' | 'Moderate' | 'Unfamiliar';

export type AiProviderType =
  | 'gemini'
  | 'openai'
  | 'anthropic'
  | 'openai_compatible';

export interface AiProviderConfig {
  id: string;
  provider: AiProviderType;
  label: string;
  model: string;
  baseUrl: string;
  hasApiKey: boolean;
  apiKeyMask: string;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ActiveAiStatus {
  configured: boolean;
  provider: AiProviderType | null;
  label: string | null;
  model: string | null;
}

// --- Projects (Dashboard / Project Details / automated merge) ---
export type TeamRole = 'PM' | 'Owner' | 'Developer' | 'DevOps' | 'CEO' | 'Director' | 'QA';
export const TEAM_ROLES: TeamRole[] = ['PM', 'Owner', 'Developer', 'DevOps', 'CEO', 'Director', 'QA'];
export const FAMILIARITY_OPTIONS: StackFamiliarity[] = ['Strong', 'Moderate', 'Unfamiliar'];

export interface TeamMember {
  id: string;
  name: string;
  role: TeamRole;
  github?: string;
}

export interface Project {
  id: string;
  name: string;
  path: string;
  techStack: string;
  familiarity: StackFamiliarity | '';
  branches: string[];
  repositories: string[];
  team: TeamMember[];
  description: string;
  /** Send diffs to the AI for change summaries. Off: AI is used only to resolve conflicts. */
  aiChangeAnalysis: boolean;
  mergeMode: 'review' | 'direct';
  testCommand: string;
  createdAt: string;
  updatedAt: string;
  /** Setup items still missing before the automated merge is offered. */
  missing: string[];
}

export interface DiscoveredRepo {
  path: string;
  name: string;
  remoteUrl: string;
}

export interface MergeStep {
  at: string;
  repo: string;
  level: 'info' | 'success' | 'warning' | 'error';
  message: string;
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
  source?: string;
  target?: string;
  status: 'merged' | 'up_to_date' | 'failed' | 'skipped' | 'pr_opened' | 'reviewed' | 'awaiting_review';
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
  /** Queue in Human approval mode: merge these on GitHub before this one. */
  mergeAfter?: string[];
  /** Queue in Human approval mode: earlier sources the AI-resolved branch already contains. */
  includes?: string[];
  analysis?: string;
  conflicts: { file: string; explanation: string; confidence: string; kept?: 'both' | 'target' | 'source' }[];
  noFileChanges?: boolean;
  error?: string;
}

export interface MergeRun {
  id: string;
  projectId: string;
  kind: RunKind;
  sources: string[];
  onFailure?: 'stop' | 'skip';
  sourceBranch: string;
  targetBranch: string;
  status: 'running' | 'succeeded' | 'failed';
  steps: MergeStep[];
  results: RepoMergeResult[];
  startedAt: string;
  finishedAt: string | null;
}
