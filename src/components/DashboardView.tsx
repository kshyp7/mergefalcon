import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Loader2 } from 'lucide-react';
import { api } from '../lib/api.ts';
import { countWord, plural, sentenceList } from '../lib/format.ts';
import type { ThreadSpec } from '../lib/loom.ts';
import type { Project } from '../lib/types.ts';
import { Loom, PullHandle, projectThreads } from './Loom.tsx';
import { Modal, inputClass, labelClass, primaryButtonClass, secondaryButtonClass } from './Modal.tsx';

interface DashboardViewProps {
  onOpenProject: (id: string) => void;
}

const MAX_THREADS = 30;

/**
 * Every project is a rope: one thread per environment branch of each repository. The ropes hang
 * through the headline, run down the gutter, and each one leaves it at its own project.
 */
export function DashboardView({ onOpenProject }: DashboardViewProps) {
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const load = useCallback(async () => {
    try {
      const data = await api<{ projects: Project[] }>('/api/projects');
      setProjects(data.projects);
      setLoadError(null);
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : 'Could not load projects.');
      setProjects([]);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const list = projects ?? [];
  const ready = list.filter((p) => p.missing.length === 0).length;
  const repos = list.reduce((n, p) => n + p.repositories.length, 0);
  const each = Math.floor(MAX_THREADS / Math.max(1, list.length));

  const threads: ThreadSpec[] = [];
  for (const p of list.slice(0, MAX_THREADS)) {
    threads.push(...projectThreads(p, each, threads.length, { stop: `end-${p.id}`, frayed: p.missing.length > 0 }));
  }

  const [first, second] =
    projects === null
      ? ['Finding your', 'projects.']
      : list.length === 0
        ? ['Hang your', 'first project.']
        : [`${countWord(list.length)} project${list.length === 1 ? '' : 's'}.`, ready === 0 ? 'None ready yet.' : ready === list.length ? 'Ready to merge.' : `${countWord(ready)} ready.`];

  return (
    <Loom threads={threads}>
      <section className="relative flex flex-col justify-between gap-12 min-h-[min(76svh,760px)] px-[5vw] pt-44 pb-16">
        <div className="absolute inset-y-0 inset-x-[2vw]" data-rope="" data-flat="all" data-w="9" aria-hidden="true" />
        <h1 className="relative text-[min(10vw,22svh)] !leading-[0.88] tracking-[-0.035em]">
          <span data-weave className="block w-fit whitespace-nowrap">{first}</span>
          <span data-weave className="block w-fit whitespace-nowrap text-act">{second}</span>
        </h1>
        <div className="relative w-fit max-w-xl rounded-[22px] bg-panel p-6 sm:p-7 space-y-5">
          <p className="text-lg">
            {list.length === 0
              ? 'Point MergeFalcon at a folder with one or more git repositories. It merges their pull requests, untangles conflicts with AI, and waits for your yes.'
              : `Each thread is a branch you merge into, across ${plural(repos, 'repository', 'repositories')}. Pull a ring to open its project.`}
          </p>
          <button type="button" onClick={() => setCreating(true)} aria-label="Create project" className="btn">
            New project
          </button>
        </div>
      </section>

      {loadError && <p role="alert" className="px-[5vw] text-bad">{loadError}</p>}

      <ul aria-label="All projects" className="px-[5vw] pt-24 pb-10">
        {list.map((p, i) => (
          <ProjectRow key={p.id} project={p} index={i} all={list} onOpen={() => onOpenProject(p.id)} />
        ))}
      </ul>
      {list.length > 0 && <p className="px-[5vw] pb-14 text-sm text-soft">Runs only on this machine.</p>}

      {creating && (
        <CreateProjectDialog
          onClose={() => setCreating(false)}
          onCreated={(p) => {
            setCreating(false);
            onOpenProject(p.id);
          }}
        />
      )}
    </Loom>
  );
}

function ProjectRow({ project: p, index, all, onOpen }: { project: Project; index: number; all: Project[]; onOpen: () => void }) {
  const ready = p.missing.length === 0;
  // Lanes of the ropes still passing this row; the next one to leave is nearest.
  const lanes = Math.max(0, Math.min(all.length, MAX_THREADS) - 1);
  const lane = (n: number) => `calc(var(--lane) * ${n * Math.min(1, 6 / Math.max(1, lanes))})`;
  const facts = [
    p.repositories.length > 0 && { k: 'Repositories', v: p.repositories.map((r) => (r === '.' ? p.name : r)).join(', ') },
    p.branches.length > 0 && { k: 'Merges into', v: p.branches.join(', ') },
    p.team.length > 0 && { k: 'People', v: p.team.map((m) => m.name.split(' ')[0]).join(', ') },
  ].filter((f) => f !== false);
  return (
    <li className="relative grid grid-cols-[auto_minmax(0,1fr)] gap-x-6 sm:gap-x-12 pb-6 [--lane:12px] sm:[--lane:26px]" style={{ paddingLeft: lane(lanes) }}>
      <div className="absolute inset-y-0 left-0" aria-hidden="true">
        {all.slice(index + 1, MAX_THREADS).map((q, k) => (
          <div key={q.id} className="absolute inset-y-0" data-rope={q.id} data-w="4" style={{ width: lane(0.8), left: lane(lanes - 1 - index - k) }} />
        ))}
      </div>
      <div className="flex flex-col items-center w-[92px] sm:w-32">
        <div className="mt-20 h-14 w-9" data-rope={p.id} data-w="7" aria-hidden="true" />
        {ready ? (
          <PullHandle name={`end-${p.id}`} onPull={onOpen} aria-label={`Open ${p.name}`} className="max-sm:!w-[92px] max-sm:!h-[92px]">
            Open
          </PullHandle>
        ) : (
          <>
            <span data-stop={`end-${p.id}`} aria-hidden="true" />
            <button type="button" onClick={onOpen} aria-label={`Set up ${p.name}`} data-idle className="handle mt-10 !cursor-pointer max-sm:!w-[92px] max-sm:!h-[92px]">
              Set up
            </button>
          </>
        )}
      </div>
      <div className="self-end min-w-0 pb-2 space-y-4">
        <h2 className="text-[min(8vw,2.4rem)] sm:text-[clamp(2.4rem,5.6vw,5.2rem)] [overflow-wrap:anywhere]">
          <button type="button" onClick={onOpen} className="text-left hover:text-act transition-colors">
            {p.name}
          </button>
        </h2>
        <p className="text-lg">
          {ready ? (
            <>
              Ready to merge{p.techStack && <span className="text-soft"> · {p.techStack}</span>}
            </>
          ) : (
            <>Still needs {sentenceList(p.missing.map((m) => m.toLowerCase().replace('at least one ', 'a ').replace('a environment', 'an environment')))}</>
          )}
        </p>
        <dl className="flex flex-wrap gap-x-10 gap-y-2 text-sm">
          {facts.map((f) => (
            <div key={f.k}>
              <dt className="text-soft">{f.k}</dt>
              <dd className="font-bold">{f.v}</dd>
            </div>
          ))}
        </dl>
      </div>
    </li>
  );
}

function CreateProjectDialog({ onClose, onCreated }: { onClose: () => void; onCreated: (p: Project) => void }) {
  const [name, setName] = useState('');
  const [path, setPath] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !path.trim()) {
      setError('Both fields are required.');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const data = await api<{ project: Project }>('/api/projects', { method: 'POST', body: { name, path } });
      onCreated(data.project);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create the project.');
      setSaving(false);
    }
  };

  return (
    <Modal title="Create project" onClose={onClose} locked={saving}>
      <form onSubmit={submit} className="space-y-6" noValidate>
        <div>
          <label htmlFor="project-name" className={labelClass}>
            Project name <span className="text-act">*</span>
          </label>
          <input id="project-name" className={inputClass} value={name} onChange={(e) => setName(e.target.value)} required maxLength={100} placeholder="Customer portal" />
        </div>
        <div>
          <label htmlFor="project-path" className={labelClass}>
            Project path <span className="text-act">*</span>
          </label>
          <input
            id="project-path"
            className={`${inputClass} font-mono`}
            value={path}
            onChange={(e) => setPath(e.target.value)}
            required
            placeholder="/Users/you/code/customer-portal"
            aria-describedby="project-path-hint"
          />
          <p id="project-path-hint" className="mt-2 text-sm text-soft">
            Full path to the folder on this machine. It can be one git repository or a folder holding several.
          </p>
        </div>
        {error && (
          <p role="alert" className="text-sm text-bad">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-2 pt-2">
          <button type="button" className={secondaryButtonClass} onClick={onClose} disabled={saving}>
            Cancel
          </button>
          <button type="submit" className={primaryButtonClass} disabled={saving}>
            {saving && <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />}
            Create project
          </button>
        </div>
      </form>
    </Modal>
  );
}
