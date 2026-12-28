/**
 * Reads a run as positions on the rope: how far each source got, and which of the three rings
 * (no conflicts, checks and approval, merged on GitHub) it passed.
 */
import type { MergeRun } from './types.ts';

export type RingState = 'ok' | 'bad' | 'busy' | 'idle' | 'off';

export interface SourceProgress {
  state: 'waiting' | 'active' | 'done' | 'failed';
  /** Rings passed, 0 to 3; -1 before its pull request is there. */
  stage: number;
}

export interface RunProgress {
  sources: SourceProgress[];
  /** Only the middle one is used when pull requests are created without merging. */
  rings: [RingState, RingState, RingState];
}

/** One result per source, in order, each saying how far it got. */
export function runProgress(run: MergeRun): RunProgress {
  const sources = run.sources.map((_, i): SourceProgress => {
    const r = run.results[i];
    if (!r) return { state: 'waiting', stage: -1 };
    if (r.status === 'running') return { state: 'active', stage: r.prNumber ? r.stage ?? 0 : -1 };
    if (r.status === 'merged' || r.status === 'up_to_date' || r.status === 'pr_opened') return { state: 'done', stage: 3 };
    // A conflict stops at the first ring; anything that failed before it never reached one.
    return { state: 'failed', stage: r.status === 'conflict' || r.stage ? r.stage ?? 0 : -1 };
  });
  if (run.kind === 'pull_requests') return { sources, rings: ['off', run.status === 'running' ? 'busy' : sources.some((s) => s.state === 'failed') ? 'bad' : 'ok', 'off'] };
  const ring = (k: number): RingState => {
    if (sources.some((s) => s.state === 'failed' && s.stage === k)) return 'bad';
    if (sources.some((s) => s.state === 'active' && s.stage === k)) return 'busy';
    return run.results.some((r) => r.status === 'merged' || (r.stage ?? 0) > k) ? 'ok' : 'idle';
  };
  return { sources, rings: [ring(0), ring(1), ring(2)] };
}

/** Everything that ran is in the target branch, not waiting for anyone. */
export function hasLanded(run: MergeRun): boolean {
  return run.kind !== 'pull_requests' && run.status === 'succeeded' && run.results.some((r) => r.status === 'merged') && run.results.every((r) => r.status === 'merged' || r.status === 'up_to_date');
}
