import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hasLanded, runProgress } from '../src/lib/progress.ts';
import type { MergeRun, RepoMergeResult } from '../src/lib/types.ts';

const at = (status: RepoMergeResult['status'], stage = 0, prNumber: number | undefined = 1): RepoMergeResult => ({ repo: 'x', source: 'x', status, stage, prNumber });
const run = (over: Partial<MergeRun>): MergeRun => ({
  id: 'r', projectId: 'p', kind: 'merge_prs', sources: ['x#1', 'x#2', 'x#3', 'x#4'], targetBranch: 'development', status: 'running',
  steps: [], results: [], startedAt: '', finishedAt: null, ...over,
});

test('a conflict stops at the first ring, a missing approval at the second', () => {
  const p = runProgress(run({ results: [at('merged', 3), at('conflict', 0), at('blocked', 1), at('running', 0)] }));
  assert.deepEqual(p.sources.map((s) => [s.state, s.stage]), [['done', 3], ['failed', 0], ['failed', 1], ['active', 0]]);
  assert.deepEqual(p.rings, ['bad', 'bad', 'ok']);
});

test('creating pull requests uses one ring only', () => {
  const create = (over: Partial<MergeRun>) => runProgress(run({ kind: 'pull_requests', sources: ['a', 'b'], ...over }));
  const going = create({ results: [at('pr_opened'), { ...at('running'), prNumber: undefined }] });
  assert.deepEqual(going, { sources: [{ state: 'done', stage: 3 }, { state: 'active', stage: -1 }], rings: ['off', 'busy', 'off'] });
  assert.deepEqual(create({ status: 'succeeded', results: [at('pr_opened'), at('up_to_date')] }).rings, ['off', 'ok', 'off']);
  assert.deepEqual(create({ status: 'failed', results: [at('pr_opened'), at('failed')] }).rings, ['off', 'bad', 'off']);
});

test('only merges that are in the target count as landed', () => {
  assert.equal(hasLanded(run({ status: 'succeeded', results: [at('merged', 3), at('up_to_date')] })), true);
  assert.equal(hasLanded(run({ status: 'succeeded', results: [at('up_to_date')] })), false);
  assert.equal(hasLanded(run({ status: 'failed', results: [at('merged', 3), at('conflict')] })), false);
  assert.equal(hasLanded(run({ kind: 'pull_requests', status: 'succeeded', results: [at('pr_opened')] })), false);
});
