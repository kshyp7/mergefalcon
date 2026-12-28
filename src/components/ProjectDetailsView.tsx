import { useCallback, useEffect, useState } from 'react';
import { ArrowLeft, Loader2 } from 'lucide-react';
import { api } from '../lib/api.ts';
import { sentenceList, timeAgo } from '../lib/format.ts';
import type { MergeRun, Project, RunKind } from '../lib/types.ts';
import { ConfirmDialog } from './ConfirmDialog.tsx';
import { CreatePullRequestsDialog, MergePullRequestsDialog } from './GithubDialogs.tsx';
import { GithubEnvironmentTab } from './GithubEnvironmentTab.tsx';
import { Loom, projectThreads } from './Loom.tsx';
import { RunDialog } from './RunDialog.tsx';
import { KIND_LABEL } from './RunView.tsx';

const RUN_TEXT: Record<MergeRun['status'], string> = { running: 'Running', succeeded: 'Done', failed: 'Stopped' };

interface ProjectDetailsViewProps {
  projectId: string;
  onBack: () => void;
}

export function ProjectDetailsView({ projectId, onBack }: ProjectDetailsViewProps) {
  const [project, setProject] = useState<Project | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<RunKind | null>(null);
  const [runs, setRuns] = useState<MergeRun[]>([]);
  const [deleting, setDeleting] = useState(false);
  const [openRun, setOpenRun] = useState<MergeRun | null>(null);

  const load = useCallback(async () => {
    try {
      const data = await api<{ project: Project }>(`/api/projects/${encodeURIComponent(projectId)}`);
      setProject(data.project);
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : 'Could not load the project.');
    }
  }, [projectId]);

  const loadRuns = useCallback(async () => {
    try {
      const data = await api<{ runs: MergeRun[] }>(`/api/projects/${encodeURIComponent(projectId)}/merges`);
      setRuns(data.runs);
    } catch {
      // history is optional
    }
  }, [projectId]);

  useEffect(() => {
    void load();
    void loadRuns();
  }, [load, loadRuns]);

  const save = useCallback(
    async (patch: Partial<Project>) => {
      const data = await api<{ project: Project }>(`/api/projects/${encodeURIComponent(projectId)}`, { method: 'PUT', body: patch });
      setProject(data.project);
      return data.project;
    },
    [projectId]
  );

  const refreshRuns = useCallback(() => void loadRuns(), [loadRuns]);
  const closeDialog = useCallback(() => {
    setDialog(null);
    void loadRuns();
  }, [loadRuns]);

  const remove = async () => {
    await api(`/api/projects/${encodeURIComponent(projectId)}`, { method: 'DELETE' });
    onBack();
  };

  if (loadError) {
    return (
      <div className="px-[5vw] pt-32">
        <BackLink onBack={onBack} />
        <p role="alert" className="mt-6 text-bad">{loadError}</p>
      </div>
    );
  }
  if (!project) {
    return (
      <p className="flex items-center gap-3 px-[5vw] pt-32 text-soft">
        <Loader2 className="w-5 h-5 animate-spin" aria-hidden="true" /> Loading project…
      </p>
    );
  }

  const ready = project.missing.length === 0;

  return (
    <Loom threads={projectThreads(project, 24, 0, ready ? {} : { stop: 'setup', frayed: true })}>
      <section className="relative flex flex-col justify-between gap-10 min-h-[min(70svh,680px)] px-[5vw] pt-44 pb-14">
        <div className="absolute inset-y-0 inset-x-[2vw]" data-rope="" data-flat="all" data-w="9" aria-hidden="true" />
        <div className="relative space-y-6">
          <h1 className="!leading-[0.9] tracking-[-0.035em] [overflow-wrap:anywhere]" style={{ fontSize: `clamp(2.6rem, min(${Math.max(5, Math.min(12, 105 / project.name.length)).toFixed(1)}vw, 22svh), 13rem)` }}>
            <span data-weave className="block">{project.name}</span>
          </h1>
        </div>
        <div className="relative w-fit max-w-3xl rounded-[22px] bg-panel p-6 sm:p-7 space-y-5">
          <BackLink onBack={onBack} />
          {ready ? (
            <p className="text-lg max-w-[56ch]">
              Ready to merge into {sentenceList(project.branches, 'or')}.
            </p>
          ) : (
            <p className="text-lg max-w-[56ch]">
              <strong>Finish the setup to unlock pull requests and merges.</strong> Still needed: {project.missing.join(' · ')}
            </p>
          )}
          {ready && (
            <div className="flex flex-wrap gap-3">
              <button type="button" onClick={() => setDialog('create_merge')} className="btn">
                Create and merge
              </button>
              <button type="button" onClick={() => setDialog('pull_requests')} className="btn btn-quiet">
                Create pull requests
              </button>
              <button type="button" onClick={() => setDialog('merge_prs')} className="btn btn-quiet">
                Merge pull requests
              </button>
            </div>
          )}
          {project.repositories.length > 0 && <p className="font-mono text-sm text-soft [overflow-wrap:anywhere]">{project.repositories.join('  ·  ')}</p>}
        </div>
      </section>

      <div className="page-gutter pt-44 pb-24">
        <div className="gutter" aria-hidden="true">
          <div className="absolute inset-0" data-rope="" data-w="6" />
          <span className="absolute -top-12" data-stop="setup" />
        </div>
        <div className="min-w-0 space-y-28">
          <section>
            <h2 className="text-[clamp(2.2rem,5vw,4.6rem)]">Environment</h2>
            <div className="mt-10 animate-rise">
              <GithubEnvironmentTab project={project} onSave={save} />
            </div>
          </section>

          {runs.length > 0 && (
            <section>
              <h2 className="text-[clamp(2.2rem,5vw,4.6rem)]">Activity</h2>
              <ul className="mt-8">
                {runs.map((r) => (
                  <li key={r.id} data-ring={r.status === 'succeeded' ? 'ok' : r.status === 'failed' ? 'bad' : 'busy'} className="border-t-2 border-line">
                    <button type="button" onClick={() => setOpenRun(r)} className="group w-full py-6 text-left">
                      <span className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
                        <span className="font-display font-[850] text-2xl group-hover:text-act transition-colors">{KIND_LABEL[r.kind]}</span>
                        <span className={`text-sm font-bold ${r.status === 'failed' ? 'text-bad' : r.status === 'running' ? 'text-act' : 'text-ok'}`}>
                          {r.cancelled ? 'Cancelled' : r.status === 'failed' && r.kind !== 'pull_requests' ? 'Needs you' : RUN_TEXT[r.status]} <span className="font-medium text-soft" title={new Date(r.startedAt).toLocaleString()}>{timeAgo(r.startedAt)}</span>
                        </span>
                      </span>
                      <span className="mt-2 block font-mono text-sm text-soft [overflow-wrap:anywhere]">
                        {r.targetBranch} ← {r.sources.join(', ')}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )}

          <button type="button" onClick={() => setDeleting(true)} className="see text-sm hover:!text-bad">
            Delete project
          </button>
        </div>
      </div>

      {(dialog === 'pull_requests' || dialog === 'create_merge') && <CreatePullRequestsDialog project={project} merge={dialog === 'create_merge'} onClose={closeDialog} onRunUpdate={refreshRuns} />}
      {dialog === 'merge_prs' && <MergePullRequestsDialog project={project} onClose={closeDialog} onRunUpdate={refreshRuns} />}
      {deleting && (
        <ConfirmDialog title={`Delete ${project.name}?`} confirm="Delete project" onClose={() => setDeleting(false)} onConfirm={remove}>
          Its settings and history are removed here. Nothing changes on GitHub.
        </ConfirmDialog>
      )}
      {openRun && <RunDialog project={project} run={openRun} onClose={() => setOpenRun(null)} onRunUpdate={refreshRuns} />}
    </Loom>
  );
}

function BackLink({ onBack }: { onBack: () => void }) {
  return (
    <button type="button" onClick={onBack} className="see inline-flex items-center gap-2 text-sm">
      <ArrowLeft className="w-4 h-4" aria-hidden="true" /> All projects
    </button>
  );
}
