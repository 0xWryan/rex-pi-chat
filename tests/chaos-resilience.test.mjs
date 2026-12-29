import assert from 'node:assert/strict';
import {mkdtemp, rm, utimes, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PassThrough} from 'node:stream';
import test from 'node:test';

import {render} from 'ink';
import {createElement} from 'react';

import {extensionChoices} from '../dist/app-helpers.js';
import {Chat} from '../dist/chat.js';
import {
  createDraftHistory,
  draft,
  edit,
  editorView,
  pasteDraft,
  recordDraftChange,
  wordBounds,
} from '../dist/editor.js';
import {claimScratch} from '../dist/sessions.js';
import {useDialogController, useDialogState} from '../dist/use-dialog.js';
import {usePendingQueue} from '../dist/use-pending-queue.js';
import {useSideQuestion} from '../dist/use-side-question.js';

function createHarness(renderHook) {
  const stdout = new PassThrough();
  const stdin = new PassThrough();
  stdout.columns = 80;
  stdout.rows = 24;
  let latest;
  function Probe({tick}) {
    latest = renderHook(tick);
    return null;
  }
  const instance = render(createElement(Probe, {tick: 0}), {
    stdout,
    stdin,
    patchConsole: false,
    exitOnCtrlC: false,
  });
  let tick = 0;
  return {
    get: () => latest,
    rerender: () => instance.rerender(createElement(Probe, {tick: ++tick})),
    unmount: () => instance.unmount(),
  };
}

test('chaos: double-clicking an extension confirmation never approves the next queued dialog', () => {
  const responses = [];
  const chat = new Chat({executable: 'pi', cwd: process.cwd()});
  chat.rpc = {
    respond: (payload) => responses.push(payload),
    call: async () => ({}),
    close: async () => {},
  };
  const d1 = {
    type: 'extension_ui_request',
    id: 'req-1',
    method: 'confirm',
    title: 'Read config?',
    message: 'Safe',
  };
  const d2 = {
    type: 'extension_ui_request',
    id: 'req-2',
    method: 'confirm',
    title: 'Delete all?',
    message: 'Danger',
  };
  chat.dialogs.push(d1, d2);
  chat.value = {...chat.value, dialog: d1};

  // User double-clicks "Yes" on d1 before React re-renders d2.
  const yes = extensionChoices(chat, d1)[1];
  yes.action();
  yes.action();

  assert.deepEqual(
    responses.map((r) => r.id),
    ['req-1'],
  );
  assert.equal(chat.snapshot().dialog?.id, 'req-2');
});

test('chaos: rapid double-Enter or double-click on a dialog option executes once and terminal action does not bounce into menu.back', () => {
  let actionRuns = 0;
  let backRuns = 0;
  let focusTarget;
  const harness = createHarness(() => {
    const dialog = useDialogState();
    const panel = dialog.menu ? {options: dialog.menu.options} : undefined;
    const ctrl = useDialogController(dialog, {
      chat: {reply() {}, options: {cwd: process.cwd()}},
      extension: undefined,
      panel,
      safeSelection: 0,
      tab: 0,
      filter: '',
      subagentPanelOpen: false,
      setFocus: (f) => {
        focusTarget = f;
      },
      setOffset: () => {},
      inspectSubagent: () => {},
    });
    return {dialog, ctrl};
  });
  try {
    const {dialog} = harness.get();
    dialog.setMenu({
      id: ++dialog.serial.current,
      kind: 'peers',
      back: () => {
        backRuns++;
      },
      options: [
        {
          label: 'Open split',
          action: () => {
            actionRuns++;
          },
        },
      ],
    });
    harness.rerender();

    // Two clicks/Enters arrive before React commits menu = undefined.
    const {ctrl} = harness.get();
    ctrl.choose(0);
    ctrl.choose(0);

    assert.equal(actionRuns, 1, 'terminal menu action must fire only once on rapid double-click');
    assert.equal(backRuns, 0, 'terminal menu action must close instead of triggering menu.back');
    assert.equal(focusTarget, 'draft');
  } finally {
    harness.unmount();
  }
});

test('chaos: double-clicking Send now in /queue sends once and mid-steer disconnect never duplicates into draft and queue', async () => {
  let steerCalls = 0;
  let pendingSteer;
  let draftSeq = 0;
  let state = {phase: 'working', canGuide: true, queuedCount: 0, state: {sessionId: 's1'}};
  const chat = {
    planning: false,
    snapshot: () => ({...state, draft: {sequence: draftSeq}}),
    steer: () => {
      steerCalls++;
      return new Promise((resolve) => {
        pendingSteer = resolve;
      });
    },
    prompt: async () => true,
  };
  let menuOptions;
  let currentDraft = draft('queued task');
  const editor = {
    get value() {
      return currentDraft;
    },
    files: [],
    fileKey: '',
    currentValue: {
      get current() {
        return currentDraft;
      },
    },
    attachmentsRef: {current: new Map()},
    setValue: (v) => {
      currentDraft = typeof v === 'function' ? v(currentDraft) : v;
    },
    setAttachments: () => {},
    clearDraftOrRestoreStash: () => {
      currentDraft = draft();
    },
  };
  const harness = createHarness(() =>
    usePendingQueue(
      chat,
      state,
      editor,
      true,
      () => {},
      (_kind, options) => {
        menuOptions = options;
      },
    ),
  );
  try {
    harness.get().enqueue();
    harness.rerender();
    assert.equal(harness.get().localQueue.length, 1);

    // Open item actions and spam "Send now" twice while RPC is in-flight.
    harness.get().queueActions(harness.get().localQueue[0]);
    const sendNow = menuOptions.find((o) => /立即发送|Send now/.test(o.label));
    sendNow.action();
    sendNow.action();
    assert.equal(steerCalls, 1, 'clicking Send now twice must not fire two steer RPCs');

    // Simulate disconnect mid-steer: chat.steer restores text to draft (bumping draft.sequence) and resolves false.
    draftSeq++;
    pendingSteer(false);
    await new Promise((r) => setTimeout(r, 10));
    harness.rerender();
    assert.equal(
      harness.get().localQueue.length,
      0,
      'item restored to draft on failed steer must not remain duplicated in queue',
    );
  } finally {
    harness.unmount();
  }
});

test('chaos: disconnect and reload during plan mode clears stale plan guard', async () => {
  const chat = new Chat({executable: 'pi', cwd: process.cwd()});
  let steered = 0;
  chat.rpc = {
    call: async (cmd) => {
      if (cmd.type === 'steer') {
        steered++;
        return {disposition: 'queued'};
      }
      return {};
    },
    close: async () => {},
  };
  chat.guarded = true;
  chat.offline(new Error('network drop'));
  assert.equal(chat.guarded, false, 'offline must clear stale plan guard from dead Pi process');

  // After reconnecting with planMode off, steering must work normally.
  chat.value = {...chat.value, phase: 'working', canGuide: true};
  chat.activeWork = 'prompt';
  assert.equal(await chat.steer('continue'), true);
  assert.equal(steered, 1);
});

test('chaos: two windows recover from a stale empty crashed scratch lock file without leaking slot 0', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'chaos-scratch-'));
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(async () => {
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    await rm(dir, {recursive: true, force: true});
  });

  // First claim slot 0 to find its lock path, then simulate a crashed 0-byte lock left behind.
  const cwd = join(dir, 'repo');
  const first = claimScratch(cwd);
  assert.equal(first, 'draft:' + cwd + ':new');
  const localDir = join(dir, 'pi-chat', 'local');
  const files = await import('node:fs/promises').then((fs) => fs.readdir(localDir));
  const lockFile = join(
    localDir,
    files.find((f) => f.endsWith('.lock')),
  );
  await writeFile(lockFile, '');
  const past = new Date(Date.now() - 5000);
  await utimes(lockFile, past, past);

  // A second window opening after the crash should reclaim slot 0 instead of leaking it forever.
  const reclaimed = claimScratch(cwd);
  assert.equal(reclaimed, 'draft:' + cwd + ':new');
});

test('chaos: pasting a 500KB novel into composer keeps folding, word lookup and undo memory bounded', () => {
  const chapter = 'The quick brown fox jumps over the lazy dog. src/app.tsx:42\n'.repeat(8000); // ~480 KB, 8000 lines
  const folded = pasteDraft(draft(), chapter);
  assert.ok(folded.fold, 'novel paste must be folded into a chip');

  // Typing 50 edits beside a folded novel must stay fast (no 8000-line split per keystroke).
  let current = folded;
  const t0 = performance.now();
  for (let i = 0; i < 50; i++) {
    current = edit(current, 'a', {}, 80);
    editorView(current, 80, 5);
  }
  const foldedMs = performance.now() - t0;
  assert.ok(foldedMs < 500, `typing beside folded novel took too long: ${foldedMs.toFixed(1)}ms`);

  // Double-click wordBounds on a 400KB single-line novel must stay fast.
  const singleLine = 'word '.repeat(80000);
  const t1 = performance.now();
  const bounds = wordBounds(singleLine, 200002);
  const wordMs = performance.now() - t1;
  assert.equal(singleLine.slice(bounds.start, bounds.end), 'word');
  assert.ok(wordMs < 100, `wordBounds on 400KB line took too long: ${wordMs.toFixed(1)}ms`);

  // Undo history must cap total retained characters while keeping the latest undo entry.
  let history = createDraftHistory();
  let state = draft(chapter);
  for (let i = 0; i < 30; i++) {
    const next = draft(state.text + 'x');
    history = recordDraftChange(history, state, next, 'other', i * 2000);
    state = next;
  }
  const retainedChars = history.undo.reduce((n, item) => n + item.text.length, 0);
  assert.ok(history.undo.length >= 1, 'must always retain at least one undo step');
  assert.ok(
    retainedChars <= 4_500_000,
    `undo history retained unbounded memory: ${(retainedChars / 1_000_000).toFixed(1)}M chars`,
  );
});

test('chaos: pasting a 150KB novel into /btw folds it and blocks >96KiB before spawning a worker', async () => {
  const feedback = [];
  const state = {
    phase: 'ready',
    items: [{kind: 'user', text: 'hello'}],
    state: {sessionId: 's1', model: {provider: 'local', id: 'mock'}},
  };
  const chat = {snapshot: () => state, options: {cwd: process.cwd()}};
  const harness = createHarness(() => {
    const dialog = useDialogState();
    const side = useSideQuestion({
      chat,
      state,
      dialog,
      sessionEditor: {
        files: [],
        currentValue: {current: draft()},
        draftHistoryRef: {current: createDraftHistory()},
        historyIndex: {current: -1},
        setValue: () => {},
      },
      setFocus: () => {},
      showFeedback: (text, kind) => feedback.push({text, kind}),
    });
    return {dialog, side};
  });
  try {
    harness.get().side.open('');
    await new Promise((r) => setTimeout(r, 30));
    harness.rerender();

    // Editor opens and btwPaste folds a 150KB novel into a chip.
    const novel = 'Chapter 1: It was a dark and stormy night.\n'.repeat(3600); // ~155 KB
    harness.get().dialog.menu.btwPaste(novel);
    harness.rerender();
    assert.ok(harness.get().dialog.menu.btwField.fold, '/btw paste must fold huge text');

    // Pressing Enter previews the question; clicking Send rejects >96 KiB immediately without starting a run.
    harness.get().dialog.menu.reviewKey('', {return: true}, undefined, 60);
    harness.rerender();
    const sendRow = harness.get().dialog.menu.options[0];
    assert.ok(sendRow, 'send row must be present');
    sendRow.action();
    harness.rerender();
    assert.equal(harness.get().side.running, false, 'oversized /btw must not spawn a worker');
    assert.ok(
      feedback.some((f) => f.kind === 'warning' && /96 KiB/.test(f.text)),
      'must warn user about 96 KiB limit',
    );
  } finally {
    harness.unmount();
  }
});
