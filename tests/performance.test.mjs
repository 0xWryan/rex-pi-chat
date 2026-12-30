import assert from 'node:assert/strict';
import {performance} from 'node:perf_hooks';
import test from 'node:test';
import {stickyPromptFor} from '../dist/chat-viewport.js';
import {findMatches} from '../dist/selection.js';
import {createChatLayout} from '../dist/views.js';

const full = process.env.PI_CHAT_BENCHMARK === '1';
for (const size of full ? [1000, 10000] : [100]) {
  test('large session retains stable rows across streaming updates · ' + size, (t) => {
    const layout = createChatLayout();
    const expanded = new Set();
    const history = Array.from({length: size}, (_, i) =>
      i % 2
        ? {
            kind: 'assistant',
            id: 'a' + i,
            text: '## Result ' + i + '\n\n- 中文测试\n- Read `index.ts` and **verify**.',
          }
        : {kind: 'user', id: 'u' + i, text: 'Review request ' + i},
    );
    const render = (i) =>
      layout(
        [...history, {kind: 'assistant', id: 'live-last', streamIndex: 0, text: 'stream '.repeat(i)}],
        92,
        expanded,
      );
    const start = performance.now();
    const rows = render(1);
    const rendered = performance.now();
    const matches = findMatches(rows, 92, 'Review request');
    const searched = performance.now();
    assert.equal(matches.length, size / 2);
    const top = rows.findLastIndex((row) => row.anchor === size - 1 && !row.bubble);
    let reads = 0;
    const counted = new Proxy(rows, {
      get(target, key) {
        if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
        return target[key];
      },
    });
    assert.equal(stickyPromptFor(counted, history, top, 15)?.anchor, size - 2);
    assert.ok(reads < 20, 'sticky prompt should only inspect the final turn');
    t.diagnostic('sticky row reads: ' + reads);
    const samples = [];
    for (let i = 2; i <= 31; i++) {
      const before = performance.now();
      const next = render(i);
      samples.push(performance.now() - before);
      assert.strictEqual(next[0], rows[0]);
      assert.strictEqual(next[Math.floor(rows.length / 2)], rows[Math.floor(rows.length / 2)]);
    }
    samples.sort((a, b) => a - b);
    t.diagnostic(
      JSON.stringify({
        messages: size,
        rows: rows.length,
        layoutMs: Math.round(rendered - start),
        searchMs: Math.round(searched - rendered),
        streamP95Ms: Number(samples[28].toFixed(2)),
        rssMiB: Math.round(process.memoryUsage().rss / 1048576),
      }),
    );
  });
}
