// /api/config  -> public key the app needs to subscribe to notifications
// /api/sync    -> the app saves today's progress + upcoming plan so the nag job knows what to say
// /api/test    -> sends one roast right now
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
  if (req.method !== 'POST') return json({ error: 'not found' }, 404);

  let body;
  try { body = await req.json(); } catch (e) { return json({ error: 'bad json' }, 400); }
  const sub = body && body.sub;
  let host = '';
  try { host = new URL(sub.endpoint).hostname; } catch (e) { /* invalid */ }
  if (!sub || !sub.keys || !PUSH_HOSTS.test(host)) return json({ error: 'bad subscription' }, 400);
  const key = createHash('sha256').update(sub.endpoint).digest('hex');
  const store = getStore('subs');

  if (route === 'sync') {
    const prev = (await store.get(key, { type: 'json' })) || {};
    await store.setJSON(key, {
      sub, tz: String(body.tz || 'America/New_York'), roast: body.roast !== false,
      days: body.days || {}, progress: body.progress || {}, sent: prev.sent || {},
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

export const config = { path: '/api/*' };
