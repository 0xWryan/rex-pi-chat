import {useEffect, useRef, useState} from 'react';
import {useResetOnChange} from './use-reset-on-change.js';
import type {ActionContext} from './action-context.js';
import type {Menu} from './app-helpers.js';
import type {Choice} from './panels.js';
import {draft, edit, insert, recordDraftChange, type Draft} from './editor.js';
import {tr} from './locale.js';
import {oneLine, errorText, cleanText} from './text.js';
import {capture, commits, verifyWorkingCopy, type Scope, type Snapshot} from './review-snapshot.js';
import {ReviewManager, verify, type Run} from './review-manager.js';
import {fixDraft, reviewPrompt, patchPreview} from './review-protocol.js';
import {recent} from './review-store.js';
import {openProjectFile} from './references.js';
import {
  currentAttempts,
  externalSources,
  modelKey,
  modelLabel,
  uniqueModels,
  type Attempt,
  type Group as Finding,
} from './review-sources.js';
import {bindRoutes, route, type ReviewModel} from './review-adapters.js';

function recipient(m: ReviewModel) {
  const origin = m[route]?.origin;
  return modelLabel(m) + (origin ? ' · ' + origin : '');
}

export function reviewChoices(options: Choice[]) {
  // Page-local rows can have lazy preview getters. Spreading would evaluate all of them.
  for (const row of options) row.keepOpen = true;
  return options;
}
function searchPrompt(value: Draft) {
  return '/ ' + value.text.slice(0, value.cursor) + '▏' + value.text.slice(value.cursor);
}
export function useReview({chat, state, dialog, sessionEditor, setFocus, showFeedback}: ActionContext) {
  const {serial, setSelection, setMenu, setQuery, setCodeOffset} = dialog;
  const cwd = chat.options.cwd;
  const sessionId = state.state?.sessionId;
  const latest = useRef({dialog, showFeedback});
  latest.current = {dialog, showFeedback};
  const [, refresh] = useState(0);
  const waiting = useRef<{id: number; done: () => void; update: () => void} | undefined>(undefined);
  const [manager] = useState(
    () =>
      new ReviewManager(() => {
        refresh((x) => x + 1);
        const view = waiting.current;
        const run = manager.run;
        if (!view || !run) return;
        if (run.status === 'running') {
          if (serial.current === view.id) view.update();
          return;
        }
        waiting.current = undefined;
        const last = run.attempts.at(-1);
        const retryFailure =
          last &&
          run.attempts.length > currentAttempts(run.attempts).length &&
          (last.status === 'failed' || last.status === 'timeout' || last.status === 'unstructured')
            ? last.status === 'timeout'
              ? tr('审查超时', 'Review timed out')
              : last.summary
            : undefined;
        if (retryFailure && run.session === chat.snapshot().state?.sessionId)
          latest.current.showFeedback(retryFailure, 'warning');
        if (serial.current === view.id) view.done();
        else if (!retryFailure && run.session === chat.snapshot().state?.sessionId) {
          const message =
            run.status === 'complete'
              ? tr(
                  '审查完成 · ' + run.findings.length + ' 项',
                  'Review complete · ' + run.findings.length + ' findings',
                )
              : tr('审查结束', 'Review ended') + ' · ' + run.status;
          latest.current.showFeedback(
            message + ' · /code-review',
            run.status === 'complete' ? 'success' : 'info',
          );
        }
      }),
  );
  useResetOnChange([sessionId], () => manager.cancelProbe());
  useEffect(
    () => () => {
      waiting.current = undefined;
      void manager.close();
    },
    [manager],
  );
  const warn = (e: unknown) => showFeedback(errorText(e), 'warning');
  function page(
    options: Choice[],
    description: string,
    back?: () => void,
    reviewKey?: Menu['reviewKey'],
    index = 0,
    restoreTop = 0,
    existingId?: number,
    btwPaste?: Menu['btwPaste'],
  ) {
    const id = existingId === serial.current ? existingId : ++serial.current;
    setMenu({
      id,
      restoreTop,
      kind: 'review',
      options: reviewChoices(options),
      description,
      back,
      reviewKey,
      btwPaste,
    });
    setSelection(index);
    setQuery(draft());
    return id;
  }
  function view(text: string, back: () => void) {
    setCodeOffset(0);
    setQuery(draft());
    setSelection(0);
    setMenu({
      id: ++serial.current,
      kind: 'code',
      sourceText: text,
      options: cleanText(text)
        .split('\n')
        .map((label) => ({label})),
      back,
    });
  }
  async function load<T>(request: Promise<T>, then: (result: T) => void, back = home) {
    const id = page([], tr('正在读取…', 'Loading…'), back);
    try {
      const result = await request;
      if (serial.current === id) then(result);
    } catch (e) {
      if (serial.current === id) page([{label: tr('返回', 'Back'), action: back}], errorText(e), back);
    }
  }
  function home() {
    const rows: Choice[] = [
      {
        label: tr('工作区净变化', 'Working tree'),
        detail: 'HEAD → worktree',
        action: () => prepare('worktree'),
      },
      {label: tr('仅已暂存', 'Staged only'), detail: 'HEAD → index', action: () => prepare('staged')},
      {
        label: tr('选择提交', 'Select commit'),
        action: () =>
          void load(commits(cwd), (items) =>
            page(
              items.map(({commit, title, parents}) => ({
                label: commit.slice(0, 8) + ' ' + oneLine(title),
                action: () =>
                  parents.length > 1
                    ? page(
                        parents.map((parent) => ({label: parent, action: () => prepare({commit, parent})})),
                        tr('选择父提交', 'Choose parent'),
                        home,
                      )
                    : prepare({commit}),
              })),
              tr('最近 30 次提交', 'Last 30 commits'),
              home,
            ),
          ),
      },
      {
        label: tr('近期报告 · 只读', 'Recent reports · read only'),
        action: () =>
          void load(recent(cwd), (items) =>
            page(
              items.map((item) => ({label: item.label, action: () => view(item.text, home)})),
              tr('近期报告', 'Recent reports'),
              home,
            ),
          ),
      },
    ];
    const run = manager.run;
    if (run)
      rows.unshift({label: tr('查看审查', 'Resume review') + ' · ' + run.status, action: () => results(run)});
    page(
      rows,
      tr('默认当前 Pi 模型 · 确认后发送所选差异', 'Current Pi model by default · confirm before sending'),
    );
  }
  function prepare(scope: Scope) {
    async function collect() {
      let snapshot = await capture(cwd, scope);
      for (const context of [5, 3]) {
        const included = snapshot.files.filter((f) => !f.optional && !f.excluded);
        if (Buffer.byteLength(reviewPrompt(included)) <= 96 * 1024) break;
        snapshot = await capture(cwd, scope, context);
      }
      const active = chat.snapshot().state?.model;
      return {snapshot, selection: await bindRoutes(active ? [active] : [])};
    }
    void load(collect(), ({snapshot, selection}) =>
      confirm(
        snapshot,
        new Set(snapshot.files.filter((f) => !f.optional && !f.excluded).map((f) => f.path)),
        true,
        0,
        selection,
      ),
    );
  }
  function chooseSources(selected: ReviewModel[], back: () => void, apply: (next: ReviewModel[]) => void) {
    const chosen = new Map(selected.map((m) => [modelKey(m), m]));
    const health = new Map<string, string>();
    void load(
      Promise.all([
        chat.models().then((models) => bindRoutes(uniqueModels([...selected, ...models]))),
        externalSources(),
      ]),
      ([catalog, external]) => {
        let filter = draft(),
          editing = false;
        function draw(index = 0) {
          const choices = catalog.filter((m) =>
            modelLabel(m).toLowerCase().includes(filter.text.toLowerCase()),
          );
          const rows: Choice[] = choices.map((model, i) => {
            const id = modelKey(model);
            return {
              label: (chosen.has(id) ? '☑ ' : '□ ') + recipient(model),
              detail: health.get(id) ?? tr('未测试', 'Untested'),
              action: () => {
                if (chosen.has(id)) chosen.delete(id);
                else if (chosen.size < 8) chosen.set(id, model);
                else return warn(tr('最多 8 个来源', 'Up to 8 reviewers'));
                draw(i);
              },
            };
          });
          rows.push(
            ...external.map((source) => ({
              label: '× ' + source.name,
              detail: source.installed
                ? tr('已安装 · 隔离未验证', 'Installed · isolation unverified')
                : tr('未安装', 'Not installed'),
            })),
          );
          const save = () =>
            chosen.size
              ? apply([...chosen.values()])
              : warn(tr('至少选择一个来源', 'Select at least one reviewer'));
          rows.push({label: tr('确认选择', 'Confirm selection') + ' · ' + chosen.size, action: save});
          page(
            rows,
            editing
              ? searchPrompt(filter)
              : tr(
                  '空格切换 · / 搜索 · T 测试 · Enter 确认',
                  'Space toggle · / search · T test · Enter confirm',
                ) +
                  ' · ' +
                  chosen.size,
            back,
            (input, key, row) => {
              if (editing) {
                if (key.return || key.escape || (key.ctrl && input === 'c')) editing = false;
                else filter = edit(filter, input, key, 60);
                draw();
                return true;
              }
              if (input === '/' || (key.ctrl && input === 'f')) {
                editing = true;
                draw();
                return true;
              }
              if (key.escape && filter.text) {
                filter = draft();
                draw();
                return true;
              }
              if (key.return) {
                save();
                return true;
              }
              const i = rows.findIndex((r) => r.action === row?.action);
              const model = choices[i];
              if (!model || key.ctrl || key.meta) return false;
              if (input === ' ') {
                row?.action?.();
                return true;
              }
              if (input.toLowerCase() !== 't') return false;
              const cancel = () => draw(i);
              page(
                [
                  {label: tr('返回', 'Back'), action: cancel},
                  {
                    label: tr(
                      '测试连接 · 可能计费 · 不附源码',
                      'Test connection · may incur charges · no code',
                    ),
                    action: () => {
                      const stop = () => {
                        manager.cancelProbe();
                        cancel();
                      };
                      const token = page(
                        [{label: tr('取消测试', 'Cancel test'), action: stop}],
                        modelLabel(model),
                        stop,
                      );
                      const finish = (message: string) => {
                        if (serial.current === token) {
                          health.set(modelKey(model), message);
                          draw(i);
                        }
                      };
                      try {
                        void manager.probe(model).then(finish, (e) => finish(errorText(e)));
                      } catch (e) {
                        finish(errorText(e));
                      }
                    },
                  },
                ],
                modelLabel(model),
                cancel,
              );
              return true;
            },
            index,
            0,
            undefined,
            editing
              ? (text) => {
                  filter = insert(filter, oneLine(text).slice(0, 512));
                  draw();
                }
              : undefined,
          );
        }
        draw();
      },
      back,
    );
  }
  function confirm(
    snapshot: Snapshot,
    paths: Set<string>,
    persist: boolean,
    index: number,
    sources: ReviewModel[],
  ) {
    const state = chat.snapshot().state;
    const active = state?.model;
    const session = state?.sessionId;
    const model = active && {id: active.id, provider: active.provider};
    const redraw = (i: number, save = persist) => confirm(snapshot, paths, save, i, sources);
    const files = snapshot.files.filter((f) => paths.has(f.path));
    const prompt = reviewPrompt(files);
    const rows: Choice[] = [
      {
        label:
          tr('发送审查 · 可能计费', 'Send for review · may incur charges') +
          ' · ' +
          files.length +
          '/' +
          snapshot.files.length,
        detail: Buffer.byteLength(prompt) + ' B · U' + snapshot.context,
        action: () => {
          const live = chat.snapshot().state;
          if (
            !model ||
            !session ||
            live?.sessionId !== session ||
            live.model?.provider !== model.provider ||
            live.model.id !== model.id
          )
            return warn(tr('请先选择模型', 'Select a model first'));
          const start = () => {
            if (chat.snapshot().state?.sessionId !== session) return home();
            try {
              manager.start(session, sources, snapshot, [...paths], persist);
              results(manager.run!);
            } catch (e) {
              warn(e);
            }
          };
          if (sources.length === 1 && modelKey(sources[0]!) === modelKey(model)) return start();
          page(
            [
              ...sources.map((m) => ({label: recipient(m)})),
              {
                label: tr(
                  '确认发送给以上来源 · 可能分别计费',
                  'Confirm sending to all above · separate charges may apply',
                ),
                action: start,
              },
            ],
            tr('核对接收方', 'Confirm recipients'),
            () => redraw(0),
          );
        },
      },
      {
        label: tr('预览发送内容', 'Preview request'),
        action: () => view(prompt, () => redraw(1)),
      },
      {
        label: persist ? tr('☑ 本地保存报告', '☑ Save report locally') : tr('□ 仅内存', '□ Memory only'),
        action: () => redraw(2, !persist),
      },
      {
        label: tr('选择审查模型', 'Select reviewers') + ' · ' + sources.length,
        detail: sources.map((m) => m.id).join(', '),
        preview: sources.map(recipient),
        action: () =>
          chooseSources(
            sources,
            () => redraw(3),
            (next) => confirm(snapshot, paths, persist, 0, next),
          ),
      },
      ...snapshot.files.map((file, i) => ({
        label: (file.excluded ? '× ' : paths.has(file.path) ? '☑ ' : '□ ') + oneLine(file.path),
        detail: file.excluded,
        get preview() {
          return patchPreview(file);
        },
        action: file.excluded
          ? undefined
          : () => {
              if (paths.has(file.path)) paths.delete(file.path);
              else paths.add(file.path);
              redraw(i + 4);
            },
      })),
    ];
    page(
      rows,
      (sources.map(recipient).join(', ') || '—') +
        ' · ' +
        (snapshot.base.slice(0, 8) || '∅') +
        ' · ' +
        tr('Enter 切换文件', 'Enter toggles files'),
      home,
      undefined,
      index,
    );
  }
  function sourceLog(run: Run, back: () => void) {
    const active = currentAttempts(run.attempts);
    const rows: Choice[] = [];
    for (const a of run.attempts) {
      const label = modelLabel(a.model);
      const elapsed = a.started && a.ended ? ' · ' + ((a.ended - a.started) / 1000).toFixed(1) + 's' : '';
      const same = active.some((b) => b.model.id === a.model.id && b.model.provider !== a.model.provider);
      const text = [label, a.status + elapsed, a.summary, a.raw].filter(Boolean).join('\n');
      const pos = rows.length;
      rows.push({
        label: label + (same ? tr(' · 同名模型', ' · same model ID') : ''),
        detail: a.status + elapsed + ' · ' + a.findings.length,
        preview: text.split('\n'),
        action: () => view(text, () => show(pos)),
      });
      if (active.includes(a) && a.status !== 'complete' && run.session === chat.snapshot().state?.sessionId) {
        rows.push({
          label: tr('重试此来源', 'Retry this reviewer') + ' · ' + label,
          action: () => {
            const cancel = () => show(pos);
            page(
              [
                {label: tr('返回', 'Back'), action: cancel},
                {
                  label: tr('仅重试此来源 · 可能计费', 'Retry only this reviewer · may incur charges'),
                  action: () => {
                    if (run.session !== chat.snapshot().state?.sessionId) return home();
                    try {
                      manager.retry(run, a.id);
                      results(run);
                    } catch (e) {
                      warn(e);
                    }
                  },
                },
              ],
              label,
              cancel,
            );
          },
        });
      }
    }
    function show(index = 0) {
      page(rows, tr('来源与日志 · Enter 详情', 'Sources & log · Enter details'), back, undefined, index);
    }
    show();
  }
  function results(run: Run) {
    if (run.status === 'running') {
      let id: number | undefined;
      function update() {
        const attempts = currentAttempts(run.attempts);
        const rows: Choice[] = attempts.map((a: Attempt) => {
          const pending = a.status === 'running' || a.status === 'queued';
          return {
            label: modelLabel(a.model),
            detail: a.status + (pending ? tr(' · 取消', ' · cancel') : ' · ' + a.findings.length),
            preview: [a.summary, ...a.findings.map((f) => f.severity + ' ' + f.title)],
            action: () => {
              if (pending && run.session === chat.snapshot().state?.sessionId) manager.cancel(a.id);
              else if (!pending) view(a.raw ?? a.summary, () => results(run));
            },
          };
        });
        if (run.session === chat.snapshot().state?.sessionId)
          rows.push({label: tr('取消全部', 'Cancel all'), action: () => void manager.close()});
        id = page(
          rows,
          tr('审查中，Esc 后台运行', 'Reviewing · Esc to hide') +
            ' · ' +
            attempts.filter((a) => a.ended).length +
            '/' +
            attempts.length,
          undefined,
          undefined,
          id ? latest.current.dialog.selection : 0,
          0,
          id,
        );
      }
      update();
      waiting.current = {id: serial.current, done: () => results(run), update};
      return;
    }
    const attempts = currentAttempts(run.attempts);
    const valid = attempts.filter((a) => a.status === 'complete');
    const count = valid.reduce((n, a) => n + a.findings.length, 0);
    const multi = attempts.length > 1;
    const byPath = new Map(run.snapshot.files.map((file) => [file.path, file]));
    let query = draft(),
      searching = false;
    const local = () => run.session === chat.snapshot().state?.sessionId;
    let listId: number | undefined;
    function draw(index = 0, selected?: Finding, top = 0) {
      const visible = run.findings.filter((f) =>
        [f.title, f.path, f.description, f.evidence]
          .concat(f.sources.map((s) => modelLabel(s.model)))
          .join(' ')
          .toLowerCase()
          .includes(query.text.toLowerCase()),
      );
      if (selected) {
        const position = visible.indexOf(selected);
        if (position < 0) {
          index = 0;
          top = 0;
          listId = undefined;
        } else {
          if (index !== position) listId = undefined;
          index = position;
        }
      }
      function returnToRow(i = latest.current.dialog.selection) {
        const offset = latest.current.dialog.previewOffset;
        return () => draw(i, visible[i], offset);
      }
      const rows: Choice[] = visible.map((f, i) => {
        const file = byPath.get(f.path);
        const preview = (full = false) => [
          f.path + ':' + f.line + ' · ' + f.side,
          f.description,
          f.evidence,
          ...f.sources.map((s) => modelLabel(s.model) + ' · ' + s.finding.severity),
          ...(f.possibleDuplicate
            ? [tr('可能重复，保留独立判断', 'Possible duplicate · kept separate')]
            : []),
          ...(file ? patchPreview(file, full ? undefined : f) : []),
        ];
        return {
          label:
            (f.decision === 'accepted' ? '☑ ' : f.decision === 'ignored' ? '– ' : '○ ') +
            f.severity +
            ' ' +
            (multi ? f.sources.length + '/' + valid.length + ' ' : '') +
            (f.reconsider ? tr('需重新确认 · ', 'Reconfirm · ') : '') +
            (f.possibleDuplicate ? '≈ ' : '') +
            oneLine(f.title),
          detail: (f.verified ? '' : '? ') + f.path + ':' + f.line,
          get preview() {
            return preview();
          },
          action: () => view(preview(true).join('\n'), returnToRow(i)),
        };
      });
      function decide(f: Finding, d: Finding['decision']) {
        if (!local()) return;
        f.decision = f.decision === d ? 'pending' : d;
        f.reconsider = false;
        manager.save(run);
        draw(visible.indexOf(f), f, latest.current.dialog.previewOffset);
      }
      function fix(back = returnToRow()) {
        try {
          const count = run.findings.filter((f) => f.verified && f.decision === 'accepted').length;
          const excluded = run.findings.filter((f) => !f.verified && f.decision === 'accepted').length;
          const hidden = count - visible.filter((f) => f.verified && f.decision === 'accepted').length;
          const summary =
            tr('纳入 ' + count + ' 项', 'Included ' + count) +
            (hidden ? tr('（含隐藏 ' + hidden + ' 项）', ' (' + hidden + ' hidden)') : '') +
            (excluded
              ? tr(' · 定位未核实，排除 ' + excluded + ' 项', ' · Unverified locations excluded: ' + excluded)
              : '');
          if (!count && excluded) {
            page([{label: tr('返回', 'Back'), action: back}], summary, back);
            return;
          }
          const text = fixDraft(run.id, run.findings);
          page(
            [
              {label: tr('预览草稿', 'Preview draft'), action: () => view(text, () => fix(back))},
              {
                label: tr('追加到输入框', 'Append to draft'),
                action: () =>
                  void load(
                    verify(run).then(() =>
                      verifyWorkingCopy(
                        run.snapshot,
                        run.findings
                          .filter((f) => f.verified && f.decision === 'accepted')
                          .map((f) => f.path),
                      ),
                    ),
                    () => {
                      if (!local()) return home();
                      serial.current++;
                      setMenu(undefined);
                      setFocus('draft');
                      const {currentValue, historyIndex, draftHistoryRef, setValue} = sessionEditor;
                      const old = currentValue.current;
                      const next = insert(
                        {...old, cursor: old.text.length, anchor: undefined},
                        (old.text ? '\n\n' : '') + text,
                      );
                      historyIndex.current = -1;
                      draftHistoryRef.current = recordDraftChange(draftHistoryRef.current, old, next);
                      setValue(next);
                    },
                    back,
                  ),
              },
            ],
            summary,
            back,
          );
        } catch (e) {
          warn(e);
        }
      }
      if (run.raw)
        rows.push({
          label: tr('查看原始报告', 'View raw report'),
          action: () => view(run.raw!, returnToRow()),
        });
      if (local() && run.findings.length)
        rows.push({label: tr('生成修复草稿', 'Prepare fix draft'), action: fix});
      rows.push({
        label: tr('来源与日志 · 单独重试', 'Sources & log · retry'),
        action: () => sourceLog(run, returnToRow()),
      });
      rows.push({label: tr('新建审查', 'New review'), action: home});
      const status = multi
        ? run.summary +
          (valid.length
            ? ' · ' + count + ' → ' + run.findings.length
            : ' · ' + tr('无有效结果', 'No valid results'))
        : run.status === 'complete'
          ? run.findings.length + ' ' + tr('个问题', 'findings')
          : run.status;
      listId = page(
        rows,
        searching
          ? searchPrompt(query)
          : status +
              ' · ' +
              (local()
                ? tr('空格采纳 I忽略 F草稿 /搜索', 'Space accept I ignore F draft / search')
                : tr('其他会话 · 只读', 'Other session · read only')) +
              ' · ' +
              (multi ? tr('V 来源', 'V sources') : oneLine(run.summary)),
        undefined,
        (input, key, row) => {
          const i = row ? rows.findIndex((r) => r.action === row.action) : 0;
          const f = visible[i];
          if (searching) {
            if (key.escape || key.return || (key.ctrl && input === 'c')) {
              searching = false;
              draw(i, f, latest.current.dialog.previewOffset);
            } else {
              const next = edit(query, input, key, 60);
              const reset = next.text !== query.text && !f;
              query = next;
              draw(reset ? 0 : i, f, reset ? 0 : latest.current.dialog.previewOffset);
            }
            return true;
          }
          if (key.escape && query.text) {
            query = draft();
            draw(i, f, latest.current.dialog.previewOffset);
            return true;
          }
          if (input === '/' || (key.ctrl && input === 'f')) {
            searching = true;
            draw(i, f, latest.current.dialog.previewOffset);
            return true;
          }
          if (key.ctrl || key.meta) return false;
          if (input.toLowerCase() === 'v') {
            if (run.raw) view(run.raw, returnToRow(i));
            else sourceLog(run, returnToRow(i));
            return true;
          }
          if (!local()) return false;
          if (input.toLowerCase() === 'f') {
            fix();
            return true;
          }
          if (f && (input === ' ' || input.toLowerCase() === 'i')) {
            decide(f, input === ' ' ? 'accepted' : 'ignored');
            return true;
          }
          if (f && input.toLowerCase() === 'o') {
            const file = run.snapshot.files.find((x) => x.path === f.path);
            if (f.verified && f.side === 'new' && file)
              void verify(run)
                .then(() => verifyWorkingCopy(run.snapshot, [f.path]))
                .then(() => openProjectFile(run.snapshot.root, f.path + ':' + f.line))
                .catch(warn);
            else warn(tr('请查看审查快照', 'View the review snapshot instead'));
            return true;
          }
          return false;
        },
        index,
        top,
        listId,
        searching
          ? (text) => {
              query = insert(query, oneLine(text).slice(0, 512));
              draw(0, undefined, 0);
            }
          : undefined,
      );
    }
    draw();
  }
  const attempts = manager.run?.status === 'running' ? currentAttempts(manager.run.attempts) : [];
  return {
    open: () => (manager.run ? results(manager.run) : home()),
    progress: attempts.length > 1 ? ' ' + attempts.filter((a) => a.ended).length + '/' + attempts.length : '',
    running: manager.run?.status === 'running',
    close: () => manager.close(),
  };
}
