import {fork} from 'node:child_process';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {agentDir} from './agent-dir.js';
import {createHash} from 'node:crypto';
import {tr} from './locale.js';

// Symbols stay out of saved reports and IPC JSON.
export const route = Symbol('review route');
export type ReviewModel = {provider: string; id: string; [route]?: {digest: string; origin?: string}};
export type Reviewer = (model: ReviewModel, prompt: string, signal: AbortSignal) => Promise<string>;

async function config(file: string) {
  try {
    const data = JSON.parse(await readFile(join(agentDir(), file), 'utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error();
    return data;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw Error('Cannot read Pi configuration');
  }
}

function routeDigest(provider: string, id: string, settings: unknown, auth: Record<string, unknown>) {
  // Pi can derive an endpoint override from provider credentials.
  const credential = Object.hasOwn(auth, provider) ? [auth[provider]] : [];
  return createHash('sha256')
    .update(JSON.stringify([provider, id, settings, credential]))
    .digest('hex');
}
export async function bindRoutes(models: ReviewModel[]) {
  const providers = (await config('models.json')).providers ?? {};
  const auth = await config('auth.json');
  return models.map((model): ReviewModel => {
    if (model[route]) return model;
    const {provider, id} = model;
    const settings = Object.hasOwn(providers, provider) ? providers[provider] : undefined;
    const definition = Array.isArray(settings?.models)
      ? settings.models.findLast((entry: {id?: string}) => entry?.id === id)
      : undefined;
    const url = definition?.baseUrl ?? settings?.baseUrl;
    const origin = typeof url === 'string' && URL.canParse(url) ? new URL(url).origin : undefined;
    return {provider, id, [route]: {digest: routeDigest(provider, id, settings, auth), origin}};
  });
}

const providerKeys = new Map<string, string[]>([
  ['google', ['GEMINI_API_KEY']],
  ['google-vertex', ['GOOGLE_CLOUD_API_KEY']],
  ['github-copilot', ['COPILOT_GITHUB_TOKEN']],
  ['azure', ['AZURE_OPENAI_API_KEY']],
  ['anthropic', ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_OAUTH_TOKEN', 'ANTHROPIC_API_KEY']],
  ['vercel-ai-gateway', ['AI_GATEWAY_API_KEY']],
  ['moonshotai', ['MOONSHOT_API_KEY']],
]);
export function reviewEnvironment(dir: string, provider: string, source: NodeJS.ProcessEnv = process.env) {
  const env: Record<string, string> = {HOME: dir, PI_CODING_AGENT_DIR: dir, PI_OFFLINE: '1', TMPDIR: dir};
  const keys = providerKeys.get(provider) ?? [provider.toUpperCase().replaceAll('-', '_') + '_API_KEY'];
  for (const name of [
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'NO_PROXY',
    'http_proxy',
    'https_proxy',
    'no_proxy',
    'NODE_EXTRA_CA_CERTS',
    'SSL_CERT_FILE',
    'NODE_USE_ENV_PROXY',
    ...keys,
  ]) {
    if (source[name]) env[name] = source[name];
  }
  return env;
}

// Resolve custom key references under a private name so configuration cannot set Node startup flags.
function forwardKey(value: unknown, env: Record<string, string>, alias: string) {
  if (typeof value !== 'string') return value;
  const name = value.match(/^\$?([a-zA-Z_]\w*)$/)?.[1] ?? value.match(/^\$\{([a-zA-Z_]\w*)\}$/)?.[1];
  if (!name || !Object.hasOwn(process.env, name) || !process.env[name]) return value;
  env[alias] = process.env[name];
  return '$' + alias;
}
export const reviewPi: Reviewer = (model, prompt, signal) => runIsolated(model, prompt, signal, 'review');
export const askPi: Reviewer = (model, prompt, signal) => runIsolated(model, prompt, signal, 'question');
async function runIsolated(
  model: ReviewModel,
  prompt: string,
  signal: AbortSignal,
  purpose: 'review' | 'question',
) {
  signal.throwIfAborted();
  const dir = await mkdtemp(join(tmpdir(), 'pi-chat-review-'));
  try {
    const {provider} = model;
    const env = reviewEnvironment(dir, provider);
    const models = (await config('models.json')).providers ?? {};
    const auth = await config('auth.json');
    const selected = Object.hasOwn(models, provider) ? models[provider] : undefined;
    if (model[route]?.digest !== routeDigest(provider, model.id, selected, auth))
      throw Error(
        tr(
          '模型配置已变化，请重新发起并确认接收方',
          'Model configuration changed. Start again and confirm recipients.',
        ),
      );
    if (selected) {
      if (typeof selected.apiKey === 'string')
        selected.apiKey = forwardKey(selected.apiKey, env, 'PI_REVIEW_MODEL_KEY');
      // Command-valued credentials can run shell commands even without agent tools.
      const json = JSON.stringify({providers: {[provider]: selected}}, (_, v) => {
        if (typeof v === 'string' && v.trimStart().startsWith('!'))
          throw Error('Shell-based provider configuration is unsupported');
        return v;
      });
      await writeFile(join(dir, 'models.json'), json, {mode: 0o600});
    }
    if (Object.hasOwn(auth, provider)) {
      const credential = auth[provider];
      if (!credential || typeof credential !== 'object' || Array.isArray(credential))
        throw Error('Invalid Pi credential');
      if (credential.type === 'api_key') {
        if (typeof credential.key !== 'string' || !credential.key.trim()) throw Error('Invalid Pi API key');
        credential.key = forwardKey(credential.key, env, 'PI_REVIEW_AUTH_KEY');
      }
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
      child.send({...model, prompt, purpose}, (err: Error | null) => {
        if (err) stop();
      });
    });
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
}
