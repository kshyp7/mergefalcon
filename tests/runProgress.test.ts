import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hasLanded, runProgress } from '../src/lib/progress.ts';
import type { MergeRun, MergeStep, RepoMergeResult } from '../src/lib/types.ts';

const step = (repo: string, message: string, level: MergeStep['level'] = 'info'): MergeStep => ({ at: '', repo, level, message });
const result = (source: string, status: RepoMergeResult['status']): RepoMergeResult => ({ repo: 'api', source, status, conflicts: [] });
const run = (over: Partial<MergeRun>): MergeRun => ({
  id: 'r', projectId: 'p', kind: 'merge', sources: ['a', 'b'], sourceBranch: 'a, b', targetBranch: 'development', status: 'running',
  steps: [], results: [], startedAt: '', finishedAt: null, ...over,
});

test('a conflict tangles the source until every file is resolved', () => {
  const steps = [
    step('', 'Source 2 of 2: b → development'),
    step('api', 'Merging b into development'),
    step('api', '2 file(s) conflict: x.js, y.js', 'warning'),
    step('api', 'Resolved x.js (High confidence)', 'success'),
  ];
  const first = [result('a', 'awaiting_review')];
  const tight = runProgress(run({ steps, results: first }));
  assert.deepEqual(tight.sources, [{ state: 'done', stage: 3, knot: null }, { state: 'active', stage: 0, knot: 'tight' }]);
  assert.equal(tight.rings[0], 'busy');

  const loose = runProgress(run({ steps: [...steps, step('api', 'Resolved y.js (High confidence)', 'success')], results: first }));
  assert.equal(loose.sources[1].knot, 'loose');
  assert.deepEqual(loose.rings.slice(0, 2), ['ok', 'busy']);
});

test('a failed test command stops at the tests ring, a failed push after it', () => {
  const passed = [step('api', 'Merging a into development'), step('api', 'Validation passed', 'success'), step('api', 'Running the test command on the merged result: npm test')];
  const tests = runProgress(run({ status: 'failed', steps: [...passed, step('api', '1 failing', 'error')], results: [result('a', 'failed')] }));
  assert.deepEqual(tests.rings, ['ok', 'ok', 'bad']);
  assert.deepEqual(tests.sources.map((s) => s.state), ['failed', 'waiting']);

  const push = runProgress(run({ status: 'failed', steps: [...passed, step('api', 'Test command passed', 'success'), step('api', 'push rejected', 'error')], results: [result('a', 'failed')] }));
  assert.deepEqual(push.rings, ['ok', 'ok', 'ok']);
});

test('without a test command the tests ring is off, not passed', () => {
  const steps = [step('api', 'Merging a into development'), step('api', 'Validation passed', 'success')];
  assert.equal(runProgress(run({ sources: ['a'], status: 'succeeded', steps, results: [result('a', 'merged')] })).rings[2], 'off');
});

test('only merges that are in the target count as landed', () => {
  const done = { sources: ['a'], status: 'succeeded' as const };
  assert.equal(hasLanded(run({ ...done, results: [result('a', 'merged'), result('a', 'skipped')] })), true);
  assert.equal(hasLanded(run({ ...done, results: [result('a', 'awaiting_review')] })), false);
  assert.equal(hasLanded(run({ ...done, results: [result('a', 'up_to_date')] })), false);
});
