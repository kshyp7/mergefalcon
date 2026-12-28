/** The pull requests that come from the ticked repositories, source branches and target branches. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { expandGroups, groupsProblem, type Group } from '../src/lib/pullRequests.ts';

const ENV = ['development', 'production'];
const BRANCHES = { api: ['development', 'production', 'one', 'two'], web: ['development', 'production', 'one', 'dark'] };
const group = (over: Partial<Group> = {}): Group => ({ key: 1, repositories: ['api'], sources: ['one'], targets: ['development'], ...over });
const names = (groups: Group[], branches: Record<string, string[]> = BRANCHES) => expandGroups(groups, ENV, branches).items.map((i) => `${i.repository}:${i.sourceBranch}>${i.targetBranch}`);

test('every combination, one repository at a time, targets in environment order, sources as ticked', () => {
  assert.deepEqual(names([group({ repositories: ['web', 'api'], sources: ['two', 'one'], targets: ['production', 'development'] })], {}), [
    'web:two>development', 'web:one>development', 'web:two>production', 'web:one>production',
    'api:two>development', 'api:one>development', 'api:two>production', 'api:one>production',
  ]);
});

test('a branch that a repository does not have is left out there and named', () => {
  const { items, notes } = expandGroups([group({ repositories: ['api', 'web'], sources: ['one', 'dark'] })], ENV, BRANCHES);
  assert.deepEqual(items.map((i) => [i.repository, i.sourceBranch]), [['api', 'one'], ['web', 'one'], ['web', 'dark']]);
  assert.deepEqual(notes, ['api has no dark branch, so it is left out there.']);
  const typed = expandGroups([group({ sources: ['typed'] })], ENV, BRANCHES);
  assert.equal(typed.items.length, 1, 'known nowhere: GitHub decides');
  assert.match(typed.notes[0], /typed was not found on GitHub/);
  assert.deepEqual(expandGroups([group()], ENV, { api: ['one'] }), { items: [], notes: ['api has no development branch, so nothing goes into it there.'] });
  const cut = Array.from({ length: 2000 }, (_, i) => `b${i}`);
  assert.equal(names([group({ repositories: ['api', 'web'] })], { api: cut, web: BRANCHES.web }).length, 2, 'a list that may be cut short proves nothing');
});

test('never twice, and never a branch into itself', () => {
  assert.deepEqual(names([group(), group({ key: 2, sources: ['one', 'two'] })]), ['api:one>development', 'api:two>development']);
  assert.deepEqual(names([group({ sources: ['development'], targets: ENV })]), ['api:development>production']);
});

test('says what is missing', () => {
  const problem = (...groups: Group[]) => groupsProblem(groups, expandGroups(groups, ENV, BRANCHES).items);
  assert.equal(problem(group()), null);
  assert.match(problem(group({ repositories: [] }))!, /at least one repository\./);
  assert.match(problem(group(), group({ key: 2, sources: [] }))!, /at least one source branch in group 2/);
  assert.match(problem(group({ targets: [] }))!, /at least one target branch/);
  assert.match(problem(group({ sources: ['development'] }))!, /make no pull request/);
  assert.match(problem(group({ sources: Array.from({ length: 21 }, (_, i) => `f${i}`) }))!, /21 pull requests. At most 20/);
});
