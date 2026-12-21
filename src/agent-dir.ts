import {homedir} from 'node:os';
import {join, resolve} from 'node:path';

export function agentDir(): string {
  const raw = process.env.PI_CODING_AGENT_DIR?.trim();
  if (!raw) return join(homedir(), '.pi', 'agent');
  if (raw === '~') return homedir();
  if (raw.startsWith('~/') || (process.platform === 'win32' && raw.startsWith('~\\'))) {
    return join(homedir(), raw.slice(2));
  }
  return resolve(raw);
}
