import stringWidth from 'string-width';
import stripAnsi from 'strip-ansi';
import wrapAnsi from 'wrap-ansi';

const segmenter = new Intl.Segmenter(undefined, {granularity: 'grapheme'});

export const widthOf = stringWidth;

// Horizontal code scrolling needs stable cell offsets, including across double-width glyphs.
export function cellWindow(value: string, offset: number, width: number): string {
  let column = 0;
  let text = '';
  for (const {segment} of segmenter.segment(value)) {
    const start = column;
    column += widthOf(segment);
    if (column <= offset) continue;
    if (column > offset + width) break;
    text += start < offset ? ' ' : segment;
  }
  return text;
}

export function cleanText(value: string): string {
  return stripAnsi(value.replace(/\r\n/g, '\n').replace(/\t/g, '    '))
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, '');
}

export function oneLine(value: string): string {
  return cleanText(value).replace(/\s+/gu, ' ').trim();
}

export function promptTitle(value: string): string {
  const line = oneLine(value.split('\n').find(line => line.trim()) ?? '');
  if (!line) return '新会话';
  const subject = line.replace(/^(?:你好[，,！! ]+|请问|(?:请|麻烦)你?|帮我|帮忙|能否|可以帮我)+\s*/, '')
    .replace(/^.{1,18}[，,]\s*(?=(?:怎么|如何|能否).{4})/, '')
    .replace(/^(?:应该)?(?:怎么|如何)(?=.{4})/, '').replace(/[。？！?!]+$/, '');
  return widthOf(subject) >= 6 ? subject : line;
}

const ansiPattern = /\x1b\[[0-9;]*m/g;

export function clip(value: string, width: number): string {
  if (width < 1) return '';
  if (widthOf(value) <= width) return value;
  const target = Math.max(0, width - 1);
  let result = '';
  let used = 0;
  let hasAnsi = false;
  let index = 0;
  while (index < value.length) {
    if (value[index] === '\x1b') {
      ansiPattern.lastIndex = index;
      const match = ansiPattern.exec(value);
      if (match && match.index === index) {
        result += match[0];
        index += match[0].length;
        hasAnsi = true;
        continue;
      }
    }
    const nextEsc = value.indexOf('\x1b', index);
    const chunk = nextEsc < 0 ? value.slice(index) : value.slice(index, nextEsc);
    let stopped = false;
    for (const {segment} of segmenter.segment(chunk)) {
      const size = widthOf(segment);
      if (used + size > target) {
        stopped = true;
        break;
      }
      result += segment;
      used += size;
    }
    if (stopped) break;
    index = nextEsc < 0 ? value.length : nextEsc;
  }
  return result + (hasAnsi ? '\x1b[0m' : '') + '…';
}

export function wrap(value: string, width: number, preformatted = false): string[] {
  const limit = Math.max(width, 2);
  if (preformatted) return wrapAnsi(value, limit, {hard: true, trim: false, wordWrap: false}).split('\n');
  return wrapRows(value, limit).map(row => row.text);
}

// Keep the original whitespace at a soft break for selection and search.
export type WrappedRow = {text: string; continued: boolean; joiner?: string};

export function wrapRows(value: string, width: number): WrappedRow[] {
  return value.split('\n').flatMap(line => wrapParagraph(line, Math.max(width, 2)));
}

// Measure grapheme cells once. Prefer keeping identifiers intact and split long paths at a slash.
// Reapply only the active SGR attributes on a soft break, since each row is rendered separately.
function wrapParagraph(input: string, width: number): WrappedRow[] {
  if (widthOf(input) <= width) return [{text: input.trim(), continued: false}];
  const cells: {text: string; size: number; prefix: string; style: string}[] = [];
  const styles = new Map<number, string>();
  let prefix = '';
  for (const piece of input.split(/(\x1b\[[0-9;]*m)/)) {
    if (!piece) continue;
    if (piece.startsWith('\x1b[')) {
      const code = parseInt(piece.slice(2), 10) || 0;
      const reset = new Map([[22,1],[23,3],[24,4],[29,9],[39,38],[49,48]]);
      if (code === 0) styles.clear();
      else if (reset.has(code)) styles.delete(reset.get(code)!);
      else styles.set(code, piece);
      prefix += piece;
      continue;
    }
    const style = [...styles.values()].join('');
    for (const {segment} of segmenter.segment(piece)) {
      cells.push({text: segment, size: widthOf(segment), prefix, style});
      prefix = '';
    }
  }
  const output: WrappedRow[] = [];
  const isWord = (c: string) => /[\w./:@-]/.test(c);
  let start = 0, previousEnd = 0;
  while (start < cells.length) {
    if (cells[start]!.text === ' ') { start++; continue; }
    let end = start, used = 0, normal = start, slash = start;
    while (end < cells.length && used + cells[end]!.size <= width) {
      const c = cells[end]!.text;
      used += cells[end]!.size;
      end++;
      const next = cells[end]?.text ?? '';
      if (/^[，。、！？；：）】》」”]/u.test(next) || /^[（【《「“]/u.test(c)) continue;
      if (!isWord(c) || !isWord(next)) normal = end;
      if (c === '/') slash = end;
    }
    if (end < cells.length) {
      if (normal > start) end = normal;
      else if (slash > start) end = slash;
    }
    end = Math.max(start + 1, end);
    while (end > start + 1 && cells[end - 1]!.text === ' ') end--;
    let line = cells[start]!.style + cells[start]!.text;
    for (let i = start + 1; i < end; i++) line += cells[i]!.prefix + cells[i]!.text;
    output.push({
      text: line + (line.includes('\x1b') ? '\x1b[0m' : ''),
      continued: output.length > 0,
      joiner: previousEnd ? ' '.repeat(start - previousEnd) : '',
    });
    previousEnd = start = end;
  }
  return output.length ? output : [{text: '', continued: false}];
}

export function contentText(content: unknown): string {
  if (typeof content === 'string') return cleanText(content);
  if (!Array.isArray(content)) return '';
  return content.flatMap((block: unknown) => {
    if (!block || typeof block !== 'object') return [];
    if ('type' in block && block.type === 'image') return ['[图片]'];
    return 'type' in block && block.type === 'text' && 'text' in block && typeof block.text === 'string'
      ? [cleanText(block.text)]
      : [];
  }).join('\n\n');
}

export const attachmentMarker = '[Pi Chat · 文件附件]\n';

export function userText(content: unknown): string {
  const hasImage = Array.isArray(content) && content.some(block => block?.type === 'image');
  const raw = contentText(content);
  const text = hasImage
    ? raw.replace(/(?:^|\n+)\[Image: original \d+x\d+, displayed at \d+x\d+\. Multiply coordinates by [\d.]+ to map to original image\.\]/g, '').trim()
    : raw;
  const start = text.lastIndexOf(attachmentMarker);
  if (start < 0) return text;
  const payload = text.slice(start + attachmentMarker.length);
  const [line, ...rest] = payload.split('\n');
  try {
    const files: unknown = JSON.parse(line!);
    if (!Array.isArray(files) || !files.length ||
      !files.every(file => typeof file?.name === 'string' && typeof file?.content === 'string')) return text;
    return [text.slice(0, start).trimEnd(), ...files.map(file => '[附件 · ' + oneLine(file.name) + ']'), ...rest]
      .filter(Boolean).join('\n');
  } catch {
    return text;
  }
}

export function errorText(error: unknown): string {
  return redactError(cleanText(error instanceof Error ? error.message : String(error))).trim();
}

export function redactError(raw: string): string {
  return raw
    .replace(/\bBearer\s+[^\s"',}]+/gi, 'Bearer ***')
    .replace(/((?:api[_-]?key|access_token|token|password|authorization|key)["']?\s*[:=]\s*["']?)[^\s"',}&]+/gi, '$1***')
    .replace(/\b(?:sk-|AIza)[\w-]{8,}/g, '***');
}

export type ParsedError = {
  title: string;
  message: string;
  hint?: string;
};

function unwrapErrorPayload(raw: string, depth = 0): {code?: string | number; status?: string; reason?: string; message: string} {
  const trimmed = raw.trim();
  if (depth < 4 && (trimmed.startsWith('{') || trimmed.startsWith('['))) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') {
        const obj = parsed as Record<string, unknown>;
        const root = (obj.error && typeof obj.error === 'object' ? obj.error : obj) as Record<string, unknown>;
        const code = typeof root.code === 'number' || typeof root.code === 'string' ? root.code : undefined;
        const status = typeof root.status === 'string' ? root.status : undefined;
        let reason: string | undefined;
        if (Array.isArray(root.details)) {
          for (const item of root.details) {
            if (item && typeof item === 'object' && 'reason' in item && typeof item.reason === 'string') {
              reason = item.reason;
              break;
            }
          }
        }
        const msg = typeof root.message === 'string' ? root.message : '';
        if (msg) {
          const inner = unwrapErrorPayload(msg, depth + 1);
          return {
            code: inner.code ?? code,
            status: inner.status ?? status,
            reason: inner.reason ?? reason,
            message: inner.message,
          };
        }
      }
    } catch {
      // Not valid JSON; keep raw text.
    }
  }
  return {message: trimmed};
}

export function parseError(raw: string): ParsedError {
  const cleaned = cleanText(raw).trim();
  const unwrapped = unwrapErrorPayload(cleaned);
  const message = redactError(unwrapped.message || cleaned || '发生未知错误');
  const tags = [
    unwrapped.code !== undefined ? String(unwrapped.code) : '',
    unwrapped.reason || unwrapped.status || '',
  ].filter(Boolean);
  const lower = (message + ' ' + tags.join(' ')).toLowerCase();
  let hint: string | undefined;
  if (lower.includes('api_key') || lower.includes('api key') || lower.includes('unauthorized') || lower.includes('401') || lower.includes('invalid_api_key')) {
    hint = '请检查当前 Provider 的 API Key / 登录状态，或输入 /model 切换可用模型。';
  } else if (lower.includes('429') || lower.includes('rate limit') || lower.includes('quota') || lower.includes('resource_exhausted')) {
    hint = '请求触发限流或配额不足，可稍后重试或用 /model 切换模型。';
  } else if (lower.includes('context') && (lower.includes('length') || lower.includes('limit') || lower.includes('too long'))) {
    hint = '上下文已超出限制，可输入 /compact 压缩历史上下文。';
  } else if (lower.includes('econnrefused') || lower.includes('fetch failed') || lower.includes('network') || lower.includes('timeout')) {
    hint = '网络连接或代理超时，请检查网络设置后重试。';
  }
  return {
    title: tags.length ? `请求失败 · ${tags.join(' ')}` : '执行出错',
    message,
    hint,
  };
}

export function relativeTime(timestampMs: number, now = Date.now()): string {
  if (!timestampMs || timestampMs <= 0) return '';
  const diff = Math.max(0, Math.floor((now - timestampMs) / 1000));
  if (diff < 60) return '刚刚';
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
  const days = Math.floor(diff / 86400);
  if (days === 1) return '昨天';
  if (days < 30) return `${days} 天前`;
  return `${Math.floor(days / 30)} 月前`;
}

export function shortRelativeTime(timestampMs: number, now = Date.now()): string {
  if (!timestampMs || timestampMs <= 0) return '';
  const diff = Math.max(0, Math.floor((now - timestampMs) / 1000));
  if (diff < 60) return '刚刚';
  if (diff < 3600) return `${Math.floor(diff / 60)}分`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}小时`;
  const days = Math.floor(diff / 86400);
  return `${days}天`;
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec < 10 ? sec.toFixed(1) : Math.round(sec)}s`;
  const min = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return `${min}m${rem}s`;
}

export function shortTokens(value: number): string {
  if (value >= 1_000_000) return (value / 1_000_000).toFixed(1) + 'M';
  if (value >= 1_000) return (value / 1_000).toFixed(1) + 'k';
  return String(value);
}

export function thinkingName(value: string | undefined): string {
  return ({
    off: 'Off', minimal: 'Minimal', low: 'Low', medium: 'Medium',
    high: 'High', xhigh: 'XHigh', max: 'Max',
  } as Record<string, string>)[value ?? ''] ?? value ?? '—';
}

export function modelName(model: {id: string; name?: string} | undefined): string {
  return model && model.id !== 'unknown' ? oneLine(model.name || model.id) : '选择模型';
}
