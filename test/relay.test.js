// Runs the relay against a fake Claude on a local port. No key, no network, no cost.
//   node --test test/
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

let lastBody = null, reply = null;
const fake = http.createServer(async (req, res) => {
  let b = ''; for await (const c of req) b += c; lastBody = JSON.parse(b);
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ usage: { input_tokens: 100, output_tokens: 50 }, content: [{ type: 'tool_use', name: lastBody.tool_choice.name, input: reply }] }));
});
await new Promise(r => fake.listen(0, r));
process.env.WQ_UPSTREAM = `http://127.0.0.1:${fake.address().port}/v1/messages`;
process.env.ANTHROPIC_API_KEY = 'test-key';
process.env.WQ_DATA = '/tmp/wq-api-test';
process.env.WQ_IP_PER_MIN = '5';
const { server, cleanTurn } = await import('../server.js');
await new Promise(r => server.listen(0, r));
const base = `http://127.0.0.1:${server.address().port}`;
const O = 'https://quest.dibberlab.me';
const post = (path, body, origin = O, ip = '1.1.1.1') => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...(origin ? { origin } : {}), 'cf-connecting-ip': ip }, body: JSON.stringify(body) });

test('a talk turn comes back cleaned', async () => {
  reply = { line: 'Fuck me, it’s the apprentice. 😀 Pay the toll.', mood: 'scheming', act: { type: 'give', what: 'gems', amount: 900 },
    replies: [{ text: 'I have been awake since Tuesday and the toll is a lie.', act: { type: 'pay', amount: 5000, for: 'hint', id: 'cav3' } }, { text: '[falls into the ditch] I MEANT to do that.' }],
    rapport: 9, note: 'paid nothing', end: false, extra: 'dropped' };
  const r = await post('/talk', { speaker: { name: 'Tollkeep' }, said: 'hello', junk: 'x'.repeat(10) });
  assert.equal(r.status, 200);
  const t = await r.json();
  assert.equal(t.line, "Fuck me, it's the apprentice.  Pay the toll.".replace('  ', ' '));
  assert.equal(t.act.amount, 40);
  assert.equal(t.replies.length, 3);
  assert.equal(t.replies[0].act.amount, 200);
  assert.equal(t.rapport, 2);
  assert.equal(t.extra, undefined);
  assert.equal(lastBody.tool_choice.name, 'speak');
  assert.ok(!JSON.parse(lastBody.messages[0].content).junk, 'unknown fields never reach Claude');
  assert.equal(lastBody.system[0].cache_control.type, 'ephemeral');
});

test('a scene keeps its page count or fails', async () => {
  reply = { pages: ['One.', 'Two.'] };
  let r = await post('/scene', { scene: { pages: [['king', 'KING', 'a'], ['wren', 'WREN', 'b']], must: ['far northeast'] } });
  assert.equal(r.status, 200); assert.deepEqual((await r.json()).pages, ['One.', 'Two.']);
  reply = { pages: ['Only one.'] };
  r = await post('/scene', { scene: { pages: [['king', 'KING', 'a'], ['wren', 'WREN', 'b']] } });
  assert.equal(r.status, 502);
});

test('wrong origin, oversize body and rate limit are refused', async () => {
  assert.equal((await post('/talk', {}, 'https://evil.example')).status, 403);
  const big = await fetch(base + '/talk', { method: 'POST', headers: { origin: O, 'cf-connecting-ip': '2.2.2.2' }, body: 'x'.repeat(20000) });
  assert.equal(big.status, 413);
  reply = { line: 'hi', mood: 'warm', act: { type: 'none' }, replies: [], rapport: 0, note: '', end: false };
  let last; for (let i = 0; i < 7; i++) last = await post('/talk', { said: 'x' }, O, '3.3.3.3');
  assert.equal(last.status, 429);
});

test('healthz answers and preflight allows only the game', async () => {
  const h = await fetch(base + '/healthz'); assert.equal(h.status, 200); assert.equal((await h.json()).key, true);
  const hg = await fetch(base + '/healthz', { headers: { origin: O } }); assert.equal(hg.headers.get('access-control-allow-origin'), O, 'the game can read healthz from its page');
  const he = await fetch(base + '/healthz', { headers: { origin: 'https://evil.example' } }); assert.equal(he.headers.get('access-control-allow-origin'), null);
  const p = await fetch(base + '/talk', { method: 'OPTIONS', headers: { origin: O } }); assert.equal(p.status, 204);
  assert.equal(p.headers.get('access-control-allow-origin'), O);
});

test('job replies keep the new quest kinds, a message and a heart flag', () => {
  const t = cleanTurn({ line: 'Take this to my brother.', replies: [{ text: 'I will.', act: { type: 'job', kind: 'deliver', target: 'f:3,4', reward: 999, msg: 'Tell him the debt is paid \u2014 all of it.', heart: true } }, { text: 'No.', act: { type: 'job', kind: 'conquer' } }] });
  assert.equal(t.replies[0].act.kind, 'deliver'); assert.equal(t.replies[0].act.reward, 120); assert.equal(t.replies[0].act.msg, 'Tell him the debt is paid - all of it.'); assert.equal(t.replies[0].act.heart, true);
  assert.equal(t.replies[1].act.kind, 'gems');
});

test('long replies are cut at a word, never mid-word', () => {
  const long = 'I have been awake since the third hole and the fairway has started taking notes about me personally, in a ledger, with a tiny quill, and it reads them aloud to the crows every single evening at dusk';
  const t = cleanTurn({ line: 'x', replies: [{ text: long }, { text: 'b' }, { text: 'c' }] });
  assert.ok(t.replies[0].text.length <= 160 && long.startsWith(t.replies[0].text) && /[ ,]/.test(long[t.replies[0].text.length]));
});

test('cleanTurn fills missing replies and drops bad actions', () => {
  const t = cleanTurn({ line: '', act: { type: 'launch_missiles' }, replies: [{ text: 'ok', act: { type: 'teleport' } }] });
  assert.equal(t.line, '...'); assert.equal(t.act.type, 'none'); assert.equal(t.replies.length, 3); assert.equal(t.replies[0].act, undefined);
});

test.after(() => { server.close(); fake.close(); });
