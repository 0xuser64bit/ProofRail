import assert from 'node:assert/strict';
import test from 'node:test';
import { sortNames } from '../src/example.ts';

test('sorts names', () => {
  assert.deepEqual(sortNames(['b', 'a']), ['a', 'b']);
});
