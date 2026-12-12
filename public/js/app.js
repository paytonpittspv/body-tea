import { WORKOUTS, ROTATION, MEALS, FOODS } from './data.js';
import { currentNag, roastFor, slotsFor, unmet, gymHeld, RESET_DAY } from './nudges.js';
import { parseSchedule } from './parse-schedule.js';
import { startScan, codeVariants } from './scan.js';

/* ---------- helpers ---------- */
const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parseD = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const addDays = (s, n) => { const d = parseD(s); d.setDate(d.getDate() + n); return ymd(d); };
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const $ = (sel, el = document) => el.querySelector(sel);
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const params = new URLSearchParams(location.search);
const now = () => { const d = new Date(); const o = params.get('date'); const tm = params.get('time'); if (tm) d.setHours(+tm.split(':')[0], +tm.split(':')[1] || 0); if (o) { const t = parseD(o); t.setHours(d.getHours(), d.getMinutes()); return t; } return d; };
const todayStr = () => ymd(now());
const r0 = (n) => Math.round(n);

/* ---------- state ---------- */
const KEY = 'bodytea.v1';
function makeId() { const a = new Uint8Array(16); crypto.getRandomValues(a); return [...a].map((b) => b.toString(16).padStart(2, '0')).join(''); }
const fresh = () => ({
  v: 1, start: todayStr().slice(0, 8) + '01',
  settings: { roast: true, theme: null, goals: { kcal: 0, p: 0, c: 0, f: 0 }, bottleOz: 32, bottles: 2, stepGoal: 10000 },
  shifts: {}, log: {}, recents: [], custom: [], push: null, stepsId: makeId(), stepsSync: null,
});
let S = fresh();
try { const raw = localStorage.getItem(KEY); if (raw) S = Object.assign(fresh(), JSON.parse(raw)); } catch (e) { /* storage unavailable */ }
if (!S.stepsId) S.stepsId = makeId();
try { localStorage.setItem(KEY, JSON.stringify(S)); } catch (e) { /* ignore */ } // keep the step code from the first visit
let planCache = null;
function save() {
  try { localStorage.setItem(KEY, JSON.stringify(S)); } catch (e) { /* ignore */ }
  queueSync();
}
const ui = { tab: 'today', sheet: null, cal: todayStr().slice(0, 7), add: null, review: null, msg: '', sec: null, fold: null, note: null, armed: null, pushMsg: '', swapArmed: null, mealEdit: null, wsess: false, about: false, exi: null, exw: 0, swapPick: null, pr: null };

const L = (d) => (S.log[d] ||= { water: 0, ex: {}, steps: 0, walkDone: false, foods: [], swap: null });
const shiftOf = (d) => S.shifts[d] || 'off';

function plans() {
  if (planCache) return planCache;
  const map = {}; let i = 0;
  let d = S.start < todayStr() ? S.start : todayStr().slice(0, 8) + '01';
  const end = addDays(todayStr(), 150);
  while (d <= end) {
    map[d] = shiftOf(addDays(d, -1)) === 'night' ? 'walk' : ROTATION[i++ % ROTATION.length];
    d = addDays(d, 1);
  }
  return (planCache = map);
}
const basePlan = (d) => plans()[d] || null;
// order: what she picked today > the week reshuffled after a switch > the normal rotation
const planOf = (d) => (S.log[d] && S.log[d].swap) || (S.reflow && S.reflow[d]) || basePlan(d) || 'walk';
// after a switch, redo the rest of this week (through Saturday) so no workout repeats.
// The workout she skipped comes first, then the rest of the rotation; walk days stay walk days.
function reflowWeek(d) {
  const ws = addDays(d, -parseD(d).getDay()), we = addDays(ws, 6);
  S.reflow = Object.fromEntries(Object.entries(S.reflow || {}).filter(([k]) => k <= d || k > we));
  if (!(S.log[d] && S.log[d].swap)) return; // back on the plan: the normal rotation already has no repeats
  const future = [];
  for (let x = addDays(d, 1); x <= we; x = addDays(x, 1)) if (basePlan(x) && basePlan(x) !== 'walk') future.push(x);
  if (!future.length) return;
  const used = new Set(); // in the order she did them this week
  for (let x = ws; x <= d; x = addDays(x, 1)) { const k = planOf(x); if (k !== 'walk') { used.delete(k); used.add(k); } }
  const skipped = basePlan(d);
  const start = ROTATION.indexOf(ROTATION.includes(skipped) ? skipped : basePlan(future[0]));
  const order = ROTATION.map((_, i) => ROTATION[(start + i) % ROTATION.length]);
  // fresh ones first; only if the week has more gym days than workouts, reuse the one done longest ago
  const queue = [...order.filter((k) => !used.has(k)), ...used];
  future.forEach((x, i) => { const k = queue[i % queue.length]; if (k !== basePlan(x)) S.reflow[x] = k; });
}
const dayInfo = (d) => ({ shift: shiftOf(d), afterNight: shiftOf(addDays(d, -1)) === 'night', plan: planOf(d) });

/* ---------- which exercises a day gets ----------
   Some workouts (legs) have a different list each week. On top of that her own swaps win:
   a swap "just for today" lives on that day's log, a swap "every time" replaces that spot in her plan. */
const WEEK0 = parseD('2026-11-29'); // a Sunday; weeks count from here
function weekSlot(p, d) {
  const w = WORKOUTS[p]; if (!w || !w.weeks) return 0;
  const n = Math.floor(Math.round((parseD(d) - WEEK0) / 864e5) / 7);
  return ((n % w.weeks.length) + w.weeks.length) % w.weeks.length;
}
function exList(p, d) {
  const w = WORKOUTS[p]; if (!w) return [];
  const slot = weekSlot(p, d), base = w.weeks ? w.weeks[slot] : w.ex || [];
  const mine = S.exSwap || {}, today = (S.log[d] && S.log[d].exOv) || {};
  return base.map((x, i) => today[i] || mine[`${p}|${slot}|${i}`] || x);
}
const wk = (p, d) => ({ ...WORKOUTS[p], ex: exList(p, d) });
// supersets: which group a spot belongs to (A, B, C...) and who it's paired with
function ssOf(p, i) {
  const g = (WORKOUTS[p] && WORKOUTS[p].groups) || [], k = g.findIndex((grp) => grp.includes(i));
  return k < 0 ? null : { letter: 'ABCDEF'[k], group: g[k] };
}
function exDone(d) { const p = planOf(d), l = L(d); return exList(p, d).filter((_, i) => l.ex[`${p}:${i}`]).length; }
function moveDone(d) {
  const p = planOf(d), l = L(d);
  if (p === 'walk') return l.walkDone || l.steps >= S.settings.stepGoal;
  return exDone(d) === exList(p, d).length;
}
function totals(d) {
  const t = { kcal: 0, p: 0, c: 0, f: 0 };
  for (const f of L(d).foods) { t.kcal += f.kcal * f.qty; t.p += f.p * f.qty; t.c += f.c * f.qty; t.f += f.f * f.qty; }
  return t;
}
const nowMinutes = () => { const t = now(); return t.getHours() * 60 + t.getMinutes(); };
// lateFood: she logged something between 8 pm and midnight (skips the 11:45 pm night-shift check-in)
const progress = (d) => ({ foods: L(d).foods.length, water: L(d).water, moveDone: moveDone(d), lateFood: L(d).foods.some((f) => f.at >= 20 * 60) });
const shiftLabel = (d) => ({ off: 'Off day', day: 'Day shift', night: 'Night shift' }[shiftOf(d)]);

// yellow "running out of time" state: something that should be done by now is not
function urgency(d, nowMin) {
  const info = dayInfo(d), prog = progress(d);
  const late = (k) => slotsFor(info).some((s) => (k === 'move' ? s.kind === 'walk' || s.kind === 'gym' : s.kind === k) && s.at <= nowMin && unmet(s, prog));
  const left = (info.shift === 'night' ? 18 * 60 : 24 * 60) - nowMin; // before a night shift the day ends when she leaves
  const txt = left <= 0 ? 'Last call' : left >= 60 ? `${Math.floor(left / 60)}h left` : `${left}m left`;
  const pill = `<span class="pill warn">${txt}</span>`;
  return { move: late('move'), food: late('food'), water: late('water'), pill };
}

/* ---------- views ---------- */
function viewToday() {
  const d = todayStr(), dt = now(), p = planOf(d), w = wk(p, d), l = L(d), st = S.settings;
  const nowMin = dt.getHours() * 60 + dt.getMinutes();
  let nag = currentNag(dayInfo(d), progress(d), nowMin); const u = urgency(d, nowMin);
  const held = gymHeld(d, nowMin);
  if (held) { if (nag && (nag.kind === 'gym' || nag.kind === 'walk')) nag = null; u.move = false; }
  const t = totals(d), g = st.goals;
  const done = moveDone(d);
  // steps live in their own card now, so a walk day shows how far along the walk is instead of repeating the number
  const moveBig = p === 'walk' ? `${Math.round(Math.min(1, done ? 1 : l.steps / st.stepGoal) * 100)}<small>% walked</small>` : `${exDone(d)}<small> / ${w.ex.length} exercises</small>`;
  const pct = p === 'walk' ? Math.min(1, done ? 1 : l.steps / st.stepGoal) : exDone(d) / w.ex.length;
  const goalOz = st.bottles * st.bottleOz, oz = l.water * st.bottleOz;
  // yellow when behind, blue once the first bottle is in, green when the goal is hit
  const left = Math.max(0, st.bottles - l.water);
  // the goal is "hydrated"; one bottle past it is the bonus and gets the big compliment
  const bonus = l.water > st.bottles;
  const waterState = l.water >= 6 ? 'over' : bonus ? 'superb' : !left ? 'good' : l.water ? 'going' : u.water ? 'urgent' : '';
  const waterPill = l.water >= 6 ? `<span class="pill over">${sass('STOP GIRL... YOU GUNNA DROWN', "That's a lot of water, Anna")}</span>`
    : l.water > 4 ? `<span class="pill superb">${sass('Alright now... pipe down', "That's plenty for today")}</span>`
    : bonus ? `<span class="pill superb">${sass(pickBy(['Mermaid mode unlocked ✓', 'Glowing from the inside ✓', 'Hydration hall of fame ✓', 'Skin is skinning ✓', 'Built different ✓'], daySeed()), 'Bonus bottle ✓')}</span>`
    : !left ? `<span class="pill good">${sass('Hydrated queen ✓', 'Goal hit ✓')}</span>`
    : l.water ? `<span class="pill going">${l.water === 1 ? sass('Ayeee way to get the ball rolling', `${left} to go`) : `${left} to go`}</span>` : u.water ? u.pill : '';
  // one small bottle per bottle she has had (tap one to take it back), then a small + to add the next one
  const MAXB = 6, shown = Math.min(l.water, MAXB);
  // sport bottle: carry loop and flip lid on top, tall tumbler body
  const bottleSvg = '<svg viewBox="0 0 22 40" aria-hidden="true"><path class="loop" d="M7.5 7V4.5a3.5 3.5 0 0 1 7 0V7" fill="none" stroke-width="2"/><rect x="5" y="6.5" width="12" height="5" rx="1.6"/><path d="M4.5 13h13l.9 3v20.5a3 3 0 0 1-3 3H6.6a3 3 0 0 1-3-3V16z"/><rect class="band" x="3.6" y="20" width="14.8" height="1.6"/></svg>';
  const rm = `data-act="undowater" aria-label="Remove one ${st.bottleOz} oz bottle"`;
  const cups = Array.from({ length: shown }, () => `<button class="cup" ${rm}>${bottleSvg}</button>`).join('') + (l.water > MAXB ? `<button class="cupmore" ${rm}>+${l.water - MAXB}</button>` : '');
  const plus = `<div class="cups">${cups}<button class="plus minus" data-act="undowater" aria-label="Remove a ${st.bottleOz} oz bottle" ${l.water ? '' : 'disabled'}><span>−</span></button><button class="plus" data-act="addwater" aria-label="Add a ${st.bottleOz} oz bottle"><span>+</span></button>${l.water ? '' : `<span class="cuphint">${st.bottleOz} oz a tap</span>`}</div>`;
  const metric = (v, unit, label, goal) =>
    `<div class="metric"><div class="num">${r0(v)}<small>${unit}</small></div><div class="lbl">${label}</div>${goal ? `<div class="lbl goal">of ${r0(goal)}</div>` : ''}<div class="bar"><span style="width:${goal ? Math.min(100, (v / goal) * 100) : 0}%"></span></div></div>`;
  const fGood = foodGood(d), allGood = done && fGood && l.water >= st.bottles;
  return `<div class="scroll">
    ${d === RESET_DAY && !allGood ? `<div class="nag reset"><b>Big reset day, Anna.</b> Day 1 of the new you starts now, baby girl.</div>`
      : allGood ? `<div class="nag hype">${esc(sass('Hydrated, fed and trained. Who is she?! Oh right, it\'s you, queen.', 'Everything done today. Great job, Anna.'))}</div>`
      : nag ? `<div class="nag">${esc(roastFor(nag.kind, st.roast, dt.getDate() * 7 + nag.at))}</div>` : ''}
    <div class="pair">
    <button class="card tap ${done ? 'good' : u.move ? 'urgent' : ''}" data-act="tab" data-tab="workout">
      <div class="eyebrow">${DOW[dt.getDay()].slice(0, 3)}, ${MONTHS[dt.getMonth()].slice(0, 3)} ${dt.getDate()} · ${shiftLabel(d)}${dayInfo(d).afterNight ? ' · off nights' : ''}</div>
      <div class="big">${moveBig}</div>${held && !done ? '<div class="lbl">Gym opens up after 3</div>' : ''}
      <div class="title">${esc(w.name)}</div>
      ${done ? `<div class="pillrow">${workoutPill(p)}</div>` : u.move ? `<div class="pillrow">${u.pill}</div>` : ''}
      <div class="bar"><span style="width:${pct * 100}%"></span></div>
    </button>
    ${stepsCard(p, l)}
    </div>
    <div class="card ${waterState}">
      <div class="row"><div class="eyebrow">Water</div>${waterPill}</div>
      <div class="row"><div class="big">${oz}<small> / ${goalOz} oz</small></div><div class="lbl wnote">${l.water >= 6 ? `${l.water} × ${st.bottleOz} oz · way over` : bonus ? `${l.water} × ${st.bottleOz} oz · bonus` : !left ? `1 more = bonus` : `${l.water} × ${st.bottleOz} oz`}</div></div>
      ${plus}
    </div>
    <button class="card tap ${fGood ? 'good' : u.food ? 'urgent' : l.foods.length ? 'going' : ''}" data-act="tab" data-tab="food">
      <div class="row"><div class="eyebrow">Food · ${l.foods.length} logged</div>${fGood ? foodPill() : u.food ? u.pill : ''}</div>
      <div class="metrics">${metric(t.kcal, '', 'Calories', g.kcal)}${metric(t.p, 'g', 'Protein', g.p)}${metric(t.c, 'g', 'Carbs', g.c)}${metric(t.f, 'g', 'Fiber', g.f)}</div>
    </button>
    ${creditLine()}
  </div>`;
}

/* ---------- lifting history: weights are saved per day as log.w[exercise name] = lb ---------- */
const weekStart = (d) => addDays(d, -parseD(d).getDay());
const shortDate = (d) => { const x = parseD(d); return `${MONTHS[x.getMonth()].slice(0, 3)} ${x.getDate()}`; };
const fmtLb = (v) => (v ? `${+v.toFixed(1)} lb` : 'Bodyweight');
const logged = (d) => S.log[d] || null;
function liftHistory() {
  const h = {};
  for (const d of Object.keys(S.log).sort()) {
    const w = S.log[d].w; if (!w) continue;
    for (const [n, lb] of Object.entries(w)) if (lb > 0) (h[n] ||= []).push({ d, lb });
  }
  return h;
}
function liftStats(name, hist) {
  const arr = hist[name] || []; if (!arr.length) return null;
  const first = arr[0].lb, best = Math.max(...arr.map((x) => x.lb)), last = arr[arr.length - 1];
  return { first, best, last: last.lb, lastD: last.d, n: arr.length, gain: first ? (best - first) / first : 0, arr };
}
// a PR = heavier than every earlier day for that exercise (the very first log is the starting point, not a PR)
function allPRs(hist) {
  const out = [];
  for (const [name, arr] of Object.entries(hist)) {
    let best = null;
    for (const { d, lb } of arr) { if (best !== null && lb > best) out.push({ d, name, lb, prev: best }); best = best === null ? lb : Math.max(best, lb); }
  }
  return out.sort((a, b) => (a.d < b.d ? 1 : a.d > b.d ? -1 : 0));
}
const prBefore = (name, d, hist) => { const arr = (hist[name] || []).filter((x) => x.d < d); return arr.length ? Math.max(...arr.map((x) => x.lb)) : null; };
const isPR = (name, d, lb, hist) => { const b = prBefore(name, d, hist); return b !== null && lb > b; };
function moveDoneOn(d) {
  const l = logged(d); if (!l) return false;
  const p = planOf(d);
  if (p === 'walk') return l.walkDone || l.steps >= S.settings.stepGoal;
  return exList(p, d).every((_, i) => l.ex[`${p}:${i}`]);
}
function doneThisWeek(p) {
  const t = todayStr();
  for (let d = weekStart(t); d <= t; d = addDays(d, 1)) if (planOf(d) === p && moveDoneOn(d)) return d;
  return null;
}

function viewWorkout() {
  return ui.wsess ? viewSession() : viewWorkDash();
}

function viewWorkDash() {
  const d = todayStr(), p = planOf(d), w = wk(p, d), l = L(d), st = S.settings, dt = now();
  const hist = liftHistory();
  const done = moveDone(d), n = exDone(d);
  const swapped = l.swap && l.swap !== basePlan(d);
  const progress = p === 'walk'
    ? `<div class="big">${l.steps.toLocaleString()}<small> / ${st.stepGoal.toLocaleString()} steps</small></div>`
    : `<div class="big">${n}<small> / ${w.ex.length} exercises</small></div>`;
  const pct = p === 'walk' ? Math.min(1, done ? 1 : l.steps / st.stepGoal) : n / w.ex.length;
  // this week, Sunday to Saturday
  let week = '';
  for (let x = weekStart(d), i = 0; i < 7; x = addDays(x, 1), i++) {
    const pl = planOf(x), fin = x <= d && moveDoneOn(x), missed = x < d && !fin;
    week += `<button class="wk ${fin ? 'fin' : ''} ${missed ? 'miss' : ''} ${x === d ? 'now' : ''}" data-act="dayprev" data-d="${x}" aria-label="Preview ${DOW[i]}: ${esc(WORKOUTS[pl].name)}"><i>${'SMTWTFS'[i]}</i><b>${fin ? '✓' : WORKOUTS[pl].tag}</b></button>`;
  }
  // strength numbers
  const lifts = Object.keys(hist).map((k) => liftStats(k, hist)).filter((s) => s.n >= 2);
  const gain = lifts.length ? lifts.reduce((a, s) => a + s.gain, 0) / lifts.length : null;
  const prs = allPRs(hist), month = addDays(d, -30);
  const prsMonth = prs.filter((x) => x.d > month).length;
  let wkDone = 0; for (let x = weekStart(d); x <= d; x = addDays(x, 1)) if (moveDoneOn(x)) wkDone++;
  const metric = (num, unit, label) => `<div class="metric"><div class="num">${num}<small>${unit}</small></div><div class="lbl">${label}</div></div>`;
  const prRows = prs.slice(0, 2).map((x) => `<div class="prrow"><span class="prtag">PR</span><span class="fname"><b>${esc(x.name)}</b><i>${shortDate(x.d)} · up ${+(x.lb - x.prev).toFixed(1)} lb</i></span><span class="fk">${+x.lb.toFixed(1)}<small> lb</small></span></div>`).join('');
  const btn = p === 'walk' ? (done ? 'Walk done ✓ · open' : 'Open walk') : done ? 'Workout done ✓ · review' : n ? `Continue workout (${n}/${w.ex.length})` : 'Start workout';
  return `<div class="scroll">
    <div class="card ${done ? 'good' : ''}">
      <div class="row"><div class="eyebrow">${DOW[dt.getDay()]}, ${MONTHS[dt.getMonth()].slice(0, 3)} ${dt.getDate()} · ${shiftLabel(d)}${dayInfo(d).afterNight ? ' · off nights' : ''}</div>${done ? workoutPill(p) : ''}</div>
      <div class="title lg">${esc(w.name)}${swapped ? ' <span class="pill">switched</span>' : ''}</div>
      ${progress}
      <div class="bar"><span style="width:${pct * 100}%"></span></div>
      <button class="link sm" data-act="openswap">Switch workout</button>
    </div>
    <div class="week">${week}</div>
    <div class="card"><div class="eyebrow">Strength</div><div class="metrics three">
      ${gain === null ? metric('—', '', 'Stronger') : metric((gain >= 0 ? '+' : '') + Math.round(gain * 100), '%', 'Stronger')}
      ${metric(prsMonth, '', 'PRs, 30 days')}
      ${metric(wkDone, '', 'Done this week')}</div>
      ${prRows ? `<div class="prs">${prRows}</div>` : `<div class="lbl ask">${sass('No weights logged, no gains to brag about, princess. Tap an exercise and log it.', 'Log the weight on each exercise and your gains and PRs show up here.')}</div>`}
    </div>
  </div>
  <div class="pin"><button class="btn ${done ? 'ghost' : ''}" data-act="startwork">${btn}</button></div>`;
}

function viewSession() {
  const d = todayStr(), p = planOf(d), w = wk(p, d), l = L(d), st = S.settings;
  const hist = liftHistory();
  const head = `<div class="row shead"><button class="iconb" data-act="wback" aria-label="Back to the workout dashboard">‹</button>
    <div class="stitle"><div class="eyebrow">Today's workout${l.swap && l.swap !== basePlan(d) ? ' · switched' : ''}</div><div class="title lg">${esc(w.name)}</div></div>
    <button class="link sm" data-act="sheet" data-sheet="about">About</button></div>`;
  const pr = ui.pr ? `<div class="nag pr pinpr">New PR: ${esc(ui.pr.name)} ${+ui.pr.lb.toFixed(1)} lb, up ${+(ui.pr.lb - ui.pr.prev).toFixed(1)} lb.${sass(' Okay Anna, who are you?!', '')}</div>` : '';
  if (p === 'walk') {
    return `<div class="scroll">${head}
      <div class="card center">
        <div class="big xl" id="stepsNum">${l.steps.toLocaleString()}</div>
        <div class="lbl">of ${st.stepGoal.toLocaleString()} steps${healthToday() ? ` · from Health at ${hmIso(S.stepsSync.at)}` : ''}</div>
        <div class="bar"><span id="stepsBar" style="width:${Math.min(100, (l.steps / st.stepGoal) * 100)}%"></span></div>
        ${S.stepsSync ? '<a class="link" href="shortcuts://run-shortcut?name=Body%20Tea%20Steps">Update from Health</a>' : '<button class="link" data-act="opensteps">Get steps from Health automatically</button>'}
      </div>
      <div class="card center"><div class="eyebrow">Slide to your step count</div>
        ${wheelHTML('steps')}
      </div>
    </div>
    <div class="pin"><button class="btn ${moveDone(d) ? 'ghost' : ''}" data-act="walkdone">${l.walkDone ? 'Walk done ✓ (tap to undo)' : 'I did my walk'}</button></div>`;
  }
  const rowsArr = w.ex.map(([name, sets, eq, , weighted], i) => {
    const on = l.ex[`${p}:${i}`], lb = l.w && l.w[name];
    const s = liftStats(name, hist);
    const right = !weighted ? `<span class="sets">${esc(sets)}</span>`
      : lb ? `<span class="wt">${isPR(name, d, lb, hist) ? '<span class="prtag">PR</span>' : ''}<b>${+lb.toFixed(1)}</b><small>lb</small></span>`
      : `<span class="wt none"><b>${s ? +s.last.toFixed(1) : '+'}</b><small>${s ? 'last' : 'weight'}</small></span>`;
    const ss = ssOf(p, i);
    return `<div class="ex ${on ? 'on' : ''}"><button class="check" data-act="ex" data-i="${i}" aria-label="${on ? 'Mark not done' : 'Mark done'}">${on ? '✓' : ''}</button>
      <button class="exbody" data-act="exopen" data-i="${i}"><b>${esc(name)}</b><i>${ss ? `<span class="sstag">Superset ${ss.letter}</span> · ` : ''}${esc(sets)} · ${esc(eq)}</i></button>${right.replace('<span class="', `<span data-act="exopen" data-i="${i}" class="tapr `)}</div>`;
  });
  // wrap each superset in a bracket so the pairs are obvious at a glance
  const done = new Set(), parts = [];
  rowsArr.forEach((html, i) => {
    if (done.has(i)) return;
    const ss = ssOf(p, i);
    if (!ss) { parts.push(html); return; }
    const members = ss.group.filter((j) => j < rowsArr.length); members.forEach((j) => done.add(j));
    parts.push(`<div class="ssg" aria-label="Superset ${ss.letter}">${members.map((j) => rowsArr[j]).join('')}</div>`);
  });
  const rows = parts.join('');
  return `<div class="scroll">${head}<div class="list">${rows}</div></div>
    <div class="pin">${pr || (moveDone(d) ? `<div class="nag hype pinpr">${esc(workoutDoneLine())}</div>` : `<div class="pinstat"><b>${exDone(d)}</b> of ${w.ex.length} done</div>`)}</div>`;
}

function ssNote(p, d, i) {
  const ss = ssOf(p, i); if (!ss) return '';
  const list = exList(p, d), others = ss.group.filter((j) => j !== i && list[j]).map((j) => list[j][0]);
  return `<p class="ssnote"><b>Superset ${ss.letter}:</b> do one set of this and ${others.map(esc).join(' and ')}, back to back, then rest.</p>`;
}
/* ---------- tap a day in the week strip: what that day's workout looks like ---------- */
function sheetDayPrev() {
  const d = ui.prevD, today = todayStr(), p = planOf(d), w = WORKOUTS[p], dt = parseD(d), l = logged(d);
  const when = d === today ? 'Today' : `${DOW[dt.getDay()]}, ${MONTHS[dt.getMonth()].slice(0, 3)} ${dt.getDate()}`;
  const fin = d <= today && moveDoneOn(d);
  let body;
  if (p === 'walk') {
    body = `<div class="card"><div class="big">${S.settings.stepGoal.toLocaleString()}<small> steps</small></div><p class="cue">${esc(w.about)}</p>${l && l.steps ? `<div class="lbl">She walked ${l.steps.toLocaleString()} steps.</div>` : ''}</div>`;
  } else {
    const list = exList(p, d), done = new Set(), parts = [];
    const row = (x, i) => { const on = l && l.ex && l.ex[`${p}:${i}`], lb = l && l.w && l.w[x[0]], ss = ssOf(p, i);
      return `<div class="pex ${on ? 'on' : ''}"><span class="pdot">${on ? '✓' : ''}</span><span class="fname"><b>${esc(x[0])}</b><i>${ss ? `<span class="sstag">Superset ${ss.letter}</span> · ` : ''}${esc(x[1])} · ${esc(x[2])}</i></span>${lb ? `<span class="wt"><b>${+lb.toFixed(1)}</b><small>lb</small></span>` : ''}</div>`; };
    list.forEach((x, i) => {
      if (done.has(i)) return;
      const ss = ssOf(p, i);
      if (!ss) { parts.push(row(x, i)); return; }
      const m = ss.group.filter((j) => j < list.length); m.forEach((j) => done.add(j));
      parts.push(`<div class="ssg">${m.map((j) => row(list[j], j)).join('')}</div>`);
    });
    body = `<div class="list">${parts.join('')}</div>`;
  }
  const nDone = p === 'walk' || !l ? 0 : exList(p, d).filter((_, i) => l.ex && l.ex[`${p}:${i}`]).length;
  const status = fin ? 'Done ✓' : nDone ? `${nDone} of ${exList(p, d).length} done` : d < today ? 'Missed' : shiftLabel(d);
  return `<div class="sheet"><div class="sheethead"><div><div class="eyebrow">${esc(when)} · ${esc(status)}</div><div class="title lg fit">${esc(w.name)}</div></div><button class="x big" data-act="close" aria-label="Close">×</button></div>
    <div class="scroll">${body}</div>
    <div class="pin">${d === today ? `<button class="btn" data-act="prevstart">${fin ? 'Review workout' : 'Start workout'}</button>` : '<button class="btn ghost" data-act="close">Got it</button>'}</div></div>`;
}
function sheetExercise() {
  const d = todayStr(), p = planOf(d), [name, sets, eq, cue, weighted] = exList(p, d)[ui.exi];
  const hist = liftHistory(), s = liftStats(name, hist);
  const metric = (num, unit, label) => `<div class="metric"><div class="num">${num}<small>${unit}</small></div><div class="lbl">${label}</div></div>`;
  let chart = '';
  if (s && s.n >= 2) {
    const pts = s.arr.slice(-12), lo = Math.min(...pts.map((x) => x.lb)), hi = Math.max(...pts.map((x) => x.lb)), span = hi - lo || 1;
    const xy = pts.map((x, i) => `${(i / (pts.length - 1)) * 300 + 10},${70 - ((x.lb - lo) / span) * 56}`).join(' ');
    chart = `<div class="card"><div class="eyebrow">Weight over time</div><svg class="spark" viewBox="0 0 320 80" preserveAspectRatio="none" role="img" aria-label="Weight from ${+s.first.toFixed(1)} to ${+s.last.toFixed(1)} lb"><polyline points="${xy}"/></svg>
      <div class="row lbl"><span>${shortDate(pts[0].d)} · ${+pts[0].lb.toFixed(1)} lb</span><span>${shortDate(pts[pts.length - 1].d)} · ${+pts[pts.length - 1].lb.toFixed(1)} lb</span></div></div>`;
  }
  return `<div class="sheet"><div class="sheethead"><div class="title lg fit">${esc(name)}</div><button class="x big" data-act="close" aria-label="Close">×</button></div>
    <div class="scroll">
      ${weighted ? `<div class="card"><div class="metrics three">${metric(s ? +s.best.toFixed(1) : '—', s ? ' lb' : '', 'Best (PR)')}${metric(s ? +s.last.toFixed(1) : '—', s ? ' lb' : '', s ? 'Last · ' + shortDate(s.lastD) : 'Last time')}${metric(s && s.n >= 2 ? (s.gain >= 0 ? '+' : '') + Math.round(s.gain * 100) : '—', s && s.n >= 2 ? '%' : '', 'Since first')}</div></div>
      <div class="card center"><div class="eyebrow">Weight used today</div>${wheelHTML('lift')}</div>` : ''}
      <div class="card"><div class="eyebrow">${esc(sets)} · ${esc(eq)}</div>${cue ? `<p class="cue">${esc(cue)}</p>` : ''}${ssNote(p, d, ui.exi)}</div>
      ${chart}
      <button class="btn ghost swapex" data-act="exswapopen">${esc(sass("Don't like this one? Swap it", 'Swap this exercise'))}</button>
    </div>
    <div class="pin"><button class="btn" data-act="exsave" id="exsave">${weighted ? `Save ${fmtLb(ui.exw)} · mark done` : 'Mark done'}</button></div></div>`;
}

/* ---------- swap one exercise: pick one of hers, one of ours, or type a new one ---------- */
function exChoices(p, d) {
  const w = WORKOUTS[p], have = new Set(exList(p, d).map((x) => x[0].toLowerCase()));
  const seen = new Set(), out = [];
  const add = (x, mine) => { const k = x[0].toLowerCase(); if (have.has(k) || seen.has(k)) return; seen.add(k); out.push({ x, mine }); };
  for (const x of (S.exLib && S.exLib[p]) || []) add(x, true);
  for (const x of [...(w.weeks ? w.weeks.flat() : w.ex || []), ...(w.extra || [])]) add(x, false);
  return out;
}
function sheetExSwap() {
  const d = todayStr(), p = planOf(d), cur = exList(p, d)[ui.exi], st = ui.exs;
  const choices = exChoices(p, d);
  const row = (c, i) => {
    const btn = `<button class="res pickex ${st.pick === i ? 'on' : ''}" data-act="exspick" data-i="${i}"><span class="fname"><b>${esc(c.x[0])}</b><i>${esc(c.x[1])} · ${c.mine ? 'Your exercise' : esc(c.x[2])}</i></span>${st.pick === i ? '<span class="tick">✓</span>' : ''}</button>`;
    if (!c.mine) return btn;
    const armed = st.del === c.x[0];
    return `<div class="mineex">${btn}<button class="exdel ${armed ? 'armed' : ''}" data-act="exsdel" data-n="${esc(c.x[0])}" aria-label="${armed ? 'Tap again to delete' : 'Delete'} ${esc(c.x[0])}">${armed ? 'Delete?' : '×'}</button></div>`;
  };
  const mine = choices.map((c, i) => [c, i]).filter(([c]) => c.mine), ours = choices.map((c, i) => [c, i]).filter(([c]) => !c.mine);
  const typed = st.typed.trim();
  const pickName = typed || (st.pick != null ? choices[st.pick].x[0] : '');
  return `<div class="sheet"><div class="sheethead"><button class="nav" data-act="exswapback" aria-label="Back">‹</button><div class="title lg fit">Swap ${esc(cur[0])}</div><button class="x big" data-act="close" aria-label="Close">×</button></div>
    <div class="scroll">
      <div class="fields"><label class="field"><span>Type a new exercise</span><input id="exsname" type="text" autocomplete="off" placeholder="Type it here" value="${esc(st.typed)}"></label>
        <label class="field"><span>Sets × reps</span><input id="exssets" type="text" autocomplete="off" value="${esc(st.sets)}"></label></div>
      ${mine.length ? `<div class="sec">Your exercises</div>${mine.map(([c, i]) => row(c, i)).join('')}` : ''}
      ${ours.length ? `<div class="sec">More ${esc(WORKOUTS[p].short.toLowerCase())} exercises</div>${ours.map(([c, i]) => row(c, i)).join('')}` : ''}
      <div class="seg scope" role="tablist"><button role="tab" class="${st.scope === 'today' ? 'on' : ''}" data-act="exsscope" data-v="today">Just today</button><button role="tab" class="${st.scope === 'always' ? 'on' : ''}" data-act="exsscope" data-v="always">Every time</button></div>
      <div class="lbl scopenote">${st.scope === 'always' ? `Replaces ${esc(cur[0])} in your plan from now on.` : `Back to ${esc(cur[0])} next time.`}</div>
    </div>
    <div class="pin"><button class="btn" data-act="exsdo" ${pickName ? '' : 'disabled'}>${pickName ? `Swap in ${esc(pickName.length > 26 ? pickName.slice(0, 25) + '…' : pickName)}` : 'Pick or type one'}</button></div></div>`;
}

function sheetScan() {
  return `<div class="sheet"><div class="sheethead"><button class="nav" data-act="scanback" aria-label="Back to food search">‹</button><div class="title lg">Scan barcode</div><button class="x big" data-act="close" aria-label="Close">×</button></div>
    <div class="scroll">
      <div class="scanbox" id="scanbox"><video id="scanvideo" playsinline muted autoplay></video><div class="scanguide"><span></span></div></div>
      <div class="scanstatus" id="scanstatus">Starting the camera…</div>
    </div>
    <div class="pin"><button class="btn ghost" data-act="scantype">Type the number instead</button></div></div>`;
}

let scanStop = null;
async function beginScan() {
  const v = $('#scanvideo'), st = $('#scanstatus');
  if (!v) return;
  try {
    scanStop = await startScan(v, gotCode, { forceZXing: params.get('zx') === '1' });
    if (ui.sheet !== 'scan') { scanStop(); scanStop = null; return; } // closed while the camera was starting
    st.textContent = 'Hold the barcode inside the box';
  } catch (e) {
    $('#scanbox') && $('#scanbox').classList.add('off');
    st.textContent = e.name === 'NotAllowedError'
      ? 'The camera is blocked. Allow it for Body Tea in your iPhone Settings, or type the number instead.'
      : e.name === 'NoCameraAPI' ? "This browser can't open the camera here. Type the number instead."
      : 'Could not start the camera. Type the number instead.';
  }
}
async function lookupBarcode(code) {
  const mine = S.custom.find((f) => f.barcode && codeVariants(code).includes(f.barcode));
  if (mine) return { food: mine };
  const fields = 'product_name,brands,nutriments,serving_size';
  for (const c of codeVariants(code)) {
    const r = await fetch(`https://world.openfoodfacts.org/api/v2/product/${c}.json?fields=${fields}`).then((x) => x.json());
    const f = r && r.product ? offMap(r.product) : null;
    if (f) return { food: { ...f, barcode: code } };
  }
  return { food: null };
}
async function gotCode(code) {
  scanStop = null;
  if (navigator.vibrate) navigator.vibrate(60);
  const st = $('#scanstatus'); if (st) st.textContent = `Got it: ${code}. Looking it up…`;
  const a = ui.add;
  try {
    const { food } = await lookupBarcode(code);
    if (!ui.add || ui.sheet !== 'scan') return;
    if (food) { a.sel = food; a.qty = 1; a.custom = false; }
    else { a.custom = true; a.sel = null; a.barcode = code; }
    ui.sheet = 'add'; render();
  } catch (e) {
    if (st) st.textContent = `Got ${code}, but couldn't reach the food database. Check your signal and scan again, or type it in.`;
    setTimeout(() => { if (ui.sheet === 'scan') { $('#scanbox').classList.remove('off'); beginScan(); } }, 2500);
  }
}

/* ---------- eating out: snap the plate (and the menu) ---------- */
const CAM_ICON = '<svg class="bicon" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 8h3l1.6-2.4h6.8L17 8h3a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z"/><circle cx="12" cy="13" r="3.6"/></svg>';
const fracQ = (q) => { const w = Math.floor(q), f = { 0: '', 0.25: '¼', 0.5: '½', 0.75: '¾' }[q - w]; return w ? `${w}${f}` : f; };
function sheetSnap() {
  const s = ui.snap;
  const chips = `<div class="chips">${MEALS.map((m) => `<button class="chip ${s.meal === m ? 'on' : ''}" data-act="snapmeal" data-m="${m}">${m}</button>`).join('')}</div>`;
  const head = (t) => `<div class="sheethead"><button class="nav" data-act="snapback" aria-label="Back">‹</button><div class="title lg">${t}</div><button class="x big" data-act="close" aria-label="Close">×</button></div>`;
  if (s.res) {
    const items = s.res.items;
    const sum = (k) => items.reduce((a, x) => a + x[k] * (x.q || 1), 0);
    const metric = (v, unit, label) => `<div class="metric"><div class="num">${r0(v)}<small>${unit}</small></div><div class="lbl">${label}</div></div>`;
    const rows = items.map((f, i) => { const q = f.q || 1; return `<div class="mrowf"><div class="fname"><b>${esc(f.name)}</b><i>${q === 1 ? esc(f.portion) : `${fracQ(q)} × ${esc(f.portion)}`} · ${r0(f.kcal * q)} cal</i></div>
      <div class="ministep"><button data-act="snapq" data-i="${i}" data-n="-0.25" aria-label="Less ${esc(f.name)}">−</button><b>${fracQ(q)}</b><button data-act="snapq" data-i="${i}" data-n="0.25" aria-label="More ${esc(f.name)}">+</button></div>
      <button class="x" data-act="snapdrop" data-i="${i}" aria-label="Leave out ${esc(f.name)}">×</button></div>`; }).join('');
    return `<div class="sheet">${head('Your plate')}
      <div class="scroll">
        <div class="card"><div class="metrics">${metric(sum('kcal'), '', 'Calories')}${metric(sum('p'), 'g', 'Protein')}${metric(sum('c'), 'g', 'Carbs')}${metric(sum('f'), 'g', 'Fiber')}</div>
          ${s.res.note ? `<div class="lbl snapnote">${esc(s.res.note)}</div>` : ''}</div>
        <div class="list">${rows || `<div class="empty">Nothing left. Start over or add it by hand.</div>`}</div>
        <div class="lbl snaphint">It's a guess from a photo. Use − and + if you ate less or more.</div>
        ${chips}
      </div>
      <div class="pin"><div class="pinrow"><button class="btn ghost" data-act="snapredo">Start over</button><button class="btn" data-act="snapadd" ${items.length ? '' : 'disabled'}>Add to ${s.meal}</button></div></div></div>`;
  }
  const slot = (k, title, sub) => `<div class="snapwrap"><label class="snapslot ${s[k] ? 'has' : ''}"><input type="file" accept="image/*" data-snap="${k}">
      ${s[k] ? `<img src="${s[k]}" alt="${title} photo">` : CAM_ICON}<b>${title}</b><i>${s[k] ? 'Tap to retake' : sub}</i></label>
      ${s[k] ? `<button class="x snapclear" data-act="snapclear" data-k="${k}" aria-label="Remove ${title.toLowerCase()} photo">×</button>` : ''}</div>`;
  return `<div class="sheet">${head('Snap a meal')}
    <div class="scroll">
      <div class="snaprow">${slot('plate', 'Your food', 'Take a picture')}${slot('menu', 'The menu', 'Eating out? Snap it too')}</div>
      <label class="field"><span>What is it? (optional, helps a lot)</span><input id="snapnote" type="text" autocomplete="off" placeholder="Like: 1 cup Kraft mac and cheese" value="${esc(s.note)}"></label>
      ${chips}
      ${s.err ? `<div class="nag soft">${esc(s.err)}</div>` : ''}
    </div>
    <div class="pin"><button class="btn" data-act="snapgo" ${!s.plate || s.busy ? 'disabled' : ''}>${s.busy ? esc(sass('Reading your plate, princess…', 'Reading your plate…')) : s.plate ? 'Estimate it' : 'Add a plate photo first'}</button></div></div>`;
}
// shrink before sending: small enough to upload fast, sharp enough to read a menu
async function shrinkPhoto(file, max) {
  const bmp = await createImageBitmap(file);
  const k = Math.min(1, max / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas'); c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', 0.82);
}
async function snapEstimate() {
  const s = ui.snap; s.busy = true; s.err = ''; render();
  const b64 = (u) => (u ? u.slice(u.indexOf(',') + 1) : null);
  try {
    const r = await fetch('/api/mealphoto', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: S.stepsId, note: s.note, plate: b64(s.plate), menu: b64(s.menu) }) });
    const o = await r.json().catch(() => ({}));
    if (ui.snap !== s) return;
    if (r.ok && o.items && o.items.length) s.res = { items: o.items, note: o.note || '' };
    else s.err = o.error === 'limit' ? sass("That's a lot of photos today, baby girl. Add the rest by hand.", 'Photo estimates are used up for today. Add the rest by hand.')
      : o.error === 'not_configured' ? 'Photo estimates are not switched on yet.'
      : sass("Couldn't make out that plate, queen. Try a closer, brighter photo, or add it by hand.", "Couldn't read that photo. Try a closer, brighter one, or add it by hand.");
  } catch (e) { if (ui.snap === s) s.err = 'No connection. Try again when you have signal.'; }
  s.busy = false; if (ui.snap === s) render();
}

function sheetMeal() {
  const m = ui.mealEdit, l = L(todayStr());
  const items = l.foods.map((f, i) => ({ f, i })).filter((x) => x.f.meal === m);
  const sum = (k) => items.reduce((a, x) => a + x.f[k] * x.f.qty, 0);
  const metric = (v, unit, label) => `<div class="metric"><div class="num">${r0(v)}<small>${unit}</small></div><div class="lbl">${label}</div></div>`;
  const rows = items.map(({ f, i }) => `<div class="mrowf">
      <button class="fname" data-act="editfood" data-i="${i}"><b>${esc(f.name)}</b><i>${esc(f.serving)} · ${r0(f.kcal * f.qty)} cal · ${r0(f.p * f.qty)}g protein</i></button>
      <div class="ministep"><button data-act="mqty" data-i="${i}" data-n="-0.5" aria-label="Less ${esc(f.name)}">−</button><b>${f.qty}</b><button data-act="mqty" data-i="${i}" data-n="0.5" aria-label="More ${esc(f.name)}">+</button></div>
      <button class="x" data-act="delfood" data-i="${i}" aria-label="Remove ${esc(f.name)}">×</button></div>`).join('');
  return `<div class="sheet"><div class="sheethead"><div class="title lg">${m}</div><button class="x big" data-act="close" aria-label="Close">×</button></div>
    <div class="scroll">
      <div class="card"><div class="metrics">${metric(sum('kcal'), '', 'Calories')}${metric(sum('p'), 'g', 'Protein')}${metric(sum('c'), 'g', 'Carbs')}${metric(sum('f'), 'g', 'Fiber')}</div></div>
      <div class="meal">${rows || `<div class="empty">${sass(EMPTY_MEAL[m], 'Nothing logged yet.')}</div>`}</div>
      ${items.length ? '<div class="hint">Tap a food to change it or move it to another meal.</div>' : ''}
    </div>
    <div class="pin"><button class="btn" data-act="openadd" data-m="${m}">+ Add to ${m}</button></div></div>`;
}

function sheetAbout() {
  const w = wk(planOf(todayStr()), todayStr());
  return `<div class="sheet"><div class="sheethead"><div class="title lg fit">${esc(w.name)}</div><button class="x big" data-act="close" aria-label="Close">×</button></div>
    <div class="scroll"><div class="card about"><div class="eyebrow">What this workout is</div><p>${esc(w.about)}</p></div>
      <div class="card about"><div class="eyebrow">How to do it</div><ul>${w.tips.map((t) => `<li>${esc(t)}</li>`).join('')}</ul></div>
      ${w.ex.length ? `<div class="card about"><div class="eyebrow">Today's ${w.ex.length} exercises</div><ul>${w.ex.map((x) => `<li><b>${esc(x[0])}</b> · ${esc(x[1])}</li>`).join('')}</ul></div>` : ''}
      ${creditLine()}
    </div></div>`;
}

function sheetSwap() {
  const d = todayStr(), base = basePlan(d) || 'walk', pick = ui.swapPick;
  return `<div class="sheet"><div class="sheethead"><div class="title lg">Switch workout</div><button class="x big" data-act="close" aria-label="Close">×</button></div>
    <div class="scroll">
      <p class="hint big2">Today's plan is <b>${esc(WORKOUTS[base].name)}</b>. Switch only if you need to.</p>
      <div class="card center">${wheelHTML('swap')}<div class="lbl">Pink with ✓ = already done this week</div></div>
      ${ui.swapArmed ? `<div class="nag">${esc(swapRoast(planOf(d), ui.swapArmed))}</div>` : ''}
      <div class="card about" id="swapAbout">${swapAbout(pick)}</div>
    </div>
    <div class="pin"><button class="btn" data-act="doswap" id="swapBtn">${swapLabel(pick)}</button></div></div>`;
}
const swapAbout = (k) => { const dd = doneThisWeek(k); return `<div class="eyebrow">${esc(WORKOUTS[k].name)}${dd ? ` · done ${DOW[parseD(dd).getDay()]}` : ''}</div><p>${esc(WORKOUTS[k].about)}</p>`; };
const CREDIT = 'App developed by Payton Pitts';
const creditLine = () => `<div class="credit">${CREDIT}</div>`;
// what an empty meal says (roast mode)
const EMPTY_MEAL = {
  Breakfast: "No breakfast? Slim thick don't work like that, baby.",
  Lunch: 'No lunch, princess? The booty noticed.',
  Dinner: 'Skipping dinner? Body tea needs fuel, queen.',
  Snacks: 'No snacks? Even princesses snack, Anna.',
};
const sass = (rude, polite) => (S.settings.roast ? rude : polite);
// the nice side of roast mode: she gets hyped when she does well
const pickBy = (list, seed) => list[Math.abs(seed) % list.length];
const daySeed = () => parseD(todayStr()).getDate();
const HYPE_MOVE = { pull: 'Sleeveless season ✓', shoulders: 'Boulder shoulders ✓', legs: 'Booty built ✓', abs: 'Waist snatched ✓', walk: '10k queen ✓' };
const workoutPill = (p) => `<span class="pill good">${sass(HYPE_MOVE[p], 'Done ✓')}</span>`;
const workoutDoneLine = () => sass(pickBy(['You ate that, baby girl. Workout done.', 'Look at you go, princess. Workout done.', 'That was a serve, queen. Workout done.', 'Slim thick loading... workout done, Anna.'], daySeed()), 'Workout done. Nice work, Anna.');
// eating well = protein goal hit and calories within 15% of the goal; without goals set, 3 meals logged
function foodGood(d) {
  const l = L(d), t = totals(d), g = S.settings.goals;
  if (!l.foods.length) return false;
  if (g.kcal || g.p) return (!g.p || t.p >= g.p) && (!g.kcal || (t.kcal >= g.kcal * 0.85 && t.kcal <= g.kcal * 1.15));
  return new Set(l.foods.map((f) => f.meal).filter((m) => m !== 'Snacks')).size >= 3;
}
const foodPill = () => `<span class="pill good">${sass(pickBy(['Fed and thriving ✓', 'Protein princess ✓', 'Fueled up, queen ✓'], daySeed()), 'Goals hit ✓')}</span>`;
// what she hears for trying to dodge today's plan
function swapRoast(from, to) {
  if (!S.settings.roast) return `Today's plan is ${WORKOUTS[from].name}. Switch anyway?`;
  const was = WORKOUTS[from].short;
  // each workout she switches to gets its own roast
  return {
    walk: "Walking? That's your favorite. It can't be that bad of a day, princess.",
    abs: 'Pilates instead? Lying on a mat is not a whole plan, baby girl.',
    shoulders: `Shoulders instead of ${was}? Boulder shoulders won't cover for skipping that, queen.`,
    legs: "Legs instead? Okay, booty over plans. I'll allow it this once.",
    pull: `Arms instead of ${was}? The sleeveless tops will thank you, but I'm watching you, Anna.`,
  }[to] || 'So you want to be a baby today, baby girl?';
}
const swapLabel = (k) => {
  const cur = planOf(todayStr());
  if (k === cur) return 'Keep today\'s workout';
  if (ui.swapArmed === k) return sass(`Yes, I'm being a baby. Switch to ${WORKOUTS[k].short}`, `Yes, switch to ${WORKOUTS[k].short}`);
  return `Switch to ${WORKOUTS[k].short}`;
};

function viewFood() {
  const d = todayStr(), l = L(d), t = totals(d), g = S.settings.goals;
  const metric = (v, unit, label, goal) =>
    `<div class="metric"><div class="num">${r0(v)}<small>${unit}</small></div><div class="lbl">${label}</div>${goal ? `<div class="lbl goal">of ${r0(goal)}</div>` : ''}<div class="bar"><span style="width:${goal ? Math.min(100, (v / goal) * 100) : 0}%"></span></div></div>`;
  const meals = MEALS.map((m) => {
    const items = l.foods.map((f, i) => ({ f, i })).filter((x) => x.f.meal === m);
    const kc = items.reduce((a, x) => a + x.f.kcal * x.f.qty, 0);
    return `<div class="meal" data-act="openmeal" data-m="${m}"><button class="mealhead" data-act="openmeal" data-m="${m}"><b>${m}</b><span>${r0(kc)} cal <em>Edit ›</em></span></button>${items.map(({ f, i }) =>
      `<div class="food"><button class="fname" data-act="editfood" data-i="${i}"><b>${esc(f.name)}</b><i>${f.qty} × ${esc(f.serving)} · ${r0(f.p * f.qty)}g protein</i></button><span class="fk">${r0(f.kcal * f.qty)}</span><button class="x" data-act="delfood" data-i="${i}" aria-label="Remove ${esc(f.name)}">×</button></div>`).join('') || '<div class="empty">Nothing logged</div>'}</div>`;
  }).join('');
  return `<div class="scroll">
    <div class="card"><div class="metrics">${metric(t.kcal, '', 'Calories', g.kcal)}${metric(t.p, 'g', 'Protein', g.p)}${metric(t.c, 'g', 'Carbs', g.c)}${metric(t.f, 'g', 'Fiber', g.f)}</div>
    ${g.kcal || g.p ? '' : '<button class="link" data-act="opengoals">Set daily goals</button>'}</div>
    ${meals}
  </div>
  <div class="pin"><button class="btn" data-act="openadd">+ Log food</button></div>`;
}

function viewSchedule() {
  const [y, m] = ui.cal.split('-').map(Number);
  const first = new Date(y, m - 1, 1), dim = new Date(y, m, 0).getDate();
  let cells = '';
  for (let i = 0; i < first.getDay(); i++) cells += '<span class="day blank"></span>';
  for (let n = 1; n <= dim; n++) {
    const d = `${ui.cal}-${pad(n)}`, sh = shiftOf(d), pl = basePlan(d);
    cells += `<button class="day s-${sh} ${d === todayStr() ? 'today' : ''}" data-act="cycle" data-d="${d}"><b>${n}</b><i>${sh === 'night' ? '☾' : sh === 'day' ? '☀' : ''}</i><em>${pl ? WORKOUTS[pl].tag : ''}</em></button>`;
  }
  return `<div class="scroll">
    <div class="row head"><button class="nav" data-act="month" data-n="-1" aria-label="Previous month">‹</button><div class="title lg">${MONTHS[m - 1]} ${y}</div><button class="nav" data-act="month" data-n="1" aria-label="Next month">›</button></div>
    <div class="dow">${['S', 'M', 'T', 'W', 'T', 'F', 'S'].map((x) => `<span>${x}</span>`).join('')}</div>
    <div class="grid">${cells}</div>
    <div class="legend"><span><i class="sw night"></i>Night</span><span><i class="sw dayk"></i>Day</span><span>B back+arms · S shoulders · L legs · P pilates · W walk</span></div>
    <div class="hint">Tap a day to change it: off → day → night.</div>
    ${ui.msg ? `<div class="nag soft">${esc(ui.msg)}</div>` : ''}
    ${creditLine()}
  </div>
  <div class="pin"><label class="btn">Upload schedule screenshot<input type="file" accept="image/*" id="shot" hidden></label></div>`;
}

/* ---------- sheets ---------- */
/* ---------- settings: phone-style list (DAR settings spec) ---------- */
const VERSION = '1.2';
const ICON = {
  roast: '<path d="M12 3c.5 3 4 5 4 9a4 4 0 0 1-8 0c0-2 1-3.5 2-4.5.2 1.8 1 2.8 2 3.2C12 8.5 11 6 12 3z"/>',
  bell: '<path d="M6 16v-5a6 6 0 0 1 12 0v5l1.5 2h-15z"/><path d="M10 20.5a2 2 0 0 0 4 0"/>',
  moon: '<path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z"/>',
  goals: '<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="4"/><path d="M12 12h.01"/>',
  clock: '<circle cx="12" cy="12" r="8"/><path d="M12 8v4l3 2"/>',
  cal: '<rect x="4" y="5" width="16" height="15" rx="2"/><path d="M4 10h16M9 3v4M15 3v4"/>',
  data: '<path d="M4 7l8-4 8 4v10l-8 4-8-4z"/><path d="M4 7l8 4 8-4M12 11v10"/>',
  steps: '<path d="M8 4c1.7 0 2.5 2 2.5 4.5S9.5 13 8 13s-2.5-2-2.5-4.5S6.3 4 8 4zM6 15.5h4V17a2 2 0 0 1-4 0zM16 7c1.7 0 2.5 2 2.5 4.5S17.5 16 16 16s-2.5-2-2.5-4.5S14.3 7 16 7zM14 18.5h4v.5a2 2 0 0 1-4 0z"/>',
  info: '<circle cx="12" cy="12" r="8"/><path d="M12 11v5M12 8h.01"/>',
};
const ico = (k) => `<svg class="ico" viewBox="0 0 24 24" aria-hidden="true">${ICON[k]}</svg>`;
const range = (a, b, s) => Array.from({ length: Math.floor((b - a) / s) + 1 }, (_, i) => a + i * s);
const G = () => S.settings.goals;
const WHEELS = {
  kcal: { vals: range(0, 4000, 50), fmt: (v) => (v ? `${v.toLocaleString()} cal` : 'Not set'), get: () => G().kcal, set: (v) => { G().kcal = v; } },
  p: { vals: range(0, 300, 5), fmt: (v) => (v ? `${v} g` : 'Not set'), get: () => G().p, set: (v) => { G().p = v; } },
  c: { vals: range(0, 500, 5), fmt: (v) => (v ? `${v} g` : 'Not set'), get: () => G().c, set: (v) => { G().c = v; } },
  f: { vals: range(0, 80, 1), fmt: (v) => (v ? `${v} g` : 'Not set'), get: () => G().f, set: (v) => { G().f = v; } },
  oz: { vals: range(8, 64, 2), fmt: (v) => `${v} oz`, get: () => S.settings.bottleOz, set: (v) => { S.settings.bottleOz = v; } },
  bottles: { vals: range(1, 6, 1), fmt: (v) => `${v} × ${S.settings.bottleOz} oz = ${v * S.settings.bottleOz} oz`, get: () => S.settings.bottles, set: (v) => { S.settings.bottles = v; } },
  stepGoal: { vals: range(2000, 25000, 500), fmt: (v) => `${v.toLocaleString()} steps`, get: () => S.settings.stepGoal, set: (v) => { S.settings.stepGoal = v; } },
  lift: { vals: range(0, 400, 2.5), fmt: (v) => fmtLb(v), get: () => ui.exw, set: (v) => { ui.exw = v; },
    after: (v) => { const b = $('#exsave'); if (b) b.textContent = `Save ${fmtLb(v)} · mark done`; } },
  swap: { vals: ['pull', 'shoulders', 'legs', 'abs', 'walk'], fmt: (k) => `${WORKOUTS[k].short}${doneThisWeek(k) ? ' ✓' : ''}`, cls: (k) => (doneThisWeek(k) ? 'fin' : ''),
    get: () => ui.swapPick, set: (k) => { ui.swapPick = k; },
    after: (k) => { if (ui.swapArmed && ui.swapArmed !== k) { ui.swapArmed = null; render(); return; } $('#swapAbout').innerHTML = swapAbout(k); $('#swapBtn').textContent = swapLabel(k); } },
  steps: {
    vals: range(0, 30000, 500), fmt: (v) => v.toLocaleString(), get: () => L(todayStr()).steps, set: (v) => { L(todayStr()).steps = v; },
    after: (v) => { $('#stepsNum').textContent = v.toLocaleString(); $('#stepsBar').style.width = Math.min(100, (v / S.settings.stepGoal) * 100) + '%'; },
  },
};
function wheelHTML(key) {
  const w = WHEELS[key], cur = w.get();
  let idx = w.vals.indexOf(cur);
  if (idx < 0) idx = w.vals.findIndex((v) => v >= cur);
  if (idx < 0) idx = w.vals.length - 1;
  return `<div class="wheel" data-wheel="${key}" data-idx="${idx}"><div class="wpad"></div>${w.vals.map((v) => `<div class="witem ${w.cls ? w.cls(v) : ''}">${w.fmt(v)}</div>`).join('')}<div class="wpad"></div></div>`;
}

const mq = window.matchMedia ? matchMedia('(prefers-color-scheme: dark)') : { matches: true, addEventListener() {} };
const isDark = () => (S.settings.theme ? S.settings.theme === 'dark' : mq.matches);
function applyTheme() {
  document.documentElement.dataset.theme = isDark() ? 'dark' : 'light';
  const m = $('meta[name=theme-color]'); if (m) m.content = isDark() ? '#0b0b0d' : '#ffffff';
}

function pushState() {
  if (ui.pushMsg) return { text: ui.pushMsg, warn: true };
  if (S.push) return { text: 'On for this phone', warn: false };
  if (!('PushManager' in window) || !('Notification' in window)) return { text: 'Add Body Tea to the Home Screen first', warn: true };
  if (Notification.permission === 'denied') return { text: 'Blocked. Allow it in iPhone Settings › Notifications', warn: true };
  return { text: 'Off', warn: false };
}
const hm = (m) => { const h = Math.floor(m / 60), mm = m % 60, h12 = ((h + 11) % 12) + 1; return `${h12}${mm ? ':' + pad(mm) : ''}${h < 12 ? 'a' : 'p'}`; };
function savedMonths() {
  const by = {};
  for (const [d, t] of Object.entries(S.shifts)) { const k = d.slice(0, 7); (by[k] ||= { night: 0, day: 0 })[t]++; }
  return Object.keys(by).sort().map((k) => ({ ym: k, ...by[k] }));
}
const monthName = (ym, short) => { const [y, m] = ym.split('-').map(Number); return `${short ? MONTHS[m - 1].slice(0, 3) : MONTHS[m - 1]} ${y}`; };
const hmIso = (iso) => { const d = new Date(iso); return hm(d.getHours() * 60 + d.getMinutes()); };
// steps get their own small card next to the workout, with when Health last sent them
function stepsCard(p, l) {
  const goal = S.settings.stepGoal, hit = l.steps >= goal;
  const when = healthToday() ? `Updated ${hmIso(S.stepsSync.at)}` : S.stepsSync ? 'Not updated yet' : 'Tap to connect Health';
  const inner = `<div class="eyebrow">Steps</div>
      <div class="big">${l.steps.toLocaleString()}</div>
      <div class="lbl">of ${goal >= 1000 ? `${+(goal / 1000).toFixed(1)}k` : goal}${p === 'walk' ? ' · walk day' : ''}</div>
      <div class="lbl synced">${when}</div>
      <div class="bar"><span style="width:${Math.min(100, (l.steps / goal) * 100)}%"></span></div>`;
  const cls = `card tap stepcard ${hit ? 'good' : ''}`;
  return S.stepsSync
    ? `<a class="${cls}" href="shortcuts://run-shortcut?name=Body%20Tea%20Steps" aria-label="${l.steps} steps. Update from Health">${inner}</a>`
    : `<button class="${cls}" data-act="opensteps">${inner}</button>`;
}
function toast(text) {
  let t = document.getElementById('toast');
  if (!t) { t = document.createElement('div'); t.id = 'toast'; t.setAttribute('role', 'status'); document.body.appendChild(t); }
  t.textContent = text; t.classList.add('show');
  clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove('show'), 3500);
}
const healthToday = () => !!(S.stepsSync && ymd(new Date(S.stepsSync.at)) === ymd(new Date()));
const stepLink = () => `${location.origin}/api/steps?id=${S.stepsId}`;
const note = (id) => (ui.note && ui.note.id === id ? ui.note.text : '');

const STATUS = {
  goals() {
    const g = G(), st = S.settings, rest = `${st.bottles * st.bottleOz} oz water · ${st.stepGoal / 1000}k steps`;
    if (!g.kcal && !g.p) return { text: `Food goals not set · ${rest}`, warn: true };
    return { text: `${g.kcal ? g.kcal.toLocaleString() + ' cal' : 'No cal goal'} · ${g.p} g protein · ${g.c} g carbs · ${g.f} g fiber · ${rest}`, warn: false };
  },
  reminders() {
    if (!S.push) return { text: 'Phone notifications are off', warn: true };
    if (!Object.keys(S.shifts).length) return { text: 'Waiting for your schedule · nothing sends until it is saved', warn: true };
    return { text: `${S.settings.roast ? 'Roasts' : 'Polite reminders'} · timed around your shifts`, warn: false };
  },
  schedule() {
    const ms = savedMonths();
    if (!ms.length) return { text: 'No schedule yet · upload a screenshot in Schedule', warn: true };
    const nights = ms.reduce((a, m) => a + m.night, 0);
    return { text: `${ms.map((m) => monthName(m.ym, true)).join(' · ')} · ${nights} night shifts`, warn: false };
  },
  steps() {
    if (!S.stepsSync) return { text: 'Not set up · steps are typed in by hand', warn: true };
    const d = new Date(S.stepsSync.at);
    return { text: `From Health · ${S.stepsSync.steps.toLocaleString()} steps at ${hmIso(S.stepsSync.at)}${healthToday() ? '' : ` on ${MONTHS[d.getMonth()].slice(0, 3)} ${d.getDate()}`}`, warn: false };
  },
  data() {
    const n = Object.values(S.log).filter((l) => l.foods.length || l.water || l.steps || Object.values(l.ex).some(Boolean)).length;
    const last = S.lastBackup ? `backed up ${MONTHS[+S.lastBackup.slice(5, 7) - 1].slice(0, 3)} ${+S.lastBackup.slice(8)}` : 'never backed up';
    return { text: `${n} day${n === 1 ? '' : 's'} logged on this phone · ${last}`, warn: !S.lastBackup && n >= 7 };
  },
  about() { return { text: `Body Tea ${VERSION} · developed by Payton Pitts`, warn: false }; },
};

function fold(id, title, status, body, warn) {
  const open = ui.fold === id;
  return `<div class="fold ${open ? 'open' : ''}"><button class="fhead" data-act="fold" data-id="${id}" aria-expanded="${open}">
    <span class="stext"><b>${esc(title)}</b><i class="${warn ? 'warn' : ''}">${esc(status)}</i></span><span class="chev ${open ? 'down' : ''}">›</span></button>
    ${open ? `<div class="fbody">${body}</div>` : ''}</div>`;
}
const dangerBtn = (id, label, verb) => `<button class="btn danger" data-act="danger" data-id="${id}">${ui.armed === id ? `Tap again to ${verb}` : label}</button>`;
const wfold = (key, title) => fold(key, title, WHEELS[key].fmt(WHEELS[key].get()), wheelHTML(key));

const SECTIONS = {
  goals: { name: 'Daily goals', folds: () => [
    wfold('kcal', 'Calories'), wfold('p', 'Protein'), wfold('c', 'Carbs'), wfold('f', 'Fiber'),
    wfold('oz', 'Bottle size'), wfold('bottles', 'Bottles a day'),
    wfold('stepGoal', 'Steps on walk days'),
  ] },
  reminders: { name: 'Reminders', folds: () => {
    const kinds = { food: 'Food', water: 'Water', gym: 'Workout', walk: 'Walk', snack: 'Food check-in' };
    const line = (label, day) => {
      const by = {}; for (const s of slotsFor(day)) (by[kinds[s.kind]] ||= []).push(hm(s.at));
      return `<div class="when"><b>${label}</b><span>${Object.entries(by).map(([k, v]) => `${k} ${v.join(', ')}`).join(' · ')}</span></div>`;
    };
    return [
      fold('test', 'Send a test', note('test') || (S.push ? 'Sends one reminder to this phone now' : 'Turn on phone notifications first'),
        `<button class="btn" data-act="testpush">Send a test</button>`, !S.push && !note('test')),
      fold('times', 'When they come', 'Only water during a shift · only if not done yet',
        line('Off day', { shift: 'off', plan: 'legs' }) + line('Day shift', { shift: 'day', plan: 'legs' }) +
        line('Before a night', { shift: 'night', plan: 'legs' }) + line('After a night', { shift: 'off', afterNight: true, plan: 'walk' }) +
        line('Between nights', { shift: 'night', afterNight: true, plan: 'walk' }) +
        '<p>During a shift, only water reminders and the 11:45 pm food check-in are sent. Nothing at all is sent before your schedule is saved.</p>'),
    ];
  } },
  schedule: { name: 'Schedule', folds: () => {
    const ms = savedMonths();
    return [
      fold('months', 'Saved months', ms.length ? `${ms.length} month${ms.length === 1 ? '' : 's'} saved` : 'Nothing saved yet',
        ms.length ? ms.map((m) => `<div class="when"><b>${monthName(m.ym)}</b><span>${m.night} nights · ${m.day} day shifts</span></div>`).join('') : '<p>Upload a screenshot on the Schedule tab.</p>', !ms.length),
      fold('clear', 'Clear saved schedule', note('clear') || 'Removes every saved shift',
        `<p>Workouts go back to a plain rotation until a new schedule is uploaded.</p>${dangerBtn('clear', 'Clear saved schedule', 'clear it')}`),
    ];
  } },
  steps: { name: 'Step tracking', folds: () => [
    fold('link', 'Your step link', note('link') || 'Goes in the shortcut. Private to this phone',
      `<p>The Shortcut sends your Health step count to this link. Keep it private, princess.</p><div class="code">${esc(stepLink())}</div><button class="btn" data-act="copylink">Copy link</button>`),
    fold('make', 'Make the shortcut', 'One time, about 2 minutes', `<ol class="howto">
      <li>Open the <b>Shortcuts</b> app, tap <b>+</b>, and name it <b>Body Tea Steps</b>.</li>
      <li>Add <b>Find Health Samples</b>. Set Type to <b>Steps</b> and Start Date to <b>Today</b>.</li>
      <li>Add <b>Calculate Statistics</b> and set it to <b>Sum</b> of Health Samples.</li>
      <li>Add <b>Get Contents of URL</b> and paste your step link. Tap the arrow: Method <b>POST</b>, Request Body <b>Form</b>, add a Text field named <b>steps</b> and pick <b>Statistics</b> as its value.</li>
      <li>Tap <b>▶</b> once and allow Health access.</li></ol>`),
    fold('auto', 'Run it automatically', 'So the walk roasts know you walked', `<ol class="howto">
      <li>In Shortcuts, open <b>Automation</b>, tap <b>+</b>, then <b>Time of Day</b>.</li>
      <li>Pick <b>4:30 PM</b>, <b>Daily</b>, and <b>Run Immediately</b>.</li>
      <li>Choose <b>Body Tea Steps</b> and tap Done.</li>
      <li>Add a second one at <b>8:30 PM</b>. More times means fresher steps.</li></ol>
      <p>Walk reminders go out between 5 and 9 pm, so these times catch your steps first.</p>`),
    fold('check', 'Check it worked', note('check') || (S.stepsSync ? `Last update ${S.stepsSync.steps.toLocaleString()} steps at ${hmIso(S.stepsSync.at)}` : 'Run the shortcut once, then check'),
      `<button class="btn" data-act="checksteps">Check now</button>`, !S.stepsSync && !note('check')),
  ] },
  data: { name: 'Your data', folds: () => [
    fold('backup', 'Back up', note('backup') || (S.lastBackup ? `Last backup ${S.lastBackup}` : 'Never backed up'),
      `<p>Saves a file with everything logged here. Keep it in Files or iCloud Drive.</p><button class="btn" data-act="backup">Download backup</button>`, !S.lastBackup && !note('backup')),
    fold('restore', 'Restore from a backup', note('restore') || 'Replaces what is on this phone',
      `<p>Pick a Body Tea backup file. Everything on this phone is replaced by it.</p><label class="btn ghost">Choose backup file<input type="file" accept=".json,application/json" id="restorefile" hidden></label>`),
    fold('wipe', 'Delete everything', 'Food log, workouts, water, schedule and settings',
      `<p>This cannot be undone. Download a backup first if you might want it back.</p>${dangerBtn('wipe', 'Delete everything', 'delete everything')}`),
  ] },
  about: { name: 'About', folds: () => [
    fold('update', 'Get the latest version', `Body Tea ${VERSION}`,
      `<p>Reloads the app so the newest changes show up. Nothing logged is lost.</p><button class="btn" data-act="update">Reload app</button>`),
    fold('dev', 'Developer', 'App developed by Payton Pitts', `<div class="note">
      <div class="eyebrow">A note from Payton</div>
      <p>This app was made with love and laughter. Mostly laughter, if we're being honest about the roasts. I hope it helps you hop back on your horsie and ride it all the way to body tea.</p>
      <p>Every "oink oink" comes from a place of love. Every "no meal? no booty" is a public service announcement. This is what happens when your boyfriend learns to code just to remind you to drink water.</p>
      <p>So drink your water, log your food, lift the heavy things, and remember the gym is literally in your building. I'm proud of you already.</p>
      <p class="sig">Love, Payton</p></div>`),
    fold('where', 'Where your data lives', 'On this phone only',
      '<p>Your food log, workouts, water and schedule are saved right here on your phone, Anna. The reminder server only knows your shift plan and whether today\'s boxes are checked, so it knows when to nag you.</p>'),
  ] },
};

function sheetSettings() {
  if (ui.sec) {
    const s = SECTIONS[ui.sec];
    return `<div class="sheet ${ui.anim || ''}"><div class="shead2"><button class="back" data-act="secback">‹ ${ui.secFrom ? 'Back' : 'Settings'}</button><h2>${s.name}</h2></div>
      <div class="scroll folds">${s.folds().join('')}</div></div>`;
  }
  const st = S.settings, ps = pushState();
  const sw = (key, icon, name, sub, on, warn) =>
    `<button class="srow" data-act="sw" data-key="${key}" role="switch" aria-checked="${on}">${ico(icon)}<span class="stext"><b>${name}</b><i class="${warn ? 'warn' : ''}">${esc(sub)}</i></span><span class="switch ${on ? 'on' : ''}"><span></span></span></button>`;
  const row = (sec, icon, name) => {
    const s = STATUS[sec]();
    return `<button class="mrow" data-act="sec" data-sec="${sec}">${ico(icon)}<span class="stext"><b>${name}</b><i class="${s.warn ? 'warn' : ''}">${esc(s.text)}</i></span><span class="chev">›</span></button>`;
  };
  return `<div class="sheet ${ui.anim || ''}"><div class="shead2 top"><h2>Settings</h2><button class="softx" data-act="close" aria-label="Close settings"><span>×</span></button></div>
  <div class="slist">
    <div class="sgroup">
    ${sw('roast', 'roast', 'Roast mode', st.roast ? 'Rude reminders' : 'Polite reminders', st.roast)}
    ${sw('push', 'bell', 'Phone notifications', ps.text, !!S.push, ps.warn)}
    ${sw('dark', 'moon', 'Dark mode', st.theme ? 'Set here' : 'Following the phone', isDark())}
    </div>
    <div class="sgroup">
    ${row('goals', 'goals', 'Daily goals')}
    ${row('reminders', 'clock', 'Reminders')}
    ${row('schedule', 'cal', 'Schedule')}
    ${row('steps', 'steps', 'Step tracking')}
    ${row('data', 'data', 'Your data')}
    ${row('about', 'info', 'About')}
    </div>
  </div></div>`;
}

function sheetAdd() {
  const a = ui.add;
  if (a.sel) {
    const f = a.sel, q = a.qty;
    return `<div class="sheet"><div class="sheethead"><button class="nav" data-act="addback" aria-label="Back">‹</button><div class="title lg fit">${a.editIdx != null ? 'Edit · ' : ''}${esc(f.name)}</div><button class="x big" data-act="close" aria-label="Close">×</button></div>
    <div class="scroll">
      <div class="card center"><div class="eyebrow">Servings · ${esc(f.serving)}</div>
        <div class="stepper"><button data-act="qty" data-n="-0.5" aria-label="Less">−</button><div class="big xl">${q}</div><button data-act="qty" data-n="0.5" aria-label="More">+</button></div></div>
      <div class="card"><div class="metrics">
        <div class="metric"><div class="num">${r0(f.kcal * q)}</div><div class="lbl">Calories</div></div>
        <div class="metric"><div class="num">${r0(f.p * q)}<small>g</small></div><div class="lbl">Protein</div></div>
        <div class="metric"><div class="num">${r0(f.c * q)}<small>g</small></div><div class="lbl">Carbs</div></div>
        <div class="metric"><div class="num">${r0(f.f * q)}<small>g</small></div><div class="lbl">Fiber</div></div></div></div>
      <div class="chips">${MEALS.map((m) => `<button class="chip ${a.meal === m ? 'on' : ''}" data-act="meal" data-m="${m}">${m}</button>`).join('')}</div>
    </div><div class="pin">${a.editIdx != null
      ? `<div class="pinrow"><button class="btn ghost danger-ghost" data-act="removeedit">Remove</button><button class="btn" data-act="addfood">Save changes</button></div>`
      : `<button class="btn" data-act="addfood">Add to ${a.meal}</button>`}</div></div>`;
  }
  if (a.custom) {
    const fld = (k, label, mode = 'decimal') => `<label class="field"><span>${label}</span><input data-c="${k}" inputmode="${mode}" placeholder="${mode === 'text' ? '' : '0'}"></label>`;
    return `<div class="sheet"><div class="sheethead"><button class="nav" data-act="addback" aria-label="Back">‹</button><div class="title lg">Custom food</div><button class="x big" data-act="close" aria-label="Close">×</button></div>
    <div class="scroll">${a.barcode ? `<div class="nag soft">${esc(sass(`Barcode ${a.barcode} isn't in the database yet, princess. Add it once and I'll remember it next time.`, `Barcode ${a.barcode} isn't in the database yet. Add it once and it's saved for next time.`))}</div>` : ''}<div class="card"><div class="fields one">${fld('name', 'Name', 'text')}${fld('serving', 'Serving (like 1 cup)', 'text')}</div>
      <div class="fields">${fld('kcal', 'Calories')}${fld('p', 'Protein g')}${fld('c', 'Carbs g')}${fld('f', 'Fiber g')}</div></div></div>
    <div class="pin"><button class="btn" data-act="savecustom">Save and choose servings</button></div></div>`;
  }
  return `<div class="sheet"><div class="sheethead"><div class="title lg">Log food</div><button class="x big" data-act="close" aria-label="Close">×</button></div>
    <div class="searchbar"><input id="q" type="search" placeholder="Search food or barcode number" autocomplete="off" value="${esc(a.q)}">
      <button class="scanbtn" data-act="openscan" aria-label="Scan a barcode"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7V5a2 2 0 0 1 2-2h2M17 3h2a2 2 0 0 1 2 2v2M21 17v2a2 2 0 0 1-2 2h-2M7 21H5a2 2 0 0 1-2-2v-2M7 8v8M10 8v8M13 8v8M16 8v8"/></svg><span>Scan</span></button></div>
    <div class="scroll" id="results"></div>
    <div class="pin"><div class="pinrow"><button class="btn ghost" data-act="opensnap">${CAM_ICON}Snap a meal</button><button class="btn ghost" data-act="custom">+ Custom food</button></div></div></div>`;
}

// every food she has logged (last 90 days), newest first, plus custom foods; remembers how much she had last time
function recentFoods() {
  const seen = new Set(), out = [];
  const keep = (f, extra) => { const k = f.name.trim().toLowerCase(); if (!k || seen.has(k)) return; seen.add(k);
    out.push({ name: f.name, serving: f.serving, kcal: +f.kcal || 0, p: +f.p || 0, c: +f.c || 0, f: +f.f || 0, ...(f.barcode ? { barcode: f.barcode } : {}), ...extra }); };
  const cutoff = addDays(todayStr(), -90);
  for (const d of Object.keys(S.log).filter((d) => d >= cutoff && d <= todayStr()).sort().reverse())
    for (const f of [...(S.log[d].foods || [])].sort((a, b) => (b.at || 0) - (a.at || 0))) keep(f, { lastQty: f.qty || 1 });
  for (const f of [...S.recents, ...S.custom]) keep(f, {});
  return out.slice(0, 80);
}
function renderResults() {
  const el = $('#results'); if (!el || !ui.add) return;
  const a = ui.add, q = a.q.trim().toLowerCase();
  const row = (f, src) => `<button class="res" data-act="pick" data-src="${src}" data-i="${f._i}"><span class="fname"><b>${esc(f.name)}</b><i>${esc(f.serving)} · ${r0(f.p)}g protein</i></span><span class="fk">${r0(f.kcal)}</span></button>`;
  const tag = (list) => list.map((f, i) => ({ ...f, _i: i }));
  let html = '';
  const mine = tag(recentFoods());
  a.mine = mine;
  const recentTab = !q && a.view !== 'all' && mine.length;
  const tabs = !q && mine.length ? `<div class="seg" role="tablist"><button role="tab" class="${recentTab ? 'on' : ''}" data-act="addview" data-v="recent">Recent · ${mine.length}</button><button role="tab" class="${recentTab ? '' : 'on'}" data-act="addview" data-v="all">All foods</button></div>` : '';
  if (recentTab) {
    // everything she has logged, newest first: tap to adjust, + to log it again right away
    const qrow = (f) => `<div class="resrow">${row(f, 'mine')}<button class="quick" data-act="quickadd" data-i="${f._i}" aria-label="Log ${esc(f.name)} again">+</button></div>`;
    el.innerHTML = tabs + mine.map(qrow).join('');
    return;
  }
  html += tabs;
  const mineHit = mine.filter((f) => q && q.split(/\s+/).every((w) => f.name.toLowerCase().includes(w)));
  if (mineHit.length) html += `<div class="sec">Your foods</div>` + mineHit.slice(0, 8).map((f) => row(f, 'mine')).join('');
  const mineNames = new Set(mineHit.map((f) => f.name.toLowerCase()));
  const local = tag(FOODS).filter((f) => (!q || q.split(/\s+/).every((w) => f.name.toLowerCase().includes(w))) && !mineNames.has(f.name.toLowerCase()));
  if (local.length) html += `<div class="sec">${q ? 'Common foods' : 'All foods'}</div>` + local.slice(0, q ? 12 : 200).map((f) => row(f, 'local')).join('');
  if (q.length >= 3) {
    html += `<div class="sec">Packaged foods (Open Food Facts)</div>`;
    if (a.online === 'loading') html += '<div class="empty">Searching…</div>';
    else if (a.online === 'error') html += '<div class="empty">Could not reach the food database. Use a custom food.</div>';
    else if (a.online && a.online.length) html += tag(a.online).map((f) => row(f, 'online')).join('');
    else html += '<div class="empty">No matches</div>';
  }
  el.innerHTML = html || '<div class="empty">No matches. Add it as a custom food.</div>';
}

function offMap(p) {
  const n = p.nutriments || {};
  const per = n['energy-kcal_serving'] != null ? '_serving' : '_100g';
  const kcal = n['energy-kcal' + per];
  if (kcal == null || !p.product_name) return null;
  return {
    name: (p.product_name + (p.brands ? ` (${p.brands.split(',')[0]})` : '')).slice(0, 60),
    serving: per === '_serving' ? (p.serving_size || '1 serving').slice(0, 24) : '100 g',
    kcal: +kcal || 0, p: +n['proteins' + per] || 0, c: +n['carbohydrates' + per] || 0, f: +n['fiber' + per] || 0,
  };
}
let searchT = null, searchN = 0;
function onlineSearch() {
  const a = ui.add, q = a.q.trim();
  clearTimeout(searchT);
  if (q.length < 3) { a.online = null; return; }
  a.online = 'loading';
  const n = ++searchN;
  searchT = setTimeout(async () => {
    try {
      let list;
      const fields = 'product_name,brands,nutriments,serving_size';
      if (/^\d{8,14}$/.test(q)) {
        const r = await fetch(`https://world.openfoodfacts.org/api/v2/product/${q}.json?fields=${fields}`).then((x) => x.json());
        list = r.product ? [r.product] : [];
      } else {
        const r = await fetch(`https://world.openfoodfacts.org/cgi/search.pl?search_terms=${encodeURIComponent(q)}&search_simple=1&action=process&json=1&page_size=12&fields=${fields}`).then((x) => x.json());
        list = r.products || [];
      }
      if (n !== searchN || !ui.add) return;
      ui.add.online = list.map(offMap).filter(Boolean);
    } catch (e) { if (n === searchN && ui.add) ui.add.online = 'error'; }
    renderResults();
  }, 500);
}

function sheetReview() {
  const r = ui.review;
  const body = r.months.map((mo) => {
    const [y, m] = mo.ym.split('-').map(Number);
    const vals = Object.values(mo.days);
    const nights = vals.filter((v) => v === 'night').length, days = vals.filter((v) => v === 'day').length;
    const ask = mo.unknown.map((n) => {
      const pick = r.answers[`${mo.ym}-${pad(n)}`];
      return `<div class="askrow"><b>${MONTHS[m - 1].slice(0, 3)} ${n}</b><div class="seg">${['day', 'night', 'off'].map((k) => `<button class="${pick === k ? 'on' : ''}" data-act="answer" data-d="${mo.ym}-${pad(n)}" data-k="${k}">${k[0].toUpperCase() + k.slice(1)}</button>`).join('')}</div></div>`;
    }).join('');
    return `<div class="card"><div class="title">${MONTHS[m - 1]} ${y}${mo.complete ? '' : ' <span class="pill">partial</span>'}</div>
      <div class="metrics three"><div class="metric"><div class="num">${nights}</div><div class="lbl">Nights</div></div><div class="metric"><div class="num">${days}</div><div class="lbl">Days</div></div><div class="metric"><div class="num">${vals.length}</div><div class="lbl">Days read</div></div></div>
      ${ask ? `<div class="lbl ask">Could not tell these shifts. Which are they?</div>${ask}` : ''}
      ${mo.cut.length ? `<div class="lbl ask">${MONTHS[m - 1].slice(0, 3)} ${mo.cut[0]}-${mo.cut[mo.cut.length - 1]} were cut off. Scroll down and upload another screenshot for those.</div>` : ''}
    </div>`;
  }).join('');
  return `<div class="sheet"><div class="sheethead"><div class="title lg">Schedule found</div><button class="x big" data-act="close" aria-label="Close">×</button></div>
    <div class="scroll">${body}</div><div class="pin"><button class="btn" data-act="saveschedule">Save schedule</button></div></div>`;
}

/* ---------- render ---------- */
function render() {
  const views = { today: viewToday, workout: viewWorkout, food: viewFood, schedule: viewSchedule };
  $('#main').innerHTML = views[ui.tab]();
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('on', t.dataset.tab === ui.tab));
  const sh = $('#sheet');
  if (ui.sheet !== 'scan' && scanStop) { scanStop(); scanStop = null; }
  const keepCamera = ui.sheet === 'scan' && $('#scanvideo');
  if (!keepCamera) sh.innerHTML = ui.sheet === 'settings' ? sheetSettings() : ui.sheet === 'add' ? sheetAdd() : ui.sheet === 'review' ? sheetReview() : ui.sheet === 'exercise' ? sheetExercise() : ui.sheet === 'exswap' ? sheetExSwap() : ui.sheet === 'dayprev' ? sheetDayPrev() : ui.sheet === 'swap' ? sheetSwap() : ui.sheet === 'about' ? sheetAbout() : ui.sheet === 'meal' ? sheetMeal() : ui.sheet === 'scan' ? sheetScan() : ui.sheet === 'snap' ? sheetSnap() : '';
  sh.hidden = !ui.sheet;
  if (ui.sheet === 'scan' && !keepCamera) beginScan();
  if (ui.sheet === 'add' && !ui.add.sel && !ui.add.custom) renderResults();
  document.querySelectorAll('.wheel[data-wheel]').forEach((wh) => {
    const w = WHEELS[wh.dataset.wheel];
    wh.scrollTop = +wh.dataset.idx * 44;
    // only a finger moving the wheel changes the value; placing it on screen must not round her Health steps
    let t, touched = false;
    for (const ev of ['pointerdown', 'touchstart', 'wheel', 'keydown']) wh.addEventListener(ev, () => { touched = true; }, { passive: true });
    wh.addEventListener('scroll', () => {
      if (!touched) return;
      clearTimeout(t);
      t = setTimeout(() => {
        const v = w.vals[Math.max(0, Math.min(w.vals.length - 1, Math.round(wh.scrollTop / 44)))];
        if (v === w.get()) return;
        w.set(v); save();
        if (w.after) w.after(v);
        else { const h = wh.closest('.fold'); if (h) h.querySelector('.fhead i').textContent = w.fmt(v); }
      }, 120);
    });
  });
}

/* ---------- actions ---------- */
const defaultMeal = () => { const h = now().getHours(); return h < 11 ? 'Breakfast' : h < 15 ? 'Lunch' : h < 21 ? 'Dinner' : 'Snacks'; };
const acts = {
  tab: (e) => { if (e.dataset.tab === 'workout' && ui.tab === 'workout') ui.wsess = false; ui.tab = e.dataset.tab; ui.msg = ''; ui.pr = null; },
  sheet: (e) => {
    ui.sheet = e.dataset.sheet;
    if (ui.sheet === 'settings') { cogOrigin(e); ui.anim = 'cog-in'; }
  },
  close: () => {
    if (ui.sheet === 'settings' && !REDUCED()) { // fold back into the cog, then close
      const el = $('#sheet .sheet'); if (el) { el.classList.remove('cog-in', 'slide-in', 'slide-back'); el.classList.add('cog-out'); }
      setTimeout(() => { closeSheet(); render(); }, 230);
      return false;
    }
    closeSheet();
  },
  _close: () => { ui.exs = null; ui.snap = null; ui.secFrom = null; ui.sheet = null; ui.exi = null; ui.add = null; ui.review = null; ui.sec = null; ui.fold = null; ui.note = null; ui.armed = null; },
  addwater: () => { L(todayStr()).water++; save(); },
  undowater: () => { const l = L(todayStr()); if (l.water > 0) l.water--; save(); },
  ex: (e) => { const d = todayStr(), l = L(d), k = `${planOf(d)}:${e.dataset.i}`; l.ex[k] = !l.ex[k]; save(); },
  startwork: () => { ui.wsess = true; ui.pr = null; },
  wback: () => { ui.wsess = false; ui.pr = null; },
  openswap: () => { ui.swapPick = planOf(todayStr()); ui.swapArmed = null; ui.sheet = 'swap'; },
  doswap: () => {
    const d = todayStr(), k = ui.swapPick;
    if (k === planOf(d)) { ui.sheet = null; return; }
    // going back to the planned workout needs no roast; dodging it takes two taps
    if (k !== (basePlan(d) || 'walk') && ui.swapArmed !== k) { ui.swapArmed = k; return; }
    L(d).swap = k === basePlan(d) ? null : k; reflowWeek(d); save(); queueSync();
    ui.swapArmed = null; ui.sheet = null;
  },
  exopen: (e) => {
    const d = todayStr(), ex = exList(planOf(d), d)[+e.dataset.i], name = ex[0], l = L(d);
    const s = liftStats(name, liftHistory());
    ui.exi = +e.dataset.i; ui.exw = (l.w && l.w[name]) || (s ? s.last : ex[5] || 20); ui.sheet = 'exercise'; // ex[5]: the weight she already uses
  },
  exsave: () => {
    const d = todayStr(), p = planOf(d), [name, , , , weighted] = exList(p, d)[ui.exi], l = L(d);
    if (weighted) {
      const hist = liftHistory(); const prev = prBefore(name, d, hist);
      (l.w ||= {})[name] = ui.exw;
      if (!ui.exw) delete l.w[name];
      ui.pr = prev !== null && ui.exw > prev ? { name, lb: ui.exw, prev } : ui.pr;
    }
    l.ex[`${p}:${ui.exi}`] = true; save(); ui.sheet = null;
  },
  dayprev: (e) => { ui.prevD = e.dataset.d; ui.sheet = 'dayprev'; },
  prevstart: () => { ui.sheet = null; return acts.startwork(); },
  exswapopen: () => { const cur = exList(planOf(todayStr()), todayStr())[ui.exi]; ui.exs = { pick: null, typed: '', sets: cur[1].replace(/\s*·\s*superset/i, ''), scope: 'always' }; ui.sheet = 'exswap'; },
  exswapback: () => { ui.exs = null; ui.sheet = 'exercise'; },
  exspick: (e) => { const i = +e.dataset.i; ui.exs.del = null; ui.exs.pick = ui.exs.pick === i ? null : i; ui.exs.typed = ''; if (ui.exs.pick != null) ui.exs.sets = exChoices(planOf(todayStr()), todayStr())[i].x[1]; },
  exsscope: (e) => { ui.exs.scope = e.dataset.v; },
  // delete a saved exercise (typos): first tap asks, second tap deletes. Anything already in her plan stays until she swaps it.
  exsdel: (e) => {
    const n = e.dataset.n, st = ui.exs;
    if (st.del !== n) { st.del = n; return; }
    const p = planOf(todayStr()), lib = (S.exLib && S.exLib[p]) || [];
    S.exLib[p] = lib.filter((x) => x[0] !== n); st.del = null; st.pick = null; save();
    toast(`Deleted ${n.length > 24 ? n.slice(0, 23) + '…' : n}`);
  },
  exsdo: () => {
    const d = todayStr(), p = planOf(d), st = ui.exs, i = ui.exi, typed = st.typed.trim().replace(/\s+/g, ' ');
    let x;
    if (typed) {
      x = [typed.charAt(0).toUpperCase() + typed.slice(1), st.sets.trim() || '3 × 12', 'Your exercise', '', exList(p, d)[i][4] !== false]; // weight picker if the spot had one
      // save it to her own list for this kind of day so she can pick it again
      const lib = ((S.exLib ||= {})[p] ||= []);
      const k = lib.findIndex((y) => y[0].toLowerCase() === x[0].toLowerCase());
      if (k >= 0) lib[k] = x; else lib.push(x);
    } else if (st.pick != null) {
      const c = exChoices(p, d)[st.pick]; x = [...c.x]; if (st.sets.trim()) x[1] = st.sets.trim();
    } else return false;
    const l = L(d);
    if (st.scope === 'always') { (S.exSwap ||= {})[`${p}|${weekSlot(p, d)}|${i}`] = x; if (l.exOv) delete l.exOv[i]; }
    else (l.exOv ||= {})[i] = x;
    delete l.ex[`${p}:${i}`]; save();
    ui.exs = null; ui.sheet = null;
    setTimeout(() => toast(`Swapped in ${x[0].length > 24 ? x[0].slice(0, 23) + '…' : x[0]}${st.scope === 'always' ? ' for good' : ' for today'}`), 50);
  },
  walkdone: () => { const l = L(todayStr()); l.walkDone = !l.walkDone; save(); },
  delfood: (e) => { L(todayStr()).foods.splice(+e.dataset.i, 1); save(); },
  openadd: (e) => { ui.sheet = 'add'; ui.add = { meal: (e && e.dataset.m) || defaultMeal(), q: '', online: null, sel: null, qty: 1, custom: false, editIdx: null, back: e && e.dataset.m ? 'meal' : null }; },
  openmeal: (e) => { ui.mealEdit = e.dataset.m; ui.sheet = 'meal'; },
  mqty: (e) => { const f = L(todayStr()).foods[+e.dataset.i]; f.qty = Math.max(0.5, Math.min(20, f.qty + +e.dataset.n)); save(); },
  editfood: (e) => {
    const i = +e.dataset.i, f = L(todayStr()).foods[i], { qty, meal, at, ...food } = f;
    ui.add = { meal, q: '', online: null, sel: food, qty, custom: false, editIdx: i, back: ui.sheet === 'meal' ? 'meal' : null };
    ui.sheet = 'add';
  },
  removeedit: () => { const a = ui.add; L(todayStr()).foods.splice(a.editIdx, 1); save(); ui.add = null; ui.sheet = a.back === 'meal' ? 'meal' : null; },
  custom: () => { ui.add.custom = true; ui.add.barcode = null; },
  openscan: () => { ui.sheet = 'scan'; },
  opensnap: () => { ui.snap = { meal: ui.add ? ui.add.meal : defaultMeal(), note: '', plate: null, menu: null, busy: false, res: null, err: '' }; ui.sheet = 'snap'; },
  snapback: () => { if (ui.snap && ui.snap.res) { ui.snap.res = null; return; } ui.snap = null; ui.sheet = 'add'; },
  snapmeal: (e) => { ui.snap.meal = e.dataset.m; },
  snapclear: (e) => { ui.snap[e.dataset.k] = null; },
  snapgo: () => { if (ui.snap.plate && !ui.snap.busy) snapEstimate(); return false; },
  snapq: (e) => { const it = ui.snap.res.items[+e.dataset.i]; it.q = Math.max(0.25, Math.min(3, (it.q || 1) + +e.dataset.n)); },
  snapdrop: (e) => { ui.snap.res.items.splice(+e.dataset.i, 1); },
  snapredo: () => { Object.assign(ui.snap, { plate: null, menu: null, res: null, err: '', note: '' }); },
  snapadd: () => {
    const s = ui.snap, foods = L(todayStr()).foods, at = nowMinutes();
    for (const it of s.res.items) foods.push({ name: it.name, serving: it.portion, kcal: it.kcal, p: it.p, c: it.c, f: it.f, qty: it.q || 1, meal: s.meal, at, photo: true });
    const back = ui.add && ui.add.back === 'meal', meal = s.meal;
    ui.snap = null; ui.add = null; ui.tab = 'food'; save();
    if (back) { ui.mealEdit = meal; ui.sheet = 'meal'; } else ui.sheet = null;
    setTimeout(() => toast(sass('Logged. Date night still counts, queen.', `Logged to ${meal}.`)), 50);
  },
  scanback: () => { ui.sheet = 'add'; },
  scantype: () => { ui.sheet = 'add'; setTimeout(() => { const q = $('#q'); if (q) { q.value = ''; q.placeholder = 'Type the barcode number'; q.focus(); } }, 50); },
  addback: () => {
    const a = ui.add;
    if (a.editIdx != null || (a.back === 'meal' && !a.sel && !a.custom)) { ui.add = null; ui.sheet = a.back === 'meal' ? 'meal' : null; return; }
    a.sel = null; a.custom = false;
  },
  pick: (e) => { const a = ui.add, src = { mine: a.mine, local: FOODS, online: a.online }[e.dataset.src], f = src[+e.dataset.i]; a.sel = { ...f }; delete a.sel._i; delete a.sel.lastQty; a.qty = f.lastQty || 1; },
  addview: (e) => { ui.add.view = e.dataset.v; },
  quickadd: (e) => {
    const a = ui.add, f = { ...a.mine[+e.dataset.i] }, qty = f.lastQty || 1; delete f._i; delete f.lastQty;
    L(todayStr()).foods.push({ ...f, qty, meal: a.meal, at: nowMinutes() }); save();
    toast(`Added ${f.name.length > 22 ? f.name.slice(0, 21) + '…' : f.name} to ${a.meal}`);
  },
  qty: (e) => { ui.add.qty = Math.max(0.5, Math.min(20, ui.add.qty + +e.dataset.n)); },
  meal: (e) => { ui.add.meal = e.dataset.m; },
  addfood: () => {
    const a = ui.add, f = a.sel, foods = L(todayStr()).foods;
    if (a.editIdx != null) foods[a.editIdx] = { ...f, qty: a.qty, meal: a.meal, at: foods[a.editIdx].at };
    else { foods.push({ ...f, qty: a.qty, meal: a.meal, at: nowMinutes() }); S.recents = [f, ...S.recents.filter((r) => r.name !== f.name)].slice(0, 12); }
    if (a.back === 'meal' && a.editIdx == null) ui.mealEdit = a.meal; // adding: show the meal it went into; editing: stay on the meal she was editing
    ui.sheet = a.back === 'meal' ? 'meal' : null; ui.add = null; ui.tab = 'food'; save();
  },
  savecustom: () => {
    const v = (k) => ($(`[data-c="${k}"]`).value || '').trim();
    const f = { name: v('name') || 'Custom food', serving: v('serving') || '1 serving', kcal: +v('kcal') || 0, p: +v('p') || 0, c: +v('c') || 0, f: +v('f') || 0 };
    if (ui.add.barcode) f.barcode = ui.add.barcode;
    S.custom = [f, ...S.custom.filter((c) => c.name !== f.name && !(f.barcode && c.barcode === f.barcode))].slice(0, 60);
    ui.add.barcode = null;
    ui.add.custom = false; ui.add.sel = f; ui.add.qty = 1; save();
  },
  month: (e) => { const [y, m] = ui.cal.split('-').map(Number); const d = new Date(y, m - 1 + +e.dataset.n, 1); ui.cal = ymd(d).slice(0, 7); },
  cycle: (e) => { const d = e.dataset.d, nx = { off: 'day', day: 'night', night: 'off' }[shiftOf(d)]; if (nx === 'off') delete S.shifts[d]; else S.shifts[d] = nx; planCache = null; save(); },
  answer: (e) => { ui.review.answers[e.dataset.d] = e.dataset.k; },
  saveschedule: () => {
    const r = ui.review;
    for (const mo of r.months) for (const [n, type] of Object.entries(mo.days)) {
      const d = `${mo.ym}-${pad(n)}`, t = type === 'unknown' ? r.answers[d] || 'night' : type;
      if (t === 'off') delete S.shifts[d]; else S.shifts[d] = t;
    }
    if (r.months[0].ym < S.start.slice(0, 7)) S.start = r.months[0].ym + '-01';
    ui.cal = (r.months.find((mo) => mo.complete) || r.months[0]).ym;
    planCache = null; ui.sheet = null; ui.review = null; ui.msg = 'Schedule saved. Workouts are planned around it.'; save();
  },
  sec: (e) => { ui.sec = e.dataset.sec; ui.fold = null; ui.note = null; ui.armed = null; ui.anim = 'slide-in'; },
  opengoals: () => { ui.sheet = 'settings'; ui.sec = 'goals'; ui.secFrom = ui.tab; ui.fold = 'kcal'; ui.anim = 'slide-in'; },
  secback: () => {
    if (ui.secFrom) { ui.secFrom = null; closeSheet(); return; } // came straight from another page: go back there
    ui.sec = null; ui.fold = null; ui.note = null; ui.armed = null; ui.anim = 'slide-back'; },
  fold: (e) => { ui.fold = ui.fold === e.dataset.id ? null : e.dataset.id; ui.armed = null; },
  sw: (e) => {
    const k = e.dataset.key, knob = e.querySelector('.switch');
    knob.classList.toggle('on'); e.setAttribute('aria-checked', knob.classList.contains('on'));
    if (k === 'push') { if (S.push) disablePush(); else enablePush(); return false; } // permission prompt must start inside the tap
    setTimeout(() => {
      if (k === 'roast') S.settings.roast = !S.settings.roast;
      if (k === 'dark') { S.settings.theme = isDark() ? 'light' : 'dark'; applyTheme(); }
      save(); render();
    }, 250); // let the knob finish sliding
    return false;
  },
  testpush: () => { testPush(); return false; },
  opensteps: () => { ui.sheet = 'settings'; ui.sec = 'steps'; ui.fold = 'make'; },
  copylink: () => {
    const done = (t) => { ui.note = { id: 'link', text: t }; render(); };
    (navigator.clipboard ? navigator.clipboard.writeText(stepLink()) : Promise.reject()).then(() => done('Copied. Paste it into the shortcut'), () => done('Press and hold the link to copy it'));
    return false;
  },
  checksteps: () => {
    fetchSteps().then((r) => {
      ui.note = { id: 'check', text: !r ? 'Could not reach the server' : r.steps == null ? 'Nothing yet. Run the shortcut, then check again' : `Got ${r.steps.toLocaleString()} steps at ${hmIso(r.at)}` };
      render();
    });
    return false;
  },
  danger: (e) => {
    const id = e.dataset.id;
    if (ui.armed !== id) { ui.armed = id; clearTimeout(armT); armT = setTimeout(() => { ui.armed = null; render(); }, 4000); return; }
    ui.armed = null; clearTimeout(armT);
    if (id === 'clear') { S.shifts = {}; planCache = null; save(); ui.note = { id: 'clear', text: 'Schedule cleared' }; }
    if (id === 'wipe') {
      const sub = S.push; if (sub) disablePush();
      try { localStorage.removeItem(KEY); } catch (err) { /* ignore */ }
      S = fresh(); planCache = null; applyTheme(); save();
      Object.assign(ui, { sheet: null, sec: null, fold: null, tab: 'today' });
    }
  },
  backup: () => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(S, null, 1)], { type: 'application/json' }));
    a.download = `body-tea-backup-${todayStr()}.json`;
    document.body.appendChild(a); a.click(); a.remove();
    S.lastBackup = todayStr(); save(); ui.note = { id: 'backup', text: `Saved body-tea-backup-${todayStr()}.json` };
  },
  update: () => {
    (async () => {
      try { for (const k of await caches.keys()) await caches.delete(k); const r = await navigator.serviceWorker.getRegistration(); if (r) await r.update(); } catch (err) { /* ignore */ }
      location.reload();
    })();
    return false;
  },
};
let armT = null, undoT = null;
/* ---------- workout done: an unreasonable amount of confetti and a cat with a balloon ---------- */
const PARTY_LINES = { pull: 'Sleeveless season is open, baby girl!', shoulders: 'Boulder shoulders unlocked, queen!', legs: 'Booty built. Body tea is brewing!', abs: 'Waist snatched, princess!', walk: '10k queen! Those legs walked.' };
const PARTY_POLITE = { pull: 'Arms day done!', shoulders: 'Shoulders done!', legs: 'Legs done!', abs: 'Pilates done!', walk: 'Walk done!' };
const catSvg = (c) => `<svg class="partycat" viewBox="0 0 200 300" aria-hidden="true">
  <g class="balloon"><path d="M128 118 C120 150 132 175 118 205" fill="none" stroke="#c9bcc4" stroke-width="2"/>
    <ellipse cx="128" cy="68" rx="44" ry="52" fill="#ff8fc2"/><path d="M122 118 l6 -6 l6 6 z" fill="#e8619f"/>
    <ellipse cx="112" cy="48" rx="10" ry="16" fill="#fff" opacity=".55" transform="rotate(-20 112 48)"/></g>
  <path d="M146 262 C186 258 190 220 172 210" fill="none" stroke="${c.line}" stroke-width="17" stroke-linecap="round"/><path d="M146 262 C186 258 190 220 172 210" fill="none" stroke="${c.body}" stroke-width="13" stroke-linecap="round"/>
  <ellipse cx="100" cy="250" rx="52" ry="42" fill="${c.body}" stroke="${c.line}" stroke-width="2"/>
  <ellipse cx="100" cy="258" rx="28" ry="26" fill="${c.belly}"/>
  <path d="M62 150 L66 104 L94 128 Z M138 150 L134 104 L106 128 Z" fill="${c.body}" stroke="${c.line}" stroke-width="2"/>
  <path d="M70 140 L72 116 L88 130 Z M130 140 L128 116 L112 130 Z" fill="#ff9ccb"/>
  <circle cx="100" cy="168" r="44" fill="${c.body}" stroke="${c.line}" stroke-width="2"/>
  <path d="M80 164 q8 -9 16 0 M104 164 q8 -9 16 0" fill="none" stroke="${c.face}" stroke-width="4" stroke-linecap="round"/>
  <ellipse cx="74" cy="182" rx="8" ry="5" fill="#ff8fc2" opacity=".8"/><ellipse cx="126" cy="182" rx="8" ry="5" fill="#ff8fc2" opacity=".8"/>
  <path d="M96 178 h8 l-4 5 z" fill="#ff9ccb"/>
  <path d="M100 183 q-5 7 -11 3 M100 183 q5 7 11 3" fill="none" stroke="${c.face}" stroke-width="2.5" stroke-linecap="round"/>
  <path d="M60 178 h-22 M61 186 l-20 5 M140 178 h22 M139 186 l20 5" stroke="${c.whisk}" stroke-width="2" stroke-linecap="round"/>
  <path d="M120 226 C126 214 122 206 118 205" fill="none" stroke="${c.line}" stroke-width="20" stroke-linecap="round"/><path d="M120 226 C126 214 122 206 118 205" fill="none" stroke="${c.body}" stroke-width="16" stroke-linecap="round"/>
  <ellipse cx="80" cy="288" rx="15" ry="9" fill="${c.body}" stroke="${c.line}" stroke-width="2"/><ellipse cx="120" cy="288" rx="15" ry="9" fill="${c.body}" stroke="${c.line}" stroke-width="2"/>
</svg>`;
// a different cat every time she finishes: black, orange, gray, white, cream, brown, blue, lilac
const CATS = [
  { name: 'black', body: '#2a2027', belly: '#3a2e36', face: '#fff', whisk: '#cdbfc8', line: '#2a2027' },
  { name: 'orange', body: '#e8893a', belly: '#f6c592', face: '#3a2418', whisk: '#7a4a2a', line: '#c96f25' },
  { name: 'gray', body: '#8a8f99', belly: '#bfc3ca', face: '#1f2227', whisk: '#4a4e55', line: '#6f747d' },
  { name: 'white', body: '#f7f2ef', belly: '#ffffff', face: '#3a2a30', whisk: '#b7a9b0', line: '#cbbcc3' },
  { name: 'cream', body: '#ecd6b8', belly: '#faefe0', face: '#4a3426', whisk: '#a08a72', line: '#c9b090' },
  { name: 'brown', body: '#7a5134', belly: '#a77b5b', face: '#fff', whisk: '#e2cfc0', line: '#5f3e27' },
  { name: 'blue', body: '#62728a', belly: '#8796ad', face: '#fff', whisk: '#d6dde6', line: '#4c5a6f' },
  { name: 'lilac', body: '#c4a0d6', belly: '#e4cff0', face: '#3a2a40', whisk: '#866b96', line: '#a47fb8' },
];
function nextCat() { const n = (S.catN || 0) % CATS.length; S.catN = n + 1; save(); return CATS[n]; }
function celebrate() {
  document.getElementById('party')?.remove();
  const p = planOf(todayStr());
  const o = document.createElement('div');
  o.id = 'party'; o.setAttribute('role', 'dialog'); o.setAttribute('aria-label', 'Workout complete');
  const cat = nextCat(); o.dataset.cat = cat.name;
  o.innerHTML = `<canvas></canvas><div class="partystage">${catSvg(cat)}<div class="partytitle">${esc(sass(PARTY_LINES[p] || 'Workout done, queen!', PARTY_POLITE[p] || 'Workout done!'))}</div><div class="partysub">Tap anywhere to keep going</div></div>`;
  document.body.appendChild(o);
  let stop = false;
  const close = () => { stop = true; o.classList.add('bye'); setTimeout(() => o.remove(), 400); };
  o.addEventListener('click', close);
  setTimeout(close, REDUCED() ? 3500 : 7000);
  if (REDUCED()) return;
  const cv = o.querySelector('canvas'), ctx = cv.getContext('2d'), dpr = Math.min(2, window.devicePixelRatio || 1);
  const W = innerWidth, H = innerHeight; cv.width = W * dpr; cv.height = H * dpr; ctx.scale(dpr, dpr);
  const COLORS = ['#ff8fc2', '#ffa9d0', '#d4488a', '#b78cff', '#7cc4ff', '#ffd86b', '#6fe3a5', '#ffffff'];
  const bits = [];
  const add = (x, y, vx, vy) => bits.push({ x, y, vx, vy, r: 3 + Math.random() * 5, a: Math.random() * 6.3, va: (Math.random() - 0.5) * 0.35,
    c: COLORS[(Math.random() * COLORS.length) | 0], shape: Math.random() < 0.6 ? 0 : Math.random() < 0.5 ? 1 : 2, w: Math.random() * 6.3 });
  // cannons from both bottom corners, then it just keeps raining
  for (let i = 0; i < 260; i++) { const sp = 9 + Math.random() * 11; add(0, H, sp * (0.35 + Math.random() * 0.6), -sp * (0.8 + Math.random() * 0.5)); add(W, H, -sp * (0.35 + Math.random() * 0.6), -sp * (0.8 + Math.random() * 0.5)); }
  const t0 = performance.now();
  (function frame(t) {
    if (stop && !bits.length) return;
    const el = t - t0;
    if (!stop && el < 5200) for (let i = 0; i < 9; i++) add(Math.random() * W, -10, (Math.random() - 0.5) * 2, 2 + Math.random() * 3);
    if (!stop && (el > 900 && el < 960 || el > 2200 && el < 2260)) for (let i = 0; i < 120; i++) { const a = Math.random() * 6.3, sp = 4 + Math.random() * 9; add(W / 2, H * 0.35, Math.cos(a) * sp, Math.sin(a) * sp - 3); }
    ctx.clearRect(0, 0, W, H);
    for (let i = bits.length - 1; i >= 0; i--) {
      const b = bits[i];
      b.vy += 0.22; b.vx *= 0.985; b.vy *= 0.985; b.w += 0.12; b.x += b.vx + Math.sin(b.w) * 0.8; b.y += b.vy; b.a += b.va;
      if (b.y > H + 20 || b.x < -40 || b.x > W + 40) { bits.splice(i, 1); continue; }
      ctx.save(); ctx.translate(b.x, b.y); ctx.rotate(b.a); ctx.fillStyle = b.c;
      if (b.shape === 0) { ctx.scale(1, Math.cos(b.w * 2)); ctx.fillRect(-b.r, -b.r * 0.45, b.r * 2, b.r * 0.9); }
      else if (b.shape === 1) { ctx.beginPath(); ctx.arc(0, 0, b.r * 0.6, 0, 6.3); ctx.fill(); }
      else { ctx.beginPath(); const r = b.r * 0.7; ctx.moveTo(0, r * 0.4); ctx.bezierCurveTo(-r * 1.4, -r * 0.6, -r * 0.4, -r * 1.4, 0, -r * 0.5); ctx.bezierCurveTo(r * 0.4, -r * 1.4, r * 1.4, -r * 0.6, 0, r * 0.4); ctx.fill(); }
      ctx.restore();
    }
    requestAnimationFrame(frame);
  })(t0);
}
const REDUCED = () => window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
const closeSheet = () => acts._close();
// the settings page grows out of the gear: remember where the gear is
function cogOrigin(el) {
  const g = (el && el.getBoundingClientRect) ? el.getBoundingClientRect() : null, app = $('#app').getBoundingClientRect();
  if (!g) return;
  $('#app').style.setProperty('--cog-x', `${Math.round(g.left + g.width / 2 - app.left)}px`);
  $('#app').style.setProperty('--cog-y', `${Math.round(g.top + g.height / 2 - app.top)}px`);
}

document.addEventListener('click', (ev) => {
  const el = ev.target.closest('[data-act]');
  if (!el || el.tagName === 'SELECT') return;
  const fn = acts[el.dataset.act];
  const was = moveDone(todayStr());
  if (fn && fn(el) !== false) { render(); ui.anim = null; }
  if (!was && moveDone(todayStr())) celebrate();
});
document.addEventListener('change', async (ev) => {
  const t = ev.target;
  if (t.dataset.goal) { S.settings.goals[t.dataset.goal] = Math.max(0, +t.value || 0); save(); }
  if (t.id === 'shot' && t.files[0]) readShot(t.files[0]);
  if (t.dataset.snap && t.files[0] && ui.snap) {
    const s = ui.snap, k = t.dataset.snap;
    try { s[k] = await shrinkPhoto(t.files[0], k === 'menu' ? 1600 : 1152); s.err = ''; }
    catch (err) { s.err = "Couldn't open that photo. Try another one."; }
    if (ui.snap === s) render();
  }
  if (t.id === 'restorefile' && t.files[0]) {
    try {
      const o = JSON.parse(await t.files[0].text());
      if (!o || !o.settings || !o.log || !o.shifts) throw new Error('bad');
      S = Object.assign(fresh(), o); planCache = null; applyTheme(); save();
      ui.note = { id: 'restore', text: 'Restored from backup' };
    } catch (err) { ui.note = { id: 'restore', text: 'That file is not a Body Tea backup' }; }
    render();
  }
});
document.addEventListener('input', (ev) => {
  if (ev.target.id === 'snapnote' && ui.snap) { ui.snap.note = ev.target.value; return; }
  if (ev.target.id === 'exsname' && ui.exs) {
    const had = !!ui.exs.typed.trim(); ui.exs.typed = ev.target.value; if (ev.target.value.trim()) ui.exs.pick = null;
    const btn = document.querySelector('[data-act=exsdo]'), n = ev.target.value.trim();
    if (btn) { btn.disabled = !n && ui.exs.pick == null; btn.textContent = n ? `Swap in ${n.length > 26 ? n.slice(0, 25) + '…' : n}` : 'Pick or type one'; }
    if (!had && n) document.querySelectorAll('.pickex.on').forEach((b) => { b.classList.remove('on'); b.querySelector('.tick')?.remove(); });
    return;
  }
  if (ev.target.id === 'exssets' && ui.exs) { ui.exs.sets = ev.target.value; return; }
  if (ev.target.id === 'q') { ui.add.q = ev.target.value; onlineSearch(); renderResults(); }
});

async function readShot(file) {
  ui.msg = 'Reading your schedule…'; render();
  try {
    const bmp = await createImageBitmap(file);
    const c = document.createElement('canvas'); c.width = bmp.width; c.height = bmp.height;
    const ctx = c.getContext('2d', { willReadFrequently: true }); ctx.drawImage(bmp, 0, 0);
    const res = parseSchedule(ctx.getImageData(0, 0, c.width, c.height), now());
    if (!res.ok) { ui.msg = 'Could not find a calendar in that picture. Screenshot the Calendar page with the month name visible, or tap the days in by hand.'; }
    else { ui.msg = ''; ui.review = { months: res.months, answers: {} }; ui.sheet = 'review'; }
  } catch (e) { ui.msg = 'That picture would not open. Try a screenshot instead.'; }
  render();
}

/* ---------- phone notifications ---------- */
const b64 = (s) => Uint8Array.from(atob((s + '='.repeat((4 - (s.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
async function enablePush() {
  ui.pushMsg = '';
  const done = (m) => { if (m) ui.pushMsg = m; setTimeout(render, 250); };
  try {
    if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) return done('Add Body Tea to the Home Screen first, then open it from there');
    if ((await Notification.requestPermission()) !== 'granted') return done('Blocked. Allow it in iPhone Settings › Notifications');
    const cfg = await fetch('/api/config').then((r) => r.json()).catch(() => null);
    if (!cfg || !cfg.publicKey) return done('The reminder server is not reachable');
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64(cfg.publicKey) });
    S.push = sub.toJSON(); save(); syncNow();
  } catch (e) { return done('Could not turn on: ' + e.message); }
  done();
}
async function disablePush() {
  const sub = S.push; S.push = null; ui.pushMsg = ''; save();
  try { const reg = await navigator.serviceWorker.getRegistration(); const s = reg && (await reg.pushManager.getSubscription()); if (s) await s.unsubscribe(); } catch (e) { /* ignore */ }
  if (sub) fetch('/api/forget', { method: 'POST', body: JSON.stringify({ sub }) }).catch(() => {});
  setTimeout(render, 250);
}
async function testPush() {
  const say = (t) => { ui.note = { id: 'test', text: t }; render(); };
  if (!S.push) return say('Turn on phone notifications first');
  try {
    const r = await fetch('/api/test', { method: 'POST', body: JSON.stringify({ sub: S.push, roast: S.settings.roast }) });
    say(r.ok ? 'Sent. It should land in a few seconds.' : 'The test could not be sent');
  } catch (e) { say('The test could not be sent'); }
}
async function fetchSteps() {
  try {
    const r = await fetch(`/api/steps?id=${S.stepsId}`).then((x) => (x.ok ? x.json() : null));
    if (!r || r.steps == null) return r;
    const changed = !S.stepsSync || S.stepsSync.at !== r.at || S.stepsSync.steps !== r.steps;
    S.stepsSync = { steps: r.steps, at: r.at };
    const d = ymd(new Date(r.at));
    if (d === todayStr()) { const l = L(d); if (r.steps > l.steps) { const was = moveDone(d); l.steps = r.steps; save(); render(); if (!was && moveDone(d)) celebrate(); } }
    if (changed && d === todayStr()) toast(`Steps updated: ${r.steps.toLocaleString()} at ${hmIso(r.at)}`);
    if (changed) { save(); if (!document.querySelector('.wheel:hover')) render(); }
    return r;
  } catch (e) { return null; }
}
let syncT = null;
function queueSync() { if (!S.push) return; clearTimeout(syncT); syncT = setTimeout(syncNow, 2000); }
function syncNow() {
  if (!S.push) return;
  const t = todayStr(), days = {}, prog = {};
  for (let i = -1; i < 28; i++) { const d = addDays(t, i); days[d] = dayInfo(d); }
  for (const d of [addDays(t, -1), t]) prog[d] = progress(d);
  fetch('/api/sync', {
    method: 'POST', keepalive: true,
    body: JSON.stringify({ sub: S.push, tz: Intl.DateTimeFormat().resolvedOptions().timeZone, roast: S.settings.roast, days, progress: prog, stepsId: S.stepsId, stepGoal: S.settings.stepGoal, hasSchedule: Object.keys(S.shifts).length > 0 }),
  }).catch(() => {});
}

/* ---------- boot ---------- */
if ('serviceWorker' in navigator && !params.get('nosw')) navigator.serviceWorker.register('./sw.js').catch(() => {});
// offline: everything is saved on her phone, so just say so; catch up when signal comes back
window.addEventListener('offline', () => toast(sass("You're offline, princess. Everything still saves.", "You're offline. Everything still saves.")));
window.addEventListener('online', () => { queueSync(); fetchSteps(); });
document.addEventListener('visibilitychange', () => { if (!document.hidden) { planCache = null; render(); queueSync(); fetchSteps(); } });
mq.addEventListener('change', () => { if (!S.settings.theme) { applyTheme(); render(); } });
applyTheme();
document.addEventListener('gesturestart', (e) => e.preventDefault());

render();
queueSync();
fetchSteps();
if (params.get('nosw')) window.__plan = (d) => planOf(d); // tests only
