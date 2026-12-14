import {execFile} from 'node:child_process';
import {constants, rmSync} from 'node:fs';
import {mkdtemp, open, writeFile, type FileHandle} from 'node:fs/promises';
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
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  if (bytes.length >= 6 && /^GIF8[79]a/.test(bytes.toString('latin1', 0, 6))) return 'image/gif';
  if (bytes.length >= 12 && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
}

function base64DecodedSize(base64: string): number {
  const len = base64.length;
  if (!len) return 0;
  const pad = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((len * 3) / 4) - pad);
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
    const text = new TextDecoder('utf-8', {fatal: true}).decode(bytes);
    if (!text) throw new Error(name + ' 是空文件');
    return {name, size, text};
  } catch (error) {
    if (error instanceof Error && error.message === name + ' 是空文件') throw error;
    throw new Error(name + ' 不是支持的图片或 UTF-8 文本');
  }
}

async function readBounded(file: FileHandle, maxLength: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  let position = 0;
  const chunkSize = Math.min(64 * 1024, maxLength + 1);
  while (total <= maxLength) {
    const remaining = maxLength + 1 - total;
    const buf = Buffer.allocUnsafe(Math.min(chunkSize, remaining));
    const {bytesRead} = await file.read(buf, 0, buf.length, position);
    if (bytesRead === 0) break;
    chunks.push(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
    total += bytesRead;
    position += bytesRead;
  }
  return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
}

export async function readAttachments(paths: string[]): Promise<Attachment[]> {
  const result: Attachment[] = [];
  let total = 0;
  const flags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);
  for (const path of paths) {
    let file: FileHandle;
    try {
      file = await open(path, flags);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'EISDIR') throw new Error('请选取常规文件');
      throw error;
    }
    try {
      const info = await file.stat();
      if (!info.isFile()) throw new Error('请选取常规文件');
      const name = oneLine(basename(path));
      if (info.size === 0) throw new Error(name + ' 是空文件');
      if (total + info.size > maxBytes) throw new Error('附件合计不能超过 16 MiB');

      const header = Buffer.alloc(Math.min(12, info.size));
      const {bytesRead} = await file.read(header, 0, header.length, 0);
      if (!bytesRead) throw new Error(name + ' 是空文件');
      const prefix = header.subarray(0, bytesRead);
      const mimeType = imageType(prefix);
      if (!mimeType) {
        if (prefix.includes(0) || prefix.toString('ascii', 0, 5) === '%PDF-') {
          throw new Error('仅支持 PNG、JPEG、GIF、WebP 和 UTF-8 文本');
        }
        if (info.size > maxText) throw new Error('文本附件不能超过 128 KiB');
      }

      const limit = mimeType ? Math.min(maxBytes - total, maxBytes) : maxText;
      const bytes = await readBounded(file, limit);
      if (bytes.length > limit) {
        throw new Error(mimeType ? '附件合计不能超过 16 MiB' : '文本附件不能超过 128 KiB');
      }
      total += bytes.length;
      if (total > maxBytes) throw new Error('附件合计不能超过 16 MiB');
      result.push(attachment(path, bytes));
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
  const cleanup = () => {
    process.off('exit', cleanup);
    try { rmSync(dir, {recursive: true, force: true}); } catch { /* Temporary directory may have been cleared. */ }
  };
  let opened = false;
  try {
    await writeFile(path, Buffer.from(file.image.data, 'base64'), {mode: 0o600});
    await execute('/usr/bin/open', ['-a', 'Preview', path]);
    opened = true;
  } finally {
    if (!opened) {
      cleanup();
    } else {
      process.once('exit', cleanup);
      setTimeout(cleanup, 30000).unref();
    }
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
function encodeData(data) {
  if (!data || data.isNil() || !data.length) return '';
  if (data.length > ${maxBytes}) return 'TOO_LARGE';
  return ObjC.unwrap(data.base64EncodedStringWithOptions(0));
}
function run() {
  const board = $.NSPasteboard.generalPasteboard;
  const png = board.dataForType('public.png');
  if (png && !png.isNil() && png.length) return encodeData(png);
  const jpeg = board.dataForType('public.jpeg');
  if (jpeg && !jpeg.isNil() && jpeg.length) return encodeData(jpeg);
  const tiff = board.dataForType('public.tiff');
  if (!tiff || tiff.isNil() || !tiff.length) return '';
  const rep = $.NSBitmapImageRep.imageRepWithData(tiff);
  if (!rep || rep.isNil()) return '';
  const data = rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $({}));
  if (!data || data.isNil()) return '';
  return encodeData(data);
}`;

export async function macAttachments(source: 'disk' | 'clipboard'): Promise<Attachment[]> {
  if (process.platform !== 'darwin') throw new Error('系统选取文件和粘贴图片目前支持 macOS');
  const script = source === 'disk' ? chooseFiles : pasteImage;
  let stdout: string;
  try {
    ({stdout} = await execute('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script], {maxBuffer: 24 * 1024 * 1024}));
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      throw new Error('附件不能超过 16 MiB');
    }
    throw error;
  }
  if (source === 'disk') return readAttachments(JSON.parse(stdout));
  const payload = stdout.trim();
  if (!payload) throw new Error('剪贴板里没有图片 · 复制截图后按 Ctrl+V，或按 Ctrl+G 选择文件');
  if (payload === 'TOO_LARGE') throw new Error('附件不能超过 16 MiB');
  const bytes = Buffer.from(payload, 'base64');
  const mime = imageType(bytes);
  const ext = mime ? mime.slice(6).replace('jpeg', 'jpg') : 'png';
  return [attachment('剪贴板.' + ext, bytes)];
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
        const raw = block.data.replace(/\s+/g, '');
        const size = base64DecodedSize(raw);
        if (!size) throw new Error('图片是空文件');
        if (size > maxBytes) throw new Error('附件不能超过 16 MiB');
        const prefix = Buffer.from(raw.slice(0, 16), 'base64');
        const mimeType = imageType(prefix);
        if (!mimeType) throw new Error('图片格式不受支持');
        files.push({
          name: '图片 ' + (files.length + 1) + '.' + mimeType.slice(6),
          size,
          image: {type: 'image', mimeType, data: raw},
        });
      }
    }
  }
  let text = parts.filter(p => !files.length || !/^\[Image: original \d+x\d+, displayed at \d+x\d+\. Multiply coordinates by [\d.]+ to map to original image\.\]$/.test(p.trim())).join('\n\n');
  const start = text.lastIndexOf(attachmentMarker);
  if (start >= 0) {
    const payload = text.slice(start + attachmentMarker.length);
    const newline = payload.indexOf('\n');
    const line = newline < 0 ? payload : payload.slice(0, newline);
    const trailing = newline < 0 ? '' : payload.slice(newline + 1).trim();
    let docs: unknown;
    try { docs = JSON.parse(line); } catch { return {text, files}; }
    if (Array.isArray(docs) && docs.length && docs.every(d => typeof d?.name === 'string' && typeof d?.content === 'string')) {
      for (const doc of docs as Array<{name: string; content: string}>) {
        const size = Buffer.byteLength(doc.content, 'utf8');
        if (size > maxText) throw new Error('文本附件不能超过 128 KiB');
        files.push({name: oneLine(basename(doc.name)), size, text: doc.content});
      }
      text = [text.slice(0, start).trimEnd(), trailing].filter(Boolean).join('\n\n');
    }
  }
  if (files.reduce((n, f) => n + f.size, 0) > maxBytes) throw new Error('附件合计超过 16 MiB');
  return {text, files};
}
