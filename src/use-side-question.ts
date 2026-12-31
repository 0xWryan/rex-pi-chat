import {useRef, useEffect, useState} from 'react';
import type {ActionContext} from './action-context.js';
import type {Item} from './transcript.js';
import {MAX_CACHED_SESSIONS, setBounded, type Menu} from './app-helpers.js';
import type {Choice} from './panels.js';
import {draft, edit, insert, pasteDraft, recordDraftChange} from './editor.js';
import {tr} from './locale.js';
import {oneLine, errorText} from './text.js';
import {
  askPi,
  bindRoutes,
  modelKey,
  modelLabel,
  route,
  sanitized,
  type IsolatedModel,
} from './isolated-model.js';

export function questionSource(items: Item[], pending?: string) {
  if (pending !== undefined) {
    const prompt = sanitized(pending);
    return {prompt: prompt.slice(0, 8000), answer: '', truncated: prompt.length > 8000};
  }
  const start = items.findLastIndex((x) => x.kind === 'user' && !x.localOnly && !x.directWorker);
  const user = items[start];
  const text = user?.kind === 'user' && !user.localOnly ? sanitized(user.text) : '';
  const reply =
    start < 0
      ? ''
      : items
          .slice(start + 1)
          .flatMap((x) => (x.kind === 'assistant' && !x.failed && !x.directWorker ? [sanitized(x.text)] : []))
          .join('\n');
  const prompt = text.slice(0, 8000);
  const answer = reply.slice(0, 8000 - prompt.length);
  return {prompt, answer, truncated: text.length + reply.length > 8000};
}
type Turn = {question: string; answer: string};
type Thread = {
  model: IsolatedModel;
  source: ReturnType<typeof questionSource>;
  turns: Turn[];
  question: string;
  error?: string;
  time: string;
};
type Task = {thread: Thread; stop: AbortController; done: Promise<void>; resume?: () => boolean};

export function useSideQuestion(context: ActionContext) {
  const {
    chat,
    dialog: {serial, setSelection, setMenu, setQuery, setCodeOffset},
    sessionEditor,
    setFocus,
    showFeedback,
  } = context;
  const threads = useRef(new Map<string, Thread>());
  const active = useRef<Task | undefined>(undefined);
  const [running, setRunning] = useState(false);
  const mounted = useRef(true);
  const menu = context.dialog.menu;
  useEffect(() => {
    if (!menu?.sourceChanged) return;
    const timer = setInterval(() => {
      if (menu.sourceChanged?.())
        setMenu((current) =>
          current === menu
            ? {
                ...menu,
                sourceChanged: undefined,
                description: tr('来源有更新', 'Source changed') + ' · ' + menu.description,
              }
            : current,
        );
    }, 400);
    return () => clearInterval(timer);
  }, [menu, setMenu]);
  function close() {
    active.current?.stop.abort();
    return active.current?.done;
  }
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      active.current?.stop.abort();
    };
  }, []);
  function open(question = '', command?: string) {
    if (chat.snapshot().dialog) return;
    const state = chat.snapshot().state;
    if (!state?.sessionId || !state.model)
      return showFeedback(tr('请等待会话和模型就绪', 'Wait for a session and model'), 'warning');
    const session = state.sessionId;
    const model = state.model;
    const local = () => mounted.current && chat.snapshot().state?.sessionId === session;
    let owner = 0;
    const visible = () => local() && serial.current === owner;
    const page = (menu: Omit<Menu, 'id'>) => {
      if (!local()) return;
      owner = ++serial.current;
      setSelection(0);
      setCodeOffset(0);
      setQuery(draft());
      setMenu({...menu, id: owner, sideQuestion: true});
    };
    function prepare(value: string) {
      const snapshot = chat.snapshot();
      const source = questionSource(snapshot.items, snapshot.pendingUserText);
      const time = new Date().toLocaleTimeString();
      page({kind: 'btw', loading: true, description: tr('正在准备…', 'Preparing…'), options: undefined});
      const token = owner;
      void bindRoutes([model])
        .then(([target]) => {
          if (!target || !visible() || owner !== token) return;
          const thread: Thread = {model: target, source, time, question: value, turns: []};
          if (value) draw(thread);
          else editor(thread);
        })
        .catch((e) => {
          if (visible())
            page({
              kind: 'btw',
              options: [
                {
                  label: tr('关闭', 'Close'),
                  action: () => {
                    serial.current++;
                    setMenu(undefined);
                    setFocus('draft');
                  },
                },
              ],
              description: errorText(e),
            });
        });
    }
    function view(text: string, thread: Thread) {
      page({
        kind: 'code',
        sourceText: text,
        options: text.split('\n').map((label) => ({label})),
        back: () => draw(thread),
      });
    }
    function editor(thread: Thread) {
      let value = draft(thread.question);
      const cancel = () => {
        if (!thread.question && !thread.turns.length) {
          serial.current++;
          setMenu(undefined);
          setFocus('draft');
          return;
        }
        draw(thread);
      };
      const update = () => {
        setMenu((old) => (old?.id === owner ? {...old, btwField: value} : old));
      };
      page({
        kind: 'btw',
        btwField: value,
        description: tr('Enter 预览 · Shift+Enter 换行', 'Enter preview · Shift+Enter newline'),
        options: [],
        back: cancel,
        btwClick: (next) => {
          value = next;
          update();
        },
        btwPaste: (text) => {
          value = pasteDraft(value, text);
          update();
        },
        reviewKey: (input, key, _row, width) => {
          if (key.escape || (key.ctrl && input === 'c')) {
            cancel();
            return true;
          }
          if (key.return && !key.shift && !key.meta) {
            thread.question = value.text;
            draw(thread);
            return true;
          }
          value = edit(value, input, key, width);
          update();
          return true;
        },
      });
    }
    function append(text: string, replace = false) {
      if (!local()) return;
      const {currentValue, draftHistoryRef, historyIndex, setValue} = sessionEditor;
      const old = currentValue.current;
      const base = replace ? draft() : old;
      const next = insert(
        {...base, cursor: base.text.length, anchor: undefined},
        (base.text ? '\n\n' : '') + text,
      );
      draftHistoryRef.current = recordDraftChange(draftHistoryRef.current, old, next);
      historyIndex.current = -1;
      setValue(next);
    }
    function send(thread: Thread, packet: string) {
      if (!visible() || active.current || chat.snapshot().dialog) return;
      if (Buffer.byteLength(packet) > 96 * 1024)
        return showFeedback(
          tr('追问内容超过 96 KiB，请精简问题', 'Question exceeds 96 KiB. Shorten it.'),
          'warning',
        );
      const live = chat.snapshot().state?.model;
      if (!live || modelKey(live) !== modelKey(thread.model))
        return showFeedback(
          tr('模型已切换，请重新打开并新建追问', 'Model changed. Reopen and start a new thread.'),
          'warning',
        );
      const asked = thread.question;
      setBounded(threads.current, session, thread, MAX_CACHED_SESSIONS);
      const stop = new AbortController();
      const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(120000)]);
      thread.error = undefined;
      const done = askPi(thread.model, packet, signal)
        .then((result) => {
          signal.throwIfAborted();
          const answer = sanitized(result).trim();
          if (!answer) throw Error(tr('回答为空', 'Empty answer'));
          thread.turns = [...thread.turns, {question: asked, answer}].slice(-5);
          thread.question = '';
        })
        .catch((e) => {
          thread.error = stop.signal.aborted
            ? tr('已取消', 'Cancelled')
            : signal.aborted
              ? tr('追问超时', 'Timed out')
              : errorText(e);
        })
        .finally(() => {
          const resume = active.current?.resume;
          active.current = undefined;
          if (!mounted.current) return;
          setRunning(false);
          if (!resume?.() && local())
            showFeedback(
              (thread.error || tr('追问完成', 'Side answer ready')) + ' · /side-question',
              thread.error ? 'warning' : 'success',
            );
        });
      active.current = {thread, stop, done};
      setRunning(true);
      if (command && sessionEditor.currentValue.current.text === command) append('', true);
      command = undefined;
      draw(thread);
    }
    function draw(thread: Thread) {
      const rows: Choice[] = [];
      const add = (label: string, action: () => void, text?: () => string) =>
        rows.push({
          label,
          action,
          keepOpen: true,
          ...(text
            ? {
                get preview() {
                  return text().split('\n');
                },
              }
            : {}),
        });
      const name = modelLabel(thread.model) + ' ' + (thread.model[route]?.origin ?? '');
      const last = thread.turns.at(-1);
      const q = thread.question.trim();
      const buildPacket = () =>
        JSON.stringify({source: thread.source, history: thread.turns, question: q}, null, 2);
      const buildPreview = () => [q, thread.source.prompt, thread.source.answer].filter(Boolean).join('\n');
      if (active.current?.thread === thread) {
        const task = active.current;
        task.resume = () => {
          if (!visible()) return false;
          draw(thread);
          return true;
        };
        rows.push(
          {
            label: tr('正在等待回答…', 'Waiting for answer…'),
            tone: 'muted',
            get preview() {
              return buildPreview().split('\n');
            },
          },
          {
            label: tr('停止追问', 'Stop question'),
            tone: 'warning',
            keepOpen: true,
            action: () => task.stop.abort(),
            get preview() {
              return buildPreview().split('\n');
            },
          },
        );
        page({
          kind: 'btw',
          loading: true,
          options: rows,
          description: tr('追问中 · Esc 收起', 'Asking · Esc to hide') + ' · ' + name,
        });
        return;
      }
      if (q)
        add(
          tr('发送追问 · 可能计费', 'Ask separately · may incur charges'),
          () => {
            if (active.current)
              return showFeedback(tr('另一个追问正在运行', 'Another question is running'), 'warning');
            send(thread, buildPacket());
          },
          buildPreview,
        );
      if (last && !q)
        add(
          tr('查看回答', 'View answer'),
          () => view(last.answer, thread),
          () => last.answer,
        );
      add(
        q ? tr('编辑问题', 'Edit question') : tr('继续追问', 'Follow up'),
        () => editor(thread),
        () => q,
      );
      add(
        tr('查看发送内容', 'Preview request') +
          ' · ' +
          thread.time +
          (thread.source.truncated ? tr(' · 已截断', ' · truncated') : ''),
        () => view(buildPacket(), thread),
        buildPacket,
      );
      function quote() {
        if (!last || !visible()) return;
        append(
          last.answer
            .split('\n')
            .map((line) => '> ' + line)
            .join('\n'),
          Boolean(command && sessionEditor.currentValue.current.text === command),
        );
        serial.current++;
        setMenu(undefined);
        setFocus('draft');
      }
      if (last) {
        add(tr('Q 引用回答到草稿', 'Q Quote answer to draft'), quote);
        add(tr('查看最近问答', 'Recent questions'), () =>
          view(thread.turns.map((t) => t.question + '\n\n' + t.answer).join('\n\n'), thread),
        );
      }
      add(tr('新建追问 · 刷新来源并清空问答', 'New thread · refresh source and reset history'), () =>
        prepare(q),
      );
      const source = JSON.stringify(thread.source);
      let previous: ReturnType<typeof chat.snapshot> | undefined;
      function sourceChanged() {
        const snapshot = chat.snapshot();
        if (previous?.items === snapshot.items && previous.pendingUserText === snapshot.pendingUserText)
          return false;
        previous = snapshot;
        return JSON.stringify(questionSource(snapshot.items, snapshot.pendingUserText)) !== source;
      }
      const changed = sourceChanged();
      page({
        kind: 'btw',
        sourceChanged: changed ? undefined : sourceChanged,
        options: rows,
        reviewKey: (input, key) => {
          if (!last || key.ctrl || key.meta || input.toLowerCase() !== 'q') return false;
          quote();
          return true;
        },
        description: [
          thread.error,
          changed && tr('来源有更新', 'Source changed'),
          name,
          q && oneLine(q),
          sessionEditor.files.length && tr('附件保留在主草稿', 'Attachments stay in draft'),
        ]
          .filter(Boolean)
          .join(' · '),
      });
    }
    const prior = threads.current.get(session);
    if (active.current && (question || active.current.thread !== prior)) {
      showFeedback(
        tr(
          '本窗口已有追问运行中，请在原会话查看。草稿已保留',
          'Question running. Reopen in the original session. Draft kept.',
        ),
        'input',
      );
      return;
    }
    if (prior && !question) {
      if (command && sessionEditor.currentValue.current.text === command) {
        append('', true);
        command = undefined;
      }
      draw(prior);
      return;
    }
    prepare(question);
  }
  return {open, close, running};
}
