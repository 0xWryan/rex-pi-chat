import assert from 'node:assert/strict';
import test from 'node:test';
import {cellWindow} from '../dist/text.js';
import {rankChoices, fuzzyMatch, viewerMatches, revealHit} from '../dist/dialog-search.js';

test('fuzzy dialog ranking keeps ties stable and identifies discontinuous hits', () => {
  for (const [label, q] of [
    ['Claude Sonnet 4', 'son4'],
    ['/compact', 'cm'],
    ['恢复会话', '恢话'],
  ]) {
    const {ranges} = fuzzyMatch(label, q);
    assert.equal(
      ranges
        .map((r) => label.slice(r.start, r.end))
        .join('')
        .toLowerCase(),
      q,
    );
  }
  const rows = ['/compact', '/cm', '/cmake', 'abc cm', '/command'].map((label) => ({label}));
  assert.deepEqual(
    rankChoices(rows, 'cm').map((x) => x.label),
    ['/cm', '/cmake', 'abc cm', '/compact', '/command'],
  );
  assert.equal(rankChoices([{label: 'a', session: {id: '1'}, search: 'some details'}], 'sdt').length, 0);
});
test('viewer keeps visible hits stable and aligns wide and overlong matches', () => {
  assert.equal(revealHit(7, 10, {column: 10, end: 15}), 7);
  assert.equal(revealHit(7, 10, {column: 2, end: 4}), 2);
  assert.equal(revealHit(7, 10, {column: 20, end: 40}), 20);
  for (const label of ['中abc', '👩‍💻abc']) {
    const [hit] = viewerMatches([{label}], 'abc');
    const left = revealHit(0, 4, hit);
    assert.equal(left, 1);
    assert.equal(cellWindow(label, left, 4), ' abc');
    assert.equal(hit.column - left, 1);
  }
});

test('viewer exact search navigates multiple wide-cell hits without filtering lines', () => {
  assert.deepEqual(viewerMatches([{label: '中AA🙂aa'}, {label: 'a a'}], 'aa'), [
    {row: 0, column: 2, end: 4},
    {row: 0, column: 6, end: 8},
  ]);
});
