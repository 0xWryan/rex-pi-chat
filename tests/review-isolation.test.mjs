import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtemp, writeFile, rm, readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {reviewPi} from '../dist/review-adapters.js';

test('Pi review sends only the packet to a local model, without tools, ambient instructions or session history', async (t) => {
  const d = await mkdtemp(join(tmpdir(), 'review-fixture-'));
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = d;
  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    requests.push(JSON.parse(raw));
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
          apiKey: 'dummy',
          models: [{id: 'fixture', name: 'fixture', contextWindow: 32000, maxTokens: 4096}],
        },
      },
    }),
  );
  const model = {provider: 'local', id: 'fixture'};
  assert.equal(await reviewPi(model, 'packet ' + join(d, 'AGENTS.md'), AbortSignal.timeout(15000)), 'OK');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].tools?.length ?? 0, 0);
  assert.equal(requests[0].messages.length, 2);
  assert.doesNotMatch(JSON.stringify(requests), /PRIVATE_MARKER/);
  assert.deepEqual((await readdir(d)).sort(), ['AGENTS.md', 'models.json']);
  await assert.rejects(reviewPi(model, 'STALL', AbortSignal.timeout(1000)), {name: 'TimeoutError'});
});
