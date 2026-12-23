import { useCallback, useEffect, useState, type CSSProperties, type FormEvent, type KeyboardEvent } from 'react';
import { AlertCircle, ArrowLeft, Loader2, Plus, RefreshCw, Trash2, Users, X } from 'lucide-react';
import { api } from '../lib/api.ts';
import { sentenceList, timeAgo } from '../lib/format.ts';
import {
  FAMILIARITY_OPTIONS,
  TEAM_ROLES,
  type DiscoveredRepo,
  type MergeRun,
  type Project,
  type TeamMember,
  type TeamRole,
} from '../lib/types.ts';
import { threadColor } from '../lib/loom.ts';
import { Loom, projectThreads } from './Loom.tsx';
import { MergeDialog, RunDialog } from './MergeDialog.tsx';
import { PullRequestsDialog } from './PullRequestsDialog.tsx';
import { ReviewDialog } from './ReviewDialog.tsx';
import { KIND_LABEL, sourceDisplay } from './RunView.tsx';
import { Modal, inputClass, labelClass, primaryButtonClass, secondaryButtonClass } from './Modal.tsx';

type DetailTab = 'environment' | 'teams' | 'description';

const TABS: { id: DetailTab; label: string }[] = [
  { id: 'environment', label: 'Environment' },
  { id: 'teams', label: 'Teams' },
  { id: 'description', label: 'Project Description' },
];

const RUN_TEXT: Record<MergeRun['status'], string> = { running: 'Running', succeeded: 'Done', failed: 'Stopped' };

const STACK_SUGGESTIONS = [
  'React + Node.js (Express)',
  'Next.js',
  'Laravel (PHP)',
  'Django (Python)',
  'Ruby on Rails',
  'Spring Boot (Java)',
  '.NET (C#)',
  'Flutter',
  'React Native',
  'Native iOS (Swift)',
  'Native Android (Kotlin)',
];

interface ProjectDetailsViewProps {
  projectId: string;
  onBack: () => void;
}

export function ProjectDetailsView({ projectId, onBack }: ProjectDetailsViewProps) {
  const [project, setProject] = useState<Project | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [tab, setTab] = useState<DetailTab>('environment');
  const [dialog, setDialog] = useState<'merge' | 'pull_requests' | 'review' | null>(null);
  const [runs, setRuns] = useState<MergeRun[]>([]);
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
    if (!project) return;
    if (!window.confirm(`Delete project "${project.name}"? Its settings and merge history are removed. Files on disk are not touched.`)) return;
    try {
      await api(`/api/projects/${encodeURIComponent(projectId)}`, { method: 'DELETE' });
      onBack();
    } catch (e) {
      window.alert(e instanceof Error ? e.message : 'Could not delete the project.');
    }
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
  const tabDone: Record<DetailTab, boolean> = {
    environment: Boolean(project.techStack && project.familiarity && project.branches.length && project.repositories.length),
    teams: project.team.length > 0,
    description: Boolean(project.description.trim()),
  };
  const direct = project.mergeMode === 'direct' && project.familiarity !== 'Unfamiliar';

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
              Ready to merge into {sentenceList(project.branches, 'or')}. {direct ? 'Merges are pushed directly.' : 'A person approves every one.'}
            </p>
          ) : (
            <p className="text-lg max-w-[56ch]">
              <strong>Finish the setup to unlock merges, pull requests and AI review.</strong> Still needed: {project.missing.join(' · ')}
            </p>
          )}
          {ready && (
            <div className="flex flex-wrap gap-3">
              <button type="button" onClick={() => setDialog('merge')} className="btn">
                Complete Git Merge
              </button>
              <button type="button" onClick={() => setDialog('pull_requests')} className="btn btn-quiet">
                Create pull requests
              </button>
              <button type="button" onClick={() => setDialog('review')} className="btn btn-quiet">
                AI review
              </button>
            </div>
          )}
          <p className="font-mono text-sm text-soft [overflow-wrap:anywhere]">{project.path}</p>
        </div>
      </section>

      <div className="page-gutter pt-44 pb-24">
        <div className="gutter" aria-hidden="true">
          <div className="absolute inset-0" data-rope="" data-w="6" />
          <span className="absolute -top-12" data-stop="setup" />
        </div>
        <div className="min-w-0 space-y-28">
          <section>
            <h2 className="text-[clamp(2.2rem,5vw,4.6rem)]">The playbook.</h2>
            <div role="tablist" aria-label="Project playbook" className="mt-8 flex flex-wrap gap-2">
              {TABS.map((t) => {
                const active = tab === t.id;
                return (
                  <button
                    key={t.id}
                    type="button"
                    role="tab"
                    id={`tab-${t.id}`}
                    aria-selected={active}
                    aria-controls={`panel-${t.id}`}
                    onClick={() => setTab(t.id)}
                    className={`inline-flex items-center gap-2.5 min-h-11 rounded-full border-2 px-5 font-bold transition-colors ${active ? 'bg-ink border-ink text-ground' : 'bg-ground border-edge hover:border-ink'}`}
                  >
                    {t.label}
                    <span className={`w-2.5 h-2.5 rounded-full ${tabDone[t.id] ? (active ? 'bg-ground' : 'bg-ok') : 'border-2 border-current'}`} role="img" aria-label={tabDone[t.id] ? 'complete' : 'incomplete'} />
                  </button>
                );
              })}
            </div>
            {/* All three stay mounted, so switching tabs keeps text that isn't saved yet. */}
            {TABS.map((t) => (
              <div key={t.id} role="tabpanel" id={`panel-${t.id}`} aria-labelledby={`tab-${t.id}`} hidden={tab !== t.id} className="mt-10 animate-rise">
                {t.id === 'environment' && <EnvironmentTab project={project} onSave={save} />}
                {t.id === 'teams' && <TeamsTab project={project} onSave={save} />}
                {t.id === 'description' && <DescriptionTab project={project} onSave={save} />}
              </div>
            ))}
          </section>

          {runs.length > 0 && (
            <section>
              <div className="flex flex-wrap items-end justify-between gap-4">
                <h2 className="text-[clamp(2.2rem,5vw,4.6rem)]">Activity</h2>
                <CleanupBranchesButton projectId={project.id} />
              </div>
              <ul className="mt-8">
                {runs.map((r) => (
                  <li key={r.id} data-ring={r.status === 'succeeded' ? 'ok' : r.status === 'failed' ? 'bad' : 'busy'} className="border-t-2 border-line">
                    <button type="button" onClick={() => setOpenRun(r)} className="group w-full py-6 text-left">
                      <span className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
                        <span className="font-display font-[850] text-2xl group-hover:text-act transition-colors">{KIND_LABEL[r.kind]}</span>
                        <span className={`text-sm font-bold ${r.status === 'failed' ? 'text-bad' : r.status === 'running' ? 'text-act' : 'text-ok'}`}>
                          {r.cancelled ? 'Cancelled' : RUN_TEXT[r.status]} <span className="font-medium text-soft" title={new Date(r.startedAt).toLocaleString()}>{timeAgo(r.startedAt)}</span>
                        </span>
                      </span>
                      <span className="mt-2 block font-mono text-sm text-soft [overflow-wrap:anywhere]">
                        {r.targetBranch} ← {r.sources.map(sourceDisplay).join(', ')}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )}

          <button type="button" onClick={remove} className="see text-sm hover:!text-bad">
            Delete project
          </button>
        </div>
      </div>

      {dialog === 'merge' && <MergeDialog project={project} onClose={closeDialog} onRunUpdate={refreshRuns} />}
      {dialog === 'pull_requests' && <PullRequestsDialog project={project} onClose={closeDialog} onRunUpdate={refreshRuns} />}
      {dialog === 'review' && <ReviewDialog project={project} onClose={closeDialog} onRunUpdate={refreshRuns} />}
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

function SaveBar({ dirty, saving, error, savedAt, onSave }: { dirty: boolean; saving: boolean; error: string | null; savedAt: number | null; onSave: () => void }) {
  return (
    <div className="flex flex-row-reverse items-center justify-end gap-4 pt-2">
      {error && (
        <span role="alert" className="text-sm text-bad">
          {error}
        </span>
      )}
      {!error && !dirty && savedAt && <span className="text-sm text-ok">Saved</span>}
      <button type="button" onClick={onSave} disabled={!dirty || saving} className={primaryButtonClass}>
        {saving && <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />}
        Save
      </button>
    </div>
  );
}

function useSaver(onSave: (patch: Partial<Project>) => Promise<Project>) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const run = async (patch: Partial<Project>) => {
    setSaving(true);
    setError(null);
    try {
      await onSave(patch);
      setSavedAt(Date.now());
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save.');
      return false;
    } finally {
      setSaving(false);
    }
  };
  return { saving, error, savedAt, run, setError };
}

// ---------------------------------------------------------------- Environment

function EnvironmentTab({ project, onSave }: { project: Project; onSave: (patch: Partial<Project>) => Promise<Project> }) {
  const [techStack, setTechStack] = useState(project.techStack);
  const [familiarity, setFamiliarity] = useState(project.familiarity);
  const [branches, setBranches] = useState<string[]>(project.branches);
  const [branchInput, setBranchInput] = useState('');
  const [repos, setRepos] = useState<string[]>(project.repositories);
  const [discovered, setDiscovered] = useState<DiscoveredRepo[] | null>(null);
  const [discoverError, setDiscoverError] = useState<string | null>(null);
  const saver = useSaver(onSave);

  const discover = useCallback(async () => {
    setDiscovered(null);
    setDiscoverError(null);
    try {
      const data = await api<{ repositories: DiscoveredRepo[] }>(`/api/projects/${encodeURIComponent(project.id)}/repositories`);
      setDiscovered(data.repositories);
    } catch (e) {
      setDiscoverError(e instanceof Error ? e.message : 'Could not scan the project folder.');
      setDiscovered([]);
    }
  }, [project.id]);

  useEffect(() => {
    void discover();
  }, [discover]);

  const splitBranches = (text: string) => text.split(/[,\s]+/).map((b) => b.trim()).filter(Boolean);
  // Text still in the box counts as a change, so Save works without pressing Enter first.
  const effectiveBranches = [...branches, ...splitBranches(branchInput).filter((b) => !branches.includes(b))];
  const [editing, setEditing] = useState<{ index: number; value: string } | null>(null);

  const commitEdit = () => {
    if (!editing) return;
    const value = editing.value.trim();
    setBranches((prev) => {
      if (!value) return prev.filter((_, i) => i !== editing.index);
      if (prev.some((b, i) => b === value && i !== editing.index)) return prev.filter((_, i) => i !== editing.index);
      return prev.map((b, i) => (i === editing.index ? value : b));
    });
    setEditing(null);
  };

  const dirty =
    techStack !== project.techStack ||
    familiarity !== project.familiarity ||
    effectiveBranches.join('\n') !== project.branches.join('\n') ||
    [...repos].sort().join('\n') !== [...project.repositories].sort().join('\n');

  const addBranch = () => {
    const parts = splitBranches(branchInput);
    if (!parts.length) return;
    setBranches((prev) => [...prev, ...parts.filter((b) => !prev.includes(b))]);
    setBranchInput('');
  };

  const onBranchKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' || e.key === ',') {
      e.preventDefault();
      addBranch();
    }
  };

  // Repos saved earlier but no longer found on disk still show, so they can be unticked.
  const repoOptions: DiscoveredRepo[] = [
    ...(discovered ?? []),
    ...repos.filter((r) => !(discovered ?? []).some((d) => d.path === r)).map((r) => ({ path: r, name: r, remoteUrl: '(not found in the folder)' })),
  ];

  return (
    <div className="grid xl:grid-cols-2 gap-x-20 gap-y-14 max-w-3xl xl:max-w-none">
      <div className="min-w-0 space-y-9">
      <div className="grid gap-6 sm:grid-cols-2">
        <div>
          <label htmlFor="tech-stack" className={labelClass}>
            Tech Stack
          </label>
          <input id="tech-stack" list="stack-suggestions" className={inputClass} value={techStack} onChange={(e) => setTechStack(e.target.value)} placeholder="e.g. React + Node.js (Express)" maxLength={300} />
          <datalist id="stack-suggestions">
            {STACK_SUGGESTIONS.map((s) => (
              <option key={s} value={s} />
            ))}
          </datalist>
        </div>
        <div>
          <label htmlFor="familiarity" className={labelClass}>
            Stack Familiarity
          </label>
          <select id="familiarity" className={inputClass} value={familiarity} onChange={(e) => setFamiliarity(e.target.value as Project['familiarity'])}>
            <option value="">Select…</option>
            {FAMILIARITY_OPTIONS.map((f) => (
              <option key={f} value={f}>
                {f}
              </option>
            ))}
          </select>
        </div>
      </div>

      <div>
        <label htmlFor="branch-input" className={labelClass}>
          Environment Branches
        </label>
        <div className="field !flex flex-wrap items-center gap-2 !p-2 focus-within:border-act">
          {branches.map((b, index) =>
            editing?.index === index ? (
              <input
                key={`edit-${index}`}
                autoFocus
                onFocus={(e) => e.currentTarget.select()}
                aria-label={`Rename branch ${b}`}
                className="w-44 rounded-lg border-2 border-act bg-ground px-3 py-1 font-mono text-sm focus:outline-none"
                value={editing.value}
                onChange={(e) => setEditing({ index, value: e.target.value.replace(/[,\s]/g, '') })}
                onBlur={commitEdit}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    commitEdit();
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    setEditing(null);
                  }
                }}
              />
            ) : (
            <span key={b} className="strand inline-flex items-center gap-2 rounded-lg bg-raise pl-4 pr-2.5 py-1.5 font-mono text-sm" style={{ '--strand': threadColor(index) } as CSSProperties}>
              <button type="button" onClick={() => setEditing({ index, value: b })} title="Click to rename" aria-label={`Rename branch ${b}`} className="hover:underline">
                {b}
              </button>
              <button type="button" onClick={() => setBranches((prev) => prev.filter((x) => x !== b))} aria-label={`Remove branch ${b}`} className="text-soft hover:text-bad">
                <X className="w-3 h-3" aria-hidden="true" />
              </button>
            </span>
            )
          )}
          <input
            id="branch-input"
            className="flex-1 min-w-[10rem] border-0 bg-transparent px-1 py-0.5 text-sm font-mono focus:outline-none"
            value={branchInput}
            onChange={(e) => setBranchInput(e.target.value)}
            onKeyDown={onBranchKey}
            onBlur={addBranch}
            placeholder={branches.length ? 'Add another…' : 'development, staging, main'}
          />
          <button type="button" onClick={addBranch} className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-sm font-bold text-act hover:bg-raise">
            <Plus className="w-3.5 h-3.5" aria-hidden="true" /> Add
          </button>
        </div>
        <p className="mt-2 text-sm text-soft">Press Enter after each branch, e.g. development, staging, main. Click a branch to rename it.</p>
      </div>

      <fieldset>
        <div className="flex items-center justify-between mb-1.5">
          <legend className="text-sm font-bold">Repositories</legend>
          <button type="button" onClick={() => void discover()} className="inline-flex items-center gap-1 see text-sm">
            <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" /> Rescan folder
          </button>
        </div>
        {discovered === null ? (
          <p className="flex items-center gap-2 text-sm text-soft">
            <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /> Looking for git repositories in the project folder…
          </p>
        ) : repoOptions.length === 0 ? (
          <p className="rounded-lg border border-dashed border-edge px-4 py-3 text-sm text-soft">
            {discoverError ?? 'No git repositories found in the project folder (or the two levels below it).'}
          </p>
        ) : (
          <ul className="border-y-2 border-line divide-y-2 divide-line">
            {repoOptions.map((r) => {
              const checked = repos.includes(r.path);
              return (
                <li key={r.path}>
                  <label className="flex items-start gap-4 py-4 cursor-pointer">
                    <input
                      type="checkbox"
                      className="mt-1 h-4.5 w-4.5 shrink-0 accent-act"
                      checked={checked}
                      onChange={() => setRepos((prev) => (checked ? prev.filter((x) => x !== r.path) : [...prev, r.path]))}
                    />
                    <span className="min-w-0">
                      <span className="flex items-center gap-2 text-base font-bold">
                        {r.name}
                        {r.path === '.' && <span className="text-xs font-normal text-soft">(project folder)</span>}
                      </span>
                      <span className="block font-mono text-xs text-soft truncate">{r.remoteUrl || 'no origin remote'}</span>
                    </span>
                  </label>
                </li>
              );
            })}
          </ul>
        )}
      </fieldset>

      <SaveBar
        dirty={dirty}
        saving={saver.saving}
        error={saver.error}
        savedAt={saver.savedAt}
        onSave={() =>
          void saver.run({ techStack, familiarity, branches: effectiveBranches, repositories: repos }).then((ok) => {
            if (ok) {
              setBranches(effectiveBranches);
              setBranchInput('');
            }
          })
        }
      />

      </div>
      <div className="min-w-0 space-y-12">
        <MergeSafetyCard project={project} onSave={onSave} />
        <AiAnalysisSwitch project={project} onSave={onSave} />
      </div>
    </div>
  );
}

/** How merges reach the target branch, and the test command run before anything is pushed. */
function MergeSafetyCard({ project, onSave }: { project: Project; onSave: (patch: Partial<Project>) => Promise<Project> }) {
  const [mode, setMode] = useState(project.mergeMode);
  const [testCommand, setTestCommand] = useState(project.testCommand);
  const saver = useSaver(onSave);
  const unfamiliar = project.familiarity === 'Unfamiliar';
  const dirty = mode !== project.mergeMode || testCommand.trim() !== project.testCommand;
  return (
    <fieldset className="space-y-7">
      <legend className="sr-only">Merge safety</legend>
      <h3 className="text-3xl" aria-hidden="true">Merge safety</h3>
      <div role="radiogroup" aria-label="Merge mode" className="space-y-4">
        <label className="flex items-start gap-3 cursor-pointer">
          <input type="radio" name="merge-mode" className="mt-1.5 w-4.5 h-4.5 shrink-0 accent-act" checked={mode === 'review'} onChange={() => setMode('review')} />
          <span>
            <span className="font-bold">Human approval</span> <span className="text-sm text-ok">(recommended)</span>
            <span className="block text-sm text-soft max-w-[64ch]">
              Nothing is pushed to the target branch. AI-resolved conflicts go to a new branch and pull request; a person reviews and merges on GitHub, so
              branch protection and CI still apply.
            </span>
          </span>
        </label>
        <label className={`flex items-start gap-3 ${unfamiliar ? 'opacity-50' : 'cursor-pointer'}`}>
          <input type="radio" name="merge-mode" className="mt-1.5 w-4.5 h-4.5 shrink-0 accent-act" checked={mode === 'direct'} disabled={unfamiliar} onChange={() => setMode('direct')} />
          <span>
            <span className="font-bold">Direct push</span>
            <span className="block text-sm text-soft max-w-[64ch]">
              {unfamiliar
                ? 'Not available while Stack Familiarity is "Unfamiliar": a person must approve AI merges.'
                : 'MergeFalcon pushes each merge to the target itself. Fails on protected branches. Use only for branches without review rules.'}
            </span>
          </span>
        </label>
      </div>
      <div>
        <label htmlFor="test-command" className={labelClass}>
          Test command
        </label>
        <input
          id="test-command"
          className={`${inputClass} font-mono`}
          value={testCommand}
          onChange={(e) => setTestCommand(e.target.value)}
          maxLength={500}
          placeholder="optional, e.g. npm ci && npm test"
          aria-describedby="test-command-hint"
        />
        <p id="test-command-hint" className="mt-1 text-sm text-soft">
          Runs on the merged result before anything is pushed; if it fails, nothing is pushed. It runs in a fresh copy of the repository, so install
          dependencies first. Only use with branches you trust: it runs their code on this machine.
        </p>
      </div>
      <SaveBar
        dirty={dirty}
        saving={saver.saving}
        error={saver.error}
        savedAt={saver.savedAt}
        onSave={() => void saver.run({ mergeMode: mode, testCommand: testCommand.trim() })}
      />
    </fieldset>
  );
}

/** Saved as soon as it changes. Off by default: the AI sees code only to resolve conflicts (and for reviews you start). */
function AiAnalysisSwitch({ project, onSave }: { project: Project; onSave: (patch: Partial<Project>) => Promise<Project> }) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const toggle = async () => {
    setSaving(true);
    setError(null);
    try {
      await onSave({ aiChangeAnalysis: !project.aiChangeAnalysis });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save.');
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="border-t-2 border-line pt-9">
      <label className="flex items-start gap-3 cursor-pointer">
        <input type="checkbox" className="mt-1 h-4.5 w-4.5 shrink-0 accent-act" checked={project.aiChangeAnalysis} disabled={saving} onChange={() => void toggle()} />
        <span className="text-sm">
          <span className="flex items-center gap-1.5 font-bold">
            AI change analysis
            {saving && <Loader2 className="w-3.5 h-3.5 animate-spin text-soft" aria-hidden="true" />}
          </span>
          <span className="block text-sm text-soft max-w-[64ch]">
            Off: the AI is used only to resolve merge conflicts (and for AI reviews you start). On: every merge and pull request also sends its diff to the AI to
            write the pull request description. Saved immediately.
          </span>
        </span>
      </label>
      {error && <p className="mt-2 text-xs text-bad">{error}</p>}
    </div>
  );
}

// ---------------------------------------------------------------- Teams

function TeamsTab({ project, onSave }: { project: Project; onSave: (patch: Partial<Project>) => Promise<Project> }) {
  const [adding, setAdding] = useState(false);
  const saver = useSaver(onSave);

  const removeMember = (m: TeamMember) => {
    void saver.run({ team: project.team.filter((x) => x.id !== m.id) });
  };

  return (
    <div className="max-w-2xl">
      <div className="flex flex-wrap items-center justify-between gap-x-8 gap-y-5 mb-8">
        <p className="text-sm text-soft flex-[1_1_18rem]">
          People on this project (optional). Owners, Developers, QA and DevOps with a GitHub username are asked to review the pull requests MergeFalcon opens.
        </p>
        <button type="button" onClick={() => setAdding(true)} className={primaryButtonClass}>
          Add Team
        </button>
      </div>

      {saver.error && (
        <p role="alert" className="mb-3 text-sm text-bad">
          {saver.error}
        </p>
      )}

      {project.team.length === 0 ? (
        <div className="rounded-[22px] border-2 border-dashed border-edge px-6 py-12 text-center text-sm text-soft">
          <Users className="w-6 h-6 mx-auto text-soft mb-2" aria-hidden="true" />
          No team members yet.
        </div>
      ) : (
        <ul className="border-y-2 border-line divide-y-2 divide-line">
          {project.team.map((m) => (
            <li key={m.id} className="flex items-center justify-between gap-3 py-4">
              <div className="flex items-center gap-3 min-w-0">
                <span className="flex items-center justify-center w-11 h-11 rounded-full bg-raise text-lg font-bold shrink-0" aria-hidden="true">
                  {m.name.trim().charAt(0).toUpperCase()}
                </span>
                <span className="min-w-0">
                  <span className="block text-lg font-bold truncate">{m.name}</span>
                  {m.github && <span className="block font-mono text-sm text-soft">@{m.github}</span>}
                </span>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <span className="text-sm font-bold text-soft">{m.role}</span>
                <button type="button" onClick={() => removeMember(m)} disabled={saver.saving} aria-label={`Remove ${m.name}`} className="p-3 rounded-full text-soft hover:text-bad hover:bg-raise">
                  <Trash2 className="w-4 h-4" aria-hidden="true" />
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}

      {adding && (
        <AddMemberDialog
          onClose={() => setAdding(false)}
          onAdd={async (name, role, github) => {
            try {
              await onSave({ team: [...project.team, { id: '', name, role, ...(github ? { github } : {}) }] });
              setAdding(false);
              return null;
            } catch (e) {
              return e instanceof Error ? e.message : 'Could not add the team member.';
            }
          }}
        />
      )}
    </div>
  );
}

function AddMemberDialog({ onClose, onAdd }: { onClose: () => void; onAdd: (name: string, role: TeamRole, github: string) => Promise<string | null> }) {
  const [name, setName] = useState('');
  const [github, setGithub] = useState('');
  const [role, setRole] = useState<TeamRole | ''>('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !role) {
      setError('Enter a name and choose a role.');
      return;
    }
    setSaving(true);
    const err = await onAdd(name.trim(), role, github.trim().replace(/^@/, ''));
    setSaving(false);
    if (err) setError(err);
  };

  return (
    <Modal title="Add team member" onClose={onClose} locked={saving}>
      <form onSubmit={submit} className="space-y-6" noValidate>
        <div>
          <label htmlFor="member-name" className={labelClass}>
            Team Member Name <span className="text-bad">*</span>
          </label>
          <input id="member-name" className={inputClass} value={name} onChange={(e) => setName(e.target.value)} maxLength={100} placeholder="Full name" />
        </div>
        <div>
          <label htmlFor="member-role" className={labelClass}>
            Role <span className="text-bad">*</span>
          </label>
          <select id="member-role" className={inputClass} value={role} onChange={(e) => setRole(e.target.value as TeamRole)}>
            <option value="">Select a role…</option>
            {TEAM_ROLES.map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="member-github" className={labelClass}>
            GitHub Username
          </label>
          <input
            id="member-github"
            className={`${inputClass} font-mono`}
            value={github}
            onChange={(e) => setGithub(e.target.value)}
            maxLength={40}
            placeholder="optional, e.g. octocat"
            aria-describedby="member-github-hint"
          />
          <p id="member-github-hint" className="mt-1 text-sm text-soft">
            Mentioned for review on pull requests MergeFalcon opens (Owner, Developer, QA and DevOps roles).
          </p>
        </div>
        {error && (
          <p role="alert" className="text-sm text-bad">
            {error}
          </p>
        )}
        <div className="flex flex-wrap gap-3 pt-2">
          <button type="button" className={secondaryButtonClass} onClick={onClose} disabled={saving}>
            Cancel
          </button>
          <button type="submit" className={primaryButtonClass} disabled={saving}>
            {saving && <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />}
            Add member
          </button>
        </div>
      </form>
    </Modal>
  );
}

// ---------------------------------------------------------------- Description

function DescriptionTab({ project, onSave }: { project: Project; onSave: (patch: Partial<Project>) => Promise<Project> }) {
  const [description, setDescription] = useState(project.description);
  const saver = useSaver(onSave);
  return (
    <div className="max-w-3xl space-y-3">
      <label htmlFor="description" className={labelClass}>
        Project Description
      </label>
      <textarea
        id="description"
        className={`${inputClass} min-h-[20rem] leading-relaxed`}
        value={description}
        onChange={(e) => setDescription(e.target.value)}
        maxLength={20000}
        placeholder="What the project does, who it is for, key modules, rules a merge must not break…"
      />
      <p className="flex items-start gap-1.5 text-sm text-soft">
        <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
        The AI reads this when it analyses changes and resolves merge conflicts, so the more it knows about how the project works, the better.
      </p>
      <SaveBar dirty={description !== project.description} saving={saver.saving} error={saver.error} savedAt={saver.savedAt} onSave={() => void saver.run({ description })} />
    </div>
  );
}

// ---------------------------------------------------------------- branch clean-up

interface CleanupResult {
  repository: string;
  merged: string[];
  kept: string[];
  deleted: string[];
  error?: string;
}

/** Deletes the mergefalcon/* branches whose pull requests were merged, after showing which ones. */
function CleanupBranchesButton({ projectId }: { projectId: string }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<CleanupResult[] | null>(null);
  const [done, setDone] = useState<CleanupResult[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const call = async (dryRun: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ results: CleanupResult[] }>(`/api/projects/${projectId}/cleanup-branches`, { method: 'POST', body: { dryRun } });
      if (dryRun) setPreview(r.results);
      else setDone(r.results);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Clean up failed.');
    } finally {
      setBusy(false);
    }
  };

  const toDelete = (preview ?? []).flatMap((r) => r.merged.map((b) => `${r.repository}: ${b}`));
  const waiting = (preview ?? []).flatMap((r) => r.kept.map((b) => `${r.repository}: ${b}`));
  const close = () => {
    setOpen(false);
    setPreview(null);
    setDone(null);
    setError(null);
  };

  return (
    <>
      <button
        type="button"
        onClick={() => {
          setOpen(true);
          void call(true);
        }}
        className="see text-sm"
      >
        Clean up merged MergeFalcon branches
      </button>
      {open && (
        <Modal title="Clean up MergeFalcon branches" onClose={close} locked={busy}>
          {busy && !preview && !done ? (
            <p className="flex items-center gap-2 text-sm text-soft">
              <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /> Fetching from origin…
            </p>
          ) : done ? (
            <div className="space-y-2 text-sm">
              <p>Deleted {done.reduce((n, r) => n + r.deleted.length, 0)} branch(es) on origin.</p>
              {done.some((r) => r.deleted.length < r.merged.length) && <p className="text-warn">Some branches could not be deleted (check your push permissions).</p>}
              <div className="flex justify-end">
                <button type="button" onClick={close} className={primaryButtonClass}>
                  Done
                </button>
              </div>
            </div>
          ) : (
            <div className="space-y-3 text-sm">
              <p className="text-soft">
                Only <span className="font-mono">mergefalcon/…</span> branches are considered: the branches MergeFalcon creates for AI-resolved merges. A branch is deleted only when all
                its commits are already in one of your environment branches.
              </p>
              {toDelete.length > 0 ? (
                <div>
                  <p className="font-bold">Will delete on origin ({toDelete.length}):</p>
                  <ul className="mt-1 max-h-40 overflow-y-auto font-mono text-xs text-ink">
                    {toDelete.map((b) => (
                      <li key={b}>{b}</li>
                    ))}
                  </ul>
                </div>
              ) : (
                <p>Nothing to clean up.</p>
              )}
              {waiting.length > 0 && (
                <p className="text-sm text-soft">
                  {waiting.length} branch(es) still wait for review and are kept.
                </p>
              )}
              {(preview ?? []).filter((r) => r.error).map((r) => (
                <p key={r.repository} className="text-xs text-bad">
                  {r.repository}: {r.error}
                </p>
              ))}
              <div className="flex flex-wrap gap-3">
                <button type="button" onClick={close} className={secondaryButtonClass}>
                  Cancel
                </button>
                {toDelete.length > 0 && (
                  <button type="button" onClick={() => void call(false)} disabled={busy} className={primaryButtonClass}>
                    {busy && <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />} Delete {toDelete.length}
                  </button>
                )}
              </div>
            </div>
          )}
          {error && (
            <p role="alert" className="mt-2 text-sm text-bad">
              {error}
            </p>
          )}
        </Modal>
      )}
    </>
  );
}

