import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtemp, writeFile, rm, readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {bindRoutes, reviewPi, reviewEnvironment, route} from '../dist/review-adapters.js';
import {uniqueModels} from '../dist/review-sources.js';

test('review environment forwards network settings and only selected provider keys', () => {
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
  const env = reviewEnvironment('/sandbox', 'google', source);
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
  assert.equal(reviewEnvironment('/sandbox', 'github-copilot', source).COPILOT_GITHUB_TOKEN, 'copilot');
});

test('Pi review sends only the packet to a local model, without tools, ambient instructions or session history', async (t) => {
  const d = await mkdtemp(join(tmpdir(), 'review-fixture-'));
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = d;
  const requests = [];
  const auth = [];
  const oldKey = process.env.REVIEW_FIXTURE_CUSTOM;
  process.env.REVIEW_FIXTURE_CUSTOM = 'mock-value';
  t.after(() => {
    if (oldKey === undefined) delete process.env.REVIEW_FIXTURE_CUSTOM;
    else process.env.REVIEW_FIXTURE_CUSTOM = oldKey;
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
  await assert.rejects(reviewPi(invalid, 'test', AbortSignal.timeout(5000)), /Invalid Pi credential/);
  await writeFile(
    join(d, 'auth.json'),
    JSON.stringify({local: {type: 'api_key', key: '$REVIEW_FIXTURE_CUSTOM'}}),
  );
  await assert.rejects(
    reviewPi(invalid, 'test', AbortSignal.timeout(5000)),
    /配置已变化|configuration changed/,
  );
  const [model] = uniqueModels(await bindRoutes([target]));
  assert.deepEqual(JSON.parse(JSON.stringify(model)), target);
  assert.equal(
    await reviewPi(
      model,
      'packet ' + join(d, 'AGENTS.md') + 'x'.repeat(80 * 1024),
      AbortSignal.timeout(15000),
    ),
    'OK',
  );
  assert.equal(auth[0], 'Bearer mock-value');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].tools?.length ?? 0, 0);
  assert.equal(requests[0].messages.length, 2);
  assert.doesNotMatch(JSON.stringify(requests), /PRIVATE_MARKER/);
  assert.deepEqual((await readdir(d)).sort(), ['AGENTS.md', 'auth.json', 'models.json']);
  await assert.rejects(reviewPi(model, 'STALL', AbortSignal.timeout(1000)), {name: 'TimeoutError'});
  const count = requests.length;
  await writeFile(
    join(d, 'models.json'),
    JSON.stringify({providers: {local: {baseUrl: 'http://127.0.0.1:' + server.address().port + '/changed'}}}),
  );
  await assert.rejects(
    reviewPi(model, 'sample diff', AbortSignal.timeout(5000)),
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
