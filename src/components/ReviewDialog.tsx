import { useCallback, useState, type FormEvent } from 'react';
import { Loader2, ScanSearch } from 'lucide-react';
import { api } from '../lib/api.ts';
import type { MergeRun, Project } from '../lib/types.ts';
import { MergeStage } from './MergeStage.tsx';
import { Modal, inputClass, labelClass, primaryButtonClass, secondaryButtonClass } from './Modal.tsx';
import { OpenPullRequestPicker, RunView, SourceListField, StatusList, TargetSelect, runTitle, useProjectRunData, useRunPolling, withPending } from './RunView.tsx';

/** AI review of one or more branches or pull requests against a target. Nothing is merged. */
export function ReviewDialog({ project, onClose, onRunUpdate }: { project: Project; onClose: () => void; onRunUpdate: () => void }) {
  const { readiness, branches, loadingBranches, loadError, loadReadiness } = useProjectRunData(project, true);
  const [sources, setSources] = useState<string[]>([]);
  const [pending, setPending] = useState('');
  const [target, setTarget] = useState(project.branches[0] ?? '');
  const [repository, setRepository] = useState('');
  const [postComment, setPostComment] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [run, setRun] = useState<MergeRun | null>(null);
  useRunPolling(project.id, run, setRun, onRunUpdate);

  const all = withPending(sources, pending);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (all.length === 0) return setError('Add at least one branch or pull request link to review.');
    setStarting(true);
    try {
      const d = await api<{ run: MergeRun }>(`/api/projects/${encodeURIComponent(project.id)}/reviews`, {
        method: 'POST',
        body: { sources: all, targetBranch: target, repository, postComment },
      });
      setSources(all);
      setPending('');
      setRun(d.run);
      onRunUpdate();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not start the review.');
    } finally {
      setStarting(false);
    }
  };

  const reset = useCallback(() => {
    setRun(null);
    void loadReadiness();
  }, [loadReadiness]);

  const noAi = readiness !== null && !readiness.ai.configured;

  return (
    <Modal title={run ? runTitle(run) : 'AI Pull Request Review'} onClose={onClose} stage={<MergeStage kind="review" sources={all} target={run?.targetBranch ?? target} run={run} />}>
      {run ? (
        <RunView run={run} onNew={reset} />
      ) : (
        <form onSubmit={submit} className="space-y-7" noValidate>
          <SourceListField
            id="review-sources"
            label="Branches or Pull Requests to Review"
            hint="Add one or more branches, or paste GitHub pull request links. Nothing is merged or pushed."
            sources={sources}
            onChange={setSources}
            pending={pending}
            onPendingChange={setPending}
            options={branches}
            loading={loadingBranches}
            allowPrLinks
          />
          <TargetSelect id="review-target" project={project} value={target} onChange={setTarget} />
          <OpenPullRequestPicker projectId={project.id} target={target} sources={sources} onAdd={(urls) => setSources([...sources, ...urls.filter((u) => !sources.includes(u))])} />
          {project.repositories.length > 1 && (
            <div>
              <label htmlFor="review-repo" className={labelClass}>
                Repository
              </label>
              <select id="review-repo" className={inputClass} value={repository} onChange={(e) => setRepository(e.target.value)}>
                <option value="">All repositories that have the branch</option>
                {project.repositories.map((r) => (
                  <option key={r} value={r}>
                    {r === '.' ? project.name : r}
                  </option>
                ))}
              </select>
            </div>
          )}
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" className="mt-1 w-4.5 h-4.5" checked={postComment} onChange={(e) => setPostComment(e.target.checked)} />
            <span>
              Also post the review as a comment on the open pull request
              <span className="block text-xs text-soft">Uses your GitHub connection. Branches without an open pull request are reviewed here only.</span>
            </span>
          </label>

          {readiness && (
            <StatusList
              items={[
                readiness.ai.configured
                  ? { tone: 'ai', text: `Reviewed by ${readiness.ai.label ?? readiness.ai.provider} (${readiness.ai.model}). The diff is sent to this provider.` }
                  : { tone: 'warn', text: 'AI review needs an AI provider. Add and activate one in Settings.' },
                ...(postComment && !readiness.github.signedIn
                  ? [{ tone: 'warn' as const, text: 'Not signed in to GitHub, so the review is shown here only. Sign in under Settings > GitHub login to post it.' }]
                  : []),
              ]}
            />
          )}

          {(error || loadError) && (
            <p role="alert" className="text-sm text-bad">
              {error || loadError}
            </p>
          )}
          <div className="flex flex-wrap gap-3 pt-2">
            <button type="button" className={secondaryButtonClass} onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className={primaryButtonClass} disabled={starting || !readiness || readiness.running || noAi}>
              {starting ? <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /> : <ScanSearch className="w-4 h-4" aria-hidden="true" />}
              {readiness?.running ? 'Something is running…' : all.length > 1 ? `Review ${all.length}` : 'Review'}
            </button>
          </div>
        </form>
      )}
    </Modal>
  );
}
