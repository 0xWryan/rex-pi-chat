import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtemp, writeFile, rm, readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {askPi, bindRoutes, isolatedEnvironment, route, sanitized} from '../dist/isolated-model.js';

test('isolated model environment forwards network settings and only selected provider keys', () => {
  const source = {
    HTTPS_PROXY: 'test',
    http_proxy: 'test',
    NO_PROXY: 'localhost',
    NODE_EXTRA_CA_CERTS: '/example',
    SSL_CERT_FILE: '/ca',
    GEMINI_API_KEY: 'google',
    COPILOT_GITHUB_TOKEN: 'copilot',
    NODE_OPTIONS: 'ignored',
    GH_TOKEN: 'unrelated',
  };
  const env = isolatedEnvironment('/sandbox', 'google', source);
  for (const name of [
    'HTTPS_PROXY',
    'http_proxy',
    'NO_PROXY',
    'NODE_EXTRA_CA_CERTS',
    'SSL_CERT_FILE',
    'GEMINI_API_KEY',
  ])
    assert.equal(env[name], source[name]);
  for (const name of ['NODE_OPTIONS', 'GH_TOKEN', 'COPILOT_GITHUB_TOKEN']) assert.equal(env[name], undefined);
  assert.equal(isolatedEnvironment('/sandbox', 'github-copilot', source).COPILOT_GITHUB_TOKEN, 'copilot');
});

test('isolated Pi ask sends only the packet to a local model, without tools, ambient instructions or session history', async (t) => {
  const d = await mkdtemp(join(tmpdir(), 'isolated-fixture-'));
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = d;
  const requests = [];
  const auth = [];
  const oldKey = process.env.ISOLATED_FIXTURE_CUSTOM;
  process.env.ISOLATED_FIXTURE_CUSTOM = 'mock-value';
  t.after(() => {
    if (oldKey === undefined) delete process.env.ISOLATED_FIXTURE_CUSTOM;
    else process.env.ISOLATED_FIXTURE_CUSTOM = oldKey;
  });
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    requests.push(JSON.parse(raw));
    auth.push(req.headers.authorization);
    if (raw.includes('STALL')) return;
    res.writeHead(200, {'content-type': 'text/event-stream'});
    for (const choice of [
      {delta: {role: 'assistant', content: 'OK'}, finish_reason: null},
      {delta: {}, finish_reason: 'stop'},
    ])
      res.write(
        'data: ' +
          JSON.stringify({
            id: 'local',
            object: 'chat.completion.chunk',
            model: 'fixture',
            choices: [{index: 0, ...choice}],
          }) +
          '\n\n',
      );
    res.end('data: [DONE]\n\n');
  });
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    await rm(d, {recursive: true, force: true});
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  await writeFile(join(d, 'AGENTS.md'), 'PRIVATE_MARKER');
  await writeFile(
    join(d, 'models.json'),
    JSON.stringify({
      providers: {
        local: {
          baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1',
          api: 'openai-completions',
          models: [{id: 'fixture', name: 'fixture', contextWindow: 65536, maxTokens: 4096}],
        },
      },
    }),
  );
  const target = {provider: 'local', id: 'fixture'};
  await writeFile(join(d, 'auth.json'), JSON.stringify({local: null}));
  const [invalid] = await bindRoutes([target]);
  await assert.rejects(askPi(invalid, 'test', AbortSignal.timeout(5000)), /Invalid Pi credential/);
  await writeFile(
    join(d, 'auth.json'),
    JSON.stringify({local: {type: 'api_key', key: '$ISOLATED_FIXTURE_CUSTOM'}}),
  );
  await assert.rejects(askPi(invalid, 'test', AbortSignal.timeout(5000)), /配置已变化|configuration changed/);
  const [model] = await bindRoutes([target]);
  assert.deepEqual(JSON.parse(JSON.stringify(model)), target);
  assert.equal(
    await askPi(model, 'packet ' + join(d, 'AGENTS.md') + 'x'.repeat(80 * 1024), AbortSignal.timeout(15000)),
    'OK',
  );
  assert.equal(auth[0], 'Bearer mock-value');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].tools?.length ?? 0, 0);
  assert.equal(requests[0].messages.length, 2);
  assert.doesNotMatch(JSON.stringify(requests), /PRIVATE_MARKER/);
  assert.deepEqual((await readdir(d)).sort(), ['AGENTS.md', 'auth.json', 'models.json']);
  await assert.rejects(askPi(model, 'STALL', AbortSignal.timeout(1000)), {name: 'TimeoutError'});
  const count = requests.length;
  await writeFile(
    join(d, 'models.json'),
    JSON.stringify({providers: {local: {baseUrl: 'http://127.0.0.1:' + server.address().port + '/changed'}}}),
  );
  await assert.rejects(
    askPi(model, 'sample question', AbortSignal.timeout(5000)),
    /配置已变化|configuration changed/,
  );
  assert.equal(requests.length, count);
  await writeFile(
    join(d, 'models.json'),
    JSON.stringify({
      providers: {
        local: {
          baseUrl: 'https://default.invalid',
          models: [{id: 'fixture', baseUrl: 'https://user@custom.invalid/private?x=y'}],
        },
      },
    }),
  );
  assert.equal((await bindRoutes([target]))[0][route].origin, 'https://custom.invalid');
});

test('isolated Pi ask forwards template apiKey/headers without leaking bare host env vars', async (t) => {
  const d = await mkdtemp(join(tmpdir(), 'isolated-headers-'));
  const oldDir = process.env.PI_CODING_AGENT_DIR;
  const oldKey = process.env.ISOLATED_TPL_KEY;
  const oldHeader = process.env.ISOLATED_TPL_HEADER;
  const oldModelHeader = process.env.ISOLATED_TPL_MODEL_HEADER;
  const oldCollision = process.env.ISOLATED_LITERAL_COLLISION;
  process.env.PI_CODING_AGENT_DIR = d;
  process.env.ISOLATED_TPL_KEY = 'secret-key';
  process.env.ISOLATED_TPL_HEADER = 'gw-token';
  process.env.ISOLATED_TPL_MODEL_HEADER = 'model-token';
  process.env.ISOLATED_LITERAL_COLLISION = 'MUST_NOT_LEAK';
  const seenHeaders = [];
  const server = createServer(async (req, res) => {
    for await (const _ of req) {
      /* drain */
    }
    seenHeaders.push(req.headers);
    res.writeHead(200, {'content-type': 'text/event-stream'});
    res.write(
      'data: ' +
        JSON.stringify({
          id: 'local',
          object: 'chat.completion.chunk',
          model: 'fixture',
          choices: [{index: 0, delta: {role: 'assistant', content: 'OK'}, finish_reason: null}],
        }) +
        '\n\n',
    );
    res.write(
      'data: ' +
        JSON.stringify({
          id: 'local',
          object: 'chat.completion.chunk',
          model: 'fixture',
          choices: [{index: 0, delta: {}, finish_reason: 'stop'}],
        }) +
        '\n\n',
    );
    res.end('data: [DONE]\n\n');
  });
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    for (const [k, v] of [
      ['PI_CODING_AGENT_DIR', oldDir],
      ['ISOLATED_TPL_KEY', oldKey],
      ['ISOLATED_TPL_HEADER', oldHeader],
      ['ISOLATED_TPL_MODEL_HEADER', oldModelHeader],
      ['ISOLATED_LITERAL_COLLISION', oldCollision],
    ]) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await rm(d, {recursive: true, force: true});
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = 'http://127.0.0.1:' + server.address().port + '/v1';
  const target = {provider: 'local', id: 'fixture'};

  // Bare literal key matching a host env var name must stay literal and never leak the env value.
  await writeFile(
    join(d, 'models.json'),
    JSON.stringify({
      providers: {
        local: {
          baseUrl,
          api: 'openai-completions',
          apiKey: 'ISOLATED_LITERAL_COLLISION',
          models: [{id: 'fixture', name: 'fixture', contextWindow: 65536, maxTokens: 4096}],
        },
      },
    }),
  );
  const [bare] = await bindRoutes([target]);
  assert.equal(await askPi(bare, 'ping', AbortSignal.timeout(15000)), 'OK');
  assert.equal(seenHeaders[0].authorization, 'Bearer ISOLATED_LITERAL_COLLISION');

  // Template apiKey + provider/model headers resolve $VAR / ${VAR}, while $$ stays literal.
  await writeFile(
    join(d, 'models.json'),
    JSON.stringify({
      providers: {
        local: {
          baseUrl,
          api: 'openai-completions',
          apiKey: 'tok-${ISOLATED_TPL_KEY}',
          headers: {'x-gw': 'hdr-$ISOLATED_TPL_HEADER', 'x-esc': '$$ISOLATED_LITERAL_COLLISION'},
          models: [
            {
              id: 'fixture',
              name: 'fixture',
              contextWindow: 65536,
              maxTokens: 4096,
              headers: {'x-model': '${ISOLATED_TPL_MODEL_HEADER}'},
            },
          ],
        },
      },
    }),
  );
  const [templated] = await bindRoutes([target]);
  assert.equal(await askPi(templated, 'ping', AbortSignal.timeout(15000)), 'OK');
  assert.equal(seenHeaders[1].authorization, 'Bearer tok-secret-key');
  assert.equal(seenHeaders[1]['x-gw'], 'hdr-gw-token');
  assert.equal(seenHeaders[1]['x-esc'], '$ISOLATED_LITERAL_COLLISION');
  assert.equal(seenHeaders[1]['x-model'], 'model-token');

  // auth.json api_key credentials with env are allowed, while shell commands are rejected.
  await writeFile(join(d, 'auth.json'), JSON.stringify({local: {type: 'api_key', env: {CUSTOM: '!whoami'}}}));
  const [badEnv] = await bindRoutes([target]);
  await assert.rejects(askPi(badEnv, 'ping', AbortSignal.timeout(5000)), /Shell credentials unsupported/);
  await writeFile(
    join(d, 'auth.json'),
    JSON.stringify({local: {type: 'api_key', key: '$CUSTOM', env: {CUSTOM: 'from-auth-env'}}}),
  );
  const [goodEnv] = await bindRoutes([target]);
  assert.equal(await askPi(goodEnv, 'ping', AbortSignal.timeout(15000)), 'OK');
  assert.equal(seenHeaders[2].authorization, 'Bearer from-auth-env');
  // env-only api_key credentials pass isolated-model validation (not rejected as "Invalid Pi API key").
  await writeFile(
    join(d, 'auth.json'),
    JSON.stringify({local: {type: 'api_key', env: {CUSTOM: 'env-only'}}}),
  );
  const [envOnly] = await bindRoutes([target]);
  await assert.rejects(askPi(envOnly, 'ping', AbortSignal.timeout(15000)), /Incomplete model response/);
});

test('sanitized strips ANSI escapes and redacts credentials without harming code identifiers', () => {
  const code =
    'const opts = {apiKey: foo.apiKey, password: bar(), authorization: headerValue, access_token: tokenData};';
  assert.equal(sanitized(code), code);
  assert.equal(sanitized('\x1b[31mplain line\x1b[0m'), 'plain line');
  assert.equal(sanitized('const opts = {password: "example-value"};'), '[redacted]');
  assert.equal(sanitized('{\\"password\\": \\"example-value\\"}'), '[redacted]');
  assert.equal(sanitized('-----BEGIN PRIVATE KEY-----'), '[redacted]');
  assert.equal(sanitized('Authorization: Bearer short'), 'Authorization: Bearer ***');
  assert.equal(sanitized('Authorization: Bearer longtoken12345'), '[redacted]');
});
