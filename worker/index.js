// Body Tea on Cloudflare: one Worker serves the app (public/) and runs the server side.
//
//   GET  /api/config  -> public key the app needs to subscribe to notifications
//   POST /api/sync    -> the app saves today's progress + upcoming plan so the roast job knows what to say
//   POST /api/test    -> sends one roast right now
//   POST /api/forget  -> notifications turned off: drop this phone
//   GET/POST /api/steps?id=... -> the iPhone Shortcut posts today's Health steps; the app reads them back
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

async function api(req, env) {
  const route = new URL(req.url).pathname.replace(/^\/api\//, '');
  if (route === 'config') return json({ publicKey: env.VAPID_PUBLIC_KEY || null });
  if (route === 'steps') return steps(req, env);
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
