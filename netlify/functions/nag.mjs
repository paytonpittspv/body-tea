// Runs every 15 minutes. For each phone, works out her local time, checks what
// should have been done by now (based on her shift), and sends a roast if it is not.
import { getStore } from '@netlify/blobs';
import { dueNudges, roastFor, dueSpecial } from '../../public/js/nudges.js';
import { vapid } from './api.mjs';

export function localNow(tz, now = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(now).map((p) => [p.type, p.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, min: +parts.hour * 60 + +parts.minute };
}

export function pending(rec, now = new Date(), windowMin = 20) {
  const { date, min } = localNow(rec.tz, now);
  const day = rec.days && rec.days[date];
  if (!day || !rec.hasSchedule) return { date, due: [] }; // no schedule yet = can't know when she works, so stay quiet
  const sent = (rec.sent && rec.sent[date]) || [];
  return { date, due: dueNudges(day, (rec.progress && rec.progress[date]) || {}, min - windowMin, min, sent, date) };
}

// If the Health shortcut has reported enough steps today, the walk counts as done.
export async function addHealthSteps(rec, now = new Date(), store = getStore('steps')) {
  if (!rec.stepsId) return;
  const s = await store.get(rec.stepsId, { type: 'json' });
  if (!s || s.steps == null) return;
  const today = localNow(rec.tz, now).date;
  if (localNow(rec.tz, new Date(s.at)).date !== today || s.steps < (rec.stepGoal || 10000)) return;
  const day = rec.days && rec.days[today];
  if (!day || day.plan !== 'walk') return;
  rec.progress = { ...rec.progress, [today]: { ...((rec.progress || {})[today] || {}), moveDone: true } };
}

export default async () => {
  const store = getStore('subs');
  const push = vapid();
  const { blobs } = await store.list();
  for (const b of blobs) {
    const rec = await store.get(b.key, { type: 'json' });
    if (!rec || !rec.sub) continue;
    // one-time personal messages go first and don't need a schedule
    const ln = localNow(rec.tz || 'America/New_York');
    const sp = dueSpecial(ln.date, ln.min, rec.specials || []);
    if (sp) {
      try {
        await push.sendNotification(rec.sub, JSON.stringify({ title: sp.title, body: sp.body, tag: sp.id }));
        rec.specials = [...(rec.specials || []), sp.id];
        await store.setJSON(b.key, rec);
      } catch (e) { if (e.statusCode === 404 || e.statusCode === 410) await store.delete(b.key); }
      continue; // one notification per run
    }
    await addHealthSteps(rec);
    const { date, due } = pending(rec);
    if (!due.length) continue;
    const slot = due[0]; // one notification per run is plenty
    try {
      await push.sendNotification(rec.sub, JSON.stringify({ title: 'Body Tea', body: roastFor(slot.kind, rec.roast, Date.now() / 60000), tag: slot.kind }));
      rec.sent = { [date]: [...((rec.sent && rec.sent[date]) || []), ...due.map((s) => s.id)] };
      await store.setJSON(b.key, rec);
    } catch (e) {
      if (e.statusCode === 404 || e.statusCode === 410) await store.delete(b.key); // phone unsubscribed
    }
  }
};

export const config = { schedule: '*/15 * * * *' };
