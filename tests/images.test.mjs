import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {attachment, messagePictures} from '../dist/attachments.js';
import {ImageLayer, inlineImages, placement, transfer} from '../dist/image-layer.js';
import {Transcript} from '../dist/transcript.js';
import {chatRows} from '../dist/views.js';
import {projectFilePath} from '../dist/references.js';

const picture = attachment('demo.png', readFileSync('docs/assets/commands.png'));
const node = (x, y, width, height) => ({
  yogaNode: {
    getComputedLeft: () => x,
    getComputedTop: () => y,
    getComputedWidth: () => width,
    getComputedHeight: () => height,
    getComputedBorder: () => 0,
  },
});
const tile = {picture, large: false, offset: 0, rows: 10, onFailure: () => assert.fail('decode failed')};

test('Kitty image transfers stay within the 4096-byte limit and reconstruct the source', () => {
  for (const length of [4, 4096, 4100, 8192, 9000]) {
    const data = 'a'.repeat(length);
    const packets = [...transfer(12, data).matchAll(/\x1b_G([^;]+);([a-z]+)\x1b\\/g)];
    assert.equal(packets.length, Math.ceil(length / 4096));
    assert.equal(packets.map((p) => p[2]).join(''), data);
    for (const [i, p] of packets.entries()) {
      assert.ok(p[2].length <= 4096);
      assert.equal(p[1], (i ? '' : 'q=2,a=t,f=100,i=12,') + 'm=' + Number(i + 1 < packets.length));
    }
  }
});

test('partially visible pictures crop at both viewport edges without moving the cursor', () => {
  const box = {x: 2, y: 4, width: 48, height: 4};
  const raster = {width: 400, height: 200};
  assert.deepEqual(placement(raster, box, 10, 0), {x: 6, y: 4, args: 'c=40,r=4,x=0,y=0,w=400,h=80'});
  assert.equal(placement(raster, box, 10, 6).args, 'c=40,r=4,x=0,y=120,w=400,h=80');
  assert.equal(placement({width: 400, height: 20}, {...box, height: 2}, 10, 0), undefined);
});

test('decode images off-thread, reuse placements, clear on scroll, reupload on resize and free on exit', async (t) => {
  let output = '';
  const layer = new ImageLayer({
    columns: 100,
    rows: 30,
    write: (chunk) => {
      output += chunk;
    },
  });
  t.after(() => layer.close());
  const detach = layer.add(node(3, 5, 48, 10), tile);
  layer.paint();
  for (let i = 0; i < 150 && !output; i++) await delay(20);
  assert.match(output, /a=t,f=100/);
  assert.match(output, /a=p,C=1/);
  const png = Buffer.from(
    [...output.matchAll(/m=[01];([A-Za-z0-9+/=]+)\x1b\\/g)].map((p) => p[1]).join(''),
    'base64',
  );
  assert.equal(png.readUInt32BE(16), 448);
  output = '';
  layer.paint();
  assert.equal(output, '');
  detach();
  layer.paint();
  assert.match(output, /a=d,d=i/);
  output = '';
  layer.add(node(3, 2, 48, 7), {...tile, offset: 3});
  layer.paint();
  assert.match(output, /a=p,C=1/);
  assert.doesNotMatch(output, /a=t/);
  layer.invalidate();
  layer.paint();
  assert.match(output, /a=t/);
  layer.close();
  assert.match(output, /a=d,d=I/);
});

test('restore user and tool images without exposing base64 in transcript text or unsupported terminals', (t) => {
  const old = process.env.PI_CHAT_IMAGES;
  t.after(() => {
    if (old === undefined) delete process.env.PI_CHAT_IMAGES;
    else process.env.PI_CHAT_IMAGES = old;
  });
  assert.equal(inlineImages({TERM: 'xterm-256color'}), false);
  assert.equal(inlineImages({REX_BLOCK: 'demo'}), true);
  assert.equal(inlineImages({TMUX: 'mux', TERM: 'xterm-kitty'}), false);
  assert.equal(inlineImages({REX_BLOCK: 'demo', PI_CHAT_IMAGES: '0'}), false);
  assert.equal(messagePictures([{type: 'image', data: 'bad'}]), undefined);
  const transcript = new Transcript();
  transcript.reset([
    {role: 'user', content: [picture.image]},
    {role: 'toolResult', toolName: 'read', toolCallId: 'r', content: [picture.image]},
    {role: 'assistant', content: [picture.image]},
  ]);
  const items = transcript.snapshot();
  process.env.PI_CHAT_IMAGES = '1';
  const rows = chatRows(items, 70, new Set());
  assert.equal(rows.filter((row) => row.picture).length, 30);
  assert.ok(rows.every((row) => !row.text.includes('iVBOR')));
  process.env.PI_CHAT_IMAGES = '0';
  assert.ok(chatRows(items, 70, new Set()).every((row) => !row.picture));
});

test('preview paths are restricted to files in the project', async () => {
  assert.match(await projectFilePath('docs', 'assets/commands.png'), /commands\.png$/);
  await assert.rejects(projectFilePath('docs/assets', '../../package.json'));
});

test('corrupt images fall back without preventing a later decode', async (t) => {
  let output = '',
    failed = 0;
  const layer = new ImageLayer({
    columns: 100,
    rows: 30,
    write: (chunk) => {
      output += chunk;
    },
  });
  t.after(() => layer.close());
  const broken = attachment('invalid.png', Buffer.from('89504e470d0a1a0a', 'hex'));
  const detach = layer.add(node(0, 0, 48, 10), {...tile, picture: broken, onFailure: () => failed++});
  layer.paint();
  for (let i = 0; i < 150 && !failed; i++) await delay(20);
  assert.ok(failed);
  assert.equal(output, '');
  detach();
  layer.add(node(0, 0, 48, 10), {
    ...tile,
    picture: attachment('demo.gif', readFileSync('docs/assets/terminal.gif')),
  });
  layer.paint();
  for (let i = 0; i < 150 && !output; i++) await delay(20);
  assert.match(output, /a=p,C=1/);
});

test('evict inactive thumbnails but keep the newest visible image', async (t) => {
  let output = '';
  const layer = new ImageLayer({
    columns: 100,
    rows: 30,
    write: (chunk) => {
      output += chunk;
    },
  });
  t.after(() => layer.close());
  const small = attachment(
    '1.png',
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    ),
  );
  let first;
  for (let i = 0; i < 33; i++) {
    output = '';
    const detach = layer.add(node(0, 0, 48, 10), {...tile, picture: {...small}});
    layer.paint();
    for (let j = 0; j < 500 && !output.includes('a=p,'); j++) await delay(5);
    assert.match(output, /a=p,C=1/);
    if (!i) first = output.match(/a=t,f=100,i=(\d+)/)[1];
    if (i === 32) assert.ok(output.includes('a=d,d=I,i=' + first + ';'));
    detach();
    layer.paint();
  }
});
