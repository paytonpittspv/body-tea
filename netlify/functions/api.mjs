// /api/config  -> public key the app needs to subscribe to notifications
// /api/sync    -> the app saves today's progress + upcoming plan so the nag job knows what to say
// /api/test    -> sends one roast right now
// /api/steps   -> the iPhone Shortcut posts today's Health step count here; the app reads it back
import { getStore } from '@netlify/blobs';
import * as webpush from 'web-push';
import { createHash } from 'node:crypto';
import { roastFor } from '../../public/js/nudges.js';

const PUSH_HOSTS = /(\.push\.apple\.com|\.googleapis\.com|\.mozilla\.com|\.notify\.windows\.com)$/;
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });

export function vapid() {
  webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'https://github.com/paytonpittspv/body-tea', process.env.VAPID_PUBLIC_KEY, process.env.VAPID_PRIVATE_KEY);
  return webpush;
}

export default async (req) => {
  const route = new URL(req.url).pathname.replace(/^\/api\//, '');
  if (route === 'config') return json({ publicKey: process.env.VAPID_PUBLIC_KEY || null });
  if (route === 'steps') return steps(req);
  if (req.method !== 'POST') return json({ error: 'not found' }, 404);

  let body;
  try { body = await req.json(); } catch (e) { return json({ error: 'bad json' }, 400); }
  const sub = body && body.sub;
  let host = '';
  try { host = new URL(sub.endpoint).hostname; } catch (e) { /* invalid */ }
  if (!sub || !sub.keys || !PUSH_HOSTS.test(host)) return json({ error: 'bad subscription' }, 400);
  const key = createHash('sha256').update(sub.endpoint).digest('hex');
  const store = getStore('subs');

  if (route === 'forget') { await store.delete(key); return json({ ok: true }); }
  if (route === 'sync') {
    const prev = (await store.get(key, { type: 'json' })) || {};
    await store.setJSON(key, {
      sub, tz: String(body.tz || 'America/New_York'), roast: body.roast !== false,
      days: body.days || {}, progress: body.progress || {}, sent: prev.sent || {}, specials: prev.specials || [],
      stepsId: STEP_ID.test(body.stepsId || '') ? body.stepsId : null, stepGoal: +body.stepGoal || 10000, hasSchedule: body.hasSchedule === true,
    });
    return json({ ok: true });
  }
  if (route === 'test') {
    try {
      await vapid().sendNotification(sub, JSON.stringify({ title: 'Body Tea', body: roastFor('walk', body.roast !== false, 0), tag: 'test' }));
      return json({ ok: true });
    } catch (e) { return json({ error: String(e.message || e) }, 502); }
  }
  return json({ error: 'not found' }, 404);
};

// The step code is a random 32-character id made on her phone, so nobody can guess it.
export const STEP_ID = /^[a-f0-9]{32}$/;
async function steps(req) {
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
  const store = getStore('steps');
  if (req.method === 'GET') return json((await store.get(id, { type: 'json' })) || { steps: null });
  const n = Math.round(parseFloat(String(count).replace(/,/g, '')));
  if (!Number.isFinite(n) || n < 0 || n > 200000) return json({ error: 'steps must be a number' }, 400);
  const rec = { steps: n, at: new Date().toISOString() };
  await store.setJSON(id, rec);
  return json({ ok: true, ...rec });
}

export const config = { path: '/api/*' };
