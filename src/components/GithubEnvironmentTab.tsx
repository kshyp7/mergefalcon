import { useCallback, useEffect, useState } from 'react';
import { ChevronDown, Loader2, Lock, RefreshCw, X } from 'lucide-react';
import { api } from '../lib/api.ts';
import { plural } from '../lib/format.ts';
import type { GithubRepository, Project } from '../lib/types.ts';
import { BranchesField, SaveBar, useSaver, withTyped } from './Fields.tsx';
import { inputClass, secondaryButtonClass } from './Modal.tsx';
import { GithubSignInNotice } from './RunView.tsx';

const SHOWN = 8;

/** A project's GitHub repositories and the branches it merges into. */
export function GithubEnvironmentTab({ project, onSave }: { project: Project; onSave: (patch: Partial<Project>) => Promise<Project> }) {
  const [repos, setRepos] = useState<string[]>(project.repositories);
  const [branches, setBranches] = useState<string[]>(project.branches);
  const [branchInput, setBranchInput] = useState('');
  const [options, setOptions] = useState<string[]>([]);
  const saver = useSaver(onSave);

  const savedRepos = project.repositories.join('\n');
  useEffect(() => {
    if (!savedRepos) return setOptions([]);
    let gone = false;
    api<{ branches: string[] }>(`/api/projects/${encodeURIComponent(project.id)}/branches`)
      .then((d) => !gone && setOptions(d.branches))
      .catch(() => undefined); // only suggestions
    return () => {
      gone = true;
    };
  }, [project.id, savedRepos]);

  const all = withTyped(branches, branchInput);
  const dirty = repos.join('\n') !== savedRepos || all.join('\n') !== project.branches.join('\n');

  return (
    <div className="max-w-3xl space-y-12">
      <RepositoryPicker picked={repos} onChange={setRepos} />
      <BranchesField branches={branches} onChange={setBranches} pending={branchInput} onPendingChange={setBranchInput} options={options} />
      <SaveBar
        dirty={dirty}
        saving={saver.saving}
        error={saver.error}
        savedAt={saver.savedAt}
        onSave={() =>
          void saver.run({ repositories: repos, branches: all }).then((ok) => {
            if (!ok) return;
            setBranches(all);
            setBranchInput('');
          })
        }
      />
    </div>
  );
}

/** The signed-in person's repositories, newest work first, with a search box that also takes "owner/name". */
function RepositoryPicker({ picked, onChange }: { picked: string[]; onChange: (next: string[]) => void }) {
  const [list, setList] = useState<GithubRepository[] | null>(null);
  const [problem, setProblem] = useState<{ text: string; signIn: boolean } | null>(null);
  const [search, setSearch] = useState('');
  const [open, setOpen] = useState(false);

  const load = useCallback(async () => {
    setList(null);
    setProblem(null);
    try {
      const status = await api<{ connected: boolean }>('/api/github-status');
      if (!status.connected) return setProblem({ text: '', signIn: true });
      setList((await api<{ repositories: GithubRepository[] }>('/api/github/repositories')).repositories);
    } catch (e) {
      setProblem({ text: e instanceof Error ? e.message : 'Could not load your repositories.', signIn: false });
    }
  }, []);
  // Asked for when the list is opened, not before.
  useEffect(() => {
    if (open) void load();
  }, [open, load]);

  const add = (name: string) => onChange([...picked, name]);
  const wanted = search.trim().replace(/^https:\/\/github\.com\//, '').replace(/(\.git|\/)$/, '');
  const found = (list ?? []).filter((r) => !picked.includes(r.fullName) && r.fullName.toLowerCase().includes(wanted.toLowerCase()));
  const byName = /^[\w-]+\/[\w.-]+$/.test(wanted) && !picked.includes(wanted) && !found.some((r) => r.fullName.toLowerCase() === wanted.toLowerCase());

  return (
    <div className="space-y-4">
      <h3 className="text-sm font-bold">Repositories</h3>

      {picked.length > 0 && (
        <ul aria-label="Repositories in this project" className="border-y-2 border-line divide-y-2 divide-line">
          {picked.map((r) => (
            <li key={r} className="flex items-center justify-between gap-3 py-3">
              <a href={`https://github.com/${r}`} target="_blank" rel="noreferrer" className="min-w-0 font-bold hover:text-act [overflow-wrap:anywhere]">
                {r}
              </a>
              <button type="button" onClick={() => onChange(picked.filter((x) => x !== r))} aria-label={`Remove ${r}`} className="shrink-0 p-3 rounded-full text-soft hover:text-bad hover:bg-raise">
                <X className="w-4 h-4" aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      )}

      <div className="rounded-[18px] bg-panel">
        <h4>
          <button type="button" aria-expanded={open} aria-controls="add-repositories" onClick={() => setOpen(!open)} className="flex min-h-14 w-full items-center justify-between gap-3 rounded-[18px] px-5 py-3 text-left font-sans text-sm font-bold tracking-normal hover:text-act">
            Add repositories
            <ChevronDown className={`h-5 w-5 shrink-0 text-soft transition-transform ${open ? 'rotate-180' : ''}`} strokeWidth={2.5} aria-hidden="true" />
          </button>
        </h4>
      {open && (problem?.signIn ? (
        <div id="add-repositories" className="px-5 pb-5">
          <GithubSignInNotice what="choose repositories" onRecheck={() => void load()} />
        </div>
      ) : (
        <div id="add-repositories" className="px-5 pb-5">
          <input
            id="repo-search"
            type="search"
            autoFocus
            aria-label="Search repositories, or type owner/name"
            className={inputClass}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== 'Enter') return;
              e.preventDefault();
              const only = byName ? wanted : found.length === 1 ? found[0].fullName : null;
              if (only) {
                add(only);
                setSearch('');
              }
            }}
            placeholder="Search, or type owner/name"
            autoComplete="off"
          />
          {problem ? (
            <p role="alert" className="mt-3 text-sm text-bad">{problem.text}</p>
          ) : !list ? (
            <p className="mt-4 flex items-center gap-2 text-sm text-soft">
              <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /> Loading your GitHub repositories…
            </p>
          ) : (
            <ul className="mt-3 divide-y divide-line">
              {found.slice(0, SHOWN).map((r) => (
                <li key={r.fullName} className="flex items-center justify-between gap-3 py-2.5">
                  <span className="min-w-0 [overflow-wrap:anywhere]">
                    {r.fullName}
                    {r.private && <Lock className="ml-2 inline w-3.5 h-3.5 text-soft" role="img" aria-label="Private" />}
                    {!r.canPush && <span className="block text-sm text-warn">You can't merge here: no write access.</span>}
                  </span>
                  <button type="button" onClick={() => add(r.fullName)} aria-label={`Add ${r.fullName}`} className={`${secondaryButtonClass} shrink-0`}>
                    Add
                  </button>
                </li>
              ))}
            </ul>
          )}
          {list && byName && (
            <button type="button" onClick={() => { add(wanted); setSearch(''); }} className="see mt-3 text-sm">
              Add {wanted}
            </button>
          )}
          {list && found.length === 0 && !byName && <p className="mt-3 text-sm text-soft">{search ? 'Nothing found.' : 'No more repositories.'}</p>}
          {found.length > SHOWN && <p className="mt-3 text-sm text-soft">{plural(found.length - SHOWN, 'more repository', 'more repositories')}. Search to find them.</p>}
          <button type="button" onClick={() => void load()} disabled={!list && !problem} className="mt-4 inline-flex items-center gap-1 see text-sm">
            <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" /> Refresh list
          </button>
        </div>
      ))}
      </div>
    </div>
  );
}
