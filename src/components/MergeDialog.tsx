import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { GitMerge, Loader2 } from 'lucide-react';
import { api } from '../lib/api.ts';
import type { MergeRun, Project } from '../lib/types.ts';
import { MergeStage, useLit } from './MergeStage.tsx';
import { Modal, labelClass, primaryButtonClass, secondaryButtonClass } from './Modal.tsx';
import {
  GithubSignInNotice,
  RunView,
  OpenPullRequestPicker,
  githubVia,
  SourceListField,
  StatusList,
  TargetSelect,
  runTitle,
  useProjectRunData,
  useRunPolling,
  withPending,
} from './RunView.tsx';

interface MergeDialogProps {
  project: Project;
  onClose: () => void;
  onRunUpdate: () => void;
}

/**
 * Complete Git Merge: one source, or a queue of several (branches or pull request links),
 * merged one after another into the target, each on top of the previous one.
 */
export function MergeDialog({ project, onClose, onRunUpdate }: MergeDialogProps) {
  const { readiness, branches, loadingBranches, loadError, loadReadiness } = useProjectRunData(project, true);
  const [sources, setSources] = useState<string[]>([]);
  const [pending, setPending] = useState('');
  const [target, setTarget] = useState(project.branches[0] ?? '');
  const [onFailure, setOnFailure] = useState<'stop' | 'skip'>('stop');
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [run, setRun] = useState<MergeRun | null>(null);
  useRunPolling(project.id, run, setRun, onRunUpdate);
  const lit = useLit(run);

  const all = withPending(sources, pending);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (all.length === 0) return setError('Add at least one source branch or pull request link.');
    if (all.includes(target)) return setError('Source and target must be different branches.');
    setStarting(true);
    try {
      const d = await api<{ run: MergeRun }>(`/api/projects/${encodeURIComponent(project.id)}/merges`, {
        method: 'POST',
        body: { sources: all, targetBranch: target, onFailure },
      });
      setSources(all);
      setPending('');
      setRun(d.run);
      onRunUpdate();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not start the merge.');
    } finally {
      setStarting(false);
    }
  };

  const reset = useCallback(() => {
    setRun(null);
    void loadReadiness();
  }, [loadReadiness]);

  return (
    <Modal title={run ? runTitle(run) : 'Complete Git Merge'} onClose={onClose} lit={lit} stage={<MergeStage kind="merge" sources={all} target={run?.targetBranch ?? target} run={run} hasTests={Boolean(readiness ? readiness.testCommand : project.testCommand)} />}>
      {run ? (
        <RunView run={run} onNew={reset} />
      ) : (
        <form onSubmit={submit} className="space-y-7" noValidate>
          <SourceListField
            id="merge-sources"
            label="Source Branches or Pull Requests"
            hint="Add one or more, in the order to merge. Paste several GitHub pull request links at once to merge a batch. Repositories without a source are skipped."
            sources={sources}
            onChange={setSources}
            pending={pending}
            onPendingChange={setPending}
            options={branches}
            loading={loadingBranches}
            allowPrLinks
          />
          <TargetSelect id="merge-target" project={project} value={target} onChange={setTarget} />
          <OpenPullRequestPicker projectId={project.id} target={target} sources={sources} onAdd={(urls) => setSources([...sources, ...urls.filter((u) => !sources.includes(u))])} />

          {all.length > 1 && (
            <fieldset>
              <legend className={labelClass}>If one fails</legend>
              <div className="flex flex-wrap gap-4 text-sm">
                <label className="inline-flex items-center gap-2">
                  <input type="radio" name="on-failure" checked={onFailure === 'stop'} onChange={() => setOnFailure('stop')} />
                  Stop the queue
                </label>
                <label className="inline-flex items-center gap-2">
                  <input type="radio" name="on-failure" checked={onFailure === 'skip'} onChange={() => setOnFailure('skip')} />
                  Skip it and continue
                </label>
              </div>
            </fieldset>
          )}

          {readiness && (
            <StatusList
              items={[
                readiness.ai.configured
                  ? { tone: 'ai', text: `AI conflict resolution: ${readiness.ai.label ?? readiness.ai.provider} (${readiness.ai.model})` }
                  : { tone: 'warn', text: 'No AI provider is active. Clean merges still work, but conflicts will stop the merge. Add one in Settings.' },
                {
                  tone: 'info',
                  text: readiness.aiChangeAnalysis
                    ? 'AI change analysis is on: each diff is also sent to the AI for the pull request description.'
                    : 'AI is used only for conflicts. Pull request descriptions list the commits and files.',
                },
                ...(readiness.github.signedIn
                  ? [
                      {
                        tone: 'ok' as const,
                        text: (
                          <>
                            Pull requests are opened{githubVia(readiness.github)}. Links to existing pull requests are used as they are.
                          </>
                        ),
                      },
                    ]
                  : []),
                readiness.mergeMode === 'review'
                  ? {
                      tone: 'ok',
                      text: `Human approval: nothing is pushed to ${target}. You review and merge each pull request on GitHub.${all.length > 1 ? ' Each source is checked on top of the ones before it, so merge them in this order.' : ''}`,
                    }
                  : { tone: 'warn', text: `Direct push: merges are pushed to ${target} without a human review, unless the AI is not confident about a conflict: that one waits for you. Change this in the Environment tab.` },
                readiness.testCommand
                  ? { tone: 'ok', text: <>Runs <code className="font-mono">{readiness.testCommand}</code> on each merged result first; nothing is pushed if it fails.</> }
                  : { tone: 'info', text: 'No test command set: only syntax checks run. Add one in the Environment tab.' },
                {
                  tone: 'info',
                  text: `Runs on ${project.repositories.length} repositor${project.repositories.length === 1 ? 'y' : 'ies'}. Your own checkouts are not touched.`,
                },
              ]}
            />
          )}

          {readiness && !readiness.github.signedIn && <GithubSignInNotice what="start a merge" onRecheck={() => void loadReadiness()} />}

          {(error || loadError) && (
            <p role="alert" className="text-sm text-bad">
              {error || loadError}
            </p>
          )}

          <div className="flex flex-wrap gap-3 pt-2">
            <button type="button" className={secondaryButtonClass} onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className={primaryButtonClass} disabled={starting || !readiness || readiness.running || !readiness.github.signedIn}>
              {starting ? <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /> : <GitMerge className="w-4 h-4" aria-hidden="true" />}
              {readiness?.running ? 'Something is running…' : all.length > 1 ? `Merge ${all.length} in order` : 'Complete Git Merge'}
            </button>
          </div>
        </form>
      )}
    </Modal>
  );
}

/** A past (or still running) run of any kind, opened from the history. */
export function RunDialog({ project, run: initial, onClose, onRunUpdate }: { project: Project; run: MergeRun; onClose: () => void; onRunUpdate: () => void }) {
  const [run, setRun] = useState<MergeRun>(initial);
  useRunPolling(project.id, run, setRun, onRunUpdate);
  // The history list leaves the code changes out; load the whole run.
  useEffect(() => {
    let open = true;
    api<{ run: MergeRun }>(`/api/projects/${encodeURIComponent(project.id)}/merges/${encodeURIComponent(initial.id)}`)
      .then((d) => open && setRun(d.run))
      .catch(() => undefined); // the summary is still shown
    return () => {
      open = false;
    };
  }, [project.id, initial.id]);
  const lit = useLit(run);
  return (
    <Modal title={runTitle(run)} onClose={onClose} lit={lit} stage={<MergeStage kind={run.kind} sources={run.sources} target={run.targetBranch} run={run} />}>
      <RunView run={run} />
    </Modal>
  );
}
