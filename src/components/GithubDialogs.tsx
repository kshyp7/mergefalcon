/** The three actions on GitHub projects: create pull requests, merge pull requests, or both in one go. */
import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { ArrowLeft, ArrowUpRight, GitMerge, GitPullRequest, Loader2 } from 'lucide-react';
import { api } from '../lib/api.ts';
import { plural } from '../lib/format.ts';
import { MAX_PULL_REQUESTS } from '../lib/pullRequests.ts';
import type { MergeRun, Project, RunKind } from '../lib/types.ts';
import { Select } from './Dropdown.tsx';
import { MergeStage, useLit } from './MergeStage.tsx';
import { Modal, labelClass, primaryButtonClass, secondaryButtonClass } from './Modal.tsx';
import { PullRequestGroups, usePullRequestGroups } from './PullRequestGroups.tsx';
import { GithubSignInNotice, RunView, StatusList, githubVia, runTitle, useProjectRunData, useRunPolling, type Readiness } from './RunView.tsx';

interface DialogProps {
  project: Project;
  onClose: () => void;
  onRunUpdate: () => void;
}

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

const uniqueTargets = (targets: string[]) => [...new Set(targets)].join(', ');

/** Starting a run and following it. */
function useRun(project: Project, onRunUpdate: () => void) {
  const [run, setRun] = useState<MergeRun | null>(null);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useRunPolling(project.id, run, setRun, onRunUpdate);
  const start = async (route: 'pull-requests' | 'merges', body: unknown) => {
    setStarting(true);
    setError(null);
    try {
      setRun((await api<{ run: MergeRun }>(`/api/projects/${encodeURIComponent(project.id)}/${route}`, { method: 'POST', body })).run);
      onRunUpdate();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not start.');
    } finally {
      setStarting(false);
    }
  };
  return { run, setRun, starting, error, setError, start };
}

/** Merging can't be undone from here, so it is always asked once more, with every target in view. */
function ConfirmMerge({ items, starting, error, onBack, onConfirm }: { items: { key: string; title: string; detail: string; target: string }[]; starting: boolean; error: string | null; onBack: () => void; onConfirm: () => void }) {
  return (
    <div className="space-y-7">
      <p className="text-lg max-w-[56ch]">This changes the target branches on GitHub. They are merged in this order:</p>
      <ol className="border-y-2 border-line divide-y-2 divide-line">
        {items.map((it, i) => (
          <li key={it.key} className="grid grid-cols-[1.5rem_minmax(0,1fr)] gap-x-3 py-4">
            <span className="font-mono text-soft">{i + 1}.</span>
            <span className="min-w-0">
              <span className="block font-bold [overflow-wrap:anywhere]">{it.title}</span>
              <span className="block font-mono text-sm text-soft [overflow-wrap:anywhere]">
                {it.detail} · into <strong className="text-ink">{it.target}</strong>
              </span>
            </span>
          </li>
        ))}
      </ol>
      <Rules />
      <ErrorText text={error} />
      <div className="flex flex-wrap gap-3">
        <button type="button" className={secondaryButtonClass} onClick={onBack} disabled={starting}>
          <ArrowLeft className="w-4 h-4" aria-hidden="true" /> Back
        </button>
        <button type="button" className={primaryButtonClass} onClick={onConfirm} disabled={starting}>
          {starting ? <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /> : <GitMerge className="w-4 h-4" aria-hidden="true" />}
          Yes, merge {items.length === 1 ? 'it' : `all ${items.length}`}
        </button>
      </div>
    </div>
  );
}

function Rules() {
  return (
    <StatusList
      items={[
        { tone: 'warn', text: 'A pull request with conflicts is skipped and shown to you, so you can resolve it on your own. The others continue.' },
        { tone: 'info', text: 'GitHub does the merging, so branch rules, approvals and checks still apply. MergeFalcon waits for checks that are running.' },
      ]}
    />
  );
}

function ErrorText({ text }: { text: string | null }) {
  return text ? (
    <p role="alert" className="text-sm text-bad">
      {text}
    </p>
  ) : null;
}

function SignIn({ readiness, what, onRecheck }: { readiness: Readiness | null; what: string; onRecheck: () => void }) {
  return readiness && !readiness.github.signedIn ? <GithubSignInNotice what={what} onRecheck={onRecheck} /> : null;
}

function Actions({ onClose, busy, disabled, icon, children }: { onClose: () => void; busy: boolean; disabled: boolean; icon: ReactNode; children: ReactNode }) {
  return (
    <div className="flex flex-wrap gap-3 pt-2">
      <button type="button" className={secondaryButtonClass} onClick={onClose}>
        Cancel
      </button>
      <button type="submit" className={primaryButtonClass} disabled={disabled || busy}>
        {busy ? <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /> : icon}
        {children}
      </button>
    </div>
  );
}

/** Creates a pull request for every combination chosen. With `merge`, each one is also merged before the next is created. */
export function CreatePullRequestsDialog({ project, merge, onClose, onRunUpdate }: DialogProps & { merge: boolean }) {
  const { readiness, branches, byRepository, loadingBranches, loadError, loadReadiness } = useProjectRunData(project, true);
  const chosen = usePullRequestGroups(project, byRepository);
  const [tried, setTried] = useState(false);
  const { items, problem } = chosen;
  const [confirming, setConfirming] = useState(false);
  const { run, setRun, starting, error, setError, start } = useRun(project, onRunUpdate);
  const lit = useLit(run);
  const kind: RunKind = merge ? 'create_merge' : 'pull_requests';

  const send = () => start('pull-requests', { merge, items: items.map(({ repository, sourceBranch, targetBranch }) => ({ repository, sourceBranch, targetBranch })) });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    setError(null);
    if (problem) return;
    if (merge) setConfirming(true);
    else void send();
  };
  const reset = () => {
    setRun(null);
    setConfirming(false);
    setTried(false);
    chosen.reset();
    void loadReadiness();
  };

  const title = run ? runTitle(run) : confirming ? `Create and merge ${plural(items.length, 'pull request')}?` : merge ? 'Create and merge' : 'Create pull requests';
  return (
    <Modal title={title} onClose={onClose} lit={lit} stage={<MergeStage kind={kind} sources={items.map((i) => i.sourceBranch)} target={run?.targetBranch ?? (uniqueTargets(items.map((i) => i.targetBranch)) || project.branches[0])} run={run} />}>
      {run ? (
        <RunView run={run} onNew={reset} />
      ) : confirming ? (
        <ConfirmMerge
          items={items.map((i) => ({ key: i.id, title: i.sourceBranch, detail: i.repository, target: i.targetBranch }))}
          starting={starting}
          error={error}
          onBack={() => setConfirming(false)}
          onConfirm={() => void send()}
        />
      ) : (
        <form onSubmit={submit} className="space-y-7" noValidate>
          <p className="text-sm text-soft max-w-[64ch]">
            Tick one or more in each field. Every source branch gets a pull request into every target branch, in every repository you tick.{' '}
            {merge ? 'Each one is created and then merged, one after another.' : 'They are only created: nothing is merged.'} An open pull request for the same branches is reused.
          </p>
          <PullRequestGroups project={project} state={chosen} branches={branches} byRepository={byRepository} loading={loadingBranches} merge={merge} />
          {merge ? <Rules /> : readiness?.github.signedIn && <StatusList items={[{ tone: 'ok', text: <>Created{githubVia(readiness.github)}.</> }]} />}
          <SignIn readiness={readiness} what="create pull requests" onRecheck={() => void loadReadiness()} />
          <ErrorText text={((tried || items.length > MAX_PULL_REQUESTS) && problem) || error || loadError} />
          <Actions onClose={onClose} busy={starting} disabled={!readiness || readiness.running || !readiness.github.signedIn} icon={merge ? <GitMerge className="w-4 h-4" aria-hidden="true" /> : <GitPullRequest className="w-4 h-4" aria-hidden="true" />}>
            {readiness?.running ? 'Something is running…' : items.length === 0 ? (merge ? 'Create and merge…' : 'Create pull requests') : merge ? `Create and merge ${items.length === 1 ? 'it' : items.length}…` : `Create ${plural(items.length, 'pull request')}`}
          </Actions>
        </form>
      )}
    </Modal>
  );
}

/** Picks from the open pull requests of the project and merges them in the order they were ticked. */
export function MergePullRequestsDialog({ project, onClose, onRunUpdate }: DialogProps) {
  const { readiness, loadError, loadReadiness } = useProjectRunData(project, true);
  const [open, setOpen] = useState<{ pullRequests: OpenPr[]; elsewhere: number; errors: string[] } | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [conflicts, setConflicts] = useState<string[]>([]);
  const [target, setTarget] = useState('');
  const [picked, setPicked] = useState<OpenPr[]>([]);
  const [confirming, setConfirming] = useState(false);
  const { run, setRun, starting, error, start } = useRun(project, onRunUpdate);
  const lit = useLit(run);
  const signedIn = readiness?.github.signedIn ?? false;

  const load = useCallback(async () => {
    setOpen(null);
    setListError(null);
    setPicked([]);
    try {
      setOpen(await api(`/api/projects/${encodeURIComponent(project.id)}/open-pull-requests`));
    } catch (e) {
      setListError(e instanceof Error ? e.message : 'Could not load the pull requests.');
    }
  }, [project.id]);
  useEffect(() => {
    if (signedIn) void load();
  }, [signedIn, load]);

  // The conflict tags follow the list, and are asked again while GitHub is still working them out.
  useEffect(() => {
    if (!open?.pullRequests.length) return setConflicts([]);
    let timer = 0;
    let gone = false;
    const ask = async (triesLeft: number) => {
      try {
        const d = await api<{ conflicts: string[]; undecided: boolean }>(`/api/projects/${encodeURIComponent(project.id)}/conflicts`);
        if (gone) return;
        setConflicts(d.conflicts);
        if (d.undecided && triesLeft > 0) timer = window.setTimeout(() => void ask(triesLeft - 1), 2500);
      } catch {
        // only tags: merging checks every pull request again
      }
    };
    void ask(5);
    return () => {
      gone = true;
      window.clearTimeout(timer);
    };
  }, [open, project.id]);

  const shown = (open?.pullRequests ?? []).filter((pr) => !target || pr.target === target);
  const pickable = shown.filter((pr) => !pr.draft && !picked.includes(pr));
  const names = picked.map((pr) => `${pr.repository}#${pr.number}`);
  const reset = useCallback(() => {
    setRun(null);
    setConfirming(false);
    void loadReadiness();
    void load();
  }, [load, loadReadiness, setRun]);

  const title = run ? runTitle(run) : confirming ? `Merge ${plural(picked.length, 'pull request')}?` : 'Merge pull requests';
  return (
    <Modal title={title} onClose={onClose} lit={lit} stage={<MergeStage kind="merge_prs" sources={names} target={run?.targetBranch ?? (uniqueTargets(picked.map((pr) => pr.target)) || target || project.branches[0])} run={run} />}>
      {run ? (
        <RunView run={run} onNew={reset} />
      ) : confirming ? (
        <ConfirmMerge
          items={picked.map((pr) => ({ key: pr.url, title: pr.title, detail: `${pr.repository}#${pr.number}`, target: pr.target }))}
          starting={starting}
          error={error}
          onBack={() => setConfirming(false)}
          onConfirm={() => void start('merges', { items: picked.map((pr) => ({ repository: pr.repository, number: pr.number, targetBranch: pr.target })) })}
        />
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            setConfirming(true);
          }}
          className="space-y-7"
          noValidate
        >
          <SignIn readiness={readiness} what="merge pull requests" onRecheck={() => void loadReadiness()} />
          <ErrorText text={loadError} />
          {(signedIn || !readiness) && (
            <>
              <div>
                <label htmlFor="pr-target" className={labelClass}>
                  Show pull requests into
                </label>
                <Select id="pr-target" label="Show pull requests into" mono value={target} onChange={setTarget} options={[{ value: '', label: 'All environments' }, ...project.branches.map((b) => ({ value: b }))]} />
              </div>
              <fieldset>
                <div className="mb-2 flex flex-wrap items-center justify-between gap-3">
                  <legend className="float-left text-sm font-bold">Open pull requests</legend>
                  <span className="flex gap-4">
                    {picked.length > 0 && (
                      <button type="button" onClick={() => setPicked([])} className="see text-sm">
                        Clear
                      </button>
                    )}
                    {pickable.length > 1 && (
                      <button type="button" onClick={() => setPicked([...picked, ...pickable].slice(0, 30))} className="see text-sm">
                        Select all ({shown.filter((pr) => !pr.draft).length})
                      </button>
                    )}
                    <button type="button" onClick={() => void load()} disabled={!open && !listError} className="see text-sm">
                      Refresh
                    </button>
                  </span>
                </div>
                {listError ? (
                  <ErrorText text={listError} />
                ) : !open ? (
                  <p className="flex items-center gap-2 text-sm text-soft">
                    <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /> Asking GitHub…
                  </p>
                ) : shown.length === 0 ? (
                  <p className="rounded-lg border border-dashed border-edge px-4 py-3 text-sm text-soft">No open pull requests into {target || project.branches.join(', ')}.</p>
                ) : (
                  <div className="space-y-6">
                    {[...new Set(shown.map((pr) => pr.repository))].map((repo) => {
                      const prs = shown.filter((pr) => pr.repository === repo);
                      const left = pickable.filter((pr) => pr.repository === repo);
                      const chosen = picked.filter((pr) => pr.repository === repo);
                      return (
                        <section key={repo} aria-label={repo} className="border-t-2 border-line pt-5">
                          <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                            <h3 className="min-w-0 text-xl [overflow-wrap:anywhere]">
                              {repo}
                              <span className="ml-3 inline-block font-sans text-sm font-normal tracking-normal text-soft">
                                {chosen.length > 0 ? `${chosen.length} of ${prs.length} selected` : `${prs.length} open`}
                              </span>
                            </h3>
                            {(left.length > 0 || chosen.length > 0) && (
                              <button
                                type="button"
                                aria-label={`${left.length > 0 ? 'Select' : 'Clear'} all in ${repo}`}
                                onClick={() => setPicked(left.length > 0 ? [...picked, ...left].slice(0, 30) : picked.filter((pr) => pr.repository !== repo))}
                                className="see text-sm"
                              >
                                {left.length > 0 ? 'Select these' : 'Clear these'}
                              </button>
                            )}
                          </div>
                          <ul className="mt-2 divide-y divide-line">
                            {prs.map((pr) => {
                              const place = picked.indexOf(pr);
                              return (
                                <li key={pr.url} className="flex items-center gap-2">
                                  <label className={`flex min-w-0 flex-1 items-start gap-4 py-4 ${pr.draft ? 'opacity-60' : 'cursor-pointer'}`}>
                                    <input
                                      type="checkbox"
                                      className="mt-1 h-4.5 w-4.5 shrink-0 accent-act"
                                      checked={place >= 0}
                                      disabled={pr.draft || (place < 0 && picked.length >= 30)}
                                      onChange={() => setPicked(place >= 0 ? picked.filter((x) => x !== pr) : [...picked, pr])}
                                    />
                                    <span className="min-w-0 flex-1">
                                      <span className="block font-bold [overflow-wrap:anywhere]">
                                        {pr.title} {pr.draft && <span className="rounded bg-raise px-1.5 text-xs font-normal text-soft">draft</span>}
                                        {conflicts.includes(`${pr.repository}#${pr.number}`) && <span className="ml-1 inline-block rounded-full border-2 border-warn px-2 text-xs font-bold text-warn">conflicts</span>}
                                      </span>
                                      <span className="block font-mono text-sm text-soft [overflow-wrap:anywhere]">
                                        #{pr.number} · {pr.source} → {pr.target}
                                        {pr.author && ` · @${pr.author}`}
                                      </span>
                                    </span>
                                    {place >= 0 && picked.length > 1 && <span className="shrink-0 text-sm font-bold text-act">{place + 1}.</span>}
                                  </label>
                                  <a
                                    href={pr.url}
                                    target="_blank"
                                    rel="noreferrer"
                                    aria-label={`Review ${pr.repository}#${pr.number} on GitHub (new tab)`}
                                    className="-mr-2 grid h-11 w-11 shrink-0 place-items-center rounded-full text-act hover:bg-act hover:text-on-act transition-colors"
                                  >
                                    <ArrowUpRight className="w-5 h-5" strokeWidth={2.5} aria-hidden="true" />
                                  </a>
                                </li>
                              );
                            })}
                          </ul>
                        </section>
                      );
                    })}
                  </div>
                )}
                {open?.errors.map((e) => <ErrorText key={e} text={e} />)}
                {open && open.elsewhere > 0 && <p className="mt-2 text-sm text-soft">{plural(open.elsewhere, 'more open pull request')} into branches that are not environments of this project.</p>}
              </fieldset>
            </>
          )}
          <Rules />
          <Actions onClose={onClose} busy={false} disabled={picked.length === 0 || !readiness || readiness.running} icon={<GitMerge className="w-4 h-4" aria-hidden="true" />}>
            {readiness?.running ? 'Something is running…' : picked.length ? `Merge ${picked.length}…` : 'Pick a pull request'}
          </Actions>
        </form>
      )}
    </Modal>
  );
}
