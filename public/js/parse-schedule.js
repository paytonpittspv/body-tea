// Reads a shift-calendar screenshot (7-column month grid, shaded cell = working,
// moon icon = night, sun icon = day) entirely on the phone. No server, no OCR:
// it finds the month titles and day rows by layout, then works out which month
// each block is from the weekday its first day lands on.

const pad = (n) => String(n).padStart(2, '0');

export function parseSchedule(img, today = new Date()) {
  const { data, width: W, height: H } = img;
  const m = W * 0.008;
  const cw = (W - 2 * m) / 7;
  const px = (x, y) => {
    const i = ((y | 0) * W + (x | 0)) * 4;
    return [data[i], data[i + 1], data[i + 2]];
  };
  // "ink" = a horizontal strip that is not one flat colour
  const range = (xa, xb, y) => {
    let lo = [255, 255, 255], hi = [0, 0, 0];
    for (let x = xa | 0; x < xb; x += 2) {
      const p = px(x, y);
      for (let k = 0; k < 3; k++) { if (p[k] < lo[k]) lo[k] = p[k]; if (p[k] > hi[k]) hi[k] = p[k]; }
    }
    return Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]);
  };
  const colX = (c) => m + c * cw;

  // per-row: which columns have ink in their centre, and which have ink at their edges
  const rows = new Array(H);
  for (let y = 0; y < H; y++) {
    let mid = 0, edge = 0;
    for (let c = 0; c < 7; c++) {
      const x0 = colX(c);
      if (range(x0 + cw * 0.14, x0 + cw * 0.86, y) > 40) mid |= 1 << c;
      if (range(x0 + cw * 0.03, x0 + cw * 0.10, y) > 40 || range(x0 + cw * 0.90, x0 + cw * 0.97, y) > 40) edge |= 1 << c;
    }
    rows[y] = { mid, edge };
  }

  // group rows into text bands
  const bands = [];
  let cur = null, gap = 0;
  for (let y = 0; y < H; y++) {
    const r = rows[y];
    if (r.mid || r.edge) {
      if (!cur) cur = { y0: y, y1: y, mid: 0, edge: 0 };
      cur.y1 = y; cur.mid |= r.mid; cur.edge |= r.edge; gap = 0;
    } else if (cur && ++gap > 3) { bands.push(cur); cur = null; }
  }
  if (cur) bands.push(cur);

  const h = (b) => b.y1 - b.y0 + 1;
  const isTitle = (b) =>
    (b.edge & 0b11) && (b.mid & 0b11) === 0b11 && !((b.mid | b.edge) & 0b1110000) &&
    h(b) > cw * 0.15 && h(b) < cw * 0.5;
  const isCellBand = (b) => !b.edge && b.mid && h(b) > cw * 0.1 && h(b) < cw * 0.45;

  // month blocks: a title followed by digit rows (each optionally followed by an icon row)
  const blocks = [];
  for (let i = 0; i < bands.length; i++) {
    if (!isTitle(bands[i])) continue;
    const block = { rows: [], closed: false };
    let last = null;
    let j = i + 1;
    for (; j < bands.length; j++) {
      const b = bands[j];
      if (isTitle(b)) { block.closed = true; break; }
      if (!isCellBand(b)) break;
      if (!last) { last = { top: b.y0, bot: b.y1, cols: b.mid, icon: null }; block.rows.push(last); continue; }
      const off = (b.y0 - last.top) / cw;
      if (off > 0.3 && off < 0.8 && !last.icon) last.icon = b;
      else if (off > 0.85 && off < 1.15) { last = { top: b.y0, bot: b.y1, cols: b.mid, icon: null }; block.rows.push(last); }
      else break;
    }
    if (block.rows.length) {
      const first = block.rows[0].cols;
      let s = 0; while (s < 7 && !(first & (1 << s))) s++;
      // first row must be a run from s to Saturday
      let ok = true; for (let c = s; c < 7; c++) if (!(first & (1 << c))) ok = false;
      if (ok) { block.start = s; blocks.push(block); }
    }
    i = j - 1;
  }
  if (!blocks.length) return { ok: false, reason: 'no-calendar', months: [] };

  // number the days in each block
  for (const b of blocks) {
    b.cells = [];
    let day = 1;
    b.rows.forEach((r, ri) => {
      for (let c = ri === 0 ? b.start : 0; c < 7; c++) {
        if (!(r.cols & (1 << c))) { if (ri > 0) return; continue; }
        b.cells.push({ day: day++, c, r });
      }
    });
    b.days = day - 1;
  }

  // which month is the first block? match first-weekday of consecutive months
  const base = new Date(today.getFullYear(), today.getMonth(), 1);
  let best = null;
  for (let k = -2; k <= 12; k++) {
    let ok = true;
    blocks.forEach((b, i) => {
      const d = new Date(base.getFullYear(), base.getMonth() + k + i, 1);
      const dim = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
      if (d.getDay() !== b.start) ok = false;
      if (b.closed && b.days !== dim) ok = false;
      if (b.days > dim) ok = false;
    });
    if (ok && (best === null || Math.abs(k) < Math.abs(best) || (Math.abs(k) === Math.abs(best) && k > best))) best = k;
  }
  if (best === null) return { ok: false, reason: 'no-month-match', months: [] };

  const shadedAt = (x, y) => {
    if (y >= H) return null;
    const [r, g, b] = px(x, y);
    const sat = Math.max(r, g, b) - Math.min(r, g, b);
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    return sat > 22 || lum < 190 ? [r, g, b] : null;
  };

  const months = blocks.map((b, i) => {
    const d = new Date(base.getFullYear(), base.getMonth() + best + i, 1);
    const ym = `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
    const dim = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
    const days = {}, unknown = [], cut = [];
    const cutRows = new Set();
    for (const cell of b.cells) {
      const x0 = colX(cell.c);
      const sx = x0 + cw * 0.12, sy = (cell.r.top + cell.r.bot) / 2;
      const bg = shadedAt(sx, sy);
      if (!bg) { cell.type = 'off'; continue; }
      // is the whole cell visible, or is it cut off by the bottom bar / image edge?
      const low = shadedAt(sx, cell.r.top + cw * 0.72);
      if (!low || Math.abs(low[0] - bg[0]) + Math.abs(low[1] - bg[1]) + Math.abs(low[2] - bg[2]) > 40) {
        cutRows.add(cell.r); continue;
      }
      cell.type = cell.r.icon ? classifyIcon(x0, cell.r.icon, bg) : 'unknown';
    }
    for (const cell of b.cells) {
      if (cutRows.has(cell.r)) { cut.push(cell.day); continue; }
      days[cell.day] = cell.type;
      if (cell.type === 'unknown') unknown.push(cell.day);
    }
    return { ym, days, unknown, cut, complete: Object.keys(days).length === dim };
  });

  return { ok: true, months };

  function classifyIcon(x0, band, bg) {
    const xa = Math.round(x0 + cw * 0.12), xb = Math.round(x0 + cw * 0.88);
    const ya = band.y0, yb = band.y1;
    const w = xb - xa + 1, hh = yb - ya + 1;
    const mask = new Uint8Array(w * hh);
    let n = 0, sx = 0, minX = w, maxX = -1, minY = hh, maxY = -1;
    for (let y = 0; y < hh; y++) for (let x = 0; x < w; x++) {
      const p = px(xa + x, ya + y);
      if (Math.max(Math.abs(p[0] - bg[0]), Math.abs(p[1] - bg[1]), Math.abs(p[2] - bg[2])) > 50) {
        mask[y * w + x] = 1; n++; sx += x;
        if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y;
      }
    }
    if (n < 12) return 'unknown';
    // connected components
    let comps = 0;
    const minSize = Math.max(3, (cw * cw) / 4500);
    const stack = [];
    for (let i = 0; i < mask.length; i++) {
      if (mask[i] !== 1) continue;
      let size = 0; stack.push(i); mask[i] = 2;
      while (stack.length) {
        const q = stack.pop(); size++;
        const qx = q % w, qy = (q / w) | 0;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const nx = qx + dx, ny = qy + dy;
          if (nx < 0 || ny < 0 || nx >= w || ny >= hh) continue;
          const ni = ny * w + nx;
          if (mask[ni] === 1) { mask[ni] = 2; stack.push(ni); }
        }
      }
      if (size >= minSize) comps++;
    }
    const bw = maxX - minX + 1, bh = maxY - minY + 1;
    const aspect = bw / bh;
    const lean = (sx / n - (minX + maxX) / 2) / bw; // crescent leans to one side
    if (comps >= 6 && aspect > 0.75 && aspect < 1.35) return 'day';
    if (comps === 1 && Math.abs(lean) > 0.05 && aspect < 1.05) return 'night';
    return 'unknown';
  }
}
