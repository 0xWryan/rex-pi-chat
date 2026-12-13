import {marked, type Token, type Tokens} from 'marked';

import {cleanText, clip, oneLine, widthOf, wrap, wrapRows} from './text.js';
import {ansi, color} from './theme.js';

export type RenderedRow = {
  text: string;
  tone?: string;
  bold?: boolean;
  italic?: boolean;
  surface?: string;
  marker?: string;
  markerTone?: string;
  code?: {source: string; language: string; id: string; lines: number};
  codeLine?: string;
  continued?: boolean;
  joiner?: string;
  indent?: number;
  skipSelection?: boolean;
  tool?: string;
};

const KEYWORDS = new Set([
  'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'default', 'defer',
  'def', 'del', 'do', 'elif', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'fn',
  'for', 'from', 'func', 'function', 'go', 'if', 'impl', 'import', 'in', 'interface', 'is',
  'lambda', 'let', 'match', 'mut', 'new', 'nil', 'none', 'None', 'not', 'null', 'of', 'or',
  'package', 'pass', 'priv', 'pub', 'raise', 'readonly', 'return', 'self', 'Self', 'static',
  'struct', 'super', 'switch', 'this', 'throw', 'trait', 'true', 'True', 'False', 'try', 'type',
  'typeof', 'undefined', 'use', 'var', 'void', 'where', 'while', 'with', 'yield',
]);

const CODE_TOKEN = /\/\/[^\n]*|#[^\n]*|--[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b\d+(?:\.\d+)?\b|\b[A-Z][A-Za-z0-9_]*\b|\b[a-zA-Z_][A-Za-z0-9_]*\b/g;

export function highlightCodeLine(line: string, lang = ''): string {
  const lower = lang.toLowerCase();
  if (lower === 'diff' || lower === 'patch') {
    if (line.startsWith('+') && !line.startsWith('+++')) return ansi.fgSuccess + line + ansi.fgReset;
    if (line.startsWith('-') && !line.startsWith('---')) return ansi.fgError + line + ansi.fgReset;
    if (line.startsWith('@@')) return ansi.fgBrand + line + ansi.fgReset;
    return line;
  }
  if (lower === 'text' || lower === 'txt' || lower === 'plain') return line;
  const allowHashComment = ['py', 'python', 'sh', 'bash', 'zsh', 'shell', 'yaml', 'yml', 'toml', 'ruby', 'rb', 'dockerfile'].includes(lower);
  const allowDashComment = ['sql', 'lua', 'haskell', 'hs'].includes(lower);
  return line.replace(CODE_TOKEN, token => {
    if (token.startsWith('//')) return ansi.fgComment + token + ansi.fgReset;
    if (token.startsWith('#')) return allowHashComment ? ansi.fgComment + token + ansi.fgReset : token;
    if (token.startsWith('--')) return allowDashComment ? ansi.fgComment + token + ansi.fgReset : token;
    if (token.startsWith('"') || token.startsWith("'") || token.startsWith('`')) {
      return ansi.fgString + token + ansi.fgReset;
    }
    if (/^\d/.test(token)) return ansi.fgNumber + token + ansi.fgReset;
    if (KEYWORDS.has(token)) return ansi.fgKeyword + token + ansi.fgReset;
    if (/^[A-Z][A-Za-z0-9_]*$/.test(token) && token.length > 1) return ansi.fgType + token + ansi.fgReset;
    return token;
  });
}

function inline(tokens?: Token[]): string {
  if (!tokens) return '';
  return tokens.map(token => {
    switch (token.type) {
      case 'br':
        return '\n';
      case 'strong':
        return ansi.boldOn + ansi.fgText + inline((token as Tokens.Strong).tokens) + ansi.fgReset + ansi.boldOff;
      case 'em':
        return ansi.italicOn + ansi.fgSecondary + inline((token as Tokens.Em).tokens) + ansi.fgReset + ansi.italicOff;
      case 'del':
        return ansi.strikeOn + ansi.fgMuted + inline((token as Tokens.Del).tokens) + ansi.fgReset + ansi.strikeOff;
      case 'codespan': {
        const code = cleanText((token as Tokens.Codespan).text).replace(/ /g, '\u00a0');
        return ansi.bgInlineCode + ansi.fgText + code + ansi.fgReset + ansi.bgReset;
      }
      case 'link': {
        const link = token as Tokens.Link;
        const label = inline(link.tokens) || cleanText(link.text);
        const target = cleanText(link.href);
        if (!target || label === target) return ansi.underlineOn + ansi.fgText + label + ansi.fgReset + ansi.underlineOff;
        return ansi.underlineOn + ansi.fgText + label + ansi.fgReset + ansi.underlineOff
          + ansi.fgMuted + ' (' + target + ')' + ansi.fgReset;
      }
      case 'image':
        return ansi.fgMuted + '[图片] ' + cleanText((token as Tokens.Image).text ?? '') + ansi.fgReset;
      default:
        if ('tokens' in token && Array.isArray(token.tokens)) return inline(token.tokens as Token[]);
        return cleanText('text' in token && typeof token.text === 'string' ? token.text : token.raw);
    }
  }).join('');
}

function padCell(text: string, width: number, align?: 'left' | 'center' | 'right' | null): string {
  const len = widthOf(text);
  const gap = Math.max(0, width - len);
  if (align === 'right') return ' '.repeat(gap) + text;
  if (align === 'center') {
    const left = Math.floor(gap / 2);
    return ' '.repeat(left) + text + ' '.repeat(gap - left);
  }
  return text + ' '.repeat(gap);
}

function renderTable(table: Tokens.Table, maxWidth: number): RenderedRow[] {
  const cols = table.header.length;
  if (!cols) return [];
  const headers = table.header.map(cell => inline(cell.tokens) || cleanText(cell.text));
  const body = table.rows.map(row => row.map(cell => inline(cell.tokens) || cleanText(cell.text)));
  if (cols * 6 + 1 > maxWidth) {
    return body.flatMap(row => [
      ...row.flatMap((cell, c) => wrap(headers[c] + '  ' + cell, maxWidth).map(text => ({text}))),
      {text: ''},
    ]);
  }
  const natural = Array.from({length: cols}, (_, c) => {
    let w = widthOf(headers[c] ?? '');
    for (const row of body) w = Math.max(w, widthOf(row[c] ?? ''));
    return Math.max(3, w);
  });
  // Shrink columns proportionally if table exceeds lane width.
  const chrome = (cols - 1) * 3;
  const budget = Math.max(cols * 3, maxWidth - chrome);
  const total = natural.reduce((a, b) => a + b, 0);
  const widths = total <= budget
    ? natural
    : natural.map(w => Math.max(3, Math.floor((w / total) * budget)));
  // Ensure sum does not exceed budget
  let used = widths.reduce((a, b) => a + b, 0);
  for (let i = widths.length - 1; used > budget && i >= 0; i--) {
    const trim = Math.min(used - budget, (widths[i] ?? 3) - 3);
    widths[i] = (widths[i] ?? 3) - trim;
    used -= trim;
  }

  const formatRow = (cells: string[], isHeader = false): RenderedRow[] => {
    const wrapped = cells.map((cell, c) => wrap(cell, widths[c] ?? 3));
    const height = Math.max(1, ...wrapped.map(lines => lines.length));
    const out: RenderedRow[] = [];
    for (let r = 0; r < height; r++) {
      const parts = widths.map((w, c) => {
        const raw = wrapped[c]?.[r] ?? '';
        const padded = padCell(raw, w, table.align[c]);
        return isHeader ? ansi.boldOn + ansi.fgText + padded + ansi.fgReset + ansi.boldOff : padded;
      });
      out.push({
        text: parts.join('   '),
      });
    }
    return out;
  };

  const rows = formatRow(headers, true);
  rows.push({text: widths.map(w => '─'.repeat(w)).join('   '), tone: color.borderActive, skipSelection: true});
  for (const row of body) rows.push(...formatRow(row));
  return rows;
}

function renderList(list: Tokens.List, width: number, depth = 0): RenderedRow[] {
  const output: RenderedRow[] = [];
  const indent = '  '.repeat(depth);
  let previousLong = false;
  list.items.forEach((item, index) => {
    let bullet: string;
    if (item.task) {
      bullet = item.checked ? ansi.fgSuccess + '☑ ' + ansi.fgReset : ansi.fgMuted + '☐ ' + ansi.fgReset;
    } else if (list.ordered) {
      bullet = ansi.fgMuted + String(Number(list.start || 1) + index) + '. ' + ansi.fgReset;
    } else {
      bullet = ansi.fgMuted + (depth === 0 ? '• ' : '◦ ') + ansi.fgReset;
    }
    const prefixWidth = widthOf(indent) + widthOf(bullet);
    const nestedLists: Tokens.List[] = [];
    const inlineParts: Token[] = [];
    for (const child of item.tokens ?? []) {
      if (child.type === 'list') nestedLists.push(child as Tokens.List);
      else if (child.type !== 'checkbox') inlineParts.push(child);
    }
    const rawBody = inline(inlineParts) || cleanText(item.text);
    const body = item.task ? rawBody.replace(/^\[[ xX]\]\s*/, '') : rawBody;
    const wrapped = wrapRows(body, Math.max(8, width - prefixWidth));
    const long = wrapped.length > 1 || nestedLists.length > 0;
    if (index && (list.loose || long || previousLong)) output.push({text: ''});
    previousLong = long;
    wrapped.forEach((line, lineIndex) => {
      const lead = lineIndex === 0 ? indent + bullet : ' '.repeat(prefixWidth);
      output.push({...line, text: lead + line.text, indent: line.continued ? prefixWidth : 0});
    });
    for (const nested of nestedLists) {
      output.push(...renderList(nested, width, depth + 1));
    }
  });
  return output;
}

export function renderMarkdown(source: string, width: number, messageId = '', expanded?: ReadonlySet<string>): RenderedRow[] {
  const output: RenderedRow[] = [];
  let block = 0;
  const add = (value: string, tone?: string, bold?: boolean, italic?: boolean) => {
    for (const row of wrapRows(value, width)) output.push({...row, tone, bold, italic});
  };
  const blank = () => {
    if (output.length > 0 && (output.at(-1)?.text !== '' || output.at(-1)?.surface)) output.push({text: ''});
  };

  for (const token of marked.lexer(cleanText(source))) {
    if (token.type !== 'space') blank();
    switch (token.type) {
      case 'code': {
        const code = token as Tokens.Code;
        const lang = clip(oneLine(code.lang ?? '').split(' ')[0] || 'text', Math.max(2, width - 12));
        const id = 'code:' + messageId + ':' + block++;
        const lines = code.text.split('\n');
        const innerWidth = Math.max(2, width - 4);
        output.push({text: lang, skipSelection: true,
          code: {source: code.text, language: lang, id, lines: lines.length}, surface: color.surface});
        const long = lines.length > 14;
        const open = expanded?.has(id) || expanded?.has('search:code');
        for (const rawLine of long && !open ? lines.slice(0, 6) : lines) {
          const highlighted = highlightCodeLine(rawLine, lang);
          for (const [index, wrapped] of wrap(highlighted, innerWidth, true).entries()) {
            output.push({
              text: '  ' + wrapped,
              surface: color.surface, codeLine: cleanText(wrapped), continued: index > 0,
            });
          }
        }
        if (long && !expanded?.has('search:code')) output.push({
          text: open ? '收起代码' : '展开其余 ' + (lines.length - 6) + ' 行',
          tool: id, marker: open ? '▾' : '▸', markerTone: color.muted, tone: color.secondary, surface: color.surface, skipSelection: true,
        });
        output.push({text: '', surface: color.surface, skipSelection: true});
        break;
      }
      case 'heading': {
        const heading = token as Tokens.Heading;
        const text = inline(heading.tokens);
        add(text, color.text, true);
        break;
      }
      case 'paragraph':
        add(inline((token as Tokens.Paragraph).tokens));
        break;
      case 'list':
        output.push(...renderList(token as Tokens.List, width));
        break;
      case 'table':
        output.push(...renderTable(token as Tokens.Table, width));
        break;
      case 'hr':
        output.push({text: '─'.repeat(Math.min(width, 40)), tone: color.line});
        break;
      case 'space':
        blank();
        break;
      case 'blockquote': {
        const quote = inline(marked.Lexer.lexInline((token as Tokens.Blockquote).text.trim()));
        for (const row of wrapRows(quote, Math.max(8, width - 3))) {
          output.push({...row, tone: color.secondary, italic: true, marker: '│', markerTone: color.muted});
        }
        break;
      }
      default: {
        const fallback = token.raw.trimEnd();
        if (fallback) add(fallback);
        break;
      }
    }
  }
  return output;
}

export function renderDiffLines(text: string, width: number): RenderedRow[] {
  const rows: RenderedRow[] = [];
  for (const rawLine of text.split('\n')) {
    const isAdd = rawLine.startsWith('+') && !rawLine.startsWith('+++');
    const isDel = rawLine.startsWith('-') && !rawLine.startsWith('---');
    const isHunk = rawLine.startsWith('@@');
    const surface = isAdd ? color.diffAddBg : isDel ? color.diffDelBg : color.tool;
    const tone = isAdd ? color.success : isDel ? color.error : isHunk ? color.brand : color.secondary;
    const markerTone = isAdd ? color.success : isDel ? color.error : color.border;
    for (const wrapped of wrap(rawLine, Math.max(8, width - 4), true)) {
      rows.push({text: wrapped, tone, surface, marker: '│', markerTone});
    }
  }
  return rows;
}
