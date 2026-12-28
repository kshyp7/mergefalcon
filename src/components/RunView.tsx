/**
 * Pieces shared by the dialogs: readiness, branch loading, the GitHub sign-in notice, run polling
 * and the run result view.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, ExternalLink, Info, Loader2, X, XCircle } from 'lucide-react';
import { api } from '../lib/api.ts';
import { tagText } from '../lib/format.ts';
import type { MergeRun, MergeStep, Project, RepoMergeResult } from '../lib/types.ts';
import { secondaryButtonClass } from './Modal.tsx';

// ---------------------------------------------------------------- data hooks

export interface Readiness {
  missing: string[];
  /** Signed in with the GitHub CLI under Settings > GitHub login. */
  github: { signedIn: boolean; username: string | null };
  running: boolean;
}

/** Readiness and the branches on GitHub, loaded when a dialog opens. */
export function useProjectRunData(project: Project, enabled: boolean) {
  const [readiness, setReadiness] = useState<Readiness | null>(null);
  const [branches, setBranches] = useState<string[]>([]);
  const [byRepository, setByRepository] = useState<Record<string, string[]>>({});
  const [loadingBranches, setLoadingBranches] = useState(enabled);
  const [error, setError] = useState<string | null>(null);

  const loadReadiness = useCallback(async () => {
    try {
      setReadiness(await api<Readiness>(`/api/projects/${encodeURIComponent(project.id)}/merge-readiness`));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not check readiness.');
    }
  }, [project.id]);

  useEffect(() => {
    if (!enabled) return;
    void loadReadiness();
    api<{ branches: string[]; byRepository?: Record<string, string[]> }>(`/api/projects/${encodeURIComponent(project.id)}/branches`)
      .then((d) => {
        setBranches(d.branches);
        setByRepository(d.byRepository ?? {});
      })
      .catch(() => setBranches([]))
      .finally(() => setLoadingBranches(false));
  }, [enabled, loadReadiness, project.id]);

  return { readiness, branches, byRepository, loadingBranches, loadError: error, loadReadiness };
}

/** Keeps a running run up to date; calls onFinish once when it stops. */
export function useRunPolling(projectId: string, run: MergeRun | null, setRun: (r: MergeRun) => void, onFinish: () => void) {
  useEffect(() => {
    if (!run || run.status !== 'running') return;
    const timer = window.setInterval(async () => {
      try {
        const d = await api<{ run: MergeRun }>(`/api/projects/${encodeURIComponent(projectId)}/merges/${encodeURIComponent(run.id)}`);
        setRun(d.run);
        if (d.run.status !== 'running') onFinish();
      } catch {
        // keep polling
      }
    }, 1200);
    return () => window.clearInterval(timer);
  }, [run?.id, run?.status, projectId, setRun, onFinish]);
}

// ---------------------------------------------------------------- notices

/** For the checklists: "as octo on GitHub". */
export function githubVia(github: Readiness['github']) {
  const who = github.username ? (
    <>
      {' '}
      as <strong>{github.username}</strong>
    </>
  ) : null;
  return (
    <>
      {who}
      {' '}on GitHub
    </>
  );
}

export function GithubSignInNotice({ what, onRecheck }: { what: string; onRecheck: () => void }) {
  return (
    <div role="alert" className="rounded-[18px] border-2 border-bad p-5 text-sm">
      <p className="flex items-center gap-1.5 font-bold">
        <XCircle className="w-4 h-4 shrink-0" aria-hidden="true" /> Sign in to GitHub to {what}
      </p>
      <p className="mt-1">Pull requests are opened on GitHub as you. Sign in once under Settings &gt; GitHub login.</p>
      <div className="mt-2 flex flex-wrap gap-3">
        <a href="#/settings" className="font-bold text-act underline underline-offset-4">
          Open Settings
        </a>
        <button type="button" onClick={onRecheck} className="font-bold text-act underline underline-offset-4">
          I've signed in, check again
        </button>
      </div>
    </div>
  );
}

export function StatusList({ items }: { items: { tone: 'ok' | 'warn' | 'info'; text: React.ReactNode }[] }) {
  return (
    <ul className="space-y-2.5 text-sm max-w-[68ch]">
      {items.map((it, i) => (
        <li key={i} className="flex items-start gap-2">
          {it.tone === 'ok' && <CheckCircle2 className="w-4 h-4 mt-0.5 text-ok shrink-0" aria-hidden="true" />}
          {it.tone === 'warn' && <AlertTriangle className="w-4 h-4 mt-0.5 text-warn shrink-0" aria-hidden="true" />}
          {it.tone === 'info' && <Info className="w-4 h-4 mt-0.5 text-soft shrink-0" aria-hidden="true" />}
          <span>{it.text}</span>
        </li>
      ))}
    </ul>
  );
}

// ---------------------------------------------------------------- run view

const STEP_STYLE: Record<MergeStep['level'], string> = { info: 'text-soft', success: 'text-ok', warning: 'text-warn', error: 'text-bad' };

const KIND_TEXT: Record<MergeRun['kind'], { running: string; succeeded: string; failed: string; again: string }> = {
  merge_prs: { running: 'Merging…', succeeded: 'All merged', failed: 'Nothing was merged', again: 'Merge more pull requests' },
  create_merge: { running: 'Creating and merging…', succeeded: 'All done', failed: 'Nothing was merged', again: 'Create and merge more' },
  pull_requests: { running: 'Opening pull requests…', succeeded: 'Pull requests ready', failed: 'Some pull requests were not opened', again: 'Open more pull requests' },
};

const RESULT_TEXT: Record<RepoMergeResult['status'], string> = {
  merged: 'merged',
  up_to_date: 'already up to date',
  failed: 'failed',
  pr_opened: 'pull request open',
  running: 'working…',
  conflict: 'has conflicts',
  blocked: 'not merged',
};

export const KIND_LABEL: Record<MergeRun['kind'], string> = { merge_prs: 'Merge pull requests', create_merge: 'Create and merge', pull_requests: 'Pull requests' };

const merges = (run: MergeRun) => run.kind !== 'pull_requests';

/** "2 merged, 1 has conflicts, 1 not merged" */
function outcome(run: MergeRun): string {
  const count = (...s: RepoMergeResult['status'][]) => run.results.filter((r) => s.includes(r.status)).length;
  const conflicts = count('conflict');
  return [
    [count('merged'), 'merged'],
    [count('up_to_date'), 'already up to date'],
    [conflicts, conflicts === 1 ? 'has conflicts' : 'have conflicts'],
    [count('blocked', 'failed'), 'not merged'],
  ]
    .filter(([n]) => n)
    .map(([n, text]) => `${n} ${text}`)
    .join(', ');
}

/** The pull requests GitHub could not merge because of conflicts: a person resolves them. */
function ConflictList({ results }: { results: RepoMergeResult[] }) {
  if (results.length === 0) return null;
  return (
    <div role="alert" className="rounded-[18px] border-2 border-warn p-5 text-sm">
      <p className="flex items-center gap-1.5 text-base font-bold">
        <AlertTriangle className="w-4 h-4 shrink-0 text-warn" aria-hidden="true" />
        {results.length === 1 ? 'This pull request has conflicts' : `These ${results.length} pull requests have conflicts`}
      </p>
      <p className="mt-1">Please resolve {results.length === 1 ? 'it' : 'them'} on your own, then merge again. {results.length === 1 ? 'It was' : 'They were'} skipped and nothing in {results.length === 1 ? 'it' : 'them'} was changed.</p>
      <ul className="mt-3 space-y-2">
        {results.map((r) => (
          <li key={r.prUrl}>
            <a href={r.prUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 font-bold text-act underline underline-offset-4 [overflow-wrap:anywhere]">
              {r.repo}#{r.prNumber} <ExternalLink className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            </a>{' '}
            {r.prTitle} {!r.prTitle?.endsWith(`into ${r.target}`) && <span className="text-soft">into {r.target}</span>}
          </li>
        ))}
      </ul>
    </div>
  );
}

export function runTitle(run: MergeRun): string {
  const n = run.sources.length;
  const what = n === 1 ? tagText(run.sources[0]) : String(n);
  if (run.kind === 'pull_requests') return `${n === 1 ? 'Pull request' : `${n} pull requests`} into ${run.targetBranch}`;
  return `${run.kind === 'create_merge' ? 'Create and merge' : 'Merge'} ${n === 1 ? what : `${n} pull requests`} into ${run.targetBranch}`;
}

export function RunView({ run, onNew }: { run: MergeRun; onNew?: () => void }) {
  const logRef = useRef<HTMLOListElement>(null);
  useEffect(() => {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [run.steps.length]);
  const text = KIND_TEXT[run.kind];
  // Finished: what needs a person comes first; conflicts have their own list above.
  const needsYou = (r: RepoMergeResult) => r.status === 'blocked' || r.status === 'failed';
  const listed = run.results.filter((r) => run.status === 'running' || r.status !== 'conflict');
  const shown = merges(run) && run.status !== 'running' ? [...listed.filter(needsYou), ...listed.filter((r) => !needsYou(r))] : listed;
  const running = run.status === 'running';

  const log = (
    <ol ref={logRef} aria-live="polite" aria-label="Log" className="code-scroll max-h-72 overflow-y-auto rounded-[18px] bg-panel px-5 py-4 font-mono text-sm leading-relaxed space-y-1">
      {run.steps.map((s, i) => (
        <li key={i} className={`${STEP_STYLE[s.level]} whitespace-pre-wrap [overflow-wrap:anywhere]`}>
          {s.repo && <span className="text-ink font-bold">{s.repo} </span>}
          {s.message}
        </li>
      ))}
      {running && (
        <li className="flex items-center gap-2 text-act">
          <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" /> working…
        </li>
      )}
    </ol>
  );

  return (
    <div className="space-y-9">
      <p role="status" className={`font-display font-[850] text-2xl ${run.status === 'failed' ? (run.results.some((r) => r.status === 'merged') && merges(run) ? 'text-warn' : 'text-bad') : running ? '' : 'text-ok'}`}>
        {run.cancelled ? 'Cancelled' : (merges(run) && run.status === 'failed' && outcome(run)) || text[run.status]}
      </p>

      {!running && <ConflictList results={run.results.filter((r) => r.status === 'conflict')} />}

      {running && log}
      {running && <CancelRun run={run} />}

      {/* One heading per repository, with its pull requests below it. */}
      {[...new Set(shown.map((r) => r.repo))].map((repo) => (
        <section key={repo} aria-label={repo} className="border-t-2 border-line pt-6">
          <h3 className="text-xl [overflow-wrap:anywhere]">{repo}</h3>
          <div className="mt-2 divide-y divide-line">
            {shown.filter((r) => r.repo === repo).map((r, i) => (
              <ResultCard key={`${r.source}-${r.prNumber}-${i}`} run={run} r={r} />
            ))}
          </div>
        </section>
      ))}

      {!running && (
        <details open={run.status === 'failed' && !merges(run)} className="space-y-3">
          <summary className="see w-fit text-sm">Full log, {run.steps.length} lines</summary>
          {log}
        </details>
      )}

      {onNew && !running && (
        <button type="button" className={secondaryButtonClass} onClick={onNew}>
          {text.again}
        </button>
      )}
    </div>
  );
}

function CancelRun({ run }: { run: MergeRun }) {
  const [state, setState] = useState<'idle' | 'cancelling' | 'failed'>('idle');
  const cancel = async () => {
    setState('cancelling');
    try {
      await api(`/api/projects/${encodeURIComponent(run.projectId)}/merges/${encodeURIComponent(run.id)}/cancel`, { method: 'POST' });
    } catch {
      setState('failed'); // when the run has just finished, polling replaces this view
    }
  };
  return (
    <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
      <button type="button" className={secondaryButtonClass} disabled={state === 'cancelling'} onClick={() => void cancel()}>
        {state === 'cancelling' ? <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /> : <X className="w-4 h-4" aria-hidden="true" />}
        {state === 'cancelling' ? 'Cancelling…' : 'Cancel run'}
      </button>
      <p role={state === 'failed' ? 'alert' : undefined} className={`text-sm ${state === 'failed' ? 'text-bad' : 'text-soft'}`}>
        {state === 'failed' ? 'Could not cancel. Try again.' : 'What is already merged or opened on GitHub stays.'}
      </p>
    </div>
  );
}

/** One pull request, under the heading of its repository. */
function ResultCard({ run, r }: { run: MergeRun; r: RepoMergeResult }) {
  const target = r.target ?? run.targetBranch;
  const source = run.kind === 'merge_prs' ? r.prTitle ?? `#${r.prNumber}` : r.source;
  const cancelled = run.cancelled && Boolean(r.error?.startsWith('You cancelled'));
  return (
    <div className="py-4 animate-rise">
      <div className="flex flex-wrap items-center justify-between gap-2 sm:flex-nowrap sm:gap-4">
        <h4 className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xl">
          <span className="font-mono text-sm font-normal tracking-normal text-ink [overflow-wrap:anywhere]">
            {target} ← {source}
          </span>
          <span className={`font-sans text-sm tracking-normal font-bold ${r.status === 'failed' ? 'text-bad' : r.status === 'conflict' || r.status === 'blocked' ? 'text-warn' : r.status === 'running' ? 'text-act' : 'text-ok'}`}>{cancelled ? 'cancelled' : RESULT_TEXT[r.status]}</span>
        </h4>
        {r.prUrl && (
          <a href={r.prUrl} target="_blank" rel="noreferrer" className="inline-flex shrink-0 items-center gap-1 text-xs font-bold text-act hover:underline">
            PR #{r.prNumber} <ExternalLink className="w-3 h-3" aria-hidden="true" />
          </a>
        )}
      </div>
      {r.error && r.status !== 'conflict' && <p className={`mt-2 text-sm ${r.status === 'blocked' ? '' : 'text-bad'}`}>{r.error}</p>}
      {r.mergeCommit && <p className="mt-1 font-mono text-xs text-soft">merge commit {r.mergeCommit.slice(0, 10)}</p>}
    </div>
  );
}
