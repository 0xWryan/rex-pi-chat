import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import test from 'node:test';
import {Box, render, renderToString} from 'ink';
import {createElement} from 'react';
import {appendJobLog} from '../dist/jobs.js';
import {DialogPanel, measurePanel} from '../dist/panels.js';
import {createPlanReview, sendPlanPrompt} from '../dist/plan-review.js';
import {Pointer, PointerContext} from '../dist/pointer.js';
import {createMenuActions} from '../dist/menu-actions.js';
import {cleanText, widthOf} from '../dist/text.js';
import {layoutFor} from '../dist/views.js';

test('a rejected plan send leaves no review for the next turn', async () => {
  const pending = {};
  assert.equal(await sendPlanPrompt({prompt: async () => false}, pending, 'inspect'), false);
  assert.equal(pending.current, undefined);
});

test('a late plan rejection cannot cancel a newer attachment-only review', async () => {
  const pending = {};
  const first = Promise.withResolvers();
  const old = sendPlanPrompt({prompt: () => first.promise}, pending, 'inspect');
  const files = [{name: 'notes.txt'}];
  const chat = {
    async prompt(text, attachments, source, recovery) {
      assert.match(text, /附件|attachments/);
      assert.equal(attachments, files);
      assert.equal(source, 'local');
      assert.equal(recovery, '');
      return true;
    },
  };
  assert.equal(await sendPlanPrompt(chat, pending, '', files), true);
  const active = pending.current;
  assert.ok(active);
  first.resolve(false);
  assert.equal(await old, false);
  assert.equal(pending.current, active);
});

function reviewFixture(planText = 'Review current changes') {
  const state = {state: {sessionId: 'source'}, phase: 'ready'};
  let live = state;
  const changes = [];
  let opened;
  const serial = {current: 0};
  const review = createPlanReview(
    {
      state,
      chat: {snapshot: () => live, prompt: () => changes.push('send')},
      sessionEditor: {setValue: () => changes.push('draft')},
      dialog: {
        serial,
        setCodeOffset: () => {},
        setSelection: () => {},
        setQuery: () => {},
        setMenu: (menu) => {
          opened = menu;
        },
      },
      guardReady: () => live.phase === 'ready',
      setFocus: () => {},
      showFeedback: () => {},
    },
    {
      setPlanMode: (on) => changes.push(on ? 'plan' : 'execute'),
      pendingPlanReviewRef: {current: Symbol()},
      copyText: (text) => changes.push('copy:' + text.split('\n').length),
    },
  );
  review(planText);
  return {
    changes,
    opened,
    choose: (key) => opened.footerActions.find((act) => act.key === key).action(),
    update: (patch) => {
      live = {...live, ...patch};
    },
  };
}

test('plan approval cannot switch out of read-only mode when no longer ready', () => {
  const fixture = reviewFixture();
  fixture.update({phase: 'working'});
  fixture.choose('a');
  assert.deepEqual(fixture.changes, []);
});

test('plan review actions are scoped to the session which opened them', () => {
  const fixture = reviewFixture();
  fixture.update({state: {sessionId: 'other'}});
  for (const key of ['a', 's', 'c', 'q']) fixture.choose(key);
  assert.deepEqual(fixture.changes, []);
});

test('approving a current plan leaves planning before sending the prompt', () => {
  const fixture = reviewFixture();
  fixture.choose('a');
  assert.deepEqual(fixture.changes, ['execute', 'send']);
});

test('plan review renders >120 lines directly with clickable footer actions across 50, 64 and 100 columns', () => {
  const lines = Array.from({length: 150}, (_, i) => `${i + 1}. step-${i + 1}`);
  const fixture = reviewFixture(lines.join('\n'));
  assert.equal(fixture.opened.options.length, 150);
  assert.equal(fixture.opened.options[120].label, '121. step-121');
  fixture.choose('c');
  assert.deepEqual(fixture.changes, ['copy:150']);

  const panel = {
    title: '审阅计划',
    description: fixture.opened.description,
    options: fixture.opened.options,
    footerActions: fixture.opened.footerActions,
    readonly: true,
    codeOffset: 0,
  };
  for (const columns of [50, 64, 100]) {
    const layout = layoutFor(columns, 24, 1);
    const metrics = measurePanel(layout, panel, 120);
    const out = cleanText(
      renderToString(
        createElement(
          Box,
          {width: columns, height: 24},
          createElement(DialogPanel, {
            panel,
            selected: 120,
            metrics,
            onClose: () => {},
            onChoose: () => {},
            onNavigate: () => {},
            onSearch: () => {},
            onField: () => {},
          }),
        ),
        {columns},
      ),
    );
    assert.ok(out.includes('121. step-121'), `line 121 missing at ${columns} cols:\n${out}`);
    assert.match(out, /批准|Approve/, `approve action missing at ${columns} cols:\n${out}`);
    assert.ok(out.includes('Esc'), `Esc missing at ${columns} cols:\n${out}`);
    for (const line of out.split('\n'))
      assert.ok(widthOf(line) <= columns, `overflow at ${columns}: ${line}`);
  }
});

test('appendJobLog preserves monotonic line IDs, duplicate lines, emoji surrogate safety and mid-line truncation', () => {
  const job = {log: '', lines: [], droppedLines: 0, truncated: false};
  const seq = {current: 0};
  appendJobLog(job, 'dup\ndup\ndup\n', seq, 64);
  assert.deepEqual(
    job.lines.map((l) => [l.id, l.text]),
    [
      [1, 'dup'],
      [2, 'dup'],
      [3, 'dup'],
      [4, ''],
    ],
  );
  // Overflow with emoji on the slice boundary must never produce broken UTF-16 surrogates.
  const emojiJob = {log: '', lines: [], droppedLines: 0, truncated: false};
  const emojiSeq = {current: 0};
  appendJobLog(emojiJob, '🚀'.repeat(20), emojiSeq, 15);
  assert.equal(emojiJob.truncated, true);
  assert.equal(emojiJob.lines.length, 1);
  assert.equal(emojiJob.lines[0].partial, true);
  assert.ok(emojiJob.log.length <= 15);
  assert.equal(emojiJob.log.isWellFormed(), true);

  // Dropping full lines increments droppedLines and evicts earlier IDs cleanly.
  const dropJob = {log: '', lines: [], droppedLines: 0, truncated: false};
  const dropSeq = {current: 0};
  for (let i = 1; i <= 10; i++) appendJobLog(dropJob, `line-${i}\n`, dropSeq, 24);
  assert.equal(dropJob.truncated, true);
  assert.ok(dropJob.droppedLines > 0);
  assert.equal(
    dropJob.lines.some((l) => l.id === 1),
    false,
  );
  assert.ok(dropJob.lines.at(-2).text === 'line-10');
});

test('tasks rows with jobId are mouse-clickable in split and narrow panels, and taskLog rows register stable logLineId hitIds', () => {
  for (const columns of [50, 100]) {
    const pointer = new Pointer();
    const stdout = new PassThrough();
    stdout.columns = columns;
    const chosen = [];
    const panel = {
      title: '后台任务',
      variant: 'dashboard',
      options: [{jobId: 7, label: '#7 npm test', detail: 'running · 1s', preview: ['running', 'ok']}],
    };
    const layout = layoutFor(columns, 24, 1);
    const metrics = measurePanel(layout, panel, 0);
    const view = render(
      createElement(
        PointerContext.Provider,
        {value: pointer},
        createElement(
          Box,
          {width: columns, height: 24},
          createElement(DialogPanel, {
            panel,
            selected: 0,
            metrics,
            onClose: () => {},
            onChoose: (idx) => chosen.push(idx),
            onNavigate: () => {},
            onSearch: () => {},
            onField: () => {},
          }),
        ),
      ),
      {stdout, debug: true, patchConsole: false, exitOnCtrlC: false},
    );
    try {
      const clickX = metrics.x + 1 + metrics.padX + 2;
      const clickY = metrics.y + metrics.leading;
      assert.equal(pointer.press({x: clickX, y: clickY}, 'dialog'), true);
      assert.deepEqual(chosen, [0], `task row must be clickable at ${columns} cols`);
    } finally {
      view.unmount();
      view.cleanup();
    }
  }

  const pointer = new Pointer();
  const stdout = new PassThrough();
  stdout.columns = 80;
  const logPanel = {
    title: '任务日志',
    codeOffset: 0,
    options: [
      {label: 'line-a', logLineId: 11, action: () => {}},
      {label: 'line-b', logLineId: 12, action: () => {}},
    ],
  };
  const layout = layoutFor(80, 24, 1);
  const metrics = measurePanel(layout, logPanel, 0);
  const view = render(
    createElement(
      PointerContext.Provider,
      {value: pointer},
      createElement(
        Box,
        {width: 80, height: 24},
        createElement(DialogPanel, {
          panel: logPanel,
          selected: 0,
          metrics,
          onClose: () => {},
          onChoose: () => {},
          onNavigate: () => {},
          onSearch: () => {},
          onField: () => {},
        }),
      ),
    ),
    {stdout, debug: true, patchConsole: false, exitOnCtrlC: false},
  );
  try {
    const x = metrics.x + 1 + metrics.padX + 2;
    const y = metrics.y + metrics.leading;
    assert.equal(pointer.hit({x, y}, 'dialog')?.target.hitId, 'log:11');
    assert.equal(pointer.hit({x, y: y + 1}, 'dialog')?.target.hitId, 'log:12');
  } finally {
    view.unmount();
    view.cleanup();
  }
});

test('window discovery cannot overwrite a newer menu, including when requests finish backwards', async () => {
  const requests = [];
  const menus = [];
  const open = createMenuActions(
    {
      chat: {},
      sessionEditor: {},
      queue: {},
      viewport: {},
      completions: {},
      dialog: {serial: {current: 0}, setMenu: (menu) => menus.push(menu), setQuery() {}, setSelection() {}},
      peerName: () => 'self',
    },
    {
      readPeers: () => new Promise((resolve) => requests.push(resolve)),
      peerActions: (peers) => peers,
    },
  );
  open('peers');
  open('peers');
  requests[1]([{label: 'latest'}]);
  await Promise.resolve();
  requests[0]([{label: 'old'}]);
  await Promise.resolve();
  assert.equal(menus.length, 3);
  assert.equal(menus.at(-1).options[0].label, 'latest');
});
