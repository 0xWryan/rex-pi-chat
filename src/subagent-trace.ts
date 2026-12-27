import {open, readFile, realpath, stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {isAbsolute, relative} from 'node:path';

import {tr} from './locale.js';
import {agentDir} from './settings.js';
import {asString, formatShortToolCall, isRecord} from './subagent-protocol.js';
import {formatAgentModalLines, type SubagentModalLine} from './subagent-presentation.js';
import type {SubagentAgent} from './subagents.js';
import {cleanText, contentText, oneLine, redactError} from './text.js';

const MAX_TRACE_BYTES = 512 * 1024;
const MAX_TRACE_STEPS = 120;

function traceAllowedRoots(): string[] {
  return [agentDir(), tmpdir()];
}

async function resolveSafeTracePath(candidate: string): Promise<string | undefined> {
  if (!candidate || !isAbsolute(candidate) || !candidate.toLowerCase().endsWith('.jsonl')) return undefined;
  let realTarget: string;
  try {
    realTarget = await realpath(candidate);
  } catch {
    return undefined;
  }
  for (const root of traceAllowedRoots()) {
    let realRoot = root;
    try {
      realRoot = await realpath(root);
    } catch {
      /* root may not exist yet */
    }
    const rel = relative(realRoot, realTarget);
    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
      return realTarget;
    }
  }
  return undefined;
}

async function readBoundedTail(
  filePath: string,
  size: number,
  maxBytes: number,
): Promise<{text: string; truncated: boolean}> {
  if (size <= maxBytes) {
    return {text: await readFile(filePath, 'utf8'), truncated: false};
  }
  const fh = await open(filePath, 'r');
  try {
    const buf = Buffer.alloc(maxBytes);
    const {bytesRead} = await fh.read(buf, 0, maxBytes, size - maxBytes);
    const slice = buf.subarray(0, bytesRead).toString('utf8');
    const nl = slice.indexOf('\n');
    return {text: nl >= 0 ? slice.slice(nl + 1) : slice, truncated: true};
  } finally {
    await fh.close();
  }
}

export async function readSubagentTrace(agent: SubagentAgent): Promise<SubagentModalLine[]> {
  const path = agent.sessionFile || agent.transcriptPath;
  if (!path) return formatAgentModalLines(agent);
  const safePath = await resolveSafeTracePath(path);
  if (!safePath) return formatAgentModalLines(agent);
  let raw = '';
  let truncatedFile = false;
  try {
    const info = await stat(safePath);
    if (!info.isFile() || info.size === 0) {
      return formatAgentModalLines(agent);
    }
    const loaded = await readBoundedTail(safePath, info.size, MAX_TRACE_BYTES);
    raw = loaded.text;
    truncatedFile = loaded.truncated;
  } catch {
    return formatAgentModalLines(agent);
  }

  const steps: Array<{kind: 'thinking' | 'tool' | 'text'; label: string; isError?: boolean}> = [];
  const toolIndexById = new Map<string, number>();
  let finalText = '';
  let turns = 0;

  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(record)) continue;
    const msg = record.type === 'message' && isRecord(record.message) ? record.message : record;
    const role = asString(msg.role);
    if (role === 'assistant') {
      turns++;
      if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (!isRecord(block)) continue;
          if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.trim()) {
            const lineCount = cleanText(block.thinking).split('\n').length;
            const preview = oneLine(block.thinking).slice(0, 72);
            steps.push({
              kind: 'thinking',
              label: tr(`思考 (${lineCount} 行) · ${preview}`, `Reasoning (${lineCount} lines) · ${preview}`),
            });
          } else if (block.type === 'toolCall') {
            const id = asString(block.id);
            const name = asString(block.name) || 'tool';
            const idx = steps.length;
            steps.push({kind: 'tool', label: formatShortToolCall(name, block.arguments)});
            if (id) toolIndexById.set(id, idx);
          } else if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
            finalText = cleanText(block.text).trim();
          }
        }
      } else if (typeof msg.content === 'string' && msg.content.trim()) {
        finalText = cleanText(msg.content).trim();
      }
    } else if (role === 'toolResult') {
      const id = asString(msg.toolCallId);
      const isErr = Boolean(msg.isError);
      const idx = id ? toolIndexById.get(id) : undefined;
      if (idx !== undefined && steps[idx]) {
        steps[idx]!.isError = isErr;
        if (isErr) {
          const errPreview = oneLine(contentText(msg.content)).slice(0, 60);
          if (errPreview) steps[idx]!.label += ` — ${errPreview}`;
        }
      }
    }
  }

  if (!steps.length && !finalText) return formatAgentModalLines(agent);

  const enriched: SubagentAgent = {
    ...agent,
    turns: agent.turns ?? (turns || undefined),
    output: agent.output || finalText,
    activities: [],
  };
  const lines = formatAgentModalLines(enriched);
  const outputHeaderIdx = lines.findIndex((l) => l.label === '─── Output ───');
  const shown = steps.slice(-MAX_TRACE_STEPS);
  const traceBlock: SubagentModalLine[] = [
    {label: `─── Trace (${steps.length} steps${truncatedFile ? ', tail' : ''}) ───`, tone: 'muted'},
    ...(truncatedFile
      ? [{label: tr('… 文件较大，仅显示末尾 512 KiB 轨迹', '… Last 512 KiB only'), tone: 'muted' as const}]
      : []),
    ...(steps.length > MAX_TRACE_STEPS
      ? [
          {
            label: tr(
              `… 已省略前 ${steps.length - MAX_TRACE_STEPS} 步`,
              `… ${steps.length - MAX_TRACE_STEPS} earlier steps omitted`,
            ),
            tone: 'muted' as const,
          },
        ]
      : []),
    ...shown.map<SubagentModalLine>((s) => ({
      label: (s.kind === 'thinking' ? '◌ ' : s.isError ? '✗ ' : '→ ') + redactError(s.label),
      tone: s.isError ? 'error' : s.kind === 'thinking' ? 'secondary' : 'muted',
    })),
    {label: ''},
  ];
  if (outputHeaderIdx >= 0) {
    lines.splice(outputHeaderIdx, 0, ...traceBlock);
  } else {
    lines.push({label: ''}, ...traceBlock);
  }
  return lines;
}
