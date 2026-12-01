// wren-quest-api: the relay between Wren Quest (a static page) and Claude.
// The page sends a scene; the relay adds the fixed instructions (bible.js), asks Claude for one turn of
// conversation (or a rewritten story scene) through a forced tool call, checks the answer, and returns it.
// It keeps the API key, caps spending per day and per visitor, and answers only the game's two requests.
import http from 'node:http';
import fs from 'node:fs';
import { BIBLE } from './bible.js';

const env = process.env;
const CFG = {
  port: +(env.PORT || 3070),
  key: env.ANTHROPIC_API_KEY || '',
  keyFile: env.WQ_KEY_FILE || '/secrets/env',   // ANTHROPIC_API_KEY=... pasted on the droplet; read when the env has none
  model: env.WQ_MODEL || 'claude-haiku-5-5',
  sceneModel: env.WQ_SCENE_MODEL || env.WQ_MODEL || 'claude-haiku-5-5',
  upstream: env.WQ_UPSTREAM || 'https://api.anthropic.com/v1/messages',
  origins: (env.WQ_ORIGINS || 'https://quest.dibberlab.me').split(',').map(s => s.trim()).filter(Boolean),
  dailyTokens: +(env.WQ_DAILY_TOKENS || 4000000),   // all visitors together, per UTC day
  ipPerMin: +(env.WQ_IP_PER_MIN || 24),
  ipPerDay: +(env.WQ_IP_PER_DAY || 600),
  timeoutMs: +(env.WQ_TIMEOUT_MS || 15000),
  dataDir: env.WQ_DATA || '/data',
};

// ---------- the two tools Claude must answer with -------------------------------------------------
const ACT = ['none', 'give', 'hint', 'steal', 'fight', 'duel', 'leave'];
const RACT = ['none', 'pay', 'job', 'fight', 'duel', 'leave'];
const MOODS = ['warm', 'wary', 'hostile', 'amused', 'sad', 'scheming', 'awed', 'bored', 'drunk', 'afraid'];
const SPEAK = {
  name: 'speak',
  description: 'One turn of the conversation: what the character says now, what they do, and three replies for Wren.',
  input_schema: {
    type: 'object',
    required: ['line', 'mood', 'replies', 'act', 'rapport', 'note', 'end'],
    properties: {
      line: { type: 'string', description: 'What the character says now (max 240 chars).' },
      mood: { type: 'string', enum: MOODS },
      act: {
        type: 'object', required: ['type'],
        properties: {
          type: { type: 'string', enum: ACT },
          what: { type: 'string', enum: ['gems', 'heal', 'bombs', 'potion', 'elixir'] },
          amount: { type: 'integer' }, id: { type: 'string' },
        },
      },
      replies: {
        type: 'array', minItems: 3, maxItems: 3,
        items: {
          type: 'object', required: ['text'],
          properties: {
            text: { type: 'string', description: 'What Wren says (max 80 chars).' },
            act: {
              type: 'object', required: ['type'],
              properties: {
                type: { type: 'string', enum: RACT },
                amount: { type: 'integer' }, for: { type: 'string', enum: ['hint', 'item', 'favor'] },
                id: { type: 'string' }, item: { type: 'string' },
                kind: { type: 'string', enum: ['deliver', 'find', 'fetch', 'clear', 'visit', 'gems'] }, target: { type: 'string' }, reward: { type: 'integer' },
                msg: { type: 'string' }, heart: { type: 'boolean' },
              },
            },
          },
        },
      },
      rapport: { type: 'integer', minimum: -2, maximum: 2 },
      note: { type: 'string' },
      end: { type: 'boolean' },
      soul: {
        type: 'object', properties: { name: { type: 'string' }, title: { type: 'string' }, gist: { type: 'string' } },
      },
    },
  },
};
const SCENE = {
  name: 'scene',
  description: 'The story scene rewritten page by page, same speakers in the same order.',
  input_schema: {
    type: 'object', required: ['pages'],
    properties: { pages: { type: 'array', items: { type: 'string' } } },
  },
};

// ---------- small helpers --------------------------------------------------------------------------
const clip = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const int = (v, lo, hi, d = 0) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : d; };
const day = () => new Date().toISOString().slice(0, 10);

// Plain-text cleanup for the 8-bit font: straight quotes, no emoji or symbols it can't draw.
// cut at a word boundary, never mid-word (Wren's replies used to lose their last word)
function words(s, n) { if (s.length <= n) return s; const k = s.lastIndexOf(' ', n); return (k > n * 0.6 ? s.slice(0, k) : s.slice(0, n)).replace(/[\s,;:-]+$/, ''); }
function plain(s, n) {
  return words(clip(String(s || '')
    .replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-').replace(/…/g, '...')
    .replace(/[^\x20-\x7e]/g, ''), 2000), n);
}

// Prune a scene sent by the page: only known fields, every string capped, so the relay can't be used as a
// general-purpose chatbot with a giant prompt.
function cleanScene(b) {
  const o = {};
  const walk = (v, depth) => {
    if (depth > 4) return undefined;
    if (typeof v === 'string') return clip(v, 400);
    if (typeof v === 'number' || typeof v === 'boolean') return v;
    if (Array.isArray(v)) return v.slice(0, 12).map(x => walk(x, depth + 1));
    if (v && typeof v === 'object') { const r = {}; for (const k of Object.keys(v).slice(0, 30)) r[clip(k, 30)] = walk(v[k], depth + 1); return r; }
    return undefined;
  };
  for (const k of ['speaker', 'memory', 'world', 'secrets', 'sells', 'jobs', 'beat', 'history', 'said', 'scene']) if (b[k] !== undefined) o[k] = walk(b[k], 0);
  if (typeof o.said === 'string') o.said = clip(o.said, 140);
  return o;
}

// Check Claude's turn against the schema and the game's limits. Anything odd is dropped, never passed on.
export function cleanTurn(t) {
  t = t || {};
  const act = t.act && ACT.includes(t.act.type) ? { type: t.act.type } : { type: 'none' };
  if (act.type === 'give') { act.what = ['gems', 'heal', 'bombs', 'potion', 'elixir'].includes(t.act.what) ? t.act.what : 'gems'; act.amount = int(t.act.amount, 1, 40, 5); }
  if (act.type === 'hint') { act.id = clip(t.act.id, 40); if (!act.id) act.type = 'none'; }
  let replies = Array.isArray(t.replies) ? t.replies.slice(0, 3) : [];
  replies = replies.map(r => {
    const out = { text: plain(r && r.text, 160) };  // the game scrolls replies, so a long one is shown whole
    const a = r && r.act;
    if (a && RACT.includes(a.type) && a.type !== 'none') {
      const x = { type: a.type };
      if (a.type === 'pay') { x.amount = int(a.amount, 1, 200, 10); x.for = ['hint', 'item', 'favor'].includes(a.for) ? a.for : 'favor'; if (a.id) x.id = clip(a.id, 40); if (a.item) x.item = clip(a.item, 30); }
      if (a.type === 'job') { x.kind = ['deliver', 'find', 'fetch', 'clear', 'visit', 'gems'].includes(a.kind) ? a.kind : 'gems'; x.target = clip(a.target, 40); x.reward = int(a.reward, 0, 120, 30); x.amount = int(a.amount, 0, 200, 0); if (a.msg) x.msg = plain(a.msg, 100); if (a.heart === true) x.heart = true; }
      out.act = x;
    }
    return out;
  }).filter(r => r.text);
  const fill = ['[nods slowly]', 'Anyway. I have to go.', '[walks off]'];
  while (replies.length < 3) replies.push({ text: fill[replies.length] });
  const out = {
    line: plain(t.line, 300) || '...',
    mood: MOODS.includes(t.mood) ? t.mood : 'wary',
    act, replies,
    rapport: int(t.rapport, -2, 2, 0),
    note: plain(t.note, 100),
    end: !!t.end,
  };
  if (t.soul && typeof t.soul === 'object') out.soul = { name: plain(t.soul.name, 18), title: plain(t.soul.title, 22), gist: plain(t.soul.gist, 220) };
  return out;
}
export function cleanPages(t, n) {
  const p = Array.isArray(t && t.pages) ? t.pages.map(s => plain(s, 260)) : [];
  return p.length === n && p.every(Boolean) ? p : null;
}

// The key can arrive after the relay starts (pasted into the key file on the droplet): look for it again at most
// once a minute, so no restart is needed.
let keyAt = 0;
function haveKey() {
  if (CFG.key || Date.now() - keyAt < 60000) return !!CFG.key;
  keyAt = Date.now();
  try { const m = fs.readFileSync(CFG.keyFile, 'utf8').match(/^\s*ANTHROPIC_API_KEY\s*=\s*(\S+)\s*$/m); if (m) CFG.key = m[1].replace(/^['"]|['"]$/g, ''); } catch {}
  return !!CFG.key;
}

// ---------- limits --------------------------------------------------------------------------------
let usage = { day: day(), tokens: 0, calls: 0 };
const usageFile = () => `${CFG.dataDir}/usage.json`;
try { const u = JSON.parse(fs.readFileSync(usageFile(), 'utf8')); if (u.day === day()) usage = u; } catch {}
function addUsage(u) {
  if (usage.day !== day()) usage = { day: day(), tokens: 0, calls: 0 };
  usage.tokens += (u.input_tokens || 0) + (u.output_tokens || 0) + (u.cache_creation_input_tokens || 0) + Math.round((u.cache_read_input_tokens || 0) / 10);
  usage.calls++;
  try { fs.writeFileSync(usageFile(), JSON.stringify(usage)); } catch {}
}
const overBudget = () => usage.day === day() && usage.tokens >= CFG.dailyTokens;
const hits = new Map();   // ip -> {min, minT, day, dayN}
function allow(ip) {
  const now = Date.now(), d = day();
  let h = hits.get(ip);
  if (!h || h.day !== d) { h = { minT: now, min: 0, day: d, dayN: 0 }; hits.set(ip, h); }
  if (now - h.minT > 60000) { h.minT = now; h.min = 0; }
  if (h.min >= CFG.ipPerMin || h.dayN >= CFG.ipPerDay) return false;
  h.min++; h.dayN++;
  if (hits.size > 50000) hits.clear();
  return true;
}

// ---------- Claude ----------------------------------------------------------------------------------
async function claude(tool, model, packet, maxTokens) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), CFG.timeoutMs);
  try {
    const r = await fetch(CFG.upstream, {
      method: 'POST', signal: ctl.signal,
      headers: { 'content-type': 'application/json', 'x-api-key': CFG.key, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model, max_tokens: maxTokens, temperature: 1,
        system: [{ type: 'text', text: BIBLE, cache_control: { type: 'ephemeral' } }],
        tools: [tool], tool_choice: { type: 'tool', name: tool.name },
        messages: [{ role: 'user', content: JSON.stringify(packet) }],
      }),
    });
    if (!r.ok) { const e = new Error('upstream ' + r.status); e.status = r.status; throw e; }
    const j = await r.json();
    if (j.usage) addUsage(j.usage);
    const use = (j.content || []).find(c => c.type === 'tool_use' && c.name === tool.name);
    if (!use) throw new Error('no tool answer');
    return use.input;
  } finally { clearTimeout(timer); }
}

// ---------- http ------------------------------------------------------------------------------------
function send(res, code, obj, origin) {
  const h = { 'content-type': 'application/json', 'cache-control': 'no-store' };
  if (origin) { h['access-control-allow-origin'] = origin; h['vary'] = 'Origin'; }
  res.writeHead(code, h); res.end(JSON.stringify(obj));
}
const ipOf = req => clip(req.headers['cf-connecting-ip'] || String(req.headers['x-forwarded-for'] || '').split(',')[0] || req.socket.remoteAddress, 60);

export const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const origin = req.headers.origin && CFG.origins.includes(req.headers.origin) ? req.headers.origin : '';
  // the game reads this from its own page, so it needs the same cross-site header as /talk (without it the browser hides the
  // answer and the game thinks the relay is down)
  if (url.pathname === '/healthz') return send(res, 200, { ok: true, key: haveKey(), day: usage.day, calls: usage.calls, budgetLeft: Math.max(0, CFG.dailyTokens - usage.tokens) }, origin);
  if (req.method === 'OPTIONS') {
    if (!origin) { res.writeHead(403); return res.end(); }
    res.writeHead(204, { 'access-control-allow-origin': origin, 'access-control-allow-methods': 'POST', 'access-control-allow-headers': 'content-type', 'access-control-max-age': '86400', vary: 'Origin' });
    return res.end();
  }
  if (req.method !== 'POST' || !['/talk', '/scene'].includes(url.pathname)) return send(res, 404, { error: 'not found' }, origin);
  if (!origin) return send(res, 403, { error: 'origin' });
  if (!haveKey()) return send(res, 503, { error: 'quiet' }, origin);          // no key yet: the game uses its written lines
  if (overBudget()) return send(res, 429, { error: 'budget' }, origin);
  if (!allow(ipOf(req))) return send(res, 429, { error: 'slow down' }, origin);
  let body = '';
  for await (const c of req) { body += c; if (body.length > 16000) return send(res, 413, { error: 'too big' }, origin); }
  let b; try { b = JSON.parse(body); } catch { return send(res, 400, { error: 'json' }, origin); }
  const packet = cleanScene(b || {});
  try {
    if (url.pathname === '/talk') {
      const t = await claude(SPEAK, CFG.model, packet, 700);
      return send(res, 200, cleanTurn(t), origin);
    }
    const n = Array.isArray(packet.scene && packet.scene.pages) ? packet.scene.pages.length : 0;
    if (!n) return send(res, 400, { error: 'no pages' }, origin);
    const t = await claude(SCENE, CFG.sceneModel, packet, 1400);
    const pages = cleanPages(t, n);
    return pages ? send(res, 200, { pages }, origin) : send(res, 502, { error: 'bad scene' }, origin);
  } catch (e) {
    console.error(new Date().toISOString(), url.pathname, e.status || '', e.message);
    return send(res, 502, { error: 'upstream' }, origin);
  }
});

if (process.argv[1] && process.argv[1].endsWith('server.js')) {
  try { fs.mkdirSync(CFG.dataDir, { recursive: true }); } catch {}
  server.listen(CFG.port, () => console.log(`wren-quest-api on :${CFG.port} (model ${CFG.model}, key ${haveKey() ? 'set' : 'not yet: paste it into ' + CFG.keyFile})`));
}
