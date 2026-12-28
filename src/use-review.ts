import {useEffect, useRef, useState} from 'react';
import type {ActionContext} from './action-context.js';
import type {Menu} from './app-helpers.js';
import type {Choice} from './panels.js';
import {draft, edit, insert, recordDraftChange} from './editor.js';
import {tr} from './locale.js';
import {oneLine, errorText, cleanText} from './text.js';
import {capture, commits, verifyWorkingCopy, type Scope, type Snapshot} from './review-snapshot.js';
import {ReviewManager, verify, type Run} from './review-manager.js';
import {fixDraft, reviewPrompt, type Finding} from './review-protocol.js';
import {recent} from './review-store.js';
import {openProjectFile} from './references.js';

export function useReview({chat, dialog, sessionEditor, setFocus, showFeedback}: ActionContext) {
  const {serial, setSelection, setMenu, setQuery, setCodeOffset} = dialog;
  const cwd = chat.options.cwd;
  const latest = useRef({dialog, showFeedback});
  latest.current = {dialog, showFeedback};
  const [, refresh] = useState(0);
  const waiting = useRef<{id: number; done: () => void} | undefined>(undefined);
  const [manager] = useState(
    () =>
      new ReviewManager(() => {
        refresh((x) => x + 1);
        const view = waiting.current;
        const run = manager.run;
        if (!view || !run || run.status === 'running') return;
        waiting.current = undefined;
        if (serial.current === view.id) view.done();
        else if (run.session === chat.snapshot().state?.sessionId) {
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
  ) {
    const id = existingId === serial.current ? existingId : ++serial.current;
    setMenu({
      id,
      restoreTop,
      kind: 'review',
      options: options.map((o) => ({...o, keepOpen: true})),
      description,
      back,
      reviewKey,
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
      tr('仅当前 Pi 模型 · 确认后发送所选差异', 'Current Pi model only · review selection before sending'),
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
      return snapshot;
    }
    void load(collect(), (snapshot) =>
      confirm(
        snapshot,
        new Set(snapshot.files.filter((f) => !f.optional && !f.excluded).map((f) => f.path)),
        true,
      ),
    );
  }
  function confirm(snapshot: Snapshot, paths: Set<string>, persist: boolean, index = 0) {
    const state = chat.snapshot().state;
    const active = state?.model;
    const session = state?.sessionId;
    const model = active && {id: active.id, provider: active.provider};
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
          try {
            manager.start(session, model, snapshot, [...paths], persist);
            results(manager.run!);
          } catch (e) {
            warn(e);
          }
        },
      },
      {
        label: tr('预览发送内容', 'Preview request'),
        action: () => view(prompt, () => confirm(snapshot, paths, persist, 1)),
      },
      {
        label: persist ? tr('☑ 本地保存报告', '☑ Save report locally') : tr('□ 仅内存', '□ Memory only'),
        action: () => confirm(snapshot, paths, !persist, 2),
      },
      ...snapshot.files.map((file, i) => ({
        label: (file.excluded ? '× ' : paths.has(file.path) ? '☑ ' : '□ ') + oneLine(file.path),
        detail: file.excluded,
        preview: cleanText(file.patch).split('\n'),
        action: file.excluded
          ? undefined
          : () => {
              if (paths.has(file.path)) paths.delete(file.path);
              else paths.add(file.path);
              confirm(snapshot, paths, persist, i + 3);
            },
      })),
    ];
    page(
      rows,
      (model ? model.provider + '/' + model.id : '—') +
        ' · ' +
        (snapshot.base.slice(0, 8) || '∅') +
        ' · ' +
        tr('Enter 切换文件', 'Enter toggles files'),
      home,
      undefined,
      index,
    );
  }
  function results(run: Run) {
    if (run.status === 'running') {
      const id = page(
        [{label: tr('取消审查', 'Cancel review'), action: () => void manager.close()}],
        run.model.id + ' · ' + tr('审查中，Esc 后台运行', 'Reviewing · Esc to hide'),
      );
      waiting.current = {id, done: () => results(run)};
      return;
    }
    let query = draft(),
      searching = false;
    const local = () => run.session === chat.snapshot().state?.sessionId;
    let listId: number | undefined;
    function draw(index = 0, selected?: Finding, top = 0) {
      const visible = run.findings.filter((f) =>
        [f.title, f.path, f.description, f.evidence]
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
        const preview = [
          f.path + ':' + f.line + ' · ' + f.side,
          f.description,
          f.evidence,
          ...cleanText(run.snapshot.files.find((x) => x.path === f.path)?.patch ?? '').split('\n'),
        ];
        return {
          label:
            (f.decision === 'accepted' ? '☑ ' : f.decision === 'ignored' ? '– ' : '○ ') +
            f.severity +
            ' ' +
            oneLine(f.title),
          detail: (f.verified ? '' : '? ') + f.path + ':' + f.line,
          preview,
          action: () => view(preview.join('\n'), returnToRow(i)),
        };
      });
      function decide(f: Finding, d: Finding['decision']) {
        if (!local()) return;
        f.decision = f.decision === d ? 'pending' : d;
        manager.save(run);
        draw(visible.indexOf(f));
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
      if (local() && run.status !== 'complete')
        rows.push({
          label: tr('重试 · 可能计费', 'Retry · may incur charges'),
          action: () => confirm(run.snapshot, new Set(run.paths), run.persist),
        });
      rows.push({label: tr('新建审查', 'New review'), action: home});
      const status =
        run.status === 'complete' ? run.findings.length + ' ' + tr('个问题', 'findings') : run.status;
      listId = page(
        rows,
        searching
          ? '/ ' + query.text + '▏'
          : status +
              ' · ' +
              (local()
                ? tr('空格采纳 I忽略 F草稿 /搜索', 'Space accept I ignore F draft / search')
                : tr('其他会话 · 只读', 'Other session · read only')) +
              ' · ' +
              oneLine(run.summary),
        undefined,
        (input, key, row) => {
          const i = row ? rows.findIndex((r) => r.action === row.action) : 0;
          const f = visible[i];
          if (searching) {
            if (key.escape || key.return || (key.ctrl && input === 'c')) searching = false;
            else query = edit(query, input, key, 60);
            draw(i, f, latest.current.dialog.previewOffset);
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
          if (input.toLowerCase() === 'v' && run.raw) {
            view(run.raw, returnToRow(i));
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
      );
    }
    draw();
  }
  return {
    open: () => (manager.run ? results(manager.run) : home()),
    running: manager.run?.status === 'running',
    close: () => manager.close(),
  };
}
