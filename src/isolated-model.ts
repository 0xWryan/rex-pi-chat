import {fork} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {agentDir} from './agent-dir.js';
import {tr} from './locale.js';
import {cleanText} from './text.js';

// Symbols stay out of IPC JSON.
export const route = Symbol('isolated route');
export type IsolatedModel = {provider: string; id: string; [route]?: {digest: string; origin?: string}};

export const modelKey = ({provider, id}: IsolatedModel) => JSON.stringify([provider, id]);
export const modelLabel = ({provider, id}: IsolatedModel) => provider + '/' + id;

const secret =
  /-----BEGIN [^\n]*PRIVATE KEY-----|\b(?:sk-|gh[pousr]_|github_pat_|AIza|AKIA)[\w-]{12,}|\bBearer\s+[\w.~+/-]{8,}|\b(?:password|api[_-]?key|authorization|access_token|token)["']?[ \t]*[:=][ \t]*(?:"[^"\r\n]{8,}"|'[^'\r\n]{8,}'|\x60[^\x60\r\n]{8,}\x60|(?=[a-z0-9_+/-]*\d)[a-z0-9_+/-]{8,}[ \t]*$)/im;

export function sanitized(value: string) {
  return cleanText(value)
    .split('\n')
    .map((l) =>
      secret.test(l.replace(/\\(["'])/g, '$1'))
        ? '[redacted]'
        : l.replace(/\bBearer\s+[^\s"',}]+/gi, 'Bearer ***'),
    )
    .join('\n');
}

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

export async function bindRoutes(models: IsolatedModel[]) {
  const providers = (await config('models.json')).providers ?? {};
  const auth = await config('auth.json');
  return models.map((model): IsolatedModel => {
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

export function isolatedEnvironment(dir: string, provider: string, source: NodeJS.ProcessEnv = process.env) {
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

// Resolve $VAR and ${VAR} template references under private aliases so configuration
// never matches bare literal keys or sets Node startup flags.
function forwardTemplate(value: string, env: Record<string, string>, aliases: Map<string, string>) {
  let out = '';
  let i = 0;
  while (i < value.length) {
    const dollar = value.indexOf('$', i);
    if (dollar < 0) return out + value.slice(i);
    out += value.slice(i, dollar);
    const next = value[dollar + 1];
    if (next === '$' || next === '!') {
      out += '$' + next;
      i = dollar + 2;
      continue;
    }
    let name: string | undefined;
    let end = dollar + 1;
    if (next === '{') {
      const close = value.indexOf('}', dollar + 2);
      const inner = close > dollar + 2 ? value.slice(dollar + 2, close) : '';
      if (close > dollar + 2 && /^[a-zA-Z_]\w*$/.test(inner)) {
        name = inner;
        end = close + 1;
      }
    } else {
      const match = value.slice(dollar + 1).match(/^[a-zA-Z_]\w*/);
      if (match) {
        name = match[0];
        end = dollar + 1 + name.length;
      }
    }
    if (name && Object.hasOwn(process.env, name) && process.env[name]) {
      let alias = aliases.get(name);
      if (!alias) {
        alias = 'PI_ISOLATED_VAR_' + aliases.size;
        aliases.set(name, alias);
        env[alias] = process.env[name]!;
      }
      out += '${' + alias + '}';
    } else {
      out += value.slice(dollar, end);
    }
    i = end;
  }
  return out;
}

function forwardHeaders(headers: unknown, env: Record<string, string>, aliases: Map<string, string>) {
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return;
  for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
    if (typeof v === 'string') (headers as Record<string, unknown>)[k] = forwardTemplate(v, env, aliases);
  }
}

export async function askPi(model: IsolatedModel, prompt: string, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  const dir = await mkdtemp(join(tmpdir(), 'pi-chat-side-'));
  try {
    const {provider} = model;
    const env = isolatedEnvironment(dir, provider);
    const aliases = new Map<string, string>();
    const models = (await config('models.json')).providers ?? {};
    const auth = await config('auth.json');
    const selected = Object.hasOwn(models, provider) ? models[provider] : undefined;
    if (model[route]?.digest !== routeDigest(provider, model.id, selected, auth))
      throw Error(
        tr(
          '模型配置已变化，请重新打开并新建追问',
          'Model configuration changed. Reopen and start a new thread.',
        ),
      );
    if (selected) {
      if (typeof selected.apiKey === 'string')
        selected.apiKey = forwardTemplate(selected.apiKey, env, aliases);
      forwardHeaders(selected.headers, env, aliases);
      if (Array.isArray(selected.models)) {
        for (const entry of selected.models) {
          if (entry && typeof entry === 'object') forwardHeaders(entry.headers, env, aliases);
        }
      }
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
        const hasEnv =
          credential.env !== undefined &&
          credential.env !== null &&
          typeof credential.env === 'object' &&
          !Array.isArray(credential.env) &&
          Object.values(credential.env).every((v) => typeof v === 'string');
        if (credential.env !== undefined && !hasEnv) throw Error('Invalid Pi credential');
        if (credential.key !== undefined) {
          if (typeof credential.key !== 'string' || !credential.key.trim()) throw Error('Invalid Pi API key');
          if (credential.key.trimStart().startsWith('!')) throw Error('Shell credentials unsupported');
          credential.key = forwardTemplate(credential.key, env, aliases);
        } else if (!hasEnv) {
          throw Error('Invalid Pi API key');
        }
        if (hasEnv) {
          for (const v of Object.values(credential.env as Record<string, string>)) {
            if (v.trimStart().startsWith('!')) throw Error('Shell credentials unsupported');
          }
        }
      }
      if (credential.type === 'oauth' && !(credential.expires > Date.now() + 600000))
        throw Error('Refresh Pi login before asking');
      if (typeof credential.key === 'string' && credential.key.trimStart().startsWith('!'))
        throw Error('Shell credentials unsupported');
      await writeFile(join(dir, 'auth.json'), JSON.stringify({[provider]: credential}), {mode: 0o600});
    }
    signal.throwIfAborted();
    return await new Promise<string>((resolve, reject) => {
      const child = fork(new URL('./isolated-model-worker.js', import.meta.url), [], {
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
        else reject(Error(reply?.error ?? 'Isolated worker exited without a response'));
      });
      child.send({...model, prompt}, (err: Error | null) => {
        if (err) stop();
      });
    });
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
}
