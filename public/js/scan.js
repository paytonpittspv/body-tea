// Barcode scanner for food logging.
// Uses the phone's built-in BarcodeDetector when it has one (Android Chrome),
// otherwise ZXing, bundled in /vendor (iPhone Safari has no built-in detector).
// Everything runs on the phone; only the product lookup goes to Open Food Facts.

const FORMATS = ['ean_13', 'ean_8', 'upc_a', 'upc_e'];
let zxLoad = null;
function loadZX() {
  return (zxLoad ||= new Promise((res, rej) => {
    if (window.ZXing) return res(window.ZXing);
    const s = document.createElement('script');
    s.src = 'vendor/zxing.min.js';
    s.onload = () => res(window.ZXing);
    s.onerror = () => { zxLoad = null; rej(new Error('scanner did not load')); };
    document.head.appendChild(s);
  }));
}

async function nativeDetector() {
  if (!('BarcodeDetector' in window)) return null;
  try {
    const ok = (await window.BarcodeDetector.getSupportedFormats()).filter((f) => FORMATS.includes(f));
    return ok.length ? new window.BarcodeDetector({ formats: ok }) : null;
  } catch (e) { return null; }
}

// Starts the back camera in <video>, calls onCode(digits) once, returns a stop() function.
export async function startScan(video, onCode, { forceZXing = false } = {}) {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { const e = new Error('no camera API'); e.name = 'NoCameraAPI'; throw e; }
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
  });
  video.setAttribute('playsinline', ''); video.muted = true;
  video.srcObject = stream;
  await video.play().catch(() => {});

  let stopped = false, timer = null;
  const stop = () => { stopped = true; clearTimeout(timer); stream.getTracks().forEach((t) => t.stop()); video.srcObject = null; };
  const found = (code) => { if (stopped) return; stop(); onCode(String(code).replace(/\D/g, '')); };

  const det = forceZXing ? null : await nativeDetector();
  if (det) {
    const tick = async () => {
      if (stopped) return;
      try { const r = await det.detect(video); if (r.length) return found(r[0].rawValue); } catch (e) { /* keep trying */ }
      timer = setTimeout(tick, 120);
    };
    tick();
    return stop;
  }

  const ZX = await loadZX();
  const hints = new Map();
  hints.set(ZX.DecodeHintType.POSSIBLE_FORMATS, [ZX.BarcodeFormat.EAN_13, ZX.BarcodeFormat.EAN_8, ZX.BarcodeFormat.UPC_A, ZX.BarcodeFormat.UPC_E]);
  hints.set(ZX.DecodeHintType.TRY_HARDER, true);
  const reader = new ZX.MultiFormatReader(); reader.setHints(hints);
  const c = document.createElement('canvas'), ctx = c.getContext('2d', { willReadFrequently: true });
  let flip = false;
  const tick = () => {
    if (stopped) return;
    const vw = video.videoWidth, vh = video.videoHeight;
    if (vw && vh) {
      // read the middle of the frame, where the guide box is; every other frame also try it turned sideways
      const w = Math.round(vw * 0.92), h = Math.round(vh * 0.6);
      flip = !flip;
      if (flip) { c.width = w; c.height = h; ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.drawImage(video, (vw - w) / 2, (vh - h) / 2, w, h, 0, 0, w, h); }
      else { c.width = h; c.height = w; ctx.setTransform(0, 1, -1, 0, h, 0); ctx.drawImage(video, (vw - w) / 2, (vh - h) / 2, w, h, 0, 0, w, h); }
      try {
        const bmp = new ZX.BinaryBitmap(new ZX.HybridBinarizer(new ZX.HTMLCanvasElementLuminanceSource(c)));
        const res = reader.decode(bmp);
        if (res) return found(res.getText());
      } catch (e) { /* no barcode in this frame */ }
    }
    timer = setTimeout(tick, 140);
  };
  tick();
  return stop;
}

// The same product can be printed as UPC-A (12 digits) or EAN-13 (13 digits, leading 0).
export function codeVariants(code) {
  const v = [code];
  if (code.length === 12) v.push('0' + code);
  if (code.length === 13 && code.startsWith('0')) v.push(code.slice(1));
  return v;
}
