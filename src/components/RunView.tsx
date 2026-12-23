/**
 * Pieces shared by the merge, pull request and review dialogs: readiness, branch loading,
 * the source picker, the GitHub sign-in notice, run polling and the run result view.
 */
import { useCallback, useEffect, useRef, useState, type ClipboardEvent, type CSSProperties, type KeyboardEvent } from 'react';
import { AlertTriangle, CheckCircle2, Copy, ExternalLink, GitPullRequest, Info, Loader2, Sparkles, X, XCircle } from 'lucide-react';
import { api } from '../lib/api.ts';
import { sentenceList, tagText } from '../lib/format.ts';
import { threadColor } from '../lib/loom.ts';
import type { ActiveAiStatus, MergeRun, MergeStep, PrReview, Project, RepoMergeResult } from '../lib/types.ts';
import { inputClass, labelClass, secondaryButtonClass } from './Modal.tsx';

// ---------------------------------------------------------------- data hooks

export interface Readiness {
  missing: string[];
  ai: ActiveAiStatus;
  /** Signed in under Settings > GitHub login: pull requests are opened in that window. */
  github: { signedIn: boolean; username: string | null; method?: 'token' | 'browser' | null };
  aiChangeAnalysis: boolean;
  /** Effective mode ('direct' is turned off when the stack is Unfamiliar). */
  mergeMode: 'review' | 'direct';
  testCommand: string;
  running: boolean;
}

/** Readiness and the branches on origin, loaded when a dialog opens. */
export function useProjectRunData(project: Project, enabled: boolean) {
  const [readiness, setReadiness] = useState<Readiness | null>(null);
  const [branches, setBranches] = useState<string[]>([]);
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
    api<{ branches: string[] }>(`/api/projects/${encodeURIComponent(project.id)}/branches?fetch=1`)
      .then((d) => setBranches(d.branches))
      .catch(() => setBranches([]))
      .finally(() => setLoadingBranches(false));
  }, [enabled, loadReadiness, project.id]);

  return { readiness, branches, loadingBranches, loadError: error, loadReadiness };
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

// ---------------------------------------------------------------- sources

const PR_LINK_RE = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/;

/** "acme/shop#12" for a pull request link, the text itself for a branch. */
export function sourceDisplay(text: string): string {
  const m = text.match(PR_LINK_RE);
  return m ? `${m[1]}/${m[2]}#${m[3]}` : text;
}

/** Splits pasted or typed text into sources: one per line, space or comma. */
export function splitSources(text: string): string[] {
  return text
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * A list of sources: branch names (picked from origin or typed) or GitHub pull request links.
 * Enter or comma adds one; pasting several lines adds them all. Order is kept.
 */
interface OpenPr {
  number: number;
  url: string;
  title: string;
  author: string;
  source: string;
  target: string;
  draft: boolean;
  repository: string;
}

/** Lists the open pull requests into the target (from GitHub) so they can be added as sources with a click. */
export function OpenPullRequestPicker({ projectId, target, sources, onAdd }: { projectId: string; target: string; sources: string[]; onAdd: (urls: string[]) => void }) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [list, setList] = useState<OpenPr[] | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const [picked, setPicked] = useState<Set<string>>(new Set());

  const load = async () => {
    setOpen(true);
    setLoading(true);
    setErrors([]);
    try {
      const r = await api<{ pullRequests: OpenPr[]; errors: string[] }>(
        `/api/projects/${projectId}/open-pull-requests${target ? `?target=${encodeURIComponent(target)}` : ''}`
      );
      setList(r.pullRequests);
      setErrors(r.errors);
      setPicked(new Set());
    } catch (e) {
      setList(null);
      setErrors([e instanceof Error ? e.message : 'Could not load the pull requests.']);
    } finally {
      setLoading(false);
    }
  };

  if (!open) {
    return (
      <button type="button" onClick={() => void load()} className="see inline-flex items-center gap-2 text-sm">
        <GitPullRequest className="w-4 h-4" aria-hidden="true" /> Pick from open pull requests{target ? ` into ${target}` : ''}
      </button>
    );
  }
  const available = (list ?? []).filter((pr) => !sources.includes(pr.url));
  const toggle = (url: string) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(url)) next.delete(url);
      else next.add(url);
      return next;
    });
  return (
    <div className="rounded-[18px] bg-panel p-5">
      <div className="flex items-center justify-between gap-2 mb-2">
        <p className="text-sm font-bold">Open pull requests{target ? ` into ${target}` : ''}</p>
        <div className="flex gap-2">
          <button type="button" onClick={() => void load()} disabled={loading} className="see text-sm">
            Refresh
          </button>
          <button type="button" onClick={() => setOpen(false)} className="see text-sm">
            Close
          </button>
        </div>
      </div>
      {loading ? (
        <p className="flex items-center gap-2 text-sm text-soft">
          <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /> Asking GitHub…
        </p>
      ) : available.length === 0 ? (
        <p className="text-sm text-soft">{list && list.length > 0 ? 'All of them are already added.' : 'No open pull requests found.'}</p>
      ) : (
        <>
          <ul className="max-h-72 overflow-y-auto code-scroll divide-y divide-line">
            {available.map((pr) => (
              <li key={pr.url}>
                <label className="flex items-start gap-3 py-3 text-base cursor-pointer">
                  <input type="checkbox" className="mt-1 w-4.5 h-4.5 accent-act" checked={picked.has(pr.url)} onChange={() => toggle(pr.url)} />
                  <span className="min-w-0">
                    <span className="block truncate">
                      <span className="font-mono text-soft">#{pr.number}</span> {pr.title}
                      {pr.draft && <span className="ml-1 rounded bg-raise px-1 text-xs text-soft">draft</span>}
                    </span>
                    <span className="block text-sm text-soft font-mono truncate">
                      {pr.repository}
                      {pr.source ? ` · ${pr.source} → ${pr.target}` : ''}
                      {pr.author ? ` · @${pr.author}` : ''}
                    </span>
                  </span>
                </label>
              </li>
            ))}
          </ul>
          <div className="mt-2 flex items-center justify-between gap-2">
            <button type="button" onClick={() => setPicked(new Set(available.map((p) => p.url)))} className="see text-sm">
              Select all ({available.length})
            </button>
            <button
              type="button"
              disabled={picked.size === 0}
              onClick={() => {
                onAdd(available.filter((p) => picked.has(p.url)).map((p) => p.url));
                setPicked(new Set());
              }}
              className={secondaryButtonClass}
            >
              Add {picked.size || ''} in this order
            </button>
          </div>
        </>
      )}
      {errors.map((e) => (
        <p key={e} role="alert" className="mt-2 text-xs text-bad">
          {e}
        </p>
      ))}
    </div>
  );
}

/** How MergeFalcon reaches GitHub, for the checklists: "as octo with your GitHub token". */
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
      {github.method === 'token' ? ' with your GitHub token' : github.method === 'browser' ? ' in the MergeFalcon GitHub window' : ' on GitHub'}
    </>
  );
}

export function SourceListField(props: {
  id: string;
  label: string;
  hint: string;
  sources: string[];
  onChange: (next: string[]) => void;
  pending: string;
  onPendingChange: (v: string) => void;
  options: string[];
  loading: boolean;
  allowPrLinks?: boolean;
}) {
  const add = (items: string[]) => {
    const next = [...props.sources];
    for (const i of items) if (!next.includes(i)) next.push(i);
    props.onChange(next);
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if ((e.key === 'Enter' || e.key === ',') && props.pending.trim()) {
      e.preventDefault();
      add(splitSources(props.pending));
      props.onPendingChange('');
    }
  };
  const onPaste = (e: ClipboardEvent<HTMLInputElement>) => {
    const text = e.clipboardData.getData('text');
    if (splitSources(text).length > 1) {
      e.preventDefault();
      add(splitSources(text));
    }
  };
  return (
    <div>
      <label htmlFor={props.id} className={labelClass}>
        {props.label} <span className="text-bad">*</span>
      </label>
      {props.sources.length > 0 && (
        <ol className="mb-2 flex flex-wrap gap-1.5">
          {props.sources.map((s, i) => (
            <li key={s} className="strand inline-flex items-center gap-2 rounded-lg bg-raise pl-4 pr-2 py-1.5 font-mono text-sm" style={{ '--strand': threadColor(i) } as CSSProperties}>
              {props.sources.length > 1 && <span className="text-soft">{i + 1}.</span>}
              {sourceDisplay(s)}
              <button
                type="button"
                onClick={() => props.onChange(props.sources.filter((x) => x !== s))}
                className="rounded p-0.5 text-soft hover:bg-ground hover:text-bad"
                aria-label={`Remove ${sourceDisplay(s)}`}
              >
                <X className="w-3 h-3" aria-hidden="true" />
              </button>
            </li>
          ))}
        </ol>
      )}
      <input
        id={props.id}
        list={`${props.id}-options`}
        className={`${inputClass} font-mono`}
        value={props.pending}
        onChange={(e) => props.onPendingChange(e.target.value)}
        onKeyDown={onKey}
        onPaste={onPaste}
        placeholder={props.loading ? 'Loading branches…' : props.allowPrLinks ? 'Branch name or pull request link, then Enter' : 'Branch name, then Enter'}
        autoComplete="off"
        aria-describedby={`${props.id}-hint`}
      />
      <datalist id={`${props.id}-options`}>
        {props.options.map((b) => (
          <option key={b} value={b} />
        ))}
      </datalist>
      <p id={`${props.id}-hint`} className="mt-2 text-sm text-soft">
        {props.hint}
      </p>
    </div>
  );
}

/** The sources plus whatever is still typed in the box. */
export function withPending(sources: string[], pending: string): string[] {
  return [...sources, ...splitSources(pending).filter((s) => !sources.includes(s))];
}

export function TargetSelect({ project, value, onChange, id = 'run-target' }: { project: Project; value: string; onChange: (v: string) => void; id?: string }) {
  return (
    <div>
      <label htmlFor={id} className={labelClass}>
        Target Branch <span className="text-bad">*</span>
      </label>
      <select id={id} className={`${inputClass} font-mono`} value={value} onChange={(e) => onChange(e.target.value)} aria-describedby={`${id}-hint`}>
        {project.branches.map((b) => (
          <option key={b} value={b}>
            {b}
          </option>
        ))}
      </select>
      <p id={`${id}-hint`} className="mt-2 text-sm text-soft">
        One of this project's environment branches. Change them in the Environment tab.
      </p>
    </div>
  );
}

// ---------------------------------------------------------------- notices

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

export function StatusList({ items }: { items: { tone: 'ok' | 'warn' | 'info' | 'ai'; text: React.ReactNode }[] }) {
  return (
    <ul className="space-y-2.5 text-sm max-w-[68ch]">
      {items.map((it, i) => (
        <li key={i} className="flex items-start gap-2">
          {it.tone === 'ok' && <CheckCircle2 className="w-4 h-4 mt-0.5 text-ok shrink-0" aria-hidden="true" />}
          {it.tone === 'warn' && <AlertTriangle className="w-4 h-4 mt-0.5 text-warn shrink-0" aria-hidden="true" />}
          {it.tone === 'info' && <Info className="w-4 h-4 mt-0.5 text-soft shrink-0" aria-hidden="true" />}
          {it.tone === 'ai' && <Sparkles className="w-4 h-4 mt-0.5 text-act shrink-0" aria-hidden="true" />}
          <span>{it.text}</span>
        </li>
      ))}
    </ul>
  );
}

// ---------------------------------------------------------------- run view

const STEP_STYLE: Record<MergeStep['level'], string> = { info: 'text-soft', success: 'text-ok', warning: 'text-warn', error: 'text-bad' };

const KIND_TEXT: Record<MergeRun['kind'], { running: string; succeeded: string; failed: string; again: string }> = {
  merge: { running: 'Merging…', succeeded: 'Merge complete', failed: 'Merge stopped', again: 'Run another merge' },
  pull_requests: { running: 'Opening pull requests…', succeeded: 'Pull requests ready', failed: 'Some pull requests were not opened', again: 'Open more pull requests' },
  review: { running: 'Reviewing…', succeeded: 'Review complete', failed: 'Review stopped', again: 'Run another review' },
};

const RESULT_TEXT: Record<RepoMergeResult['status'], string> = {
  merged: 'merged',
  up_to_date: 'already up to date',
  failed: 'failed',
  skipped: 'skipped',
  pr_opened: 'pull request open',
  reviewed: 'reviewed',
  awaiting_review: 'waiting for your approval on GitHub',
};

export const KIND_LABEL: Record<MergeRun['kind'], string> = { merge: 'Merge', pull_requests: 'Pull requests', review: 'AI review' };

export function runTitle(run: MergeRun): string {
  const n = run.sources.length;
  const what = n === 1 ? tagText(run.sources[0]) : String(n);
  if (run.kind === 'review') return `Review of ${what} for ${run.targetBranch}`;
  if (run.kind === 'pull_requests') return `${n === 1 ? 'Pull request' : `${n} pull requests`} into ${run.targetBranch}`;
  return `Merge ${what} into ${run.targetBranch}`;
}

export function RunView({ run, onNew }: { run: MergeRun; onNew?: () => void }) {
  const logRef = useRef<HTMLOListElement>(null);
  useEffect(() => {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [run.steps.length]);
  const awaiting = run.results.some((r) => r.status === 'awaiting_review');
  const text = awaiting && run.status === 'succeeded' ? { ...KIND_TEXT[run.kind], succeeded: 'Ready for your approval' } : KIND_TEXT[run.kind];
  const shown = run.results.filter((r) => r.status !== 'skipped');
  const skippedResults = run.results.filter((r) => r.status === 'skipped');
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
      <p role="status" className={`font-display font-[850] text-2xl ${run.status === 'failed' ? 'text-bad' : running ? '' : 'text-ok'}`}>
        {run.cancelled ? 'Cancelled' : text[run.status]}
      </p>

      {running && log}
      {running && <CancelRun run={run} />}

      {shown.map((r, i) => (
        <ResultCard key={`${r.source}-${r.repo}-${i}`} run={run} r={r} />
      ))}

      {skippedResults.length > 0 && (
        <ul className="space-y-1.5 text-sm text-soft">
          {skippedResults.map((r, i) => (
            <li key={i}>
              <strong className="text-ink">{r.repo}</strong>
              {r.source && <span className="font-mono"> {sourceDisplay(r.source)}</span>} skipped: {r.skippedReason}
            </li>
          ))}
        </ul>
      )}

      {!running && (
        <details open={run.status === 'failed'} className="space-y-3">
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
        {state === 'failed' ? 'Could not cancel. Try again.' : 'What is already pushed or opened on GitHub stays.'}
      </p>
    </div>
  );
}

const diffLineClass = (line: string) =>
  line.startsWith('+') ? 'text-ok' : line.startsWith('-') ? 'text-bad' : line.startsWith('@@') || line.startsWith('…') ? 'text-soft' : '';

/** The AI's version of a file, compared with either side of the conflict. */
function ResolutionChanges({ diff, target, source }: { diff: { againstTarget: string; againstSource: string }; target: string; source: string }) {
  const [side, setSide] = useState<'againstTarget' | 'againstSource'>('againstTarget');
  const name = side === 'againstTarget' ? target : source;
  return (
    <details className="mt-3">
      <summary className="see w-fit text-sm">See the code</summary>
      <div className="mt-3 flex flex-wrap gap-2" role="group" aria-label="Compare the result with">
        {([['againstTarget', target], ['againstSource', source]] as const).map(([id, label]) => (
          <button
            key={id}
            type="button"
            aria-pressed={side === id}
            onClick={() => setSide(id)}
            className={`min-h-11 rounded-full border-2 px-4 text-sm font-bold [overflow-wrap:anywhere] ${side === id ? 'border-act bg-act text-on-act' : 'border-edge text-ink'}`}
          >
            Compared with {label}
          </button>
        ))}
      </div>
      {diff[side] ? (
        <pre tabIndex={0} aria-label={`Changes compared with ${name}`} className="code-scroll mt-3 max-h-96 overflow-auto rounded-xl bg-ground px-4 py-3 text-sm leading-relaxed">
          {diff[side].split('\n').map((line, i) => (
            <span key={i} className={`block min-h-[1lh] ${diffLineClass(line)}`}>
              {line}
            </span>
          ))}
        </pre>
      ) : (
        <p className="mt-3 text-sm text-soft">The same as the version in {name}.</p>
      )}
    </details>
  );
}

function ResultCard({ run, r }: { run: MergeRun; r: RepoMergeResult }) {
  const target = r.target ?? run.targetBranch;
  const source = r.source ? sourceDisplay(r.source) : run.sourceBranch;
  const cancelled = run.cancelled && Boolean(r.error?.startsWith('You cancelled'));
  return (
    <section className="border-t-2 border-line pt-6 animate-rise">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xl">
          {r.repo}
          <span className="font-mono text-sm font-normal tracking-normal text-soft">
            {target} ← {source}
          </span>
          <span className={`font-sans text-sm tracking-normal font-bold ${r.status === 'failed' ? 'text-bad' : 'text-ok'}`}>{cancelled ? 'cancelled' : RESULT_TEXT[r.status]}</span>
        </h3>
        {r.prUrl && (
          <a href={r.prUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-xs font-bold text-act hover:underline">
            PR #{r.prNumber} {r.prMerged ? '(merged)' : ''} <ExternalLink className="w-3 h-3" aria-hidden="true" />
          </a>
        )}
      </div>
      {r.status === 'awaiting_review' && (
        <p className="mt-3 text-base max-w-[62ch]">
          {r.resolutionPrUrl ? (
            <>
              The AI-resolved merge is in{' '}
              <a href={r.resolutionPrUrl} target="_blank" rel="noreferrer" className="font-bold text-act underline underline-offset-4">
                pull request #{r.resolutionPrNumber}
              </a>
              . Review the resolutions below, then merge it on GitHub. {target} has not been changed.
            </>
          ) : r.resolutionBranch ? (
            <>
              The AI-resolved merge is on branch <span className="font-mono">{r.resolutionBranch}</span>. Open a merge request from it into {target} to review and
              merge. {target} has not been changed.
            </>
          ) : (
            <>No conflicts. Review and merge {r.prNumber ? `pull request #${r.prNumber}` : 'it'} on GitHub. {target} has not been changed.</>
          )}
          {r.mergeAfter?.length ? <> Merge {sentenceList(r.mergeAfter)} first.</> : null}
          {r.includes?.length ? <> It also contains {sentenceList(r.includes)}: merge that first, or merge only this one to land everything together.</> : null}
        </p>
      )}
      {r.heldForReview && (
        <p className="mt-2 text-sm text-warn max-w-[62ch]">
          Not pushed directly:{' '}
          {r.conflicts.some((c) => !/^(high|medium)$/i.test(c.confidence.trim())) ? 'the AI is not confident about a conflict.' : 'it comes after a merge that is waiting for you.'}
        </p>
      )}
      {r.status === 'awaiting_review' && r.prTarget && (
        <p className="mt-3 flex items-start gap-1.5 rounded-xl bg-panel px-4 py-3 text-sm text-warn">
          <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
          <span>
            On GitHub, pull request #{r.prNumber} merges into <strong>{r.prTarget}</strong>, not {target}.{' '}
            {r.resolutionBranch ? 'Merge the AI-resolved one instead.' : `Change its target there first, or merging it changes ${r.prTarget}.`}
          </span>
        </p>
      )}
      {r.error && <p className="mt-2 text-sm text-bad">{r.error}</p>}
      {r.mergeCommit && <p className="mt-1 font-mono text-xs text-soft">merge commit {r.mergeCommit.slice(0, 10)}</p>}
      {r.noFileChanges && (
        <p className="mt-2 flex items-start gap-1.5 rounded-xl bg-panel px-4 py-3 text-sm text-warn">
          <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
          <span>
            No files changed in <strong>{target}</strong>. Everything {source} adds was already there, so the merge only records history (GitHub shows "0 files
            changed" for the merge commit).
          </span>
        </p>
      )}
      {r.review && <ReviewBlock review={r.review} posted={r.reviewPosted} prNumber={r.prNumber} source={source} target={target} />}
      {r.analysis && (
        <details className="mt-3">
          <summary className="cursor-pointer text-xs font-bold text-ink">Changes</summary>
          <p className="mt-2 whitespace-pre-wrap text-xs text-ink">{r.analysis}</p>
        </details>
      )}
      {r.conflicts.length > 0 && (
        <div className="mt-5">
          <p className="text-sm font-bold text-ink">Conflicts resolved by AI</p>
          <ul className="mt-1.5 space-y-2">
            {r.conflicts.map((c) => (
              <li key={c.file} style={{ '--strand': threadColor(Math.max(0, run.sources.indexOf(r.source ?? ''))) } as CSSProperties} className="strand rounded-xl bg-panel pl-6 pr-5 py-4">
                <p className="font-mono text-sm font-bold">
                  {c.file} <span className="font-sans font-normal text-soft">· {c.confidence} confidence</span>
                  {c.kept === 'target' && <span className="ml-2 rounded-full bg-warn px-2.5 py-0.5 font-sans text-xs font-bold text-[#0B2E2C]">Kept {target}'s version</span>}
                  {c.kept === 'source' && <span className="ml-2 rounded-full bg-warn px-2.5 py-0.5 font-sans text-xs font-bold text-[#0B2E2C]">Took {source}'s version</span>}
                </p>
                <p className="mt-2 whitespace-pre-wrap text-sm max-w-[65ch]">{c.explanation}</p>
                {c.diff && <ResolutionChanges diff={c.diff} target={r.includes?.length ? `${target} and earlier sources` : target} source={source} />}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

const VERDICT_STYLE: Record<PrReview['verdict'], string> = { Approve: 'text-ok', Comment: 'text-ink', 'Request changes': 'text-bad' };

const SEVERITY = { High: ['text-bad', 'var(--color-bad)'], Medium: ['text-warn', 'var(--color-warn)'], Low: ['text-soft', 'var(--color-soft)'] } as const;

function reviewText(review: PrReview, source: string, target: string): string {
  const lines = [`MergeFalcon AI review: ${review.verdict}`, `${source} → ${target}`, '', review.summary];
  for (const f of review.findings) {
    lines.push('', `[${f.severity}] ${f.title}${f.file ? ` (${f.file}${f.line ? `:${f.line}` : ''})` : ''}`, f.detail);
    if (f.suggestion) lines.push(`Suggestion: ${f.suggestion}`);
  }
  return lines.join('\n');
}

function ReviewBlock({ review, posted, prNumber, source, target }: { review: PrReview; posted?: boolean; prNumber?: number; source: string; target: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(reviewText(review, source, target));
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // clipboard blocked: nothing to do
    }
  };
  return (
    <div className="mt-3 space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className={`font-display font-[850] text-2xl ${VERDICT_STYLE[review.verdict]}`}>{review.verdict}</span>
        <span className="text-xs text-soft">{review.findings.length} finding(s)</span>
        {posted && prNumber && <span className="text-xs text-ok">Posted on PR #{prNumber}</span>}
        <button type="button" onClick={() => void copy()} className="ml-auto inline-flex items-center gap-1 text-xs font-bold text-act hover:underline">
          <Copy className="w-3 h-3" aria-hidden="true" /> {copied ? 'Copied' : 'Copy review'}
        </button>
      </div>
      <p className="whitespace-pre-wrap text-base max-w-[65ch]">{review.summary}</p>
      {review.findings.length > 0 && (
        <ul className="space-y-2">
          {review.findings.map((f, i) => (
            <li key={i} className="strand rounded-xl bg-panel pl-6 pr-5 py-4" style={{ '--strand': SEVERITY[f.severity][1] } as CSSProperties}>
              <p className="flex flex-wrap items-center gap-2 text-sm">
                <span className={`font-bold ${SEVERITY[f.severity][0]}`}>{f.severity}</span>
                <span className="font-bold text-ink">{f.title}</span>
                {f.file && (
                  <span className="font-mono text-soft">
                    {f.file}
                    {f.line ? `:${f.line}` : ''}
                  </span>
                )}
              </p>
              <p className="mt-2 whitespace-pre-wrap text-sm max-w-[65ch]">{f.detail}</p>
              {f.suggestion && <p className="mt-1.5 whitespace-pre-wrap text-sm text-soft max-w-[65ch]">Suggestion: {f.suggestion}</p>}
            </li>
          ))}
        </ul>
      )}
      {review.truncated && <p className="text-xs text-warn">The diff was too large to review in full; only the first part was reviewed.</p>}
    </div>
  );
}
