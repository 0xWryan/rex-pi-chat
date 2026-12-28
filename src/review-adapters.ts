import {fork} from 'node:child_process';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {agentDir} from './agent-dir.js';

export type ReviewModel = {provider: string; id: string};
export type Reviewer = (model: ReviewModel, prompt: string, signal: AbortSignal) => Promise<string>;

async function config(file: string) {
  try {
    return JSON.parse(await readFile(join(agentDir(), file), 'utf8'));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw Error('Cannot read Pi configuration');
  }
}

export const reviewPi: Reviewer = async (model, prompt, signal) => {
  signal.throwIfAborted();
  const dir = await mkdtemp(join(tmpdir(), 'pi-chat-review-'));
  try {
    const {provider} = model;
    const env: Record<string, string> = {HOME: dir, PI_CODING_AGENT_DIR: dir, PI_OFFLINE: '1', TMPDIR: dir};
    const models = (await config('models.json')).providers ?? {};
    const auth = await config('auth.json');
    const selected = Object.hasOwn(models, provider) ? models[provider] : undefined;
    const key = provider.toUpperCase().replaceAll('-', '_') + '_API_KEY';
    if (process.env[key]) env[key] = process.env[key];
    if (selected) {
      // Command-valued credentials can run shell commands even without agent tools.
      const json = JSON.stringify({providers: {[provider]: selected}}, (_, v) => {
        if (typeof v === 'string' && v.trimStart().startsWith('!'))
          throw Error('Shell-based provider configuration is unsupported');
        return v;
      });
      if (
        typeof selected.apiKey === 'string' &&
        /^[A-Z][A-Z0-9_]*_(?:KEY|TOKEN)$/.test(selected.apiKey) &&
        process.env[selected.apiKey]
      )
        env[selected.apiKey] = process.env[selected.apiKey]!;
      await writeFile(join(dir, 'models.json'), json, {mode: 0o600});
    }
    if (Object.hasOwn(auth, provider)) {
      const credential = auth[provider];
      if (credential.type === 'oauth' && !(credential.expires > Date.now() + 600000))
        throw Error('Refresh Pi login before reviewing');
      if (typeof credential.key === 'string' && credential.key.trimStart().startsWith('!'))
        throw Error('Shell credentials unsupported');
      await writeFile(join(dir, 'auth.json'), JSON.stringify({[provider]: credential}), {mode: 0o600});
    }
    signal.throwIfAborted();
    return await new Promise<string>((resolve, reject) => {
      const child = fork(new URL('./review-worker.js', import.meta.url), [], {
        cwd: dir,
        env,
        execArgv: [],
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      });
      let reply: {text?: string; error?: string} | undefined;
      const stop = () => child.kill('SIGKILL');
      signal.addEventListener('abort', stop, {once: true});
      child.once('message', (msg) => {
        reply = msg as typeof reply;
        stop();
      });
      child.once('error', () => stop());
      child.once('close', () => {
        signal.removeEventListener('abort', stop);
        if (signal.aborted) reject(signal.reason);
        else if (reply?.text) resolve(reply.text);
        else reject(Error(reply?.error ?? 'Review worker exited without a report'));
      });
      child.send({...model, prompt}, (err: Error | null) => {
        if (err) stop();
      });
    });
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
};
