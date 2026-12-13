import {execFile} from 'node:child_process';
import {rmSync} from 'node:fs';
import {mkdtemp, open, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename, join} from 'node:path';
import {promisify, TextDecoder} from 'node:util';
import type {RpcCommand} from '@earendil-works/pi-coding-agent';

import {attachmentMarker, oneLine} from './text.js';

type Image = NonNullable<Extract<RpcCommand, {type: 'prompt'}>['images']>[number];
export type Attachment = {name: string; size: number} & ({image: Image} | {text: string});
const execute = promisify(execFile);
export const maxBytes = 16 * 1024 * 1024;
const maxText = 128 * 1024;

function imageType(bytes: Buffer): string | undefined {
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  if (/^GIF8[79]a/.test(bytes.toString('latin1', 0, 6))) return 'image/gif';
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
}

export function attachment(name: string, bytes: Buffer): Attachment {
  name = oneLine(basename(name));
  const size = bytes.length;
  if (!size) throw new Error(name + ' 是空文件');
  if (size > maxBytes) throw new Error('附件不能超过 16 MiB');
  const mimeType = imageType(bytes);
  if (mimeType) return {name, size, image: {type: 'image', mimeType, data: bytes.toString('base64')}};
  if (bytes.includes(0) || bytes.toString('ascii', 0, 5) === '%PDF-') throw new Error('仅支持 PNG、JPEG、GIF、WebP 和 UTF-8 文本');
  if (size > maxText) throw new Error('文本附件不能超过 128 KiB');
  try {
    return {name, size, text: new TextDecoder('utf-8', {fatal: true}).decode(bytes)};
  } catch {
    throw new Error(name + ' 不是支持的图片或 UTF-8 文本');
  }
}

export async function readAttachments(paths: string[]): Promise<Attachment[]> {
  const result: Attachment[] = [];
  let total = 0;
  for (const path of paths) {
    const file = await open(path, 'r');
    try {
      const info = await file.stat();
      if (!info.isFile()) throw new Error('请选取常规文件');
      total += info.size;
      if (total > maxBytes) throw new Error('附件合计不能超过 16 MiB');
      result.push(attachment(path, await file.readFile()));
    } finally {
      await file.close();
    }
  }
  return result;
}

export function attachmentPayload(text: string, files: Attachment[]) {
  const images = files.flatMap(f => 'image' in f ? [f.image] : []);
  const documents = files.flatMap(f => 'text' in f ? [{name: f.name, content: f.text}] : []);
  const message = documents.length ? [text, attachmentMarker + JSON.stringify(documents)].filter(Boolean).join('\n\n') : text;
  return images.length ? {message, images} : {message};
}

export async function previewImage(file: Attachment): Promise<void> {
  if (!('image' in file) || process.platform !== 'darwin') throw new Error('当前仅支持在 macOS 预览图片');
  const dir = await mkdtemp(join(tmpdir(), 'pi-chat-preview-'));
  const path = join(dir, 'preview.' + file.image.mimeType.slice(6));
  try {
    await writeFile(path, Buffer.from(file.image.data, 'base64'), {mode: 0o600});
    await execute('/usr/bin/open', ['-a', 'Preview', path]);
  } finally {
    const cleanup = () => {
      process.off('exit', cleanup);
      try { rmSync(dir, {recursive: true, force: true}); } catch { /* Temporary directory may have been cleared. */ }
    };
    process.once('exit', cleanup);
    setTimeout(cleanup, 30000).unref();
  }
}

const chooseFiles = `
ObjC.import('AppKit');
const app = $.NSApplication.sharedApplication;
app.setActivationPolicy($.NSApplicationActivationPolicyAccessory);
const panel = $.NSOpenPanel.openPanel;
panel.canChooseDirectories = false;
panel.allowsMultipleSelection = true;
panel.message = '添加图片或 UTF-8 文本，发送消息时会将文件内容交给模型';
panel.prompt = '添加附件';
app.activateIgnoringOtherApps(true);
JSON.stringify(panel.runModal === $.NSModalResponseOK ? ObjC.deepUnwrap(panel.URLs.valueForKey('path')) : []);`;

const pasteImage = `
ObjC.import('AppKit');
function run() {
  const board = $.NSPasteboard.generalPasteboard;
  const png = board.dataForType('public.png');
  if (png && png.length) return ObjC.unwrap(png.base64EncodedStringWithOptions(0));
  const tiff = board.dataForType('public.tiff');
  if (!tiff || !tiff.length) return '';
  const rep = $.NSBitmapImageRep.imageRepWithData(tiff);
  const data = rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $({}));
  return ObjC.unwrap(data.base64EncodedStringWithOptions(0));
}`;

export async function macAttachments(source: 'disk' | 'clipboard'): Promise<Attachment[]> {
  if (process.platform !== 'darwin') throw new Error('系统选取文件和粘贴图片目前支持 macOS');
  const script = source === 'disk' ? chooseFiles : pasteImage;
  const {stdout} = await execute('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script], {maxBuffer: 24 * 1024 * 1024});
  if (source === 'disk') return readAttachments(JSON.parse(stdout));
  if (!stdout.trim()) throw new Error('剪贴板里没有图片 · 复制截图后按 Ctrl+V，或点击回形针选文件');
  return [attachment('剪贴板.png', Buffer.from(stdout.trim(), 'base64'))];
}

// Pi stores prompt images as separate blocks and ordinary files in the prompt body.
export function recoverPrompt(content: unknown): {text: string; files: Attachment[]} {
  const files: Attachment[] = [];
  const parts: string[] = [];
  if (typeof content === 'string') parts.push(content);
  else if (Array.isArray(content)) {
    for (const block of content) {
      if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text);
      if (block?.type === 'image' && typeof block.data === 'string') {
        const file = attachment('image', Buffer.from(block.data, 'base64'));
        if (!('image' in file)) throw new Error('图片格式不受支持');
        files.push({...file, name: '图片 ' + (files.length + 1) + '.' + file.image.mimeType.slice(6)});
      }
    }
  }
  let text = parts.filter(p => !files.length || !/^\[Image: original \d+x\d+, displayed at \d+x\d+\. Multiply coordinates by [\d.]+ to map to original image\.\]$/.test(p.trim())).join('\n\n');
  const start = text.lastIndexOf(attachmentMarker);
  if (start >= 0) {
    const raw = text.slice(start + attachmentMarker.length);
    let docs;
    try { docs = JSON.parse(raw); } catch { return {text, files}; }
    if (Array.isArray(docs) && docs.length && docs.every(d => typeof d?.name === 'string' && typeof d?.content === 'string')) {
      for (const doc of docs) files.push(attachment(doc.name, Buffer.from(doc.content)));
      text = text.slice(0, start).trimEnd();
    }
  }
  if (files.reduce((n,f) => n + f.size, 0) > maxBytes) throw new Error('附件合计超过 16 MiB');
  return {text, files};
}
