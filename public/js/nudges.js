// Shared by the app and by the Netlify function that sends the phone notifications.
// Decides WHEN to nag (based on her shift) and WHAT to say.

export const ROASTS = {
  food: [
    'You will never reach body tea without fuel.',
    'No meal? No booty...',
    'This is not giving slim thick... log your meal.',
    'Damn... could be a homeowner with that lack of activity.',
    'Your food log is emptier than your excuses, Anna. Log it.',
    'Muscles do not grow on vibes, baby girl. Eat and log it.',
  ],
  walk: [
    'Oink oink.',
    'Oink oink. 10k steps. Go, princess.',
    'Those steps are not going to walk themselves, Anna.',
    'Damn... could be a homeowner with that lack of activity.',
  ],
  gym: [
    'Oink oink. The gym is literally in your building.',
    'Damn... could be a homeowner with that lack of activity.',
    'Those weights are not going to lift themselves, princess.',
    'Skipping today, baby girl? Bold. Wrong, but bold.',
    "You have free will, Anna. Free will isn't getting you body tea though. Go lift.",
  ],
  // 11:45 pm check-in on night shifts
  snack: [
    'Gotten food yet, Anna?',
    'Cheese time?',
    "I think it's time for a pink lemonade.",
  ],
  water: [
    'Your bottle is still full. Embarrassing, queen. Drink.',
    'Dry as a cracker over here, Anna. 32 oz. Now.',
    'Hydrate or stay crusty, baby girl. Your choice.',
  ],
};

export const POLITE = {
  food: ['Hey Anna, remember to log what you ate today.'],
  walk: ['Hey Anna, time to get your 10k steps in.'],
  gym: ['Hey Anna, today\'s workout is waiting for you.'],
  water: ['Hey Anna, time for another bottle of water.'],
  snack: ['Gotten food yet, Anna?', 'Cheese time?', "I think it's time for a pink lemonade."],
};

export function roastFor(kind, roastMode = true, seed = Date.now()) {
  const list = (roastMode ? ROASTS : POLITE)[kind] || [];
  return list[Math.abs(Math.floor(seed)) % list.length] || '';
}

const T = (h, m = 0) => h * 60 + m;

// day = { shift: 'off' | 'day' | 'night', afterNight: bool, plan: 'walk' | 'pull' | ... }
// Times assume 7-to-7 shifts: after a night she sleeps until mid-afternoon,
// and before a night she leaves around 6 pm.
export function slotsFor(day) {
  const move = day.plan === 'walk' ? 'walk' : 'gym';
  const s = [];
  const add = (id, at, kind, need) => s.push({ id, at, kind, need });
  // water is the one reminder allowed during a shift. A night shift crosses midnight and the
  // count starts over then, so the back half of the night gets its own reminder.
  if (day.afterNight) add('wn', T(3), 'water', 1);
  if (day.shift === 'night') add('sn', T(23, 45), 'snack', 0); // mid-shift food check-in
  if (day.afterNight && day.shift === 'night') {
    add('f1', T(16), 'food', 1); add('w1', T(17, 30), 'water', 1); add('m1', T(17), move, 1);
  } else if (day.afterNight) {
    add('f1', T(16), 'food', 1); add('f2', T(20), 'food', 2);
    add('w1', T(17), 'water', 1); add('w2', T(21), 'water', 2);
    add('m1', T(18, 30), move, 1); add('m2', T(21), move, 1);
  } else if (day.shift === 'night') {
    add('f1', T(10, 30), 'food', 1); add('f2', T(14, 30), 'food', 2);
    add('w1', T(13), 'water', 1); add('w2', T(17, 30), 'water', 2); add('w3', T(22, 30), 'water', 2);
    add('m1', T(15), move, 1); add('m2', T(17), move, 1);
  } else if (day.shift === 'day') {
    // she works 7 am to 7 pm: everything but water waits until she's off
    add('f1', T(19, 30), 'food', 2); add('f2', T(21), 'food', 3);
    add('wa', T(11), 'water', 1); add('wb', T(15), 'water', 2); add('w1', T(20), 'water', 2);
    add('m1', T(20), move, 1); add('m2', T(21, 30), move, 1);
  } else {
    add('f1', T(10, 30), 'food', 1); add('f2', T(14, 30), 'food', 2); add('f3', T(20), 'food', 3);
    add('w1', T(14), 'water', 1); add('w2', T(20, 30), 'water', 2);
    add('m1', T(18, 30), move, 1); add('m2', T(21), move, 1);
  }
  return s;
}

// progress = { foods: n, water: n, moveDone: bool }
export function unmet(slot, progress = {}) {
  if (slot.kind === 'snack') return !progress.lateFood; // skipped if she logged food between 8 pm and midnight
  if (slot.kind === 'food') return (progress.foods || 0) < slot.need;
  if (slot.kind === 'water') return (progress.water || 0) < slot.need;
  return !progress.moveDone;
}

// Shifts run 7 to 7. Nothing but water is sent while she is at work:
// day shift 7 am-7 pm, night shift from 7 pm, and the morning after a night until 7 am.
export function atWork(day, min) {
  if (day.shift === 'day' && min >= T(7) && min < T(19)) return true;
  if (day.shift === 'night' && min >= T(19)) return true;
  if (day.afterNight && min < T(7)) return true;
  return false;
}

// slots that came due in (fromMin, toMin] and are still not done
// One-time messages from Payton (local time in her time zone). Sent once per phone, even before her schedule is saved.
export const SPECIALS = [
  { id: 'reset-2026-12-07', date: '2026-12-07', at: T(8), title: 'From Payton',
    body: "Good morning! Today's the big reset day. Good luck on your exam, you're going to crush it. I believe in you. ❤️" },
];
export function dueSpecial(date, min, sentIds = []) {
  return SPECIALS.find((s) => s.date === date && min >= s.at && min < s.at + 180 && !sentIds.includes(s.id)) || null;
}

// Days when gym roasts wait: Dec 7 2026 her gym fob comes back at 3 pm.
export const GYM_HOLDS = { '2026-12-07': T(15) };
export const RESET_DAY = '2026-12-07';
export const gymHeld = (date, min) => GYM_HOLDS[date] != null && min < GYM_HOLDS[date];

export function dueNudges(day, progress, fromMin, toMin, sent = [], date = '') {
  const ok = (s) => (s.kind === 'water' || s.kind === 'snack' || (!atWork(day, s.at) && !atWork(day, toMin))) && !((s.kind === 'gym' || s.kind === 'walk') && gymHeld(date, Math.max(s.at, toMin)));
  return slotsFor(day).filter((s) => s.at > fromMin && s.at <= toMin && ok(s) && unmet(s, progress) && !sent.includes(s.id));
}

// the most recent overdue thing right now (for the in-app banner)
export function currentNag(day, progress, nowMin) {
  const late = slotsFor(day).filter((s) => s.at <= nowMin && unmet(s, progress));
  const order = { walk: 0, gym: 0, food: 1, water: 2 };
  late.sort((a, b) => order[a.kind] - order[b.kind] || b.at - a.at);
  return late[0] || null;
}
