import assert from 'node:assert/strict';
import test from 'node:test';
import {createPlanReview, sendPlanPrompt} from '../dist/plan-review.js';
import {createMenuActions} from '../dist/menu-actions.js';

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

function reviewFixture() {
  const state = {state: {sessionId: 'source'}, phase: 'ready'};
  let live = state;
  const changes = [];
  let options;
  const review = createPlanReview(
    {
      state,
      chat: {snapshot: () => live, prompt: () => changes.push('send')},
      sessionEditor: {setValue: () => changes.push('draft')},
      dialog: {
        showOptions: (_, rows) => {
          options = rows;
        },
      },
      guardReady: () => live.phase === 'ready',
      setFocus: () => {},
      showFeedback: () => {},
    },
    {
      setPlanMode: (on) => changes.push(on ? 'plan' : 'execute'),
      pendingPlanReviewRef: {current: Symbol()},
      copyText: () => changes.push('copy'),
    },
  );
  review('Review current changes');
  return {
    changes,
    choose: (key) => options.find((row) => row.detail === key).action(),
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
