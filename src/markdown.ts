import {marked, type Token, type Tokens} from 'marked';

import {cleanText, clip, DISPLAY_GAP, oneLine, widthOf, wrap, wrapRows} from './text.js';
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
  codeEnd?: boolean;
  continued?: boolean;
  joiner?: string;
  indent?: number;
  skipSelection?: boolean;
  tool?: string;
  heading?: number;
};

// Prose reads best at roughly 35-42 CJK glyphs per line; code and tables still use the full lane.
export const PROSE_MAX = 84;
const prose = (width: number) => Math.min(width, PROSE_MAX);

type InlineStyle = {
  fg?: string;
  bg?: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
};

type RenderContext = {
  messageId: string;
  expanded?: ReadonlySet<string>;
  block: number;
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

const HASH_COMMENT_LANGS = new Set([
  'py', 'python', 'sh', 'bash', 'zsh', 'shell', 'yaml', 'yml', 'toml', 'ruby', 'rb',
  'dockerfile', 'perl', 'pl', 'r', 'makefile', 'make', 'ini', 'conf', 'env', 'fish',
  'nix', 'elixir', 'ex', 'php',
]);

const DASH_COMMENT_LANGS = new Set(['sql', 'lua', 'haskell', 'hs', 'elm', 'ada', 'vhdl']);

const SLASH_COMMENT_LANGS = new Set([
  '', 'js', 'javascript', 'ts', 'typescript', 'tsx', 'jsx', 'mjs', 'cjs', 'java', 'c',
  'cpp', 'cc', 'cxx', 'h', 'hpp', 'cs', 'csharp', 'go', 'rust', 'rs', 'swift', 'kotlin',
  'kt', 'scala', 'dart', 'php', 'zig', 'css', 'scss', 'less', 'jsonc', 'proto', 'objc',
]);

const REGEX_LITERAL_LANGS = new Set(['', 'js', 'javascript', 'ts', 'typescript', 'tsx', 'jsx', 'mjs', 'cjs']);

const tokenRegexCache = new Map<string, RegExp>();

function tokenRegexFor(allowSlash: boolean, allowHash: boolean, allowDash: boolean, allowRegex: boolean): RegExp {
  const key = `${Number(allowSlash)}${Number(allowHash)}${Number(allowDash)}${Number(allowRegex)}`;
  const cached = tokenRegexCache.get(key);
  if (cached) return cached;
  const parts: string[] = [];
  if (allowSlash) parts.push('\\/\\/[^\\n]*');
  if (allowHash) parts.push('#[^\\n]*');
  if (allowDash) parts.push('--[^\\n]*');
  parts.push('"(?:\\\\.|[^"\\\\])*"', "'(?:\\\\.|[^'\\\\])*'", '`(?:\\\\.|[^`\\\\])*`');
  if (allowRegex) {
    parts.push('(?<=(?:^|[=,:(!&|?{};[\\]]|\\breturn|\\bcase)\\s*)\\/(?![/*])(?:\\\\.|\\[(?:\\\\.|[^\\]\\\\\\n])*\\]|[^/\\\\\\n])+\\/[dgimsuvy]*');
  }
  parts.push('\\b\\d+(?:\\.\\d+)?\\b', '\\b[A-Z][A-Za-z0-9_]*\\b', '\\b[a-zA-Z_][A-Za-z0-9_]*\\b');
  const regex = new RegExp(parts.join('|'), 'g');
  tokenRegexCache.set(key, regex);
  return regex;
}

export function highlightCodeLine(line: string, lang = ''): string {
  const lower = lang.toLowerCase();
  if (lower === 'diff' || lower === 'patch') {
    if (line.startsWith('+') && !line.startsWith('+++')) return ansi.fgSuccess + line + ansi.fgReset;
    if (line.startsWith('-') && !line.startsWith('---')) return ansi.fgError + line + ansi.fgReset;
    if (line.startsWith('@@')) return ansi.fgBrand + line + ansi.fgReset;
    return line;
  }
  if (lower === 'text' || lower === 'txt' || lower === 'plain') return line;
  const allowHash = HASH_COMMENT_LANGS.has(lower);
  const allowDash = DASH_COMMENT_LANGS.has(lower);
  const allowSlash = SLASH_COMMENT_LANGS.has(lower) || (!allowHash && !allowDash);
  const allowRegex = REGEX_LITERAL_LANGS.has(lower);
  const regex = tokenRegexFor(allowSlash, allowHash, allowDash, allowRegex);
  return line.replace(regex, token => {
    if (allowSlash && token.startsWith('//')) return ansi.fgComment + token + ansi.fgReset;
    if (allowHash && token.startsWith('#')) return ansi.fgComment + token + ansi.fgReset;
    if (allowDash && token.startsWith('--')) return ansi.fgComment + token + ansi.fgReset;
    if (token.startsWith('"') || token.startsWith("'") || token.startsWith('`')) {
      return ansi.fgString + token + ansi.fgReset;
    }
    if (allowRegex && token.startsWith('/')) return ansi.fgString + token + ansi.fgReset;
    if (/^\d/.test(token)) return ansi.fgNumber + token + ansi.fgReset;
    if (KEYWORDS.has(token)) return ansi.fgKeyword + token + ansi.fgReset;
    if (/^[A-Z][A-Za-z0-9_]*$/.test(token) && token.length > 1) return ansi.fgType + token + ansi.fgReset;
    return token;
  });
}

const HTML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  copy: '©',
  reg: '®',
  trade: '™',
  times: '×',
  rarr: '→',
  larr: '←',
};

function decodeEntities(value: string): string {
  if (!value.includes('&')) return value;
  return value.replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|([a-zA-Z]+));/g, (full, hex?: string, dec?: string, named?: string) => {
    if (hex || dec) {
      const code = parseInt((hex ?? dec)!, hex ? 16 : 10);
      if (code >= 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)) {
        return String.fromCodePoint(code);
      }
      return full;
    }
    if (named) {
      const mapped = HTML_ENTITIES[named.toLowerCase()];
      if (mapped !== undefined) return mapped;
    }
    return full;
  });
}

function wrapStyle(outer: InlineStyle, delta: InlineStyle, renderBody: (inner: InlineStyle) => string): string {
  const inner: InlineStyle = {...outer, ...delta};
  let open = '';
  if (!outer.bold && inner.bold) open += ansi.boldOn;
  if (!outer.italic && inner.italic) open += ansi.italicOn;
  if (!outer.underline && inner.underline) open += ansi.underlineOn;
  if (!outer.strike && inner.strike) open += ansi.strikeOn;
  if (inner.bg && inner.bg !== outer.bg) open += inner.bg;
  if (inner.fg && inner.fg !== outer.fg) open += inner.fg;

  const body = renderBody(inner);

  let close = '';
  if (inner.fg !== outer.fg) close += outer.fg ?? ansi.fgReset;
  if (inner.bg !== outer.bg) close += outer.bg ?? ansi.bgReset;
  if (!outer.strike && inner.strike) close += ansi.strikeOff;
  if (!outer.underline && inner.underline) close += ansi.underlineOff;
  if (!outer.italic && inner.italic) close += ansi.italicOff;
  if (!outer.bold && inner.bold) close += ansi.boldOff;
  return open + body + close;
}

const CJK = '\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}';
const CJK_TEXT = new RegExp('[' + CJK + ']', 'u');
const CJK_CHAR = new RegExp('^[' + CJK + ']$', 'u');
const LATIN_CHAR = /^[A-Za-z0-9]$/;
const CJK_THEN_LATIN = new RegExp('([' + CJK + '])([A-Za-z0-9])', 'gu');
const LATIN_THEN_CJK = new RegExp('([A-Za-z0-9])([' + CJK + '])', 'gu');
const SGR_ALL = /\x1b\[[0-9;]*m/g;

// Display-only gap between CJK and Latin text. Selection and search drop it again.
function spaceCjk(value: string): string {
  if (!CJK_TEXT.test(value)) return value;
  return value.replace(CJK_THEN_LATIN, '$1' + DISPLAY_GAP + '$2').replace(LATIN_THEN_CJK, '$1' + DISPLAY_GAP + '$2');
}

// Join inline pieces, adding the gap where one piece ends in CJK and the next starts in Latin (or the reverse).
// The gap lands between pieces, outside any style span, and never inside inline code.
function joinInline(parts: string[]): string {
  let out = '';
  let last = '';
  for (const part of parts) {
    const visible = part.replace(SGR_ALL, '');
    if (!visible) {
      out += part;
      continue;
    }
    const first = String.fromCodePoint(visible.codePointAt(0)!);
    if ((CJK_CHAR.test(last) && LATIN_CHAR.test(first)) || (LATIN_CHAR.test(last) && CJK_CHAR.test(first))) out += DISPLAY_GAP;
    out += part;
    last = [...visible].at(-1)!;
  }
  return out;
}

function sameAddress(label: string, href: string): boolean {
  const bare = (value: string) => value.trim().toLowerCase()
    .replace(/^(?:https?:\/\/|mailto:)/, '').replace(/^www\./, '').replace(/\/+$/, '');
  return bare(label) === bare(href);
}

function inline(tokens?: Token[], style: InlineStyle = {}): string {
  if (!tokens) return '';
  return joinInline(tokens.map(token => {
    switch (token.type) {
      case 'br':
        return '\n';
      case 'html': {
        const raw = token.raw.trim();
        if (/^<br\s*\/?>$/i.test(raw)) return '\n';
        return cleanText(token.raw);
      }
      case 'strong':
        return wrapStyle(style, {bold: true, fg: ansi.fgAccent}, inner => inline((token as Tokens.Strong).tokens, inner));
      case 'em': {
        // Terminal fonts rarely slant CJK glyphs, so add an underline there to keep the emphasis visible.
        const em = token as Tokens.Em;
        const delta: InlineStyle = {italic: true, fg: ansi.fgText, ...(CJK_TEXT.test(em.text) ? {underline: true} : {})};
        return wrapStyle(style, delta, inner => inline(em.tokens, inner));
      }
      case 'del':
        return wrapStyle(style, {strike: true, fg: ansi.fgMuted}, inner => inline((token as Tokens.Del).tokens, inner));
      case 'codespan': {
        const code = cleanText((token as Tokens.Codespan).text).replace(/ /g, '\u00a0');
        return wrapStyle(style, {bg: ansi.bgInlineCode, fg: ansi.fgText}, () => code);
      }
      case 'link': {
        const link = token as Tokens.Link;
        const label = wrapStyle(style, {underline: true, fg: ansi.fgText}, inner =>
          inline(link.tokens, inner) || decodeEntities(cleanText(link.text)));
        const plainLabel = cleanText(label);
        const target = cleanText(link.href);
        if (!target || plainLabel === target) return label;
        // A label that only restates the URL is shown once. Keep the full URL visible so clicks can open it.
        if (sameAddress(plainLabel, target)) {
          return /^https?:\/\//i.test(target)
            ? wrapStyle(style, {underline: true, fg: ansi.fgText}, () => target)
            : label;
        }
        return label + wrapStyle(style, {fg: ansi.fgMuted}, () => ' (' + target + ')');
      }
      case 'image':
        return wrapStyle(style, {fg: ansi.fgMuted}, () => '[图片] ' + decodeEntities(cleanText((token as Tokens.Image).text ?? '')));
      case 'escape':
        return cleanText((token as Tokens.Escape).text);
      default:
        if ('tokens' in token && Array.isArray(token.tokens)) return inline(token.tokens as Token[], style);
        return spaceCjk(decodeEntities(cleanText('text' in token && typeof token.text === 'string' ? token.text : token.raw)));
    }
  }));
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
  const headerStyle: InlineStyle = {bold: true, fg: ansi.fgText};
  const headers = table.header.map(cell => inline(cell.tokens, headerStyle) || decodeEntities(cleanText(cell.text)));
  const body = table.rows.map(row => row.map(cell => inline(cell.tokens) || decodeEntities(cleanText(cell.text))));
  if (cols * 6 + 1 > maxWidth) {
    const plainHeaders = table.header.map(cell => inline(cell.tokens) || decodeEntities(cleanText(cell.text)));
    if (!body.length) return [
      ...plainHeaders.flatMap(h => wrap(h, maxWidth).map(text => ({text, bold: true}))),
    ];
    return body.flatMap((row, rowIndex) => [
      ...row.flatMap((cell, c) => wrap((plainHeaders[c] ?? '') + '  ' + cell, maxWidth).map(text => ({text}))),
      ...(rowIndex < body.length - 1 ? [{text: ''}] : []),
    ]);
  }
  const natural = Array.from({length: cols}, (_, c) => {
    let w = Math.max(...(headers[c] ?? '').split('\n').map(line => widthOf(line)), 0);
    for (const row of body) {
      const cell = row[c] ?? '';
      if (!cell.includes('\n')) w = Math.max(w, widthOf(cell));
      else for (const line of cell.split('\n')) w = Math.max(w, widthOf(line));
    }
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
    const wrapped = cells.map((cell, c) => {
      const colWidth = widths[c] ?? 3;
      if (!isHeader) return !cell.includes('\n') && widthOf(cell) <= colWidth ? [cell.trim()] : wrap(cell, colWidth);
      return wrap(ansi.boldOn + ansi.fgText + cell + ansi.fgReset + ansi.boldOff, colWidth);
    });
    const height = Math.max(1, ...wrapped.map(lines => lines.length));
    const out: RenderedRow[] = [];
    for (let r = 0; r < height; r++) {
      const parts = widths.map((w, c) => {
        const raw = wrapped[c]?.[r] ?? '';
        const padded = padCell(raw, w, table.align[c]);
        return isHeader && !raw.includes('\x1b')
          ? ansi.boldOn + ansi.fgText + padded + ansi.fgReset + ansi.boldOff
          : padded;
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

function renderCodeBlock(code: Tokens.Code, width: number, ctx: RenderContext): RenderedRow[] {
  const output: RenderedRow[] = [];
  const explicitLang = oneLine(code.lang ?? '').split(' ')[0] || '';
  const rawLang = explicitLang || 'text';
  const lang = explicitLang ? clip(explicitLang, Math.max(2, width - 16)) : '';
  const id = 'code:' + ctx.messageId + ':' + ctx.block++;
  const lines = code.text.split('\n');
  const innerWidth = Math.max(2, width - 6);
  output.push({
    text: lang, skipSelection: true,
    code: {source: code.text, language: lang, id, lines: lines.length},
  });
  const long = lines.length > 14;
  const open = ctx.expanded?.has(id) || ctx.expanded?.has('search:code');
  for (const rawLine of long && !open ? lines.slice(0, 6) : lines) {
    const highlighted = highlightCodeLine(rawLine, rawLang);
    const parts = widthOf(rawLine) <= innerWidth ? [highlighted.normalize()] : wrap(highlighted, innerWidth, true);
    for (const [index, wrapped] of parts.entries()) {
      output.push({
        // Mark soft-wrapped continuations so they are not mistaken for new source lines.
        text: (index > 0 ? ansi.fgMuted + '↪' + ansi.fgReset + ' ' : '  ') + wrapped,
        codeLine: cleanText(wrapped), continued: index > 0,
      });
    }
  }
  if (long && !ctx.expanded?.has('search:code')) output.push({
    text: open ? '收起代码' : '展开其余 ' + (lines.length - 6) + ' 行',
    tool: id, marker: open ? '▾' : '▸', codeEnd: true, skipSelection: true,
  });
  else output.push({text: '', codeEnd: true, skipSelection: true});
  return output;
}

function renderList(list: Tokens.List, width: number, ctx: RenderContext, depth = 0, baseStyle: InlineStyle = {}): RenderedRow[] {
  const output: RenderedRow[] = [];
  const startNum = list.ordered ? (list.start === '' || list.start == null ? 1 : Number(list.start)) : 1;
  // Pad numbers to the widest one so hanging indents stay aligned past item 9.
  const numberWidth = list.ordered ? String(startNum + Math.max(0, list.items.length - 1)).length : 0;
  let previousLong = false;
  list.items.forEach((item, index) => {
    let bullet: string;
    if (item.task) {
      bullet = item.checked
        ? wrapStyle(baseStyle, {fg: ansi.fgSuccess}, () => '☑ ')
        : wrapStyle(baseStyle, {fg: ansi.fgMuted}, () => '☐ ');
    } else if (list.ordered) {
      bullet = wrapStyle(baseStyle, {fg: ansi.fgMuted}, () => String(startNum + index).padStart(numberWidth) + '. ');
    } else {
      bullet = wrapStyle(baseStyle, {fg: ansi.fgMuted}, () => (depth === 0 ? '• ' : '◦ '));
    }
    const bulletWidth = widthOf(bullet);
    const maxIndent = Math.max(0, width - bulletWidth - 4);
    const indent = ' '.repeat(Math.min(depth * 2, maxIndent));
    const prefixWidth = indent.length + bulletWidth;
    const bodyWidth = Math.max(2, width - prefixWidth);
    const textWidth = Math.max(2, prose(width) - prefixWidth);
    const pad = ' '.repeat(prefixWidth);

    const children = (item.tokens ?? []).filter(child => child.type !== 'checkbox');
    const itemRows: RenderedRow[] = [];
    let usedBullet = false;

    const pushParagraphText = (rawText: string) => {
      const cleaned = item.task && !usedBullet ? rawText.replace(/^\[[ xX]\]\s*/, '') : rawText;
      const wrapped = wrapRows(cleaned, textWidth);
      if (usedBullet && itemRows.length > 0 && (itemRows.at(-1)?.text !== '' || itemRows.at(-1)?.codeEnd)) itemRows.push({text: ''});
      wrapped.forEach((line, lineIndex) => {
        const isFirst = !usedBullet && lineIndex === 0;
        const lead = isFirst ? indent + bullet : pad;
        itemRows.push({...line, text: lead + line.text, indent: line.continued ? prefixWidth : 0});
      });
      usedBullet = true;
    };

    if (!children.length) {
      pushParagraphText(decodeEntities(cleanText(item.text)));
    } else {
      for (const child of children) {
        switch (child.type) {
          case 'space':
            break;
          case 'text':
          case 'paragraph': {
            const subTokens = 'tokens' in child && Array.isArray(child.tokens) ? (child.tokens as Token[]) : undefined;
            const body = subTokens ? inline(subTokens, baseStyle) : decodeEntities(cleanText('text' in child && typeof child.text === 'string' ? child.text : child.raw));
            pushParagraphText(body);
            break;
          }
          case 'list': {
            if (!usedBullet) {
              itemRows.push({text: indent + bullet.trimEnd()});
              usedBullet = true;
            }
            itemRows.push(...renderList(child as Tokens.List, width, ctx, depth + 1, baseStyle));
            break;
          }
          case 'code': {
            if (!usedBullet) {
              itemRows.push({text: indent + bullet.trimEnd()});
              usedBullet = true;
            } else if (itemRows.length > 0 && (itemRows.at(-1)?.text !== '' || itemRows.at(-1)?.codeEnd)) {
              itemRows.push({text: ''});
            }
            itemRows.push(...renderCodeBlock(child as Tokens.Code, width, ctx));
            break;
          }
          default: {
            if (!usedBullet) {
              itemRows.push({text: indent + bullet.trimEnd()});
              usedBullet = true;
            } else if (itemRows.length > 0 && (itemRows.at(-1)?.text !== '' || itemRows.at(-1)?.codeEnd)) {
              itemRows.push({text: ''});
            }
            const subRows = renderBlockToken(child, bodyWidth, ctx, baseStyle);
            for (const sub of subRows) {
              if (sub.marker || sub.code || sub.codeLine !== undefined || sub.codeEnd) {
                itemRows.push(sub);
              } else {
                itemRows.push({...sub, text: sub.text ? pad + sub.text : '', indent: sub.continued ? prefixWidth : 0});
              }
            }
            break;
          }
        }
      }
    }

    const long = itemRows.length > 1;
    if (index && (list.loose || long || previousLong)) output.push({text: ''});
    previousLong = long;
    output.push(...itemRows);
  });
  return output;
}

function renderBlockquote(token: Tokens.Blockquote, width: number, ctx: RenderContext): RenderedRow[] {
  const quoteWidth = Math.max(2, width - 3);
  const quoteStyle: InlineStyle = {italic: true, fg: ansi.fgSecondary};
  const innerTokens = token.tokens?.length
    ? token.tokens
    : marked.lexer(token.text.trim());
  const rawRows = renderTokens(innerTokens, quoteWidth, ctx, quoteStyle);
  const out: RenderedRow[] = [];
  for (const row of rawRows) {
    if (row.code || row.codeLine !== undefined || row.codeEnd || row.tool) {
      out.push(row);
    } else if (row.marker) {
      out.push({
        ...row,
        text: row.marker + ' ' + row.text,
        marker: '│',
        markerTone: color.muted,
      });
    } else {
      out.push({
        ...row,
        tone: row.tone ?? color.secondary,
        italic: row.italic ?? true,
        marker: '│',
        markerTone: color.muted,
      });
    }
  }
  return out;
}

function renderBlockToken(token: Token, width: number, ctx: RenderContext, baseStyle: InlineStyle = {}): RenderedRow[] {
  const add = (value: string, tone?: string, bold?: boolean, italic?: boolean): RenderedRow[] =>
    wrapRows(value, prose(width)).map(row => ({...row, tone, bold, italic}));

  switch (token.type) {
    case 'code':
      return renderCodeBlock(token as Tokens.Code, width, ctx);
    case 'heading': {
      const heading = token as Tokens.Heading;
      const level = heading.depth;
      const fg = level <= 2 ? ansi.fgAccent : level === 3 ? ansi.fgText : ansi.fgSecondary;
      const tone = level <= 2 ? color.accent : level === 3 ? color.text : color.secondary;
      const headingStyle: InlineStyle = {...baseStyle, bold: true, fg};
      const rows: RenderedRow[] = add(inline(heading.tokens, headingStyle), tone, true)
        .map(row => ({...row, heading: level}));
      if (level === 1) {
        const ruleWidth = Math.min(prose(width), Math.max(...rows.map(row => widthOf(row.text)), 1));
        rows.push({text: '─'.repeat(ruleWidth), tone: color.borderActive, skipSelection: true, heading: level});
      }
      return rows;
    }
    case 'paragraph':
      return add(inline((token as Tokens.Paragraph).tokens, baseStyle));
    case 'list':
      return renderList(token as Tokens.List, width, ctx, 0, baseStyle);
    case 'table':
      return renderTable(token as Tokens.Table, width);
    case 'hr':
      return [{text: '─'.repeat(prose(width)), tone: color.border, skipSelection: true}];
    case 'space':
      return [];
    case 'blockquote':
      return renderBlockquote(token as Tokens.Blockquote, width, ctx);
    case 'def':
      return [];
    default: {
      const fallback = token.raw.trimEnd();
      return fallback ? add(decodeEntities(fallback)) : [];
    }
  }
}

function renderTokens(
  tokens: Token[],
  width: number,
  ctx: RenderContext,
  baseStyle: InlineStyle = {},
  initialRows?: RenderedRow[],
): RenderedRow[] {
  const output: RenderedRow[] = initialRows ? [...initialRows] : [];
  const isSpacer = (row?: RenderedRow) => Boolean(row && row.text === '' && !row.surface && !row.codeEnd);
  // A heading binds to the block below it; derive that from rows so frozen stream prefixes agree.
  const blank = () => {
    const last = output.at(-1);
    if (last && !last.heading && !isSpacer(last)) output.push({text: ''});
  };
  for (const token of tokens) {
    if (token.type === 'def') continue;
    blank();
    if (token.type === 'space') continue;
    // Major headings get an extra blank line before them to open a new section.
    if (token.type === 'heading' && (token as Tokens.Heading).depth <= 2) {
      const last = output.at(-1);
      const beforeLast = output.at(-2);
      if (isSpacer(last) && beforeLast && !beforeLast.heading && !isSpacer(beforeLast)) output.push({text: ''});
    }
    output.push(...renderBlockToken(token, width, ctx, baseStyle));
  }
  return output;
}

type StreamCache = {
  width: number;
  palette: typeof color;
  expandedKey: string;
  stablePrefix: string;
  stableRows: RenderedRow[];
  stableBlocks: number;
  lastSource: string;
  lastRows: RenderedRow[];
};

const streamCache = new Map<string, StreamCache>();
const MAX_STREAM_CACHE = 12;

function expandedSignature(messageId: string, expanded?: ReadonlySet<string>): string {
  if (!expanded?.size) return '';
  const prefix = 'code:' + messageId + ':';
  const relevant: string[] = [];
  if (expanded.has('search:code')) relevant.push('search:code');
  for (const id of expanded) {
    if (id.startsWith(prefix)) relevant.push(id);
  }
  return relevant.length ? relevant.sort().join('|') : '';
}

function canFreezePrefix(tokens: Token[]): number {
  // Keep the last two non-space tokens unfrozen so appending text, a setext underline,
  // or a list continuation can never retroactively alter a frozen block.
  let nonSpace = 0;
  let freezeEnd = 0;
  for (let i = tokens.length - 1; i >= 0; i--) {
    if (tokens[i]!.type === 'def') return 0;
    if (tokens[i]!.type !== 'space') {
      nonSpace++;
      if (nonSpace === 2) {
        freezeEnd = i;
        break;
      }
    }
  }
  if (nonSpace < 2 || freezeEnd <= 0) return 0;
  // Do not split right inside trailing space after a list if another list item could follow.
  while (freezeEnd > 0 && tokens[freezeEnd - 1]!.type === 'space') freezeEnd--;
  return freezeEnd;
}

// Immutable history can be reflowed at another width without lexing it again.
// Weak keys let a closed session release its parse trees.
const parsedMessages = new WeakMap<object, Token[]>();
export function renderHistoryMarkdown(message: {text: string; id: string}, width: number, expanded: ReadonlySet<string>) {
  let tokens = parsedMessages.get(message);
  if (!tokens) {
    tokens = marked.lexer(cleanText(message.text));
    if (message.text.length <= 32_768) parsedMessages.set(message, tokens);
  }
  return renderTokens(tokens, width, {messageId: message.id, expanded, block: 0});
}

export function renderMarkdown(source: string, width: number, messageId = '', expanded?: ReadonlySet<string>): RenderedRow[] {
  const clean = cleanText(source);
  const expKey = expandedSignature(messageId, expanded);
  const cached = messageId ? streamCache.get(messageId) : undefined;

  if (cached && cached.width === width && cached.palette === color && cached.expandedKey === expKey) {
    if (cached.lastSource === clean) return cached.lastRows;
    if (cached.stablePrefix && clean.startsWith(cached.stablePrefix)) {
      const tailSource = clean.slice(cached.stablePrefix.length);
      const tailTokens = marked.lexer(tailSource);
      if (!tailTokens.some(t => t.type === 'def')) {
        const ctx: RenderContext = {messageId, expanded, block: cached.stableBlocks};
        const freezeCount = canFreezePrefix(tailTokens);
        if (freezeCount > 0) {
          const frozenTokens = tailTokens.slice(0, freezeCount);
          const frozenRaw = frozenTokens.map(t => t.raw).join('');
          if (tailSource.startsWith(frozenRaw)) {
            const frozenRows = renderTokens(frozenTokens, width, ctx, {}, cached.stableRows);
            const frozenBlocks = ctx.block;
            const liveTokens = tailTokens.slice(freezeCount);
            const allRows = renderTokens(liveTokens, width, ctx, {}, frozenRows);
            cached.stablePrefix += frozenRaw;
            cached.stableRows = frozenRows;
            cached.stableBlocks = frozenBlocks;
            cached.lastSource = clean;
            cached.lastRows = allRows;
            return allRows;
          }
        }
        const allRows = renderTokens(tailTokens, width, ctx, {}, cached.stableRows);
        cached.lastSource = clean;
        cached.lastRows = allRows;
        return allRows;
      }
    }
  }

  const tokens = marked.lexer(clean);
  const ctx: RenderContext = {messageId, expanded, block: 0};
  const hasDef = tokens.some(t => t.type === 'def');
  const freezeCount = messageId && !hasDef ? canFreezePrefix(tokens) : 0;

  let stablePrefix = '';
  let stableRows: RenderedRow[] = [];
  let stableBlocks = 0;
  let allRows: RenderedRow[];

  if (freezeCount > 0) {
    const frozenTokens = tokens.slice(0, freezeCount);
    const frozenRaw = frozenTokens.map(t => t.raw).join('');
    if (clean.startsWith(frozenRaw)) {
      stablePrefix = frozenRaw;
      stableRows = renderTokens(frozenTokens, width, ctx);
      stableBlocks = ctx.block;
      allRows = renderTokens(tokens.slice(freezeCount), width, ctx, {}, stableRows);
    } else {
      allRows = renderTokens(tokens, width, ctx);
    }
  } else {
    allRows = renderTokens(tokens, width, ctx);
  }

  if (messageId) {
    if (streamCache.size >= MAX_STREAM_CACHE && !streamCache.has(messageId)) {
      const oldest = streamCache.keys().next().value;
      if (oldest !== undefined) streamCache.delete(oldest);
    }
    streamCache.set(messageId, {
      width, palette: color, expandedKey: expKey,
      stablePrefix, stableRows, stableBlocks,
      lastSource: clean, lastRows: allRows,
    });
  }
  return allRows;
}

export function renderDiffLines(text: string, width: number, maxLines?: number): RenderedRow[] {
  const rows: RenderedRow[] = [];
  const allLines = text.split('\n');
  const capped = maxLines !== undefined && maxLines > 0 && allLines.length > maxLines;
  const shown = capped ? allLines.slice(0, maxLines) : allLines;
  const lineWidth = Math.max(2, width - 4);
  for (const rawLine of shown) {
    const isAdd = rawLine.startsWith('+') && !rawLine.startsWith('+++');
    const isDel = rawLine.startsWith('-') && !rawLine.startsWith('---');
    const isHunk = rawLine.startsWith('@@');
    const surface = isAdd ? color.diffAddBg : isDel ? color.diffDelBg : color.tool;
    const tone = isAdd ? color.success : isDel ? color.error : isHunk ? color.brand : color.secondary;
    const markerTone = isAdd ? color.success : isDel ? color.error : color.border;
    for (const wrapped of wrap(rawLine, lineWidth, true)) {
      rows.push({text: wrapped, tone, surface, marker: '│', markerTone});
    }
  }
  if (capped) {
    rows.push({
      text: `… 已省略其余 ${allLines.length - maxLines} 行变更`,
      tone: color.muted,
      surface: color.tool,
      marker: '│',
      markerTone: color.border,
    });
  }
  return rows;
}
