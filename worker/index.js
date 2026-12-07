// Body Tea on Cloudflare: one Worker serves the app (public/) and runs the server side.
//
//   GET  /api/config  -> public key the app needs to subscribe to notifications
//   POST /api/sync    -> the app saves today's progress + upcoming plan so the roast job knows what to say
//   POST /api/test    -> sends one roast right now
//   POST /api/forget  -> notifications turned off: drop this phone
//   GET/POST /api/steps?id=... -> the iPhone Shortcut posts today's Health steps; the app reads them back
//   POST /api/mealphoto -> photo of a restaurant plate (+ optional menu) -> nutrition estimate (Workers AI, free tier)
//
// Every 15 minutes the cron trigger checks what should be done by now (based on her shift)
// and sends one roast if it is not.
//
// Storage: one KV namespace bound as BT.  sub:<sha256 of endpoint>  and  steps:<step code>
// Settings: VAPID_PUBLIC_KEY (var), VAPID_PRIVATE_KEY (secret), VAPID_SUBJECT (var, optional)
import { sendPush } from './push.js';
import { dueNudges, roastFor, dueSpecial } from '../public/js/nudges.js';

const PUSH_HOSTS = /(\.push\.apple\.com|\.googleapis\.com|\.mozilla\.com|\.notify\.windows\.com)$/;
export const STEP_ID = /^[a-f0-9]{32}$/;
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

async function sha256hex(s) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
  return [...d].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/* ---------- time + roast logic ---------- */
export function localNow(tz, now = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(now).map((p) => [p.type, p.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, min: (+parts.hour % 24) * 60 + +parts.minute };
}

export function pending(rec, now = new Date(), windowMin = 20) {
  const { date, min } = localNow(rec.tz, now);
  const day = rec.days && rec.days[date];
  if (!day || !rec.hasSchedule) return { date, due: [] }; // no schedule yet = can't know when she works, so stay quiet
  const sent = (rec.sent && rec.sent[date]) || [];
  return { date, due: dueNudges(day, (rec.progress && rec.progress[date]) || {}, min - windowMin, min, sent, date) };
}

// If the Health shortcut has reported enough steps today, the walk counts as done.
export async function addHealthSteps(rec, env, now = new Date()) {
  if (!rec.stepsId) return;
  const s = await env.BT.get('steps:' + rec.stepsId, 'json');
  if (!s || s.steps == null) return;
  const today = localNow(rec.tz, now).date;
  if (localNow(rec.tz, new Date(s.at)).date !== today || s.steps < (rec.stepGoal || 10000)) return;
  const day = rec.days && rec.days[today];
  if (!day || day.plan !== 'walk') return;
  rec.progress = { ...rec.progress, [today]: { ...((rec.progress || {})[today] || {}), moveDone: true } };
}

export async function runRoasts(env, now = new Date()) {
  const results = [];
  let cursor;
  do {
    const page = await env.BT.list({ prefix: 'sub:', cursor });
    for (const k of page.keys) {
      const rec = await env.BT.get(k.name, 'json');
      if (!rec || !rec.sub) continue;
      // one-time personal messages go first and don't need a schedule
      const ln = localNow(rec.tz || 'America/New_York', now);
      const sp = dueSpecial(ln.date, ln.min, rec.specials || []);
      if (sp) {
        try {
          const status = await sendPush(env, rec.sub, { title: sp.title, body: sp.body, tag: sp.id });
          if (status === 404 || status === 410) { await env.BT.delete(k.name); results.push([k.name, 'gone']); continue; }
          if (status >= 200 && status < 300) { rec.specials = [...(rec.specials || []), sp.id]; await env.BT.put(k.name, JSON.stringify(rec)); }
          results.push([k.name, status, sp.id]);
        } catch (e) { results.push([k.name, 'error', String(e.message || e)]); }
        continue; // one notification per run
      }
      await addHealthSteps(rec, env, now);
      const { date, due } = pending(rec, now);
      if (!due.length) continue;
      const slot = due[0]; // one notification per run is plenty
      try {
        const status = await sendPush(env, rec.sub, { title: 'Body Tea', body: roastFor(slot.kind, rec.roast, now.getTime() / 60000), tag: slot.kind });
        if (status === 404 || status === 410) { await env.BT.delete(k.name); results.push([k.name, 'gone']); continue; } // phone unsubscribed
        if (status >= 200 && status < 300) {
          rec.sent = { [date]: [...((rec.sent && rec.sent[date]) || []), ...due.map((s) => s.id)] };
          await env.BT.put(k.name, JSON.stringify(rec));
        }
        results.push([k.name, status, slot.id]);
      } catch (e) { results.push([k.name, 'error', String(e.message || e)]); }
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return results;
}

/* ---------- routes ---------- */
async function steps(req, env) {
  const url = new URL(req.url);
  let id = url.searchParams.get('id') || '', count = url.searchParams.get('steps');
  if (req.method === 'POST') {
    const type = req.headers.get('content-type') || '';
    try {
      if (type.includes('json')) { const b = await req.json(); id = b.id || id; count = b.steps ?? count; }
      else { const f = await req.formData(); id = f.get('id') || id; count = f.get('steps') ?? count; }
    } catch (e) { /* fall back to the query string */ }
  }
  if (!STEP_ID.test(id)) return json({ error: 'bad step code' }, 400);
  if (req.method === 'GET') return json((await env.BT.get('steps:' + id, 'json')) || { steps: null });
  const n = Math.round(parseFloat(String(count).replace(/,/g, '')));
  if (!Number.isFinite(n) || n < 0 || n > 200000) return json({ error: 'steps must be a number' }, 400);
  const rec = { steps: n, at: new Date().toISOString() };
  await env.BT.put('steps:' + id, JSON.stringify(rec));
  return json({ ok: true, ...rec });
}

/* ---------- eating out: photo -> nutrition estimate ----------
   Uses Cloudflare Workers AI (free 10,000 neurons a day, about 100 per estimate).
   Capped well under the free amount so it can never cost anything. */
const VISION = '@cf/meta/llama-4-scout-17b-16e-instruct';
const AI_DAILY_CAP = 40, AI_PHONE_CAP = 25;
const B64 = /^[A-Za-z0-9+/]+={0,2}$/;
const MEAL_SCHEMA = {
  type: 'object',
  properties: {
    items: { type: 'array', items: { type: 'object', properties: {
      name: { type: 'string' }, portion: { type: 'string' },
      calories: { type: 'number' }, protein_g: { type: 'number' }, carbs_g: { type: 'number' }, fiber_g: { type: 'number' },
    }, required: ['name', 'portion', 'calories', 'protein_g', 'carbs_g', 'fiber_g'] } },
    note: { type: 'string' },
  },
  required: ['items', 'note'],
};
const MEAL_SYSTEM = `You are a nutrition estimator inside a food-logging app. You look at a photo of food she ate and estimate it.
Rules:
- List each distinct food on the plate as its own item (for example the steak, the fries, the side salad, the drink if one is clearly hers).
- Judge the amount from what is actually visible: compare it to the plate or bowl, the fork or spoon, or her hand. A typical side bowl of mac and cheese is about 1 cup, not a restaurant platter.
- Do not assume a restaurant unless the photo or her note shows one (a menu, restaurant plating, a takeout box). Home-made and boxed food gets ordinary home or package values.
- Use typical middle values, not worst-case. Only count oil, butter, cheese or sauce you can see or that the dish normally has. People log honestly here, and over-estimating is as wrong as under-estimating.
- Give calories and grams of protein, carbs and fiber for the whole portion shown.
- If a menu photo is included, find the dish on it that matches the plate (and her note) and use its name and any calories printed on the menu.
- If something is unclear, give your best typical-restaurant estimate. Never refuse and never return an empty list if there is food in the photo.
- note: one short sentence saying what you matched or assumed.
- Every item must have real, non-zero numbers. Never answer with 0 calories for food.
Reply with JSON only. Example of the shape (numbers here are only an example):
{"items":[{"name":"Grilled chicken sandwich","portion":"1 sandwich","calories":620,"protein_g":42,"carbs_g":55,"fiber_g":3},{"name":"French fries","portion":"medium side","calories":380,"protein_g":4,"carbs_g":48,"fiber_g":4}],"note":"Matched the grilled chicken sandwich; assumed a medium side of fries."}`;

function pickJson(r) {
  let v = r && (r.response ?? r.result ?? r);
  if (v && typeof v === 'object' && Array.isArray(v.items)) return v;
  if (v && typeof v === 'object' && v.choices) v = v.choices[0]?.message?.content;
  if (typeof v !== 'string') return null;
  const a = v.indexOf('{'), b = v.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try { return JSON.parse(v.slice(a, b + 1)); } catch (e) { return null; }
}
const num = (x) => { const n = parseFloat(String(x ?? '').replace(/[^0-9.]/g, '')); return Number.isFinite(n) ? Math.max(0, Math.min(5000, Math.round(n))) : 0; };

async function mealPhoto(req, env) {
  if (req.method !== 'POST') return json({ error: 'not found' }, 404);
  if (!env.AI) return json({ error: 'not_configured' }, 503);
  let body;
  try { body = await req.json(); } catch (e) { return json({ error: 'bad json' }, 400); }
  const { id, plate, menu } = body || {};
  const note = String(body?.note || '').slice(0, 200).replace(/[\r\n"]+/g, ' ').trim();
  if (!STEP_ID.test(id || '')) return json({ error: 'bad id' }, 400);
  for (const img of [plate, menu]) {
    if (img == null && img !== plate) continue;
    if (typeof img !== 'string' || img.length > 3_000_000 || !B64.test(img)) return json({ error: 'bad image' }, 400);
  }
  const day = new Date().toISOString().slice(0, 10);
  const kAll = `ai:all:${day}`, kMe = `ai:${id}:${day}`;
  const [nAll, nMe] = (await Promise.all([env.BT.get(kAll), env.BT.get(kMe)])).map((x) => +x || 0);
  if (nAll >= AI_DAILY_CAP || nMe >= AI_PHONE_CAP) return json({ error: 'limit' }, 429);
  await Promise.all([env.BT.put(kAll, String(nAll + 1), { expirationTtl: 172800 }), env.BT.put(kMe, String(nMe + 1), { expirationTtl: 172800 })]);

  const content = [{ type: 'text', text: `Photo 1 is the food she ate.${menu ? ' Photo 2 is the restaurant menu, so this one is from a restaurant.' : ''}${note ? ` Her note: ${note}.` : ''} Estimate the nutrition.` },
    { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + plate } }];
  if (menu) content.push({ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + menu } });
  const messages = [{ role: 'system', content: MEAL_SYSTEM }, { role: 'user', content }];
  let out = null, lastErr = '', raw = '';
  for (const opts of [{ response_format: { type: 'json_schema', json_schema: MEAL_SCHEMA } }, {}]) {
    try { const r = await env.AI.run(VISION, { messages, max_tokens: 900, temperature: 0.2, ...opts }); raw = JSON.stringify(r).slice(0, 600); out = pickJson(r); }
    catch (e) { lastErr = String(e.message || e); }
    if (out && Array.isArray(out.items) && out.items.some((it) => num(it.calories) > 0)) break;
  }
  if (!out || !Array.isArray(out.items) || !out.items.length) {
    if (/neuron|quota|limit|429/i.test(lastErr)) return json({ error: 'limit' }, 429);
    return json({ error: 'unreadable' }, 502);
  }
  const items = out.items.slice(0, 12).map((it) => ({
    name: String(it.name || 'Restaurant food').slice(0, 60), portion: String(it.portion || '1 serving').slice(0, 40),
    kcal: num(it.calories), p: num(it.protein_g), c: num(it.carbs_g), f: num(it.fiber_g),
  })).filter((it) => it.kcal > 0 || it.p > 0 || it.c > 0);
  if (!items.length) return json({ error: 'unreadable' }, 502);
  return json({ items, note: String(out.note || '').slice(0, 200) });
}

async function api(req, env) {
  const route = new URL(req.url).pathname.replace(/^\/api\//, '');
  if (route === 'config') return json({ publicKey: env.VAPID_PUBLIC_KEY || null });
  if (route === 'steps') return steps(req, env);
  if (route === 'mealphoto') return mealPhoto(req, env);
  if (req.method !== 'POST') return json({ error: 'not found' }, 404);

  let body;
  try { body = await req.json(); } catch (e) { return json({ error: 'bad json' }, 400); }
  const sub = body && body.sub;
  let host = '';
  try { host = new URL(sub.endpoint).hostname; } catch (e) { /* invalid */ }
  if (!sub || !sub.keys || !PUSH_HOSTS.test(host)) return json({ error: 'bad subscription' }, 400);
  const key = 'sub:' + (await sha256hex(sub.endpoint));

  if (route === 'forget') { await env.BT.delete(key); return json({ ok: true }); }
  if (route === 'sync') {
    const prev = (await env.BT.get(key, 'json')) || {};
    await env.BT.put(key, JSON.stringify({
      sub, tz: String(body.tz || 'America/New_York'), roast: body.roast !== false,
      days: body.days || {}, progress: body.progress || {}, sent: prev.sent || {}, specials: prev.specials || [],
      stepsId: STEP_ID.test(body.stepsId || '') ? body.stepsId : null, stepGoal: +body.stepGoal || 10000, hasSchedule: body.hasSchedule === true,
    }));
    return json({ ok: true });
  }
  if (route === 'test') {
    try {
      const status = await sendPush(env, sub, { title: 'Body Tea', body: roastFor('walk', body.roast !== false, 0), tag: 'test' });
      return status >= 200 && status < 300 ? json({ ok: true }) : json({ error: `push service said ${status}` }, 502);
    } catch (e) { return json({ error: String(e.message || e) }, 502); }
  }
  return json({ error: 'not found' }, 404);
}

export default {
  async fetch(req, env) {
    if (new URL(req.url).pathname.startsWith('/api/')) return api(req, env);
    return env.ASSETS.fetch(req);
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runRoasts(env, new Date(event.scheduledTime)));
  },
};
