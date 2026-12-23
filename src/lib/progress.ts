/**
 * Reads a run (its log and results) as positions on the rope: how far each source got,
 * whether it is tangled, and which of the three rings (conflicts, syntax, tests) it passed.
 * Results decide the outcome; the log only fills in the detail while the run is going.
 */
import type { MergeRun } from './types.ts';

export type RingState = 'ok' | 'bad' | 'busy' | 'idle' | 'off';
export type SourceState = 'waiting' | 'active' | 'done' | 'failed' | 'skipped';

export interface SourceProgress {
  state: SourceState;
  /** Rings passed, 0 to 3; -1 while fetching or opening the pull request. */
  stage: number;
  knot: 'tight' | 'loose' | null;
}

export interface RunProgress {
  sources: SourceProgress[];
  /** Conflicts, syntax, tests. Only the middle one is used for reviews and pull requests. */
  rings: [RingState, RingState, RingState];
}

interface Track {
  repo: string;
  /** On a new repository, before its merge begins. */
  fresh: boolean;
  stage: number;
  conflicts: number;
  resolved: number;
  /** Index of the ring that stopped it (3 = after the rings, e.g. the push). */
  failedAt: number | null;
}

export function runProgress(run: MergeRun): RunProgress {
  const tracks: Track[] = run.sources.map(() => ({ repo: '', fresh: true, stage: -1, conflicts: 0, resolved: 0, failedAt: null }));
  let cur = 0;
  let testing = false;
  let tested = false;

  for (const s of run.steps) {
    const next = s.message.match(/^Source (\d+) of \d+:/);
    if (next) {
      cur = Math.min(tracks.length - 1, Number(next[1]) - 1);
      continue;
    }
    const t = tracks[cur];
    if (!t || !s.repo) continue;
    if (s.repo !== t.repo) Object.assign(t, { repo: s.repo, fresh: true });
    const conflict = s.message.match(/^(\d+) file\(s\) conflict/);
    if (/^Merging (?!existing).+ into /.test(s.message)) {
      Object.assign(t, { fresh: false, stage: 0, conflicts: 0, resolved: 0 });
      testing = false;
    } else if (conflict) t.conflicts = Number(conflict[1]);
    else if (s.message.startsWith('Resolved ')) {
      t.resolved++;
      if (t.resolved >= t.conflicts) t.stage = 1;
    } else if (s.message === 'Validation passed') t.stage = 2;
    else if (s.message.startsWith('Running the test command')) testing = tested = true;
    else if (s.message === 'Test command passed') {
      t.stage = 3;
      testing = false;
    } else if (s.level === 'error' && t.failedAt === null && !s.message.startsWith('You cancelled')) {
      t.failedAt = t.fresh ? -1 : t.stage === 2 && !testing ? 3 : t.stage === 0 && /syntax|valid/i.test(s.message) ? 1 : t.stage;
    }
  }

  const running = run.status === 'running';
  // One result per row for pull requests; otherwise results name their source.
  const resultsOf = (i: number) => (run.kind === 'pull_requests' ? run.results.slice(i, i + 1) : run.results.filter((r) => r.source === run.sources[i]));
  if (run.kind === 'pull_requests') cur = Math.min(run.results.length, tracks.length - 1);

  if (run.kind === 'review') cur = Math.max(0, run.sources.indexOf(run.results.at(-1)?.source ?? ''));

  const sources = tracks.map((t, i): SourceProgress => {
    const results = resultsOf(i);
    const active = running && i === cur;
    const state: SourceState = results.some((r) => r.status === 'failed')
      ? 'failed'
      : active
        ? 'active'
        : results.length === 0
          ? 'waiting'
          : results.every((r) => r.status === 'skipped')
            ? 'skipped'
            : 'done';
    return { state, stage: state === 'done' ? 3 : t.stage, knot: active && t.conflicts > 0 && t.stage < 2 ? (t.stage < 1 ? 'tight' : 'loose') : null };
  });

  const ring = (k: number): RingState => {
    if (sources.some((s, i) => s.state === 'failed' && tracks[i].failedAt === k)) return 'bad';
    if (sources.some((s) => s.state === 'active' && s.stage === k)) return 'busy';
    if (k === 2 && !tested) return 'off';
    if (sources.some((s) => s.state === 'done' || s.stage > k)) return 'ok';
    return 'idle';
  };
  if (run.kind !== 'merge') {
    const only: RingState = running ? 'busy' : sources.some((s) => s.state === 'failed') ? 'bad' : 'ok';
    return { sources, rings: ['off', only, 'off'] };
  }
  return { sources, rings: [ring(0), ring(1), ring(2)] };
}

/** Everything that ran is in the target branch, not waiting for anyone. */
export function hasLanded(run: MergeRun): boolean {
  const done = run.results.filter((r) => r.status !== 'skipped');
  return run.kind === 'merge' && run.status === 'succeeded' && done.some((r) => r.status === 'merged') && done.every((r) => r.status === 'merged' || r.status === 'up_to_date');
}
