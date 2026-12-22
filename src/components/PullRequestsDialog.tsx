import { useCallback, useState, type FormEvent } from 'react';
import { GitPullRequest, Loader2, Plus, Trash2 } from 'lucide-react';
import { api } from '../lib/api.ts';
import type { MergeRun, Project } from '../lib/types.ts';
import { MergeStage } from './MergeStage.tsx';
import { Modal, inputClass, primaryButtonClass, secondaryButtonClass } from './Modal.tsx';
import { GithubSignInNotice, RunView, githubVia, StatusList, runTitle, useProjectRunData, useRunPolling } from './RunView.tsx';

interface Row {
  key: number;
  repository: string;
  sourceBranch: string;
  targetBranch: string;
}

const repoName = (project: Project, rel: string) => (rel === '.' ? project.path.split('/').filter(Boolean).pop() ?? rel : rel);

/** Opens pull requests (one per row, each with its own repository and branches). Nothing is merged. */
export function PullRequestsDialog({ project, onClose, onRunUpdate }: { project: Project; onClose: () => void; onRunUpdate: () => void }) {
  const { readiness, branches, loadingBranches, loadError, loadReadiness } = useProjectRunData(project, true);
  const newRow = (key: number): Row => ({ key, repository: project.repositories[0] ?? '', sourceBranch: '', targetBranch: project.branches[0] ?? '' });
  const [rows, setRows] = useState<Row[]>([newRow(1)]);
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [run, setRun] = useState<MergeRun | null>(null);
  useRunPolling(project.id, run, setRun, onRunUpdate);

  const update = (key: number, patch: Partial<Row>) => setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...patch } : r)));

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    const items = rows.map((r) => ({ ...r, sourceBranch: r.sourceBranch.trim() }));
    if (items.some((r) => !r.sourceBranch)) return setError('Fill in the source branch on every row.');
    if (items.some((r) => r.sourceBranch === r.targetBranch)) return setError('A row has the same source and target branch.');
    setStarting(true);
    try {
      const d = await api<{ run: MergeRun }>(`/api/projects/${encodeURIComponent(project.id)}/pull-requests`, {
        method: 'POST',
        body: { items: items.map(({ repository, sourceBranch, targetBranch }) => ({ repository, sourceBranch, targetBranch })) },
      });
      setRun(d.run);
      onRunUpdate();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not start.');
    } finally {
      setStarting(false);
    }
  };

  const reset = useCallback(() => {
    setRun(null);
    void loadReadiness();
  }, [loadReadiness]);

  return (
    <Modal title={run ? runTitle(run) : 'Create Pull Requests'} onClose={onClose} stage={<MergeStage kind="pull_requests" sources={rows.map((r) => r.sourceBranch || 'new')} target={run?.targetBranch ?? [...new Set(rows.map((r) => r.targetBranch))].join(', ')} run={run} />}>
      {run ? (
        <RunView run={run} onNew={reset} />
      ) : (
        <form onSubmit={submit} className="space-y-7" noValidate>
          <p className="text-sm text-soft">Opens a pull request for each row and stops there. Nothing is merged or pushed. An open pull request for the same branches is reused.</p>

          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs text-soft">
                  <th className="pb-1.5 pr-2 font-bold">Repository</th>
                  <th className="pb-1.5 pr-2 font-bold">Source branch</th>
                  <th className="pb-1.5 pr-2 font-bold">Target branch</th>
                  <th className="pb-1.5" aria-label="Remove" />
                </tr>
              </thead>
              <tbody>
                {rows.map((r, i) => (
                  <tr key={r.key}>
                    <td className="py-1 pr-2">
                      <select aria-label={`Repository, row ${i + 1}`} className={inputClass} value={r.repository} onChange={(e) => update(r.key, { repository: e.target.value })}>
                        {project.repositories.map((rel) => (
                          <option key={rel} value={rel}>
                            {repoName(project, rel)}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td className="py-1 pr-2">
                      <input
                        aria-label={`Source branch, row ${i + 1}`}
                        list="pr-branch-options"
                        className={`${inputClass} font-mono`}
                        value={r.sourceBranch}
                        onChange={(e) => update(r.key, { sourceBranch: e.target.value })}
                        placeholder={loadingBranches ? 'Loading…' : 'feature/…'}
                        autoComplete="off"
                      />
                    </td>
                    <td className="py-1 pr-2">
                      <select aria-label={`Target branch, row ${i + 1}`} className={`${inputClass} font-mono`} value={r.targetBranch} onChange={(e) => update(r.key, { targetBranch: e.target.value })}>
                        {project.branches.map((b) => (
                          <option key={b} value={b}>
                            {b}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td className="py-1">
                      <button
                        type="button"
                        onClick={() => setRows((rs) => rs.filter((x) => x.key !== r.key))}
                        disabled={rows.length === 1}
                        className="rounded p-2 text-soft hover:bg-raise hover:text-bad disabled:opacity-30"
                        aria-label={`Remove row ${i + 1}`}
                      >
                        <Trash2 className="w-4 h-4" aria-hidden="true" />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <datalist id="pr-branch-options">
              {branches.map((b) => (
                <option key={b} value={b} />
              ))}
            </datalist>
          </div>
          <button
            type="button"
            onClick={() => setRows((rs) => [...rs, { ...newRow(Math.max(...rs.map((x) => x.key)) + 1), repository: rs[rs.length - 1]?.repository ?? project.repositories[0] ?? '' }])}
            disabled={rows.length >= 20}
            className="inline-flex items-center gap-1 text-sm font-bold text-act hover:underline disabled:opacity-40"
          >
            <Plus className="w-4 h-4" aria-hidden="true" /> Add another pull request
          </button>

          {readiness && (
            <StatusList
              items={[
                readiness.github.signedIn
                  ? { tone: 'ok', text: <>Opened{githubVia(readiness.github)}.</> }
                  : { tone: 'warn', text: 'Not signed in to GitHub.' },
                {
                  tone: 'info',
                  text: readiness.aiChangeAnalysis
                    ? 'AI change analysis is on: descriptions are written by the AI from each diff.'
                    : 'Descriptions list the commits and files (no AI).',
                },
              ]}
            />
          )}
          {readiness && !readiness.github.signedIn && <GithubSignInNotice what="open pull requests" onRecheck={() => void loadReadiness()} />}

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
              {starting ? <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /> : <GitPullRequest className="w-4 h-4" aria-hidden="true" />}
              {readiness?.running ? 'Something is running…' : rows.length > 1 ? `Create ${rows.length} pull requests` : 'Create pull request'}
            </button>
          </div>
        </form>
      )}
    </Modal>
  );
}
