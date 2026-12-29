import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseBranchList } from '../src/lib/branchNames.ts';

const KNOWN = ['development', 'feature/a', 'feature/b', 'fix-1', 'origin/odd'];
const names = (text: string) => parseBranchList(text, KNOWN).names;

test('one per line, or separated by commas, semicolons, tabs or spaces', () => {
  for (const text of ['feature/a\nfix-1', 'feature/a\r\n\r\nfix-1\r\n', 'feature/a, fix-1', 'feature/a;fix-1', 'feature/a\tfix-1', 'feature/a fix-1']) assert.deepEqual(names(text), ['feature/a', 'fix-1'], JSON.stringify(text));
  assert.deepEqual(names('new/x new/y'), ['new/x', 'new/y'], 'branches that are not in the list yet');
});

test('lists from a chat or from git branch', () => {
  assert.deepEqual(names('- feature/a\n* fix-1\n• `feature/b`\n1. new-one\n2) "two"\n- [x] three'), ['feature/a', 'fix-1', 'feature/b', 'new-one', 'two', 'three']);
  assert.deepEqual(names('* development\n  feature/a\n  remotes/origin/HEAD -> origin/development\n  remotes/origin/feature/a\n  origin/fix-1\n  refs/heads/z'), ['development', 'feature/a', 'fix-1', 'z']);
  assert.deepEqual(names('origin/odd\norigin/new'), ['origin/odd', 'new'], 'a branch that really is called origin/…');
});

test('no duplicates, the order stays, and a sentence is no branch', () => {
  assert.deepEqual(parseBranchList('fix-1\nfeature/a\nfix-1\nplease merge these today\nbad..name\n-x', KNOWN), { names: ['fix-1', 'feature/a'], skipped: ['please merge these today', 'bad..name', '-x'] });
  assert.deepEqual(names('please merge feature/a and fix-1'), ['feature/a', 'fix-1']);
  assert.deepEqual(parseBranchList(' \n,', KNOWN), { names: [], skipped: [] });
});
