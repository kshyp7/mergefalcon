/** From what is ticked to the list of pull requests it makes. */

/** One group of choices: every ticked source goes into every ticked target, in every ticked repository. */
export interface Group {
  key: number;
  repositories: string[];
  sources: string[];
  targets: string[];
}

export interface Item {
  id: string;
  group: number;
  repository: string;
  sourceBranch: string;
  targetBranch: string;
}

export const MAX_PULL_REQUESTS = 20;
/** GitHub lists are read up to this many branches, so a longer one can't prove that a branch is missing. */
const FULL_LIST = 2000;

/**
 * Every pull request the groups make, in the order they run: per group one repository at a time,
 * then its targets in environment order, then the sources as ticked. A branch a repository does not
 * have is left out there, and `notes` says so.
 */
export function expandGroups(groups: Group[], environments: string[], byRepository: Record<string, string[]>): { items: Item[]; notes: string[] } {
  const items = new Map<string, Item>();
  const notes = new Set<string>();
  const has = (repo: string, branch: string) => {
    const list = byRepository[repo];
    return !list || list.length >= FULL_LIST || list.includes(branch);
  };
  for (const g of groups) {
    const targets = environments.filter((b) => g.targets.includes(b));
    for (const repository of g.repositories) {
      for (const targetBranch of targets) {
        if (!has(repository, targetBranch)) {
          notes.add(`${repository} has no ${targetBranch} branch, so nothing goes into it there.`);
          continue;
        }
        for (const sourceBranch of g.sources) {
          if (sourceBranch === targetBranch) continue;
          // Known elsewhere, so it only is missing here. Known nowhere: it may be new, and GitHub decides.
          if (!has(repository, sourceBranch) && g.repositories.some((r) => byRepository[r]?.includes(sourceBranch))) {
            notes.add(`${repository} has no ${sourceBranch} branch, so it is left out there.`);
            continue;
          }
          if (!has(repository, sourceBranch)) notes.add(`${sourceBranch} was not found on GitHub. Check the name, or push the branch first.`);
          const id = `${repository}\n${sourceBranch}\n${targetBranch}`;
          if (!items.has(id)) items.set(id, { id, group: g.key, repository, sourceBranch, targetBranch });
        }
      }
    }
  }
  return { items: [...items.values()], notes: [...notes] };
}

/** What still has to be chosen, or null. `items` are the pull requests that are left. */
export function groupsProblem(groups: Group[], items: Item[]): string | null {
  const which = (g: Group) => (groups.length > 1 ? ` in group ${groups.indexOf(g) + 1}` : '');
  for (const g of groups) {
    if (g.repositories.length === 0) return `Choose at least one repository${which(g)}.`;
    if (g.sources.length === 0) return `Choose at least one source branch${which(g)}.`;
    if (g.targets.length === 0) return `Choose at least one target branch${which(g)}.`;
  }
  if (items.length === 0) return 'These choices make no pull request. Choose a different source or target branch.';
  if (items.length > MAX_PULL_REQUESTS) return `That is ${items.length} pull requests. At most ${MAX_PULL_REQUESTS} at a time: remove some.`;
  return null;
}
