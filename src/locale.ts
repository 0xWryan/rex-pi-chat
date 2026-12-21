import {randomUUID} from 'node:crypto';
import {mkdirSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {agentDir} from './agent-dir.js';

export type Language = 'en' | 'zh-CN';
export type LanguagePreference = Language | 'auto';

function preferencePath() {
  return join(agentDir(), 'pi-chat', 'language');
}

function supported(value?: string): value is Language {
  return value === 'en' || value === 'zh-CN';
}

export function readLanguage(file = preferencePath()): LanguagePreference {
  try {
    const value = readFileSync(file, 'utf8').trim();
    if (supported(value)) return value;
  } catch {
    /* Missing preference follows the environment. */
  }
  return 'auto';
}

export function saveLanguage(value: LanguagePreference, file = preferencePath()) {
  if (value === 'auto') return rmSync(file, {force: true});
  mkdirSync(dirname(file), {recursive: true, mode: 0o700});
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(temp, value + '\n', {mode: 0o600, flag: 'wx'});
    renameSync(temp, file);
  } finally {
    rmSync(temp, {force: true});
  }
}

export function resolveLanguage(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  saved: LanguagePreference,
): Language {
  const index = args.findLastIndex((arg) => arg === '--lang' || arg.startsWith('--lang='));
  const flag = args[index] === '--lang' ? args[index + 1] : args[index]?.slice(7);
  if (supported(flag)) return flag;
  if (supported(env.PI_CHAT_LANG)) return env.PI_CHAT_LANG;
  if (saved !== 'auto') return saved;
  const locale = env.LC_ALL || env.LC_MESSAGES || env.LANG || '';
  return /^zh(?:$|[-_.@])/i.test(locale) ? 'zh-CN' : 'en';
}

// Static menus resolve once. A saved language takes effect on next launch.
export const language = resolveLanguage(process.argv.slice(2), process.env, readLanguage());

export function tr(zh: string, en: string): string {
  return language === 'en' ? en : zh;
}
