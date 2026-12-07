import { WORKOUTS, ROTATION, MEALS, FOODS } from './data.js';
import { currentNag, roastFor, slotsFor, unmet } from './nudges.js';
import { parseSchedule } from './parse-schedule.js';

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
const fresh = () => ({
  v: 1, start: todayStr().slice(0, 8) + '01',
  settings: { roast: true, goals: { kcal: 0, p: 0, c: 0, f: 0 }, bottleOz: 32, bottles: 2, stepGoal: 10000 },
  shifts: {}, log: {}, recents: [], custom: [], push: null,
});
let S = fresh();
try { const raw = localStorage.getItem(KEY); if (raw) S = Object.assign(fresh(), JSON.parse(raw)); } catch (e) { /* storage unavailable */ }
let planCache = null;
function save() {
  try { localStorage.setItem(KEY, JSON.stringify(S)); } catch (e) { /* ignore */ }
  queueSync();
}
const ui = { tab: 'today', sheet: null, cal: todayStr().slice(0, 7), add: null, review: null, msg: '' };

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
const planOf = (d) => (S.log[d] && S.log[d].swap) || basePlan(d) || 'walk';
const dayInfo = (d) => ({ shift: shiftOf(d), afterNight: shiftOf(addDays(d, -1)) === 'night', plan: planOf(d) });

function exDone(d) { const p = planOf(d), l = L(d); return WORKOUTS[p].ex.filter((_, i) => l.ex[`${p}:${i}`]).length; }
function moveDone(d) {
  const p = planOf(d), l = L(d);
  if (p === 'walk') return l.walkDone || l.steps >= S.settings.stepGoal;
  return exDone(d) === WORKOUTS[p].ex.length;
}
function totals(d) {
  const t = { kcal: 0, p: 0, c: 0, f: 0 };
  for (const f of L(d).foods) { t.kcal += f.kcal * f.qty; t.p += f.p * f.qty; t.c += f.c * f.qty; t.f += f.f * f.qty; }
  return t;
}
const progress = (d) => ({ foods: L(d).foods.length, water: L(d).water, moveDone: moveDone(d) });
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
  const d = todayStr(), dt = now(), p = planOf(d), w = WORKOUTS[p], l = L(d), st = S.settings;
  const nowMin = dt.getHours() * 60 + dt.getMinutes();
  const nag = currentNag(dayInfo(d), progress(d), nowMin), u = urgency(d, nowMin);
  const t = totals(d), g = st.goals;
  const done = moveDone(d);
  const moveBig = p === 'walk' ? `${l.steps.toLocaleString()}<small> / ${st.stepGoal.toLocaleString()} steps</small>` : `${exDone(d)}<small> / ${w.ex.length} exercises</small>`;
  const pct = p === 'walk' ? Math.min(1, done ? 1 : l.steps / st.stepGoal) : exDone(d) / w.ex.length;
  const bottles = Array.from({ length: st.bottles }, (_, i) =>
    `<button class="bottle ${i < l.water ? 'full' : ''}" data-act="water" data-i="${i}" aria-label="Bottle ${i + 1}"><span class="fill"></span><b>${st.bottleOz}</b><i>oz</i></button>`).join('');
  const metric = (v, unit, label, goal) =>
    `<div class="metric"><div class="num">${r0(v)}<small>${unit}</small></div><div class="lbl">${label}</div>${goal ? `<div class="lbl goal">of ${r0(goal)}</div>` : ''}<div class="bar"><span style="width:${goal ? Math.min(100, (v / goal) * 100) : 0}%"></span></div></div>`;
  return `<div class="scroll">
    ${nag ? `<div class="nag">${esc(roastFor(nag.kind, st.roast, dt.getDate() * 7 + nag.at))}</div>` : ''}
    <button class="card tap ${u.move ? 'urgent' : ''}" data-act="tab" data-tab="workout">
      <div class="row"><div class="eyebrow">${DOW[dt.getDay()]}, ${MONTHS[dt.getMonth()].slice(0, 3)} ${dt.getDate()} · ${shiftLabel(d)}${dayInfo(d).afterNight ? ' · off nights' : ''}</div>${u.move ? u.pill : ''}</div>
      <div class="row"><div class="big">${moveBig}</div>${done ? '<span class="pill ok">Done</span>' : ''}</div>
      <div class="title">${esc(w.name)}</div>
      <div class="bar"><span style="width:${pct * 100}%"></span></div>
    </button>
    <div class="card ${u.water ? 'urgent' : ''}">
      <div class="row"><div class="eyebrow">Water</div>${u.water ? u.pill : ''}</div>
      <div class="row"><div class="big">${l.water * st.bottleOz}<small> / ${st.bottles * st.bottleOz} oz</small></div><div class="bottles">${bottles}</div></div>
    </div>
    <button class="card tap ${u.food ? 'urgent' : ''}" data-act="tab" data-tab="food">
      <div class="row"><div class="eyebrow">Food · ${l.foods.length} logged</div>${u.food ? u.pill : ''}</div>
      <div class="metrics">${metric(t.kcal, '', 'Calories', g.kcal)}${metric(t.p, 'g', 'Protein', g.p)}${metric(t.c, 'g', 'Carbs', g.c)}${metric(t.f, 'g', 'Fiber', g.f)}</div>
    </button>
  </div>`;
}

function viewWorkout() {
  const d = todayStr(), p = planOf(d), w = WORKOUTS[p], l = L(d), st = S.settings;
  const swap = `<select class="swap" data-act="swap" aria-label="Change workout">${Object.entries(WORKOUTS).map(([k, v]) => `<option value="${k}" ${k === p ? 'selected' : ''}>${v.short}</option>`).join('')}</select>`;
  const head = `<div class="row head"><div><div class="eyebrow">${shiftLabel(d)}${dayInfo(d).afterNight ? ' · coming off nights' : ''}</div><div class="title lg">${esc(w.name)}</div></div>${swap}</div>`;
  if (p === 'walk') {
    const vals = Array.from({ length: 41 }, (_, i) => i * 500);
    const idx = Math.min(40, Math.round(l.steps / 500));
    return `<div class="scroll">${head}
      <div class="card center">
        <div class="big xl" id="stepsNum">${l.steps.toLocaleString()}</div>
        <div class="lbl">of ${st.stepGoal.toLocaleString()} steps</div>
        <div class="bar"><span id="stepsBar" style="width:${Math.min(100, (l.steps / st.stepGoal) * 100)}%"></span></div>
      </div>
      <div class="card center"><div class="eyebrow">Slide to your step count</div>
        <div class="wheel" id="wheel" data-idx="${idx}"><div class="wpad"></div>${vals.map((v) => `<div class="witem">${v.toLocaleString()}</div>`).join('')}<div class="wpad"></div></div>
      </div>
    </div>
    <div class="pin"><button class="btn ${moveDone(d) ? 'ghost' : ''}" data-act="walkdone">${l.walkDone ? 'Walk done ✓ (tap to undo)' : 'I did my walk'}</button></div>`;
  }
  const rows = w.ex.map(([n, sets, eq], i) => {
    const on = l.ex[`${p}:${i}`];
    return `<button class="ex ${on ? 'on' : ''}" data-act="ex" data-i="${i}"><span class="check">${on ? '✓' : ''}</span><span class="exbody"><b>${esc(n)}</b><i>${esc(eq)}</i></span><span class="sets">${esc(sets)}</span></button>`;
  }).join('');
  return `<div class="scroll">${head}<div class="list">${rows}</div></div>
    <div class="pin"><div class="pinstat"><b>${exDone(d)}</b> of ${w.ex.length} done</div></div>`;
}

function viewFood() {
  const d = todayStr(), l = L(d), t = totals(d), g = S.settings.goals;
  const metric = (v, unit, label, goal) =>
    `<div class="metric"><div class="num">${r0(v)}<small>${unit}</small></div><div class="lbl">${label}</div>${goal ? `<div class="lbl goal">of ${r0(goal)}</div>` : ''}<div class="bar"><span style="width:${goal ? Math.min(100, (v / goal) * 100) : 0}%"></span></div></div>`;
  const meals = MEALS.map((m) => {
    const items = l.foods.map((f, i) => ({ f, i })).filter((x) => x.f.meal === m);
    const kc = items.reduce((a, x) => a + x.f.kcal * x.f.qty, 0);
    return `<div class="meal"><div class="mealhead"><b>${m}</b><span>${r0(kc)} cal</span></div>${items.map(({ f, i }) =>
      `<div class="food"><span class="fname"><b>${esc(f.name)}</b><i>${f.qty} × ${esc(f.serving)} · ${r0(f.p * f.qty)}g protein</i></span><span class="fk">${r0(f.kcal * f.qty)}</span><button class="x" data-act="delfood" data-i="${i}" aria-label="Remove">×</button></div>`).join('') || '<div class="empty">Nothing logged</div>'}</div>`;
  }).join('');
  return `<div class="scroll">
    <div class="card"><div class="metrics">${metric(t.kcal, '', 'Calories', g.kcal)}${metric(t.p, 'g', 'Protein', g.p)}${metric(t.c, 'g', 'Carbs', g.c)}${metric(t.f, 'g', 'Fiber', g.f)}</div>
    ${g.kcal || g.p ? '' : '<button class="link" data-act="sheet" data-sheet="settings">Set daily goals</button>'}</div>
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
  </div>
  <div class="pin"><label class="btn">Upload schedule screenshot<input type="file" accept="image/*" id="shot" hidden></label></div>`;
}

/* ---------- sheets ---------- */
function sheetSettings() {
  const st = S.settings, g = st.goals;
  const num = (k, label, v) => `<label class="field"><span>${label}</span><input inputmode="numeric" data-goal="${k}" value="${v || ''}" placeholder="0"></label>`;
  return `<div class="sheet"><div class="sheethead"><div class="title lg">Settings</div><button class="x big" data-act="close" aria-label="Close">×</button></div>
  <div class="scroll">
    <div class="card"><div class="row"><div><div class="title">Roast mode</div><div class="lbl">Off = polite reminders</div></div>
      <button class="toggle ${st.roast ? 'on' : ''}" data-act="roast" aria-label="Roast mode"><span></span></button></div></div>
    <div class="card"><div class="title">Phone notifications</div><div class="lbl" id="pushStatus">${S.push ? 'On for this phone' : 'Off'}</div>
      <div class="row gap"><button class="btn sm" data-act="push">${S.push ? 'Re-connect' : 'Turn on'}</button><button class="btn sm ghost" data-act="testpush">Send a test</button></div></div>
    <div class="card"><div class="title">Daily goals</div><div class="fields">${num('kcal', 'Calories', g.kcal)}${num('p', 'Protein g', g.p)}${num('c', 'Carbs g', g.c)}${num('f', 'Fiber g', g.f)}</div></div>
  </div></div>`;
}

function sheetAdd() {
  const a = ui.add;
  if (a.sel) {
    const f = a.sel, q = a.qty;
    return `<div class="sheet"><div class="sheethead"><button class="nav" data-act="addback" aria-label="Back">‹</button><div class="title lg fit">${esc(f.name)}</div><button class="x big" data-act="close" aria-label="Close">×</button></div>
    <div class="scroll">
      <div class="card center"><div class="eyebrow">Servings · ${esc(f.serving)}</div>
        <div class="stepper"><button data-act="qty" data-n="-0.5" aria-label="Less">−</button><div class="big xl">${q}</div><button data-act="qty" data-n="0.5" aria-label="More">+</button></div></div>
      <div class="card"><div class="metrics">
        <div class="metric"><div class="num">${r0(f.kcal * q)}</div><div class="lbl">Calories</div></div>
        <div class="metric"><div class="num">${r0(f.p * q)}<small>g</small></div><div class="lbl">Protein</div></div>
        <div class="metric"><div class="num">${r0(f.c * q)}<small>g</small></div><div class="lbl">Carbs</div></div>
        <div class="metric"><div class="num">${r0(f.f * q)}<small>g</small></div><div class="lbl">Fiber</div></div></div></div>
      <div class="chips">${MEALS.map((m) => `<button class="chip ${a.meal === m ? 'on' : ''}" data-act="meal" data-m="${m}">${m}</button>`).join('')}</div>
    </div><div class="pin"><button class="btn" data-act="addfood">Add to ${a.meal}</button></div></div>`;
  }
  if (a.custom) {
    const fld = (k, label, mode = 'decimal') => `<label class="field"><span>${label}</span><input data-c="${k}" inputmode="${mode}" placeholder="${mode === 'text' ? '' : '0'}"></label>`;
    return `<div class="sheet"><div class="sheethead"><button class="nav" data-act="addback" aria-label="Back">‹</button><div class="title lg">Custom food</div><button class="x big" data-act="close" aria-label="Close">×</button></div>
    <div class="scroll"><div class="card"><div class="fields one">${fld('name', 'Name', 'text')}${fld('serving', 'Serving (like 1 cup)', 'text')}</div>
      <div class="fields">${fld('kcal', 'Calories')}${fld('p', 'Protein g')}${fld('c', 'Carbs g')}${fld('f', 'Fiber g')}</div></div></div>
    <div class="pin"><button class="btn" data-act="savecustom">Save and choose servings</button></div></div>`;
  }
  return `<div class="sheet"><div class="sheethead"><div class="title lg">Log food</div><button class="x big" data-act="close" aria-label="Close">×</button></div>
    <div class="searchbar"><input id="q" type="search" placeholder="Search food or type a barcode number" autocomplete="off" value="${esc(a.q)}"></div>
    <div class="scroll" id="results"></div>
    <div class="pin"><button class="btn ghost" data-act="custom">+ Custom food</button></div></div>`;
}

function renderResults() {
  const el = $('#results'); if (!el || !ui.add) return;
  const a = ui.add, q = a.q.trim().toLowerCase();
  const row = (f, src) => `<button class="res" data-act="pick" data-src="${src}" data-i="${f._i}"><span class="fname"><b>${esc(f.name)}</b><i>${esc(f.serving)} · ${r0(f.p)}g protein</i></span><span class="fk">${r0(f.kcal)}</span></button>`;
  const tag = (list) => list.map((f, i) => ({ ...f, _i: i }));
  let html = '';
  const mine = tag([...S.recents, ...S.custom.filter((c) => !S.recents.some((r) => r.name === c.name))]);
  a.mine = mine;
  const mineHit = mine.filter((f) => !q || f.name.toLowerCase().includes(q));
  if (mineHit.length) html += `<div class="sec">${q ? 'Your foods' : 'Recent'}</div>` + mineHit.slice(0, q ? 8 : 5).map((f) => row(f, 'mine')).join('');
  const local = tag(FOODS).filter((f) => !q || q.split(/\s+/).every((w) => f.name.toLowerCase().includes(w)));
  if (local.length) html += `<div class="sec">Common foods</div>` + local.slice(0, q ? 12 : 30).map((f) => row(f, 'local')).join('');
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
  sh.innerHTML = ui.sheet === 'settings' ? sheetSettings() : ui.sheet === 'add' ? sheetAdd() : ui.sheet === 'review' ? sheetReview() : '';
  sh.hidden = !ui.sheet;
  if (ui.sheet === 'add' && !ui.add.sel && !ui.add.custom) renderResults();
  const wheel = $('#wheel');
  if (wheel) {
    wheel.scrollTop = +wheel.dataset.idx * 44;
    let t; wheel.addEventListener('scroll', () => {
      clearTimeout(t); t = setTimeout(() => {
        const steps = Math.round(wheel.scrollTop / 44) * 500, l = L(todayStr());
        if (steps === l.steps) return;
        l.steps = steps; save();
        $('#stepsNum').textContent = steps.toLocaleString();
        $('#stepsBar').style.width = Math.min(100, (steps / S.settings.stepGoal) * 100) + '%';
      }, 120);
    });
  }
}

/* ---------- actions ---------- */
const defaultMeal = () => { const h = now().getHours(); return h < 11 ? 'Breakfast' : h < 15 ? 'Lunch' : h < 21 ? 'Dinner' : 'Snacks'; };
const acts = {
  tab: (e) => { ui.tab = e.dataset.tab; ui.msg = ''; },
  sheet: (e) => { ui.sheet = e.dataset.sheet; },
  close: () => { ui.sheet = null; ui.add = null; ui.review = null; },
  water: (e) => { const l = L(todayStr()), i = +e.dataset.i; l.water = l.water === i + 1 ? i : i + 1; save(); },
  ex: (e) => { const d = todayStr(), l = L(d), k = `${planOf(d)}:${e.dataset.i}`; l.ex[k] = !l.ex[k]; save(); },
  walkdone: () => { const l = L(todayStr()); l.walkDone = !l.walkDone; save(); },
  delfood: (e) => { L(todayStr()).foods.splice(+e.dataset.i, 1); save(); },
  openadd: () => { ui.sheet = 'add'; ui.add = { meal: defaultMeal(), q: '', online: null, sel: null, qty: 1, custom: false }; },
  custom: () => { ui.add.custom = true; },
  addback: () => { ui.add.sel = null; ui.add.custom = false; },
  pick: (e) => { const a = ui.add, src = { mine: a.mine, local: FOODS, online: a.online }[e.dataset.src]; a.sel = { ...src[+e.dataset.i] }; delete a.sel._i; a.qty = 1; },
  qty: (e) => { ui.add.qty = Math.max(0.5, Math.min(20, ui.add.qty + +e.dataset.n)); },
  meal: (e) => { ui.add.meal = e.dataset.m; },
  addfood: () => {
    const a = ui.add, f = a.sel;
    L(todayStr()).foods.push({ ...f, qty: a.qty, meal: a.meal });
    S.recents = [f, ...S.recents.filter((r) => r.name !== f.name)].slice(0, 12);
    ui.sheet = null; ui.add = null; ui.tab = 'food'; save();
  },
  savecustom: () => {
    const v = (k) => ($(`[data-c="${k}"]`).value || '').trim();
    const f = { name: v('name') || 'Custom food', serving: v('serving') || '1 serving', kcal: +v('kcal') || 0, p: +v('p') || 0, c: +v('c') || 0, f: +v('f') || 0 };
    S.custom = [f, ...S.custom.filter((c) => c.name !== f.name)].slice(0, 60);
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
  roast: () => { S.settings.roast = !S.settings.roast; save(); },
  push: () => { enablePush(); return false; },
  testpush: () => { testPush(); return false; },
};

document.addEventListener('click', (ev) => {
  const el = ev.target.closest('[data-act]');
  if (!el || el.tagName === 'SELECT') return;
  const fn = acts[el.dataset.act];
  if (fn && fn(el) !== false) render();
});
document.addEventListener('change', async (ev) => {
  const t = ev.target;
  if (t.dataset.act === 'swap') { const d = todayStr(); L(d).swap = t.value === basePlan(d) ? null : t.value; save(); render(); }
  if (t.dataset.goal) { S.settings.goals[t.dataset.goal] = Math.max(0, +t.value || 0); save(); }
  if (t.id === 'shot' && t.files[0]) readShot(t.files[0]);
});
document.addEventListener('input', (ev) => {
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
const setPushMsg = (m) => { const el = $('#pushStatus'); if (el) el.textContent = m; };
const b64 = (s) => Uint8Array.from(atob((s + '='.repeat((4 - (s.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
async function enablePush() {
  try {
    if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
      return setPushMsg('On iPhone: tap Share, then Add to Home Screen, open Body Tea from there and try again.');
    }
    if ((await Notification.requestPermission()) !== 'granted') return setPushMsg('Notifications are blocked. Allow them in the phone settings for Body Tea.');
    const cfg = await fetch('/api/config').then((r) => r.json()).catch(() => null);
    if (!cfg || !cfg.publicKey) return setPushMsg('The notification server is not set up yet (see the README).');
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64(cfg.publicKey) });
    S.push = sub.toJSON(); save(); syncNow();
    setPushMsg('On for this phone');
  } catch (e) { setPushMsg('Could not turn on notifications: ' + e.message); }
}
async function testPush() {
  if (!S.push) return setPushMsg('Turn notifications on first.');
  try {
    const r = await fetch('/api/test', { method: 'POST', body: JSON.stringify({ sub: S.push, roast: S.settings.roast }) });
    setPushMsg(r.ok ? 'Test sent. It should land in a few seconds.' : 'The test could not be sent.');
  } catch (e) { setPushMsg('The test could not be sent.'); }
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
    body: JSON.stringify({ sub: S.push, tz: Intl.DateTimeFormat().resolvedOptions().timeZone, roast: S.settings.roast, days, progress: prog }),
  }).catch(() => {});
}

/* ---------- boot ---------- */
if ('serviceWorker' in navigator && !params.get('nosw')) navigator.serviceWorker.register('./sw.js').catch(() => {});
document.addEventListener('visibilitychange', () => { if (!document.hidden) { planCache = null; render(); queueSync(); } });
document.addEventListener('gesturestart', (e) => e.preventDefault());
// Netlify's free plan adds a "Powered by Netlify" badge in the bottom-right corner.
// Leave it alone and give the tab bar and pinned buttons room underneath it instead.
const badgeRoom = () => {
  const f = document.getElementById('nl-badge-frame');
  const h = f && f.getBoundingClientRect().height;
  document.documentElement.style.setProperty('--badge', h ? Math.ceil(h) + 'px' : '0px');
};
new MutationObserver(badgeRoom).observe(document.body, { childList: true });
window.addEventListener('resize', badgeRoom);
badgeRoom();
render();
queueSync();
