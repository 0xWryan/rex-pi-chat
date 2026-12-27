import {tr} from './locale.js';
import {dirname} from 'node:path';
import {MAX_ATTACHMENT_SESSIONS, mergeAttachments, setBoundedMap} from './app-helpers.js';
import {pickNativeAttachments, maxBytes, tools as attachmentTools, type Picture} from './attachments.js';
import {draft} from './editor.js';
import {type Choice} from './panels.js';
import {projectEntries} from './references.js';
import {errorText} from './text.js';
import {type RefObject} from 'react';
import {type ActionContext} from './action-context.js';

type AttachmentActions = {
  showImages: boolean;
  project: string;
  picking: RefObject<boolean>;
  clearFeedback: () => void;
  viewPicture: (picture: Picture) => void;
};

export function createAttachmentActions(context: ActionContext, actions: AttachmentActions) {
  const {chat, sessionEditor, dialog, viewport, completions, showFeedback, setFocus} = context;
  const {showImages, project, picking, clearFeedback, viewPicture} = actions;
  const {liveFileKey, attachmentsRef, setAttachments, setStartupSend, files, fileKey} = sessionEditor;
  const {pictures} = viewport;
  const {menuError, showOptions, setMenu, serial, setQuery, setSelection} = dialog;
  const {addReference} = completions;
  async function pickAttachment(source: 'disk' | 'clipboard') {
    const currentSession = liveFileKey();
    if (picking.current) return showFeedback(tr('正在添加附件…', 'Attaching…'), 'input');
    setStartupSend(undefined);
    picking.current = true;
    try {
      const added = await pickNativeAttachments(source);
      if (!added.length) return;
      if (liveFileKey() !== currentSession) {
        showFeedback(tr('会话已切换，请重新添加附件', 'Session changed. Attach again'), 'input');
        return;
      }
      const current = attachmentsRef.current.get(currentSession) ?? [];
      if ([...current, ...added].reduce((n, f) => n + f.size, 0) > maxBytes) {
        throw new Error(tr('附件合计不能超过 16 MiB', 'Attachments exceed 16 MiB'));
      }
      setAttachments((old) => {
        const latest = old.get(currentSession) ?? [];
        const {files: merged} = mergeAttachments(latest, added, 'append', maxBytes);
        return setBoundedMap(old, currentSession, merged, MAX_ATTACHMENT_SESSIONS);
      });
      setFocus('draft');
      clearFeedback();
    } catch (error) {
      showFeedback(errorText(error), 'input');
    } finally {
      picking.current = false;
    }
  }

  function manageAttachments() {
    clearFeedback();
    if (!attachmentTools.disk && !attachmentTools.clipboard && !files.length) return pickReference();
    const targetSession = fileKey;
    const size = (n: number) =>
      n < 1024 ? n + ' B' : n < 1048576 ? Math.ceil(n / 1024) + ' KiB' : (n / 1048576).toFixed(1) + ' MiB';
    showOptions(
      'attachments',
      [
        attachmentTools.disk
          ? {label: tr('从磁盘选择文件', 'Choose file'), action: () => void pickAttachment('disk')}
          : {label: tr('引用项目路径', 'Reference path'), action: () => pickReference()},
        ...(attachmentTools.clipboard
          ? [
              {
                label: tr('粘贴图片', 'Paste image'),
                detail: 'Ctrl+V',
                action: () => void pickAttachment('clipboard'),
              },
            ]
          : []),
        ...pictures
          .filter(() => showImages || attachmentTools.preview)
          .map((file) => ({
            label: file.name,
            detail: tr('预览', 'Preview'),
            action: () => viewPicture(file),
          })),
        ...files.map((file) => ({
          label: file.name,
          detail: size(file.size) + ' · ' + tr('移除', 'Remove'),
          action: () => {
            setAttachments((old) => {
              const remaining = (old.get(targetSession) ?? []).filter((f) => f !== file);
              const next = new Map(old);
              if (remaining.length) next.set(targetSession, remaining);
              else next.delete(targetSession);
              return next;
            });
          },
        })),
        ...(files.length > 1
          ? [
              {
                label: tr('移除所有附件', 'Remove all attachments'),
                action: () => {
                  showOptions('attachments', [
                    {label: tr('取消', 'Cancel'), action: () => {}},
                    {
                      label: tr('确认移除', 'Remove all'),
                      action: () =>
                        setAttachments((old) => {
                          const remaining = (old.get(targetSession) ?? []).filter((f) => !files.includes(f));
                          const next = new Map(old);
                          if (remaining.length) next.set(targetSession, remaining);
                          else next.delete(targetSession);
                          return next;
                        }),
                    },
                  ]);
                },
              },
            ]
          : []),
      ],
      tr(`${files.length} 个附件`, `${files.length} attachments`) +
        ' · ' +
        size(files.reduce((n, f) => n + f.size, 0)) +
        ' / 16 MiB',
    );
  }

  function pickReference(relative = '') {
    const id = ++serial.current;
    setMenu({id, kind: 'files', folder: relative});
    setSelection(0);
    setQuery(draft());
    void projectEntries(chat.options.cwd, relative)
      .then((entries) => {
        if (serial.current !== id) return;
        const options: Choice[] = entries.map((entry) => ({
          label: entry.name + (entry.directory ? '/' : ''),
          action: () => (entry.directory ? pickReference(entry.path) : addReference(entry.path)),
        }));
        if (relative)
          options.unshift(
            {
              label: tr('‹ 上一级', '‹ Up'),
              action: () => pickReference(dirname(relative) === '.' ? '' : dirname(relative)),
            },
            {label: tr('引用此目录', 'Reference directory'), action: () => addReference(relative + '/')},
          );
        setMenu({id, kind: 'files', folder: relative, options, description: relative || project});
      })
      .catch((error) => menuError(error, id, 'files'));
  }

  return {pickAttachment, manageAttachments, pickReference};
}
