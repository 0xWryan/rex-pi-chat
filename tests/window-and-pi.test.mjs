import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import test from 'node:test';
import {currentRequest, delegationPrompt} from '../dist/delegation.js';
import {attachmentMarker} from '../dist/text.js';
import {slashItems} from '../dist/command-palette.js';
import {commandByName} from '../dist/commands.js';
import extension from '../dist/orchestrator-extension.js';
import {PeerServer} from '../dist/peer-bus.js';
import {peerChoices} from '../dist/peer-menu.js';
import {runPiWorker} from '../dist/pi-worker.js';

test('one visible window command, old aliases stay executable, menu navigation is inert', () => {
  const names = slashItems([{name: 'peer', source: 'extension'}], false).map((c) => c.command);
  assert.ok(names.includes('/window'));
  for (const name of ['/claude', '/codex', '/peer', '/peers', '/peer-to-peer']) {
    assert.ok(commandByName.has(name));
    assert.ok(!names.includes(name));
  }
  let menu;
  let renamed = false;
  const choices = peerChoices([{name: 'other', id: 'abc', cwd: '/other', phase: 'ready'}], {
    chat: {options: {cwd: '/here'}},
    selfName: 'local',
    listenStatus: 'disabled',
    noListener: 'off',
    rename: () => {
      renamed = true;
    },
    showOptions: (kind, options) => {
      menu = {kind, options};
    },
  });
  assert.equal(choices[0].label, '@local');
  choices[0].action();
  assert.equal(renamed, true);
  choices[1].action();
  assert.equal(menu.kind, 'actions');
  assert.equal(menu.options.length, 3);
  menu.options[1].action();
  assert.equal(menu.kind, 'handoff');
  assert.match(menu.options[0].label, /只预填|Prefill/);
  assert.match(menu.options[1].label, /请求执行|request execution/);
});

test('handoff menu sends drafts by default and only requests execution explicitly', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'window-menu-'));
  const requests = [];
  const peer = new PeerServer(
    {name: 'review', cwd: dir, peersDir: dir},
    {
      authorize: async (req) => {
        requests.push(req);
        return true;
      },
      onHandoff: async () => ({ok: true}),
    },
  );
  t.after(async () => {
    await peer.close();
    await rm(dir, {recursive: true, force: true});
  });
  await peer.start();
  for (const index of [0, 1]) {
    let options;
    const finished = new Promise((resolve, reject) => {
      const choices = peerChoices([peer.getInfo()], {
        chat: {options: {cwd: dir}, snapshot: () => ({items: []})},
        selfName: 'author',
        showOptions: (_, items) => {
          options = items;
        },
        showFeedback: (text, kind) => (kind === 'success' ? resolve() : reject(new Error(text))),
      });
      choices[1].action();
      options[1].action();
      assert.equal(requests.length, index);
      options[index].action();
    });
    await finished;
    assert.equal(requests[index].type, 'handoff');
    assert.equal(requests[index].autoSend, Boolean(index));
  }
});

test('Pi worker respects pre-cancellation and missing models', async () => {
  const base = {task: 'read', runId: 'test', tools: [], onProgress: () => {}};
  assert.equal((await runPiWorker({...base, signal: AbortSignal.abort()})).status, 'stopped');
  assert.equal((await runPiWorker(base)).status, 'failed');
});

test(
  'bundled Pi receives only the delegated task and allowed read tools, without a window',
  {timeout: 20000},
  async (t) => {
    const cwd = await mkdtemp(join(tmpdir(), 'pi-review-'));
    const requests = [];
    const server = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      requests.push(JSON.parse(body));
      res.writeHead(200, {'content-type': 'text/event-stream'});
      const chunk = {
        id: 'test',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'review',
        choices: [{index: 0, delta: {role: 'assistant', content: 'review result'}, finish_reason: null}],
      };
      res.write('data: ' + JSON.stringify(chunk) + '\n\n');
      chunk.choices = [{index: 0, delta: {}, finish_reason: 'stop'}];
      res.end('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const vars = {
      PI_CODING_AGENT_DIR: cwd,
      PI_CHAT_PI_EXECUTABLE: resolve('node_modules/.bin/pi'),
      PI_OFFLINE: '1',
      HOME: cwd,
    };
    for (const [key, value] of Object.entries(vars)) {
      const old = process.env[key];
      process.env[key] = value;
      t.after(() => {
        if (old === undefined) delete process.env[key];
        else process.env[key] = old;
      });
    }
    t.after(async () => {
      server.close();
      await rm(cwd, {recursive: true, force: true});
    });
    await writeFile(
      join(cwd, 'models.json'),
      JSON.stringify({
        providers: {
          fixture: {
            baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1',
            api: 'openai-completions',
            apiKey: 'local-fixture',
            models: [{id: 'review', name: 'review', contextWindow: 32000, maxTokens: 1024}],
          },
        },
      }),
    );
    const tools = new Map();
    extension({
      registerTool: (tool) => tools.set(tool.name, tool),
      getActiveTools: () => ['read', 'bash', 'write', 'orchestrate_agents'],
    });
    const controller = new AbortController();
    t.after(() => controller.abort());
    const original = '@pi 核查这一点。\n\t请给出证据。';
    const sessionManager = {
      getLeafEntry: () => ({type: 'message', message: {role: 'user', content: original}}),
    };
    const result = await tools
      .get('orchestrate_agents')
      .execute(
        'test',
        {target: 'pi', task: 'Review unique task', context: {facts: 'Confirmed decision'}},
        controller.signal,
        undefined,
        {cwd, sessionManager, model: {id: 'review', provider: 'fixture'}, hasUI: false},
      );
    const [worker] = result.details.results;
    assert.equal(worker.status, 'done', worker.error);
    assert.equal(worker.output, 'review result');
    assert.equal(worker.target, 'pi');
    assert.equal(worker.task, 'Review unique task');
    assert.ok(worker.delegatedPrompt.endsWith(original));
    assert.match(worker.delegatedPrompt, /Confirmed decision/);
    assert.equal(requests.length, 1);
    assert.deepEqual(
      requests[0].tools.map((item) => item.function.name),
      ['read'],
    );
    assert.equal(requests[0].messages.filter((m) => m.role === 'user').length, 1);
    assert.match(JSON.stringify(requests[0].messages.at(-1)), /Review unique task/);
  },
);

test('current user text stays bound to the active branch and excludes unrelated data', () => {
  const original = '请让@pi 检查这个函数。\n  保留  排版';
  const text = original + '\n\n' + attachmentMarker + '[{"name":"private","content":"hidden"}]';
  const user = {
    type: 'message',
    message: {
      role: 'user',
      content: [
        {type: 'text', text},
        {type: 'image', data: 'private'},
      ],
    },
  };
  const current = currentRequest({
    getLeafEntry: () => ({type: 'message', message: {role: 'assistant'}, parentId: 'u'}),
    getEntry: (id) => {
      assert.equal(id, 'u');
      return user;
    },
  });
  assert.equal(current, original);
  const task = 'Review';
  assert.ok(delegationPrompt({task, target: 'pi'}, current).endsWith(original));
  assert.equal(delegationPrompt({task, target: 'peer'}, current), task);
  assert.equal(delegationPrompt({task, target: 'codex'}, current), task);
  assert.equal(delegationPrompt({task, target: 'pi'}, 'user@pi.com @pi.ts @pi-helper'), task);
  assert.equal(currentRequest({getLeafEntry: () => undefined}), '');
});

test('parallel CLI prompts carry the exact current request and only their own summaries', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'pi-delegation-'));
  t.after(() => rm(cwd, {recursive: true, force: true}));
  const vars = {
    PI_CHAT_CLAUDE_BIN: join(cwd, 'claude'),
    PI_CHAT_CODEX_BIN: join(cwd, 'codex'),
    PI_CODING_AGENT_DIR: cwd,
  };
  for (const [key, value] of Object.entries(vars)) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    });
  }
  for (const name of ['claude', 'codex']) {
    await writeFile(
      join(cwd, name),
      [
        '#!' + process.execPath,
        'const fs=require("node:fs");',
        'fs.writeFileSync("' +
          name +
          '.json",JSON.stringify({args:process.argv.slice(2),text:fs.readFileSync(0,"utf8")}));',
        name === 'claude'
          ? 'console.log(JSON.stringify({type:"result",subtype:"success",result:"review"}));'
          : 'console.log(JSON.stringify({type:"turn.completed"}));',
      ].join('\n'),
      {mode: 0o700},
    );
  }
  const {SessionManager} = await import('@earendil-works/pi-coding-agent');
  const sessionManager = SessionManager.inMemory(cwd);
  const original = '@claude @codex 各自独立审查\n  不改代码';
  for (const content of ['private previous turn', original])
    sessionManager.appendMessage({role: 'user', content, timestamp: Date.now()});
  const tasks = ['claude', 'codex'].map((target) => ({
    target,
    task: 'Review ' + target,
    context: {
      facts: 'Known fact',
      constraints: 'Read only',
      references: target + '.ts',
    },
  }));
  const tools = new Map();
  extension({registerTool: (tool) => tools.set(tool.name, tool)});
  const result = await tools
    .get('orchestrate_agents')
    .execute('batch', {tasks}, undefined, undefined, {cwd, sessionManager});
  for (const worker of result.details.results) {
    assert.equal(worker.status, 'done', worker.error);
    const {text, args} = JSON.parse(await readFile(join(cwd, worker.target + '.json'), 'utf8'));
    assert.equal(text, worker.delegatedPrompt);
    assert.equal(worker.task, 'Review ' + worker.target);
    assert.ok(text.endsWith(original));
    assert.ok(text.includes('Known fact') && text.includes('Read only'));
    assert.ok(text.includes(worker.target + '.ts'));
    assert.ok(!text.includes((worker.target === 'claude' ? 'codex' : 'claude') + '.ts'));
    assert.ok(!text.includes('private previous turn'));
    assert.ok(!args.join(' ').includes(original));
  }
});
