// Paint in the Quest: passthrough AR with hand tracking (or controllers).
//
// 1. Line up: touch the canvas's four corners (top-left, top-right, bottom-right,
//    bottom-left) with a fingertip and hold still, or press the trigger with a controller.
//    The line-up is remembered (a persistent anchor on this headset, saved with the
//    picture), so next time it only needs a quick check.
// 2. Palette: touch three points round the edge of the real palette held in the other
//    hand. A ring of numbers then follows the palette, with the five paints and the
//    target colour inside it. Remembered on this headset.
// 3. Paint: tap a number on the ring (or on the panel beside the canvas); it flicks to
//    the top, its areas light up on the real canvas and the rest dims.
import {
  rectFromCorners, poke, makeDwell, distance, cornerProblem,
  circleFrom3, rimProblem, planeBasis, chipAngles, chipAt, chipRadius, wrapAngle, follow,
} from './lib/xrmath.js';
import { PAINTS, PAINT_RGB, mixingTip } from './lib/mixing.js';

let THREE = null;
const CORNERS = ['top-left', 'top-right', 'bottom-right', 'bottom-left'];
const PPM = 2400; // panel texture pixels per metre
const PINK = '#ff2d95';
const PALETTE_KEY = 'pbn-palette';
const ANCHORS_KEY = 'pbn-anchors'; // persistent anchor id -> last used, to free the oldest
const MAX_ANCHORS = 7; // Quest Browser keeps 8 per site

export async function isARSupported() {
  try {
    return !!navigator.xr && (await navigator.xr.isSessionSupported('immersive-ar'));
  } catch {
    return false;
  }
}

// Load three.js ahead of time, so pressing "Paint in VR" can open the session at once
// (browsers only allow it right after a tap).
export function preload() {
  if (!THREE) import('../vendor/three/three.module.js').then((m) => { THREE = m; });
}

const hex = (rgb) => '#' + rgb.map((v) => v.toString(16).padStart(2, '0')).join('');
const lightness = ([r, g, b]) => (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
const readJSON = (key, fallback) => { try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; } };

function wrap(ctx, text, maxWidth) {
  const lines = [];
  let line = '';
  for (const word of String(text).split(' ')) {
    const t = line ? `${line} ${word}` : word;
    if (ctx.measureText(t).width > maxWidth && line) { lines.push(line); line = word; } else line = t;
  }
  if (line) lines.push(line);
  return lines;
}

// A flat panel drawn with a 2D canvas, with buttons that a fingertip or a controller ray can press.
class Panel {
  constructor(w, h, draw) {
    this.w = w; this.h = h; this.drawFn = draw;
    this.canvas = document.createElement('canvas');
    this.canvas.width = Math.round(w * PPM);
    this.canvas.height = Math.round(h * PPM);
    this.ctx = this.canvas.getContext('2d');
    this.texture = new THREE.CanvasTexture(this.canvas);
    this.texture.colorSpace = THREE.SRGBColorSpace;
    this.mesh = new THREE.Mesh(
      new THREE.PlaneGeometry(w, h),
      new THREE.MeshBasicMaterial({ map: this.texture, transparent: true, side: THREE.DoubleSide }),
    );
    this.mesh.userData.panel = this;
    this.buttons = [];
    this.pokeState = {};
  }
  redraw() {
    const c = this.ctx;
    c.clearRect(0, 0, this.canvas.width, this.canvas.height);
    c.fillStyle = 'rgba(250,247,242,0.94)';
    roundRect(c, 0, 0, this.canvas.width, this.canvas.height, 24);
    c.fill();
    this.buttons = [];
    this.drawFn(this);
    this.texture.needsUpdate = true;
  }
  button(x, y, w, h, label, onPress, { active = false } = {}) {
    const c = this.ctx;
    c.fillStyle = active ? '#1f1d1a' : '#ffffff';
    c.strokeStyle = '#1f1d1a';
    c.lineWidth = 3;
    roundRect(c, x, y, w, h, 14);
    c.fill(); c.stroke();
    c.fillStyle = active ? '#fff' : '#1f1d1a';
    let size = Math.round(h * 0.42);
    c.font = `600 ${size}px system-ui, sans-serif`;
    while (size > 14 && c.measureText(label).width > w - 18) c.font = `600 ${--size}px system-ui, sans-serif`;
    c.textAlign = 'center'; c.textBaseline = 'middle';
    c.fillText(label, x + w / 2, y + h / 2);
    this.buttons.push({ x, y, w, h, onPress, label });
  }
  // u, v: 0..1 from the top-left
  press(u, v) {
    const x = u * this.canvas.width, y = v * this.canvas.height;
    const b = this.buttons.find((b) => x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h);
    if (b) b.onPress();
    return !!b;
  }
}

function roundRect(c, x, y, w, h, r) {
  c.beginPath();
  c.moveTo(x + r, y); c.arcTo(x + w, y, x + w, y + h, r); c.arcTo(x + w, y + h, x, y + h, r);
  c.arcTo(x, y + h, x, y, r); c.arcTo(x, y, x + w, y, r); c.closePath();
}

/**
 * opts: { result, order, selected, recipes, describe(colour) -> text, isKit, hand,
 *         alignment (saved line-up of this picture, or null), click(),
 *         onSelect(colour), onAligned(alignment), onOrder(order), onHand(side), onExit() }
 */
export async function startVR(opts) {
  // Ask for the session first, while the tap that started this still counts.
  const session = await navigator.xr.requestSession('immersive-ar', {
    requiredFeatures: ['local-floor'],
    optionalFeatures: ['hand-tracking', 'anchors'],
  });
  if (!THREE) THREE = await import('../vendor/three/three.module.js');
  const r = opts.result;
  const state = {
    mode: 'align', corners: [], rect: null, selected: opts.selected ?? null,
    outlines: !opts.isKit, dim: true, warning: '', hint: '', order: opts.order.slice(),
    adjusting: false, adjustTarget: 'picture', editOrder: false, editFrom: null,
  };
  let brushSide = opts.hand === 'left' ? 'left' : 'right';
  const paletteSide = () => (brushSide === 'right' ? 'left' : 'right');

  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  renderer.setClearColor(0x000000, 0);
  renderer.xr.enabled = true;
  renderer.xr.setReferenceSpaceType('local-floor');
  renderer.domElement.style.display = 'none';
  document.body.append(renderer.domElement);
  await renderer.xr.setSession(session);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(70, 1, 0.01, 20);
  const xrCamera = () => renderer.xr.getCamera();
  const headPos = () => xrCamera().getWorldPosition(new THREE.Vector3());
  const V = (a) => new THREE.Vector3(...a);

  // ---------- inputs ----------
  const hands = [0, 1].map((i) => {
    const h = renderer.xr.getHand(i);
    h.userData.handedness = null;
    h.addEventListener('connected', (e) => { h.userData.handedness = e.data.handedness; });
    h.addEventListener('disconnected', () => { h.userData.handedness = null; });
    scene.add(h);
    return h;
  });
  const controllers = [0, 1].map((i) => {
    const c = renderer.xr.getController(i);
    c.addEventListener('connected', (e) => { c.userData.source = e.data; c.visible = !e.data.hand; });
    c.addEventListener('disconnected', () => { c.userData.source = null; });
    c.addEventListener('select', () => onControllerSelect(c));
    const ray = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(0, 0, 0), new THREE.Vector3(0, 0, -1)]),
      new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.6 }),
    );
    ray.scale.z = 0.6;
    c.add(ray);
    scene.add(c);
    return c;
  });

  function tips() {
    const out = [];
    for (const h of hands) {
      const j = h.joints?.['index-finger-tip'];
      if (!h.userData.handedness || !j || !j.visible) continue;
      const p = new THREE.Vector3();
      j.getWorldPosition(p);
      out.push({ side: h.userData.handedness, p });
    }
    return out;
  }

  // The wrist of the hand holding the palette, when it is being tracked.
  function wristPose(side) {
    const h = hands.find((x) => x.userData.handedness === side);
    const j = h?.joints?.wrist;
    if (!j || !j.visible) return null;
    return { p: j.getWorldPosition(new THREE.Vector3()), q: j.getWorldQuaternion(new THREE.Quaternion()) };
  }

  // fingertip cursor with a ring that fills while holding still
  const cursor = new THREE.Group();
  cursor.add(new THREE.Mesh(new THREE.SphereGeometry(0.004), new THREE.MeshBasicMaterial({ color: 0x1a56b0 })));
  const ring = new THREE.Mesh(new THREE.RingGeometry(0.009, 0.012, 32, 1, 0, 0.001), new THREE.MeshBasicMaterial({ color: 0x1a56b0, side: THREE.DoubleSide }));
  cursor.add(ring);
  cursor.visible = false;
  scene.add(cursor);

  const markers = new THREE.Group();
  const rimMarkers = new THREE.Group();
  scene.add(markers, rimMarkers);
  const dwell = makeDwell();

  // ---------- persistent anchors (remembered line-ups on this headset) ----------
  const canAnchor = typeof session.restorePersistentAnchor === 'function' && typeof XRRigidTransform === 'function';
  const frameJobs = []; // work that needs the current XRFrame
  const persistentIds = () => [...(session.persistentAnchors || [])];
  function noteAnchor(id) {
    const used = readJSON(ANCHORS_KEY, {});
    used[id] = Date.now();
    localStorage.setItem(ANCHORS_KEY, JSON.stringify(used));
  }
  async function forgetAnchor(id) {
    if (!id) return;
    const used = readJSON(ANCHORS_KEY, {});
    delete used[id];
    localStorage.setItem(ANCHORS_KEY, JSON.stringify(used));
    try { await session.deletePersistentAnchor(id); } catch { /* already gone */ }
  }
  // Make an anchor at a pose and keep it on the headset. Frees the oldest saved
  // anchors first, so pictures used recently keep theirs. Returns { anchor, id } or null.
  async function makeAnchor(position, quaternion, keep = []) {
    if (!canAnchor) return null;
    try {
      const used = readJSON(ANCHORS_KEY, {});
      const ids = persistentIds();
      const spare = ids.filter((id) => !keep.includes(id)).sort((a, b) => (used[a] || 0) - (used[b] || 0));
      while (persistentIds().length >= MAX_ANCHORS && spare.length) await forgetAnchor(spare.shift());
      const pose = new XRRigidTransform(
        { x: position.x, y: position.y, z: position.z },
        { x: quaternion.x, y: quaternion.y, z: quaternion.z, w: quaternion.w },
      );
      // createAnchor must be called inside the frame callback itself
      const anchor = await new Promise((resolve, reject) => frameJobs.push((frame) => {
        try { resolve(frame.createAnchor(pose, renderer.xr.getReferenceSpace())); } catch (e) { reject(e); }
      }));
      const id = await anchor.requestPersistentHandle();
      noteAnchor(id);
      return { anchor, id };
    } catch (e) {
      console.warn('Could not keep an anchor:', e);
      return null;
    }
  }
  async function restoreAnchor(id) {
    if (!canAnchor || !id) return null;
    try {
      const anchor = await session.restorePersistentAnchor(id);
      noteAnchor(id);
      return anchor;
    } catch {
      return null;
    }
  }
  function anchorPose(anchor, frame) {
    const pose = frame?.getPose(anchor.anchorSpace, renderer.xr.getReferenceSpace());
    if (!pose) return null;
    const { position: p, orientation: o } = pose.transform;
    return { p: new THREE.Vector3(p.x, p.y, p.z), q: new THREE.Quaternion(o.x, o.y, o.z, o.w) };
  }

  // ---------- panels ----------
  const info = new Panel(0.44, 0.22, drawInfo);
  const numbers = new Panel(0.2, 0.065 + Math.ceil(state.order.length / 3) * 0.06, drawNumbers);
  const adjust = new Panel(0.2, 0.2, drawAdjust);
  const card = new Panel(0.22, 0.08, drawCard);
  numbers.mesh.visible = false;
  adjust.mesh.visible = false;
  card.mesh.visible = false;
  scene.add(info.mesh, numbers.mesh, adjust.mesh, card.mesh);
  const panels = [info, numbers, adjust, card];
  let placedInfo = false;

  const sideName = (s) => (s === 'left' ? 'left' : 'right');
  const numberOf = (colour) => state.order.indexOf(colour) + 1;

  function drawInfo(p) {
    const c = p.ctx, W = p.canvas.width, H = p.canvas.height, pad = 30;
    c.fillStyle = '#1f1d1a';
    c.textAlign = 'left'; c.textBaseline = 'top';
    const title = (t) => { c.font = '700 44px system-ui, sans-serif'; c.fillText(t, pad, pad); };
    const body = (t, lines = 4) => {
      c.font = '32px system-ui, sans-serif';
      wrap(c, t, W - pad * 2).slice(0, lines).forEach((l, k) => c.fillText(l, pad, pad + 64 + k * 40));
    };
    const by = H - 90;
    if (state.mode === 'restoring') {
      title('Finding your canvas…');
      body('Looking for where this picture was lined up last time.');
      p.button(pad, by, 300, 66, 'Line up now', () => startAlign(''));
      p.button(W - pad - 160, by, 160, 66, 'Exit', exit);
    } else if (state.mode === 'check') {
      title('Check the line-up');
      body('The picture is where you lined it up last time. If it sits on your canvas, carry on. If it is a little off, fine-tune it.');
      const bw = 220;
      p.button(pad, by, bw, 66, 'Looks right', afterCanvas, { active: true });
      p.button(pad + (bw + 14), by, bw, 66, 'Fine-tune', () => toggleAdjust('picture'), { active: state.adjusting });
      p.button(pad + (bw + 14) * 2, by, bw, 66, 'Line up again', () => startAlign(''));
      p.button(W - pad - 140, by, 140, 66, 'Exit', exit);
    } else if (state.mode === 'align') {
      const i = state.corners.length;
      title(i < 4 ? `Line up: corner ${i + 1} of 4` : 'Check the corners');
      body(state.warning || state.hint || (i < 4
        ? `Touch the ${CORNERS[i].toUpperCase()} corner of the canvas with a fingertip and hold still, or point a controller there and pull the trigger.`
        : ''));
      if (state.corners.length) p.button(pad, by, 260, 66, 'Undo corner', undoCorner);
      if (state.warning) p.button(pad + 280, by, 260, 66, 'Use anyway', () => finishAlign(true));
      p.button(W - pad - 160, by, 160, 66, 'Exit', exit);
    } else if (state.mode === 'palette') {
      const i = pal.touches.length;
      title(`Palette: point ${Math.min(i + 1, 3)} of 3`);
      body(state.hint || `Hold your palette in your ${sideName(paletteSide())} hand. With your ${sideName(brushSide)} fingertip, touch its outer edge and hold still, at 3 points spread round it.`);
      const bw = 250;
      if (i) p.button(pad, by, bw, 66, 'Undo point', undoRim);
      p.button(pad + bw + 14, by, bw, 66, 'Skip palette', skipPalette);
      p.button(pad + (bw + 14) * 2, by, bw, 66, 'Swap hands', swapHands);
      p.button(W - pad - 140, by, 140, 66, 'Exit', exit);
    } else {
      const sel = state.selected;
      title(state.editOrder ? 'Edit the order'
        : sel == null ? 'Tap a number' : `Working on ${numberOf(sel)}`);
      c.font = '30px system-ui, sans-serif';
      const text = state.editOrder
        ? (state.editFrom == null ? 'Tap a number on the ring, then the place to move it to.' : `Now tap where number ${state.order.indexOf(state.editFrom) + 1} should go.`)
        : state.hint ? state.hint
        : sel == null ? (pal.fit ? 'Tap a number on the ring round your palette.' : 'Tap a number on the panel beside the canvas.')
          : opts.describe(sel);
      if (sel != null && !state.editOrder) {
        c.fillStyle = hex(r.palette[sel]);
        c.fillRect(W - pad - 70, pad, 70, 70);
        c.fillStyle = '#1f1d1a';
      }
      wrap(c, text, W - pad * 3 - 70).slice(0, 3).forEach((l, k) => c.fillText(l, pad, pad + 60 + k * 36));
      const row1 = H - 172, row2 = H - 90, gap = 12;
      const b1 = (W - pad * 2 - gap * 3) / 4;
      p.button(pad, row1, b1, 66, 'Outlines', () => { state.outlines = !state.outlines; drawOverlay(); info.redraw(); }, { active: state.outlines });
      p.button(pad + (b1 + gap), row1, b1, 66, 'Dim others', () => { state.dim = !state.dim; drawOverlay(); info.redraw(); }, { active: state.dim });
      p.button(pad + (b1 + gap) * 2, row1, b1, 66, 'Fine-tune', () => toggleAdjust(state.adjustTarget), { active: state.adjusting });
      p.button(pad + (b1 + gap) * 3, row1, b1, 66, 'Edit order', toggleEditOrder, { active: state.editOrder });
      const b2 = (W - pad * 2 - gap * 4) / 5;
      p.button(pad, row2, b2, 66, pal.fit ? (pal.pinned ? 'Hold palette' : 'Pin to table') : 'Palette ring', pal.fit ? togglePin : () => startPalette(), { active: pal.pinned });
      p.button(pad + (b2 + gap), row2, b2, 66, 'Fit palette', () => startPalette());
      p.button(pad + (b2 + gap) * 2, row2, b2, 66, 'Line up again', () => startAlign(''));
      p.button(pad + (b2 + gap) * 3, row2, b2, 66, 'Swap hands', swapHands);
      p.button(pad + (b2 + gap) * 4, row2, b2, 66, 'Exit', exit);
    }
  }

  function drawNumbers(p) {
    const c = p.ctx, W = p.canvas.width, pad = 24;
    c.fillStyle = '#1f1d1a';
    c.font = '700 40px system-ui, sans-serif';
    c.textAlign = 'left'; c.textBaseline = 'top';
    c.fillText('Colours', pad, pad);
    const cols = 3, cell = (W - pad * 2) / cols, top = 0.045 * PPM;
    state.order.forEach((colour, pos) => {
      const x = pad + (pos % cols) * cell, y = top + Math.floor(pos / cols) * 0.06 * PPM;
      const size = Math.min(cell, 0.06 * PPM) - 14;
      const rgb = r.palette[colour];
      c.fillStyle = hex(rgb);
      c.strokeStyle = colour === state.selected ? '#1f1d1a' : 'rgba(0,0,0,0.3)';
      c.lineWidth = colour === state.selected ? 10 : 3;
      c.beginPath(); c.arc(x + cell / 2, y + size / 2, size / 2, 0, Math.PI * 2); c.fill(); c.stroke();
      c.fillStyle = lightness(rgb) > 0.6 ? '#1f1d1a' : '#ffffff';
      c.font = `700 ${Math.round(size * 0.45)}px system-ui, sans-serif`;
      c.textAlign = 'center'; c.textBaseline = 'middle';
      c.fillText(String(pos + 1), x + cell / 2, y + size / 2 + 2);
      p.buttons.push({ x: x + cell / 2 - size / 2, y, w: size, h: size, onPress: () => select(colour) });
    });
  }

  // Fine-tune: nudge, turn and resize the picture or the palette ring.
  function drawAdjust(p) {
    const c = p.ctx, W = p.canvas.width, pad = 24;
    c.fillStyle = '#1f1d1a';
    c.font = '700 38px system-ui, sans-serif';
    c.textAlign = 'left'; c.textBaseline = 'top';
    c.fillText('Fine-tune', pad, pad);
    const t = state.adjustTarget;
    const half = (W - pad * 2 - 12) / 2;
    p.button(pad, 80, half, 60, 'Picture', () => { state.adjustTarget = 'picture'; adjust.redraw(); }, { active: t === 'picture' });
    p.button(pad + half + 12, 80, half, 60, 'Palette', () => { if (pal.fit) { state.adjustTarget = 'palette'; adjust.redraw(); } }, { active: t === 'palette' });
    const bw = (W - pad * 2 - 24) / 3, x = (i) => pad + i * (bw + 12), bh = 66;
    const step = t === 'picture' ? 0.002 : 0.002;
    p.button(x(0), 160, bw, bh, '⟲', () => nudge(0, 0, 1, 0));
    p.button(x(1), 160, bw, bh, '↑', () => nudge(0, step, 0, 0));
    p.button(x(2), 160, bw, bh, '⟳', () => nudge(0, 0, -1, 0));
    p.button(x(0), 240, bw, bh, '←', () => nudge(-step, 0, 0, 0));
    p.button(x(1), 240, bw, bh, '↓', () => nudge(0, -step, 0, 0));
    p.button(x(2), 240, bw, bh, '→', () => nudge(step, 0, 0, 0));
    p.button(x(0), 320, bw, bh, '−', () => nudge(0, 0, 0, -1));
    p.button(x(1), 320, bw, bh, 'Done', () => toggleAdjust(t), { active: true });
    p.button(x(2), 320, bw, bh, '+', () => nudge(0, 0, 0, 1));
    c.font = '24px system-ui, sans-serif';
    c.textAlign = 'center';
    c.fillText(t === 'picture' ? 'Arrows move 2 mm' : 'Arrows move 2 mm, ± resizes', W / 2, 410);
  }

  // The recipe card beside the palette: the colour to mix, how, and a tip.
  function drawCard(p) {
    const c = p.ctx, W = p.canvas.width, pad = 20;
    const sel = state.selected;
    if (sel == null) return;
    const rgb = r.palette[sel];
    c.fillStyle = hex(rgb);
    c.beginPath(); c.arc(pad + 50, pad + 50, 50, 0, Math.PI * 2); c.fill();
    c.strokeStyle = 'rgba(0,0,0,.35)'; c.lineWidth = 3; c.stroke();
    c.fillStyle = lightness(rgb) > 0.6 ? '#1f1d1a' : '#fff';
    c.font = '700 46px system-ui, sans-serif';
    c.textAlign = 'center'; c.textBaseline = 'middle';
    c.fillText(String(numberOf(sel)), pad + 50, pad + 52);
    c.fillStyle = '#1f1d1a';
    c.textAlign = 'left'; c.textBaseline = 'top';
    const x = pad * 2 + 100, w = W - x - pad;
    if (opts.isKit) {
      c.font = '700 36px system-ui, sans-serif';
      c.fillText(`Pot ${numberOf(sel)}`, x, pad);
      c.font = '26px system-ui, sans-serif';
      c.fillText('Ready mixed in your kit.', x, pad + 48);
      return;
    }
    const rec = opts.recipes?.[sel];
    c.font = '26px system-ui, sans-serif';
    const parts = rec ? opts.describe(sel).split(' ≈ ').at(-1) : 'Working out the recipe…';
    let y = pad;
    wrap(c, parts, w).slice(0, 2).forEach((l) => { c.fillText(l, x, y); y += 32; });
    if (rec) {
      c.font = 'italic 22px system-ui, sans-serif';
      c.fillStyle = '#5b554c';
      wrap(c, mixingTip(rec.percents), w).slice(0, 2).forEach((l) => { c.fillText(l, x, y + 4); y += 27; });
    }
  }

  // ---------- overlay on the canvas ----------
  const scaleUp = Math.max(1, Math.min(2, 2048 / Math.max(r.w, r.h)));
  const overlayCanvas = document.createElement('canvas');
  overlayCanvas.width = Math.round(r.w * scaleUp);
  overlayCanvas.height = Math.round(r.h * scaleUp);
  const small = document.createElement('canvas');
  small.width = r.w; small.height = r.h;
  const overlayTexture = new THREE.CanvasTexture(overlayCanvas);
  overlayTexture.colorSpace = THREE.SRGBColorSpace;
  const overlay = new THREE.Mesh(
    new THREE.PlaneGeometry(1, 1),
    new THREE.MeshBasicMaterial({ map: overlayTexture, transparent: true, depthWrite: false, side: THREE.DoubleSide }),
  );
  overlay.visible = false;
  overlay.renderOrder = -1; // under the palette, panels and recipe card
  scene.add(overlay);

  function drawOverlay() {
    const c = overlayCanvas.getContext('2d');
    c.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height);
    const sel = state.selected;
    if (sel != null) {
      const sctx = small.getContext('2d');
      const img = sctx.createImageData(r.w, r.h);
      const [R, G, B] = r.palette[sel];
      for (let i = 0; i < r.labels.length; i++) {
        if (r.labels[i] === sel) { img.data[i * 4] = R; img.data[i * 4 + 1] = G; img.data[i * 4 + 2] = B; img.data[i * 4 + 3] = 150; }
        else if (state.dim) img.data[i * 4 + 3] = 140;
      }
      sctx.putImageData(img, 0, 0);
      c.imageSmoothingEnabled = false;
      c.drawImage(small, 0, 0, overlayCanvas.width, overlayCanvas.height);
      // A bright edge round the chosen areas, so they stand out even when the paint is
      // pale (white on a white canvas is otherwise nearly invisible).
      const s = scaleUp, w = r.w, h = r.h, L = r.labels;
      c.beginPath();
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const i = y * w + x, a = L[i] === sel;
          if (x + 1 < w && a !== (L[i + 1] === sel)) { c.moveTo((x + 1) * s, y * s); c.lineTo((x + 1) * s, (y + 1) * s); }
          if (y + 1 < h && a !== (L[i + w] === sel)) { c.moveTo(x * s, (y + 1) * s); c.lineTo((x + 1) * s, (y + 1) * s); }
          if (a && (x === 0 || x === w - 1 || y === 0 || y === h - 1)) c.rect(x * s, y * s, s, s);
        }
      }
      c.lineWidth = Math.max(6, s * 3.5); // about 2 mm on a 50 cm canvas
      c.strokeStyle = PINK;
      c.stroke();
    }
    if (state.outlines) {
      const s = scaleUp, e = r.edges;
      c.beginPath();
      for (let i = 0; i < e.length; i += 4) { c.moveTo(e[i] * s, e[i + 1] * s); c.lineTo(e[i + 2] * s, e[i + 3] * s); }
      c.lineWidth = Math.max(1.5, s * 0.8);
      c.strokeStyle = 'rgba(20,20,20,0.8)';
      c.stroke();
      c.strokeRect(0, 0, overlayCanvas.width, overlayCanvas.height);
      if (!opts.isKit) {
        c.fillStyle = 'rgba(20,20,20,0.9)';
        c.textAlign = 'center'; c.textBaseline = 'middle';
        for (const g of r.regions) {
          const size = Math.min(26 * s, Math.max(8, g.radius * s * 1.1));
          c.font = `${size}px system-ui, sans-serif`;
          c.fillText(String(state.order.indexOf(g.colour) + 1), g.x * s, g.y * s);
        }
      }
    }
    overlayTexture.needsUpdate = true;
  }

  const rectQuaternion = (rect) => new THREE.Quaternion().setFromRotationMatrix(
    new THREE.Matrix4().makeBasis(V(rect.xAxis), V(rect.yAxis), V(rect.normal)));

  function placeOnCanvas(obj, rect, offX, offY, lift = 0.003) {
    obj.quaternion.copy(rectQuaternion(rect));
    obj.position.copy(V(rect.center))
      .addScaledVector(V(rect.xAxis), offX)
      .addScaledVector(V(rect.yAxis), offY)
      .addScaledVector(V(rect.normal), lift);
  }

  // Put the picture on the canvas and the panels round it.
  function showCanvas(rect) {
    state.rect = rect;
    markers.visible = false;
    overlay.scale.set(rect.width, rect.height, 1);
    placeOnCanvas(overlay, rect, 0, 0);
    // numbers beside the canvas on the palette-hand side, info under it, fine-tune beside info
    const side = brushSide === 'right' ? -1 : 1;
    placeOnCanvas(numbers.mesh, rect, side * (rect.width / 2 + 0.03 + numbers.w / 2), rect.height / 2 - numbers.h / 2, 0.01);
    placeOnCanvas(info.mesh, rect, 0, -(rect.height / 2 + 0.03 + info.h / 2), 0.01);
    placeOnCanvas(adjust.mesh, rect, -side * (info.w / 2 + 0.02 + adjust.w / 2), -(rect.height / 2 + 0.03 + adjust.h / 2), 0.01);
    overlay.visible = true;
    drawOverlay();
  }

  // ---------- lining up ----------
  function startAlign(hint) {
    state.mode = 'align';
    state.corners = [];
    state.warning = '';
    state.hint = hint;
    state.adjusting = false;
    canvasAnchor = null;
    markers.clear();
    markers.visible = true;
    overlay.visible = false;
    adjust.mesh.visible = false;
    placedInfo = false;
    dwell.reset();
    refresh();
  }

  function addCorner(p) {
    if (state.corners.length >= 4) return;
    if (state.corners.some((q) => distance(q, p) < 0.05)) return; // the same corner twice
    const problem = cornerProblem(state.corners, p);
    if (problem) {
      // Not counted: say why, and wait for a better touch.
      state.hint = `${problem} Touch the ${CORNERS[state.corners.length]} corner again.`;
      dwell.reset();
      info.redraw();
      return;
    }
    state.hint = '';
    state.corners.push(p);
    opts.click?.();
    const m = new THREE.Mesh(new THREE.SphereGeometry(0.006), new THREE.MeshBasicMaterial({ color: 0xe0482c }));
    m.position.set(...p);
    markers.add(m);
    dwell.reset();
    if (state.corners.length === 1) moveInfoBeside(p);
    if (state.corners.length === 4) finishAlign(false);
    info.redraw();
  }

  // After the first (top-left) corner, bring the line-up panel beside the canvas: just
  // left of that corner and a little toward the painter, so it is in view while touching
  // the others but never over the canvas.
  function moveInfoBeside(corner) {
    const head = headPos();
    const c = V(corner);
    const toHead = head.clone().sub(c); toHead.y = 0;
    if (toHead.lengthSq() < 1e-6) return;
    toHead.normalize();
    const left = new THREE.Vector3(-toHead.z, 0, toHead.x); // left as seen by the painter
    info.mesh.position.copy(c).addScaledVector(left, 0.08 + info.w / 2).addScaledVector(toHead, 0.12);
    info.mesh.position.y = c.y - info.h / 2;
    info.mesh.lookAt(head.x, info.mesh.position.y, head.z);
  }

  function undoCorner() {
    state.corners.pop();
    markers.remove(markers.children.at(-1));
    state.warning = '';
    state.hint = '';
    dwell.reset();
    info.redraw();
  }

  function finishAlign(force) {
    const rect = rectFromCorners(...state.corners);
    if (!force && rect.error > 0.03) {
      state.warning = `Those corners are ${Math.round(rect.error * 100)} cm off a rectangle. Undo the last corner and touch it again, or use them anyway.`;
      info.redraw();
      return;
    }
    state.warning = '';
    showCanvas(rect);
    rememberCanvas();
    afterCanvas();
  }

  // Keep the line-up: an anchor on this headset, and its id with the picture.
  let canvasAnchor = null, canvasAnchorId = opts.alignment?.anchor || null, rememberTimer = null;
  async function rememberCanvas() {
    const rect = state.rect;
    const made = await makeAnchor(V(rect.center), rectQuaternion(rect), [canvasAnchorId, pal.anchorId]);
    if (state.rect !== rect) return; // moved again meanwhile; a later call saves that
    if (made) {
      if (canvasAnchorId && canvasAnchorId !== made.id) forgetAnchor(canvasAnchorId);
      canvasAnchor = made.anchor;
      canvasAnchorId = made.id;
    }
    opts.onAligned?.({
      v: 2, width: rect.width, height: rect.height, anchor: made ? made.id : null,
      corners: state.corners.length === 4 ? state.corners : undefined, savedAt: Date.now(),
    });
  }

  // Back from last time: find the anchor, then ask for a quick check.
  async function restoreCanvas() {
    const a = opts.alignment;
    if (!a?.anchor || !a.width || !canAnchor) return;
    state.mode = 'restoring';
    refresh();
    const anchor = await restoreAnchor(a.anchor);
    if (state.mode !== 'restoring') return;
    if (!anchor) { startAlign('This headset could not find last time\'s line-up, so touch the corners again.'); return; }
    canvasAnchor = anchor;
    setTimeout(() => { if (state.mode === 'restoring') startAlign('Could not find last time\'s line-up, so touch the corners again.'); }, 6000);
  }
  function rectFromAnchor(pose) {
    const a = opts.alignment;
    const ax = (x, y, z) => new THREE.Vector3(x, y, z).applyQuaternion(pose.q).toArray();
    return {
      center: pose.p.toArray(), xAxis: ax(1, 0, 0), yAxis: ax(0, 1, 0), normal: ax(0, 0, 1),
      width: state.rect?.width ?? a.width, height: state.rect?.height ?? a.height, error: 0,
    };
  }

  // The canvas is set: on to the palette (first time), or straight to painting.
  function afterCanvas() {
    state.adjusting = false;
    if (!pal.fit && !pal.skipped) startPalette();
    else startPaint();
  }

  // ---------- the palette ring ----------
  const saved = readJSON(PALETTE_KEY, null);
  const pal = {
    fit: false, skipped: false, touches: [], radius: 0.12, pinned: false, anchorId: null,
    local: null, // { center, normal } in the palette hand's wrist frame
    world: null, // { center, normal } when pinned
    turn: 0, // extra turn of the ring, from fine-tuning
    shown: false, center: new THREE.Vector3(), normal: new THREE.Vector3(0, 0, 1), top: new THREE.Vector3(0, 1, 0),
    spin: 0, selPos: Math.max(0, state.order.indexOf(state.selected)), flashAt: -1e9, pending: null,
  };
  if (saved?.radius && saved.radius <= 0.25) { // larger fits came from stray touches
    pal.radius = saved.radius;
    pal.turn = saved.turn || 0;
    if (saved.pinned) {
      pal.anchorId = saved.pinned;
      restoreAnchor(saved.pinned).then((a) => {
        if (!a || pal.fit) return;
        pal.restored = a; pal.fit = true; pal.pinned = true;
        buildRing();
        if (state.mode === 'palette' && !pal.touches.length) startPaint(); else refresh();
      });
    } else if (saved.side === paletteSide() && saved.local) {
      pal.local = { center: V(saved.local.center), normal: V(saved.local.normal) };
      pal.fit = true;
    }
  }
  function savePalette() {
    localStorage.setItem(PALETTE_KEY, JSON.stringify({
      side: paletteSide(), radius: pal.radius, turn: pal.turn,
      pinned: pal.pinned ? pal.anchorId : null,
      local: pal.local ? { center: pal.local.center.toArray(), normal: pal.local.normal.toArray() } : null,
    }));
  }

  const palette = new THREE.Group(); // origin at the palette's centre, z toward the painter, y to the top
  palette.visible = false;
  scene.add(palette);
  const chipGroup = new THREE.Group();
  palette.add(chipGroup);
  let plate = null, chips = [];
  const plateCanvas = document.createElement('canvas');
  plateCanvas.width = plateCanvas.height = 1024;
  const plateTexture = new THREE.CanvasTexture(plateCanvas);
  plateTexture.colorSpace = THREE.SRGBColorSpace;
  const selRing = new THREE.Mesh(new THREE.RingGeometry(1.06, 1.38, 40), new THREE.MeshBasicMaterial({ color: PINK, side: THREE.DoubleSide }));
  const fromRing = new THREE.Mesh(new THREE.RingGeometry(1.06, 1.38, 40), new THREE.MeshBasicMaterial({ color: 0x1a56b0, side: THREE.DoubleSide }));
  const flash = new THREE.Mesh(new THREE.CircleGeometry(1, 40), new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0, depthWrite: false, side: THREE.DoubleSide }));
  chipGroup.add(selRing, fromRing, flash);

  const ringR = () => pal.radius + chipR() + 0.008; // the numbers sit just outside the rim
  const chipR = () => chipRadius(state.order.length, pal.radius + 0.02);

  function chipTexture(pos) {
    const cv = document.createElement('canvas');
    cv.width = cv.height = 128;
    const c = cv.getContext('2d');
    const rgb = r.palette[state.order[pos]];
    c.fillStyle = hex(rgb);
    c.beginPath(); c.arc(64, 64, 60, 0, Math.PI * 2); c.fill();
    c.strokeStyle = 'rgba(0,0,0,0.45)'; c.lineWidth = 6; c.stroke();
    c.fillStyle = lightness(rgb) > 0.6 ? '#1f1d1a' : '#fff';
    c.font = '700 64px system-ui, sans-serif';
    c.textAlign = 'center'; c.textBaseline = 'middle';
    c.fillText(String(pos + 1), 64, 68);
    const t = new THREE.CanvasTexture(cv);
    t.colorSpace = THREE.SRGBColorSpace;
    return t;
  }

  function buildRing() {
    for (const ch of chips) { ch.material.map.dispose(); ch.material.dispose(); ch.geometry.dispose(); chipGroup.remove(ch); }
    const cr = chipR();
    chips = state.order.map((_, pos) => {
      const m = new THREE.Mesh(new THREE.CircleGeometry(cr, 32), new THREE.MeshBasicMaterial({ map: chipTexture(pos), transparent: true, side: THREE.DoubleSide }));
      m.position.z = 0.004;
      chipGroup.add(m);
      return m;
    });
    for (const m of [selRing, fromRing]) { m.scale.setScalar(cr); m.position.z = 0.003; }
    flash.scale.setScalar(cr);
    flash.position.z = 0.006;
    if (plate) { palette.remove(plate); plate.geometry.dispose(); }
    plate = new THREE.Mesh(new THREE.PlaneGeometry(pal.radius * 2, pal.radius * 2),
      new THREE.MeshBasicMaterial({ map: plateTexture, transparent: true, depthWrite: false, side: THREE.DoubleSide }));
    plate.position.z = 0.003;
    palette.add(plate);
    drawPlate();
  }

  // Inside the ring: the five paints (on the side away from the brush hand) with how much
  // of each the chosen colour needs, the target colour, and a space for mixing.
  function drawPlate() {
    const c = plateCanvas.getContext('2d'), S = plateCanvas.width, C = S / 2, R = S / 2;
    c.clearRect(0, 0, S, S);
    c.strokeStyle = 'rgba(255,255,255,0.85)';
    c.lineWidth = 6;
    c.beginPath(); c.arc(C, C, R - 4, 0, Math.PI * 2); c.stroke();
    const flip = brushSide === 'left' ? -1 : 1; // paints on the left for right-handed painters
    const sel = state.selected, rec = sel != null ? opts.recipes?.[sel] : null;
    if (!opts.isKit) {
      PAINTS.forEach((p, i) => {
        const a = (Math.PI / 180) * (130 + i * 25);
        const x = C + flip * Math.cos(a) * R * 0.76, y = C - Math.sin(a) * R * 0.76;
        const pct = rec?.percents[p.id] || 0;
        c.globalAlpha = rec && !pct ? 0.3 : 1;
        c.fillStyle = hex(PAINT_RGB[p.id]);
        c.beginPath(); c.arc(x, y, R * 0.1, 0, Math.PI * 2); c.fill();
        c.strokeStyle = 'rgba(0,0,0,0.5)'; c.lineWidth = 4; c.stroke();
        if (pct) {
          const tx = C + flip * Math.cos(a) * R * 0.52, ty = C - Math.sin(a) * R * 0.52;
          c.font = `700 ${Math.round(R * 0.11)}px system-ui, sans-serif`;
          c.textAlign = 'center'; c.textBaseline = 'middle';
          c.lineWidth = 8; c.strokeStyle = 'rgba(255,255,255,0.9)';
          c.strokeText(`${pct}%`, tx, ty);
          c.fillStyle = '#1f1d1a';
          c.fillText(`${pct}%`, tx, ty);
        }
      });
      c.globalAlpha = 1;
    }
    // mixing space in the middle, the target beside it on the brush side
    c.setLineDash([18, 14]);
    c.strokeStyle = 'rgba(255,255,255,0.8)';
    c.lineWidth = 5;
    c.beginPath(); c.arc(C, C + R * 0.05, R * 0.3, 0, Math.PI * 2); c.stroke();
    c.setLineDash([]);
    if (sel != null) {
      const rgb = r.palette[sel];
      const x = C + flip * R * 0.55, y = C - R * 0.42;
      c.fillStyle = hex(rgb);
      c.beginPath(); c.arc(x, y, R * 0.2, 0, Math.PI * 2); c.fill();
      c.strokeStyle = PINK; c.lineWidth = 8; c.stroke();
      c.fillStyle = lightness(rgb) > 0.6 ? '#1f1d1a' : '#fff';
      c.font = `700 ${Math.round(R * 0.16)}px system-ui, sans-serif`;
      c.textAlign = 'center'; c.textBaseline = 'middle';
      c.fillText(String(numberOf(sel)), x, y + 4);
    }
    plateTexture.needsUpdate = true;
  }

  // Where the info panel goes: under the canvas, or (while fitting the palette, which is
  // held low in front) beside the canvas on the brush-hand side, out of the palette's way.
  function placeInfo() {
    const rect = state.rect;
    if (!rect) return;
    if (state.mode === 'palette') {
      const side = brushSide === 'right' ? 1 : -1;
      placeOnCanvas(info.mesh, rect, side * (rect.width / 2 + 0.04 + info.w / 2), rect.height / 2 - info.h / 2, 0.01);
    } else placeOnCanvas(info.mesh, rect, 0, -(rect.height / 2 + 0.03 + info.h / 2), 0.01);
  }

  function startPalette() {
    state.mode = 'palette';
    placeInfo();
    state.hint = '';
    state.editOrder = false;
    pal.touches = [];
    pal.pending = null;
    rimMarkers.clear();
    dwell.reset();
    refresh();
  }

  function skipPalette() {
    pal.skipped = true;
    rimMarkers.clear();
    startPaint();
  }

  // A touch on the palette's edge. It is kept in the palette hand's frame when that hand
  // is tracked, so the palette may move between touches.
  function addRim(p) {
    const w = wristPose(paletteSide());
    const world = V(p);
    const problem = rimProblem(pal.touches.map((t) => t.world), p);
    if (problem) { state.hint = problem; dwell.reset(); info.redraw(); return; }
    state.hint = '';
    const local = w ? world.clone().sub(w.p).applyQuaternion(w.q.clone().invert()) : null;
    pal.touches.push({ world: p, local });
    opts.click?.();
    const m = new THREE.Mesh(new THREE.SphereGeometry(0.005), new THREE.MeshBasicMaterial({ color: 0xe0482c }));
    m.position.copy(world);
    rimMarkers.add(m);
    dwell.reset();
    if (pal.touches.length === 3) finishPalette();
    info.redraw();
  }

  function undoRim() {
    pal.touches.pop();
    rimMarkers.remove(rimMarkers.children.at(-1));
    state.hint = '';
    dwell.reset();
    info.redraw();
  }

  function finishPalette() {
    const head = headPos();
    const held = pal.touches.every((t) => t.local);
    const pts = pal.touches.map((t) => (held ? t.local.toArray() : t.world));
    const fit = circleFrom3(...pts);
    if (!fit) { state.hint = 'Those points did not make a circle. Try again, spread round the edge.'; pal.touches = []; rimMarkers.clear(); return; }
    // the normal faces the painter
    const worldFit = circleFrom3(...pal.touches.map((t) => t.world));
    const facing = worldFit && V(worldFit.normal).dot(head.clone().sub(V(worldFit.center))) < 0 ? -1 : 1;
    pal.radius = fit.radius;
    if (held) {
      pal.local = { center: V(fit.center), normal: V(fit.normal).multiplyScalar(facing) };
      pal.pinned = false;
      if (pal.anchorId) { forgetAnchor(pal.anchorId); pal.anchorId = null; }
      state.hint = '';
    } else {
      // The palette hand was not tracked (a plate can hide it): keep the ring where it is.
      pal.world = { center: V(worldFit.center), normal: V(worldFit.normal).multiplyScalar(facing) };
      pal.pinned = true;
      pinPaletteAnchor();
    }
    pal.fit = true;
    pal.shown = false;
    rimMarkers.clear();
    buildRing();
    savePalette();
    startPaint();
    if (!held) { state.hint = 'Your palette hand was out of sight, so the ring is pinned where the palette is now.'; }
  }

  async function pinPaletteAnchor() {
    const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, 1), pal.world.normal);
    const made = await makeAnchor(pal.world.center, q, [canvasAnchorId, pal.anchorId]);
    if (made) {
      if (pal.anchorId) forgetAnchor(pal.anchorId);
      pal.anchorId = made.id;
      pal.restored = made.anchor;
    }
    savePalette();
  }

  // Pin the ring where it is (palette on the table), or hold it again (in the hand).
  function togglePin() {
    if (!pal.pinned) {
      pal.world = { center: pal.center.clone(), normal: pal.normal.clone() };
      pal.pinned = true;
      pinPaletteAnchor();
    } else {
      const w = wristPose(paletteSide());
      if (!w) { state.hint = `Show me your ${sideName(paletteSide())} hand holding the palette, then tap Hold palette again.`; info.redraw(); return; }
      const inv = w.q.clone().invert();
      pal.local = { center: pal.center.clone().sub(w.p).applyQuaternion(inv), normal: pal.normal.clone().applyQuaternion(inv) };
      pal.pinned = false;
      pal.restored = null;
      if (pal.anchorId) { forgetAnchor(pal.anchorId); pal.anchorId = null; }
      savePalette();
    }
    opts.click?.();
    refresh();
  }

  // Where the ring should be now. Follows the hand smoothly; stays put while the hand
  // is out of sight (tracking drops out behind a palette).
  let lastFrameTime = 0;
  function updatePalette(time, frame) {
    const dt = lastFrameTime ? time - lastFrameTime : 16;
    if (!pal.fit || state.mode !== 'paint' || !state.rect) { palette.visible = false; card.mesh.visible = false; return; }
    let target = null;
    if (pal.pinned) {
      if (pal.restored) {
        const pose = anchorPose(pal.restored, frame);
        if (pose) {
          pal.world = { center: pose.p, normal: new THREE.Vector3(0, 0, 1).applyQuaternion(pose.q) };
        }
      }
      if (pal.world) target = pal.world;
    } else {
      const w = wristPose(paletteSide());
      if (w && pal.local) target = { center: pal.local.center.clone().applyQuaternion(w.q).add(w.p), normal: pal.local.normal.clone().applyQuaternion(w.q) };
    }
    const head = headPos();
    if (target) {
      const n = target.normal.clone();
      if (n.dot(head.clone().sub(target.center)) < 0) n.negate(); // show the side facing the painter
      if (!pal.shown || pal.center.distanceTo(target.center) > 0.3) {
        pal.center.copy(target.center); pal.normal.copy(n); pal.shown = true;
      } else {
        const k = follow(dt, 60);
        pal.center.lerp(target.center, k);
        pal.normal.lerp(n, k).normalize();
      }
    }
    palette.visible = pal.shown;
    if (!pal.shown) return;
    // the top of the ring: up, and away from the painter for a palette held flat
    const away = pal.center.clone().sub(head); away.y = 0;
    if (away.lengthSq() > 1e-6) away.normalize();
    const hint = new THREE.Vector3(0, 1, 0).add(away);
    const b = planeBasis(pal.normal.toArray(), hint.toArray());
    if (b) {
      pal.top.lerp(V(b.y), follow(dt, 120));
      pal.top.addScaledVector(pal.normal, -pal.top.dot(pal.normal)).normalize();
    }
    const top = pal.top.clone().applyAxisAngle(pal.normal, pal.turn);
    const x = top.clone().cross(pal.normal);
    palette.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(x, top, pal.normal));
    palette.position.copy(pal.center);

    // chips: the chosen one at the top, the ring easing round to it
    pal.spin *= 1 - follow(dt, 110);
    const angles = chipAngles(chips.length, pal.selPos, pal.spin);
    const R = ringR();
    chips.forEach((m, i) => {
      m.position.set(Math.cos(angles[i]) * R, Math.sin(angles[i]) * R, 0.004);
      const big = i === pal.selPos && state.selected != null && !state.editOrder ? 1.25 : 1;
      m.scale.setScalar(big);
    });
    const selIdx = state.selected == null ? -1 : state.order.indexOf(state.selected);
    selRing.visible = selIdx >= 0 && !state.editOrder;
    if (selRing.visible) { selRing.position.x = chips[selIdx].position.x; selRing.position.y = chips[selIdx].position.y; selRing.scale.setScalar(chipR() * 1.25); }
    const fromIdx = state.editFrom == null ? -1 : state.order.indexOf(state.editFrom);
    fromRing.visible = fromIdx >= 0;
    if (fromRing.visible) { fromRing.position.x = chips[fromIdx].position.x; fromRing.position.y = chips[fromIdx].position.y; }
    // a flash at the top when a number is chosen
    const f = (time - pal.flashAt) / 350;
    flash.visible = f >= 0 && f < 1;
    if (flash.visible) {
      flash.material.opacity = 0.85 * (1 - f);
      flash.scale.setScalar(chipR() * (1.2 + f * 1.3));
      flash.position.set(0, R, 0.006);
    }
    // the recipe card above the ring, turned to the painter
    card.mesh.visible = state.selected != null && !state.editOrder;
    if (card.mesh.visible) {
      card.mesh.position.copy(pal.center).addScaledVector(top, R + chipR() * 1.4 + card.h / 2 + 0.01);
      card.mesh.lookAt(head);
    }
  }

  // A tap on the ring by the brush fingertip: near the ring's plane, on a chip.
  const ringTap = { armed: true };
  function tapRing(tip) {
    if (!palette.visible) return false;
    const p = palette.worldToLocal(tip.clone());
    const R = ringR(), cr = chipR();
    const inBand = Math.abs(Math.hypot(p.x, p.y) - R) < cr * 1.6;
    if (!inBand || p.z > 0.03 || p.z < -0.04) { ringTap.armed = true; return false; }
    if (!ringTap.armed || p.z > 0.012) return false;
    const i = chipAt(p.x, p.y, chipAngles(chips.length, pal.selPos, pal.spin), R, cr * 1.2);
    if (i < 0) return false;
    ringTap.armed = false;
    tapChip(i);
    return true;
  }

  function tapChip(pos) {
    const colour = state.order[pos];
    if (state.editOrder) {
      if (state.editFrom == null) { state.editFrom = colour; opts.click?.(); info.redraw(); return; }
      const from = state.order.indexOf(state.editFrom);
      if (from !== pos) {
        const order = state.order.slice();
        order.splice(from, 1);
        order.splice(pos, 0, state.editFrom);
        setOrder(order);
        opts.onOrder?.(order);
      }
      state.editFrom = null;
      opts.click?.();
      refresh();
      return;
    }
    select(colour);
  }

  function setOrder(order) {
    state.order = order.slice();
    pal.selPos = Math.max(0, state.order.indexOf(state.selected));
    pal.spin = 0;
    if (pal.fit) buildRing();
    if (state.rect) drawOverlay();
  }

  function toggleEditOrder() {
    state.editOrder = !state.editOrder;
    state.editFrom = null;
    if (state.editOrder && !pal.fit) state.hint = '';
    refresh();
  }

  // ---------- fine-tuning ----------
  function toggleAdjust(target) {
    state.adjusting = !state.adjusting;
    state.adjustTarget = target === 'palette' && pal.fit ? 'palette' : 'picture';
    refresh();
  }

  // dx, dy in metres; turn: ±1 step; size: ±1 step
  function nudge(dx, dy, turn, size) {
    opts.click?.();
    if (state.adjustTarget === 'palette' && pal.fit) {
      if (turn) pal.turn = wrapAngle(pal.turn + turn * (Math.PI / 36)); // 5°
      if (size) { pal.radius = Math.max(0.05, pal.radius + size * 0.002); buildRing(); }
      if (dx || dy) {
        const q = palette.quaternion;
        const move = new THREE.Vector3(dx, dy, 0).applyQuaternion(q);
        if (pal.pinned) { pal.world.center.add(move); pal.center.add(move); }
        else {
          const w = wristPose(paletteSide());
          if (w) pal.local.center.add(move.applyQuaternion(w.q.clone().invert()));
        }
      }
      clearTimeout(rememberTimer);
      rememberTimer = setTimeout(() => { if (pal.pinned) pinPaletteAnchor(); else savePalette(); }, 1500);
      return;
    }
    const rect = state.rect;
    if (!rect) return;
    const x = V(rect.xAxis), y = V(rect.yAxis);
    const center = V(rect.center).addScaledVector(x, dx).addScaledVector(y, dy);
    const a = turn * (Math.PI / 720); // 0.25°
    const x2 = x.clone().multiplyScalar(Math.cos(a)).addScaledVector(y, Math.sin(a));
    const y2 = y.clone().multiplyScalar(Math.cos(a)).addScaledVector(x, -Math.sin(a));
    const k = 1 + size * 0.0025;
    canvasAnchor = null; // the old anchor no longer says where the canvas is
    showCanvas({ ...rect, center: center.toArray(), xAxis: x2.toArray(), yAxis: y2.toArray(), width: rect.width * k, height: rect.height * k });
    clearTimeout(rememberTimer);
    rememberTimer = setTimeout(rememberCanvas, 1500);
  }

  // ---------- painting ----------
  function startPaint() {
    state.mode = 'paint';
    placeInfo();
    rimMarkers.clear();
    refresh();
  }

  function select(colour) {
    state.hint = '';
    const before = pal.selPos;
    state.selected = state.selected === colour ? null : colour;
    if (state.selected != null) {
      pal.selPos = state.order.indexOf(state.selected);
      pal.spin = wrapAngle(pal.spin + (pal.selPos - before) * ((Math.PI * 2) / state.order.length));
      pal.flashAt = performance.now();
    }
    opts.click?.();
    drawOverlay();
    refresh();
    opts.onSelect?.(state.selected);
  }

  function swapHands() {
    brushSide = brushSide === 'right' ? 'left' : 'right';
    opts.onHand?.(brushSide);
    if (!pal.pinned && pal.fit) {
      // the palette changes hands: fit it again
      pal.fit = false;
      pal.local = null;
      if (state.rect) startPalette();
    }
    if (state.rect) showCanvas(state.rect);
    if (pal.fit) drawPlate();
    refresh();
  }

  // Redraw the panels and show the ones this step needs.
  function refresh() {
    const painting = state.mode === 'paint';
    numbers.mesh.visible = painting && (!pal.fit || !palette.visible);
    adjust.mesh.visible = !!state.rect && state.adjusting && (painting || state.mode === 'check');
    if (state.mode !== 'paint') card.mesh.visible = false;
    info.redraw();
    if (numbers.mesh.visible) numbers.redraw();
    if (adjust.mesh.visible) adjust.redraw();
    if (state.selected != null) card.redraw();
    if (pal.fit && plate) drawPlate();
  }

  const raycaster = new THREE.Raycaster();
  function onControllerSelect(c) {
    if (hitPanel(c)) return;
    if (state.mode === 'align' || state.mode === 'palette') {
      const p = new THREE.Vector3();
      c.getWorldPosition(p);
      if (state.mode === 'align') addCorner([p.x, p.y, p.z]); else addRim([p.x, p.y, p.z]);
      return;
    }
    if (palette.visible) {
      raycaster.setFromXRController(c);
      const hit = raycaster.intersectObjects(chips, false)[0];
      if (hit) tapChip(chips.indexOf(hit.object));
    }
  }
  function hitPanel(c) {
    raycaster.setFromXRController(c);
    const targets = panels.map((p) => p.mesh).filter((m) => m.visible);
    const hit = raycaster.intersectObjects(targets, false)[0];
    if (!hit?.uv) return false;
    return hit.object.userData.panel.press(hit.uv.x, 1 - hit.uv.y);
  }

  // A fingertip reaching for a panel button must not tap a number on the ring on its way.
  function nearAnyPanel(p) {
    return panels.some((panel) => {
      if (!panel.mesh.visible || panel === card) return false;
      local.copy(p);
      panel.mesh.worldToLocal(local);
      return Math.abs(local.z) < 0.1 && Math.abs(local.x) < panel.w / 2 + 0.04 && Math.abs(local.y) < panel.h / 2 + 0.04;
    });
  }

  // ---------- frame loop ----------
  const local = new THREE.Vector3();
  function frame(time, xrFrame) {
    while (frameJobs.length && xrFrame) frameJobs.shift()(xrFrame);
    const cam = xrCamera();
    if (!placedInfo && (state.mode === 'align' || state.mode === 'restoring')) {
      const head = new THREE.Vector3(), dir = new THREE.Vector3();
      cam.getWorldPosition(head);
      cam.getWorldDirection(dir);
      dir.y = 0;
      if (dir.lengthSq() > 1e-6 && head.y > 0.3) {
        dir.normalize();
        info.mesh.position.copy(head).addScaledVector(dir, 0.55).add(new THREE.Vector3(0, -0.25, 0));
        info.mesh.lookAt(head.x, info.mesh.position.y, head.z);
        info.mesh.rotateX(-0.25); // tilt toward the eyes a little
        placedInfo = true;
      }
    }

    // the remembered canvas: follow its anchor (the headset refines it over time)
    if (canvasAnchor && xrFrame) {
      const pose = anchorPose(canvasAnchor, xrFrame);
      if (pose) {
        const moved = !state.rect || V(state.rect.center).distanceTo(pose.p) > 0.001;
        if (state.mode === 'restoring') {
          showCanvas(rectFromAnchor(pose));
          state.mode = 'check';
          refresh();
        } else if (moved && state.mode !== 'align') {
          showCanvas(rectFromAnchor(pose));
        }
      }
    }

    updatePalette(time, xrFrame);
    lastFrameTime = time;
    if (state.mode === 'paint' && numbers.mesh.visible === (pal.fit && palette.visible)) refresh();

    const ts = tips();
    let pressed = false;
    for (const t of ts) {
      for (const panel of panels) {
        if (!panel.mesh.visible) continue;
        local.copy(t.p);
        panel.mesh.worldToLocal(local);
        const key = t.side;
        panel.pokeState[key] ??= {};
        const uv = poke(panel.pokeState[key], [local.x, local.y, local.z], panel.w, panel.h);
        if (uv) pressed = panel.press(uv.x, uv.y) || pressed;
      }
    }

    // the ring: only the brush hand taps it (the other hand is holding the palette)
    if (state.mode === 'paint' && !pressed) {
      const t = ts.find((x) => x.side === brushSide);
      if (t && !nearAnyPanel(t.p)) tapRing(t.p);
    }

    // corners and palette edge: hold the brush-hand fingertip still (or the other hand's,
    // if that is the only one, for corners)
    cursor.visible = false;
    const touching = (state.mode === 'align' && state.corners.length < 4) || (state.mode === 'palette' && pal.touches.length < 3);
    if (touching) {
      const t = ts.find((x) => x.side === brushSide) || (state.mode === 'align' ? ts[0] : null);
      if (t) {
        const nearPanel = (() => { local.copy(t.p); info.mesh.worldToLocal(local); return Math.abs(local.z) < 0.08 && Math.abs(local.x) < info.w / 2 + 0.05 && Math.abs(local.y) < info.h / 2 + 0.05; })();
        const p = [t.p.x, t.p.y, t.p.z];
        cursor.visible = true;
        cursor.position.copy(t.p);
        cursor.lookAt(cam.getWorldPosition(new THREE.Vector3()));
        if (!nearPanel && !pressed) {
          const d = dwell.update(p, time);
          ring.geometry.dispose();
          ring.geometry = new THREE.RingGeometry(0.009, 0.012, 32, 1, Math.PI / 2, Math.max(0.001, d.progress * Math.PI * 2));
          if (d.held) {
            if (state.mode === 'align') addCorner(d.point); else addRim(d.point);
          }
        } else dwell.reset();
      }
    }

    if (overlay.visible && state.selected != null) {
      overlay.material.opacity = 0.8 + 0.2 * Math.sin(time / 350); // a slow glow
    } else overlay.material.opacity = 1;

    renderer.render(scene, camera);
    debug.tips = ts.map((t) => ({ side: t.side, p: [t.p.x, t.p.y, t.p.z] }));
  }

  // test hook: lets an emulated session read what the app sees
  const debug = { renderer, state, pal, palette, chips: () => chips, ringR, chipR, tips: [], info, numbers, adjust, card, plateCanvas, overlayCanvas, THREE };
  window.__paintVR = debug;

  function exit() {
    session.end().catch(() => {});
  }
  session.addEventListener('end', () => {
    renderer.setAnimationLoop(null);
    renderer.dispose();
    renderer.domElement.remove();
    window.__paintVR = null;
    opts.onExit?.();
  });

  if (pal.fit) buildRing();
  info.redraw();
  renderer.setAnimationLoop(frame);
  restoreCanvas();
  return {
    setSelected(colour) {
      state.selected = colour;
      if (colour != null) pal.selPos = state.order.indexOf(colour);
      if (state.rect) drawOverlay();
      if (state.mode === 'paint') refresh();
    },
    exit,
  };
}
