import {parseControls,parseKeys, type Shortcut} from './shortcuts.js';
import {randomUUID} from 'node:crypto';
import {mkdirSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {mkdir, rm, writeFile} from 'node:fs/promises';
import {agentDir} from './agent-dir.js';
import {dirname, join} from 'node:path';

import {THEME_PRESETS, type ThemePreset} from './theme.js';

export type UiSettings = {
  keys?: Shortcut[];
  controls?: Shortcut[];
  notifications: boolean;
  autoOpenSubagents: boolean;
  confirmQuitBusy: boolean;
  autoRetry: boolean;
  recentModels: string[];
  theme: ThemePreset;
  statusLine: 'minimal' | 'default' | 'detailed';
};

export const DEFAULT_UI_SETTINGS: UiSettings = {
  notifications: true,
  autoOpenSubagents: true,
  confirmQuitBusy: true,
  autoRetry: true,
  recentModels: [],
  theme: 'default',
  statusLine: 'default',
};

const VALID_THEMES = new Set<string>(THEME_PRESETS.map(t => t.id));

export function modelKey(provider: string, modelId: string): string {
  return `${provider}/${modelId}`;
}

export function recordRecentModel(list: readonly string[], provider: string, modelId: string, limit = 8): string[] {
  const key = modelKey(provider, modelId);
  return [key, ...list.filter(item => item !== key)].slice(0, limit);
}

export function findModelMatch<T extends {provider: string; id: string; name?: string}>(
  models: readonly T[],
  rawQuery: string,
): T | undefined {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return undefined;
  let best: {model: T; rank: number; len: number} | undefined;
  for (const model of models) {
    const id = model.id.toLowerCase();
    const provider = model.provider.toLowerCase();
    const full = `${provider}/${id}`;
    const name = (model.name ?? '').toLowerCase();
    let rank = -1;
    if (full === query || id === query) rank = 0;
    else if (name && name === query) rank = 1;
    else if (id.startsWith(query) || full.startsWith(query)) rank = 2;
    else if (name && name.startsWith(query)) rank = 3;
    else if (id.includes(query)) rank = 4;
    else if (name && name.includes(query)) rank = 5;
    else if (full.includes(query) || `${provider} ${name}`.includes(query)) rank = 6;
    if (rank < 0) continue;
    const len = id.length;
    if (!best || rank < best.rank || (rank === best.rank && len < best.len)) {
      best = {model, rank, len};
    }
  }
  return best?.model;
}

export {agentDir};

export function uiSettingsPath(): string {
  return join(agentDir(), 'pi-chat', 'settings.json');
}

export function readUiSettings(filePath = uiSettingsPath()): UiSettings {
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {...DEFAULT_UI_SETTINGS, recentModels: []};
    const obj = raw as Record<string, unknown>;
    const recentModels = Array.isArray(obj.recentModels)
      ? obj.recentModels.filter((item): item is string => typeof item === 'string' && item.includes('/')).slice(0, 8)
      : [];
    return {
      notifications: typeof obj.notifications === 'boolean' ? obj.notifications : DEFAULT_UI_SETTINGS.notifications,
      autoOpenSubagents: typeof obj.autoOpenSubagents === 'boolean' ? obj.autoOpenSubagents : DEFAULT_UI_SETTINGS.autoOpenSubagents,
      confirmQuitBusy: typeof obj.confirmQuitBusy === 'boolean' ? obj.confirmQuitBusy : DEFAULT_UI_SETTINGS.confirmQuitBusy,
      autoRetry: typeof obj.autoRetry === 'boolean' ? obj.autoRetry : DEFAULT_UI_SETTINGS.autoRetry,
      ...(Array.isArray(obj.controls) ? {controls:parseControls(obj.controls)} : {}),
      ...(Array.isArray(obj.keys) ? {keys: parseKeys(obj.keys)} : {}),
      recentModels,
      statusLine: obj.statusLine === 'minimal' || obj.statusLine === 'detailed' ? obj.statusLine : 'default',
      theme: typeof obj.theme === 'string' && VALID_THEMES.has(obj.theme) ? obj.theme as ThemePreset : DEFAULT_UI_SETTINGS.theme,
    };
  } catch {
    return {...DEFAULT_UI_SETTINGS, recentModels: []};
  }
}

export function writeUiSettings(settings: UiSettings, filePath = uiSettingsPath()): void {
  const tmp = filePath + '.' + randomUUID() + '.tmp';
  try {
    mkdirSync(dirname(filePath), {recursive: true, mode: 0o700});
    writeFileSync(tmp, JSON.stringify(settings, null, 2) + '\n', {mode: 0o600});
    renameSync(tmp, filePath);
    pendingUiWrites.delete(filePath);
  } catch {
    try { rmSync(tmp, {force: true}); } catch { /* Best effort. */ }
  }
}

const pendingUiWrites = new Map<string, {payload: string; done: Promise<void>}>();

export function writeUiSettingsAsync(settings: UiSettings, filePath = uiSettingsPath()): Promise<void> {
  const payload = JSON.stringify(settings, null, 2) + '\n';
  const pending = pendingUiWrites.get(filePath);
  if (pending) {
    pending.payload = payload;
    return pending.done;
  }
  const entry = {payload, done: Promise.resolve()};
  pendingUiWrites.set(filePath, entry);
  entry.done = Promise.resolve().then(async () => {
    while (entry.payload && pendingUiWrites.get(filePath) === entry) {
      const latest = entry.payload;
      entry.payload = '';
      const tmp = filePath + '.' + randomUUID() + '.tmp';
      try {
        await mkdir(dirname(filePath), {recursive: true, mode: 0o700});
        await writeFile(tmp, latest, {mode: 0o600});
        // A synchronous save can supersede this writer during either await.
        if (pendingUiWrites.get(filePath) === entry && !entry.payload) renameSync(tmp, filePath);
        else await rm(tmp, {force: true});
      } catch {
        await rm(tmp, {force: true}).catch(() => undefined);
      }
    }
    if (pendingUiWrites.get(filePath) === entry) pendingUiWrites.delete(filePath);
  });
  return entry.done;
}

// One notice per release or feature milestone, even when several windows start together.
export function claimUpdateNotice(version: string, existingProfile: boolean, directory = join(agentDir(), 'pi-chat')) {
  if (!/^[\w.-]+$/.test(version)) return false;
  try {
    mkdirSync(directory, {recursive: true, mode: 0o700});
    writeFileSync(join(directory, 'seen-' + version), '', {flag: 'wx', mode: 0o600});
    return existingProfile;
  } catch { return false; }
}
