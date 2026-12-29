/** Choosing the pull requests to create: groups of repositories, source and target branches, and the list they make. */
import { useMemo, useState } from 'react';
import { Plus, Trash2, X } from 'lucide-react';
import { parseBranchList } from '../lib/branchNames.ts';
import { plural, sentenceList } from '../lib/format.ts';
import { MAX_PULL_REQUESTS, expandGroups, groupsProblem, type Group } from '../lib/pullRequests.ts';
import type { Project } from '../lib/types.ts';
import { MultiSelect } from './Dropdown.tsx';
import { labelClass } from './Modal.tsx';
import { StatusList } from './RunView.tsx';

/** The choices of a dialog and the pull requests they make. */
export function usePullRequestGroups(project: Project, byRepository: Record<string, string[]>) {
  const first = (): Group[] => [{ key: 1, repositories: project.repositories.slice(0, 1), sources: [], targets: project.branches.slice(0, 1) }];
  const [groups, setGroups] = useState<Group[]>(first);
  const [removed, setRemoved] = useState<string[]>([]);
  const { items: all, notes } = useMemo(() => expandGroups(groups, project.branches, byRepository), [groups, project.branches, byRepository]);
  const items = all.filter((i) => !removed.includes(i.id));
  return {
    groups,
    setGroups,
    items,
    notes,
    removedCount: all.length - items.length,
    remove: (id: string) => setRemoved((r) => [...r, id]),
    putBack: () => setRemoved([]),
    problem: groupsProblem(groups, items),
    reset: () => {
      setGroups(first());
      setRemoved([]);
    },
  };
}

export function PullRequestGroups({ project, state, branches, byRepository, loading, merge }: {
  project: Project;
  state: ReturnType<typeof usePullRequestGroups>;
  /** Every known branch, for repositories without a list of their own. */
  branches: string[];
  byRepository: Record<string, string[]>;
  loading: boolean;
  merge: boolean;
}) {
  const { groups, setGroups, items, notes, removedCount } = state;
  const update = (key: number, patch: Partial<Group>) => setGroups(groups.map((g) => (g.key === key ? { ...g, ...patch } : g)));
  const branchesOf = (g: Group) => (g.repositories.every((r) => byRepository[r]) ? [...new Set(g.repositories.flatMap((r) => byRepository[r]))].sort() : branches);
  const several = groups.find((g) => g.targets.length > 1);

  return (
    <>
      <ol className="space-y-4">
        {groups.map((g, i) => {
          const count = items.filter((it) => it.group === g.key).length;
          const where = groups.length > 1 ? `, group ${i + 1}` : '';
          return (
            <li key={g.key} className="grid grid-cols-[minmax(0,1fr)] gap-y-4 rounded-[18px] border-2 border-line px-5 pt-4 pb-5">
              <div className="flex min-h-11 items-center justify-between gap-3">
                <p>
                  <span className="font-display text-lg font-[850]">{groups.length > 1 ? `Group ${i + 1}` : 'Choose what to combine'}</span>
                  {count > 0 && <span className="ml-3 text-sm text-soft">makes {plural(count, 'pull request')}</span>}
                </p>
                {groups.length > 1 && (
                  <button type="button" onClick={() => setGroups(groups.filter((x) => x.key !== g.key))} className="-mr-3 rounded-full p-3 text-soft hover:bg-raise hover:text-bad" aria-label={`Remove group ${i + 1}`}>
                    <Trash2 className="w-4 h-4" aria-hidden="true" />
                  </button>
                )}
              </div>
              <div className="min-w-0">
                <label htmlFor={`repositories-${g.key}`} className={labelClass}>
                  Repositories
                </label>
                <MultiSelect id={`repositories-${g.key}`} label={`Repositories${where}`} options={project.repositories.map((r) => ({ value: r }))} value={g.repositories} onChange={(repositories) => update(g.key, { repositories })} />
              </div>
              <div className="min-w-0">
                <label htmlFor={`sources-${g.key}`} className={labelClass}>
                  Source branches <span className="font-normal text-soft">· you can paste a list</span>
                </label>
                <MultiSelect
                  id={`sources-${g.key}`}
                  label={`Source branches${where}`}
                  options={branchesOf(g).map((b) => ({ value: b }))}
                  value={g.sources}
                  onChange={(sources) => update(g.key, { sources })}
                  search="Search or paste names"
                  readList={(text) => parseBranchList(text, branchesOf(g))}
                  loading={loading}
                  mono
                />
              </div>
              <div className="min-w-0">
                <label htmlFor={`targets-${g.key}`} className={labelClass}>
                  Target branches
                </label>
                <MultiSelect id={`targets-${g.key}`} label={`Target branches${where}`} options={project.branches.map((b) => ({ value: b }))} value={g.targets} onChange={(targets) => update(g.key, { targets })} mono />
              </div>
            </li>
          );
        })}
      </ol>
      <button
        type="button"
        onClick={() => {
          const last = groups[groups.length - 1];
          setGroups([...groups, { ...last, key: Math.max(...groups.map((x) => x.key)) + 1, sources: [] }]);
        }}
        disabled={groups.length >= MAX_PULL_REQUESTS}
        className="inline-flex items-center gap-1 text-sm font-bold text-act hover:underline disabled:opacity-40"
      >
        <Plus className="w-4 h-4" aria-hidden="true" /> Add another group
      </button>

      {(items.length > 0 || removedCount > 0 || notes.length > 0) && (
        <section aria-labelledby="pr-list-title">
          <div className="flex flex-wrap items-baseline justify-between gap-x-5 gap-y-1">
            <h3 id="pr-list-title" aria-live="polite" className="text-xl">
              {plural(items.length, 'pull request')}
              {merge && items.length > 1 && <span className="ml-3 font-sans text-sm font-normal tracking-normal text-soft">merged in this order</span>}
            </h3>
            {removedCount > 0 && (
              <button type="button" onClick={state.putBack} className="see text-sm">
                Put back {removedCount} removed
              </button>
            )}
          </div>
          {items.length > 0 && (
            <ol className="mt-3 divide-y-2 divide-line border-y-2 border-line">
              {items.map((it, i) => (
                <li key={it.id} className="grid grid-cols-[1.75rem_minmax(0,1fr)_auto] items-center gap-x-2 py-2.5">
                  <span className="font-mono text-sm text-soft">{i + 1}.</span>
                  <span className="min-w-0 [overflow-wrap:anywhere]">
                    <span className="block font-mono text-sm">
                      {it.sourceBranch} → <strong>{it.targetBranch}</strong>
                    </span>
                    <span className="block text-sm text-soft">{it.repository}</span>
                  </span>
                  <button type="button" onClick={() => state.remove(it.id)} aria-label={`Remove ${it.sourceBranch} into ${it.targetBranch} in ${it.repository}`} className="rounded-full p-3 text-soft hover:bg-raise hover:text-bad">
                    <X className="w-4 h-4" aria-hidden="true" />
                  </button>
                </li>
              ))}
            </ol>
          )}
          {(notes.length > 0 || several) && (
            <div className="mt-4">
              <StatusList
                items={[
                  ...notes.map((text) => ({ tone: 'info' as const, text })),
                  ...(several && merge ? [{ tone: 'warn' as const, text: `The same branches go into ${sentenceList(project.branches.filter((b) => several.targets.includes(b)))} in one go, with no time to test in between.` }] : []),
                ]}
              />
            </div>
          )}
        </section>
      )}
    </>
  );
}
