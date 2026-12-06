// Paint in the Quest: passthrough AR with hand tracking (or controllers).
//
// 1. Line up: touch the canvas's four corners (top-left, top-right, bottom-right,
//    bottom-left) with a fingertip and hold still, or press the trigger with a controller.
// 2. Paint: tap a number on the panel beside the canvas; its areas light up on the
//    real canvas and the rest dims. The recipe shows under the canvas.
import { rectFromCorners, poke, makeDwell, distance, cornerProblem } from './lib/xrmath.js';

let THREE = null;
const CORNERS = ['top-left', 'top-right', 'bottom-right', 'bottom-left'];
const PPM = 2400; // panel texture pixels per metre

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
    c.font = `600 ${Math.round(h * 0.42)}px system-ui, sans-serif`;
    c.textAlign = 'center'; c.textBaseline = 'middle';
    c.fillText(label, x + w / 2, y + h / 2);
    this.buttons.push({ x, y, w, h, onPress });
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
 *         onSelect(colour), onExit(), click() }
 */
export async function startVR(opts) {
  // Ask for the session first, while the tap that started this still counts.
  const session = await navigator.xr.requestSession('immersive-ar', {
    requiredFeatures: ['local-floor'],
    optionalFeatures: ['hand-tracking'],
  });
  if (!THREE) THREE = await import('../vendor/three/three.module.js');
  const r = opts.result;
  const state = {
    mode: 'align', corners: [], rect: null, selected: opts.selected ?? null,
    outlines: !opts.isKit, dim: true, warning: '', order: opts.order,
  };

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
  const brushSide = opts.hand === 'left' ? 'left' : 'right';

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

  // fingertip cursor with a ring that fills while holding still
  const cursor = new THREE.Group();
  cursor.add(new THREE.Mesh(new THREE.SphereGeometry(0.004), new THREE.MeshBasicMaterial({ color: 0x1a56b0 })));
  const ring = new THREE.Mesh(new THREE.RingGeometry(0.009, 0.012, 32, 1, 0, 0.001), new THREE.MeshBasicMaterial({ color: 0x1a56b0, side: THREE.DoubleSide }));
  cursor.add(ring);
  cursor.visible = false;
  scene.add(cursor);

  const markers = new THREE.Group();
  scene.add(markers);
  const dwell = makeDwell();

  // ---------- panels ----------
  const info = new Panel(0.42, 0.16, drawInfo);
  const numbers = new Panel(0.2, 0.065 + Math.ceil(state.order.length / 3) * 0.06, drawNumbers);
  numbers.mesh.visible = false;
  scene.add(info.mesh, numbers.mesh);
  let placedInfo = false;

  function drawInfo(p) {
    const c = p.ctx, W = p.canvas.width, pad = 30;
    c.fillStyle = '#1f1d1a';
    c.textAlign = 'left'; c.textBaseline = 'top';
    if (state.mode === 'align') {
      const i = state.corners.length;
      c.font = '700 44px system-ui, sans-serif';
      c.fillText(i < 4 ? `Line up: corner ${i + 1} of 4` : 'Check the corners', pad, pad);
      c.font = '32px system-ui, sans-serif';
      const text = state.warning || state.hint || (i < 4
        ? `Touch the ${CORNERS[i].toUpperCase()} corner of the canvas with a fingertip and hold still, or point a controller there and pull the trigger.`
        : '');
      wrap(c, text, W - pad * 2).slice(0, 3).forEach((l, k) => c.fillText(l, pad, pad + 64 + k * 40));
      const by = p.canvas.height - 90;
      if (state.corners.length) p.button(pad, by, 260, 66, 'Undo corner', undoCorner);
      if (state.warning) p.button(pad + 280, by, 260, 66, 'Use anyway', () => finishAlign(true));
      p.button(W - pad - 160, by, 160, 66, 'Exit', exit);
    } else {
      const sel = state.selected;
      c.font = '700 44px system-ui, sans-serif';
      c.fillText(sel == null ? 'Tap a number' : `Working on ${state.order.indexOf(sel) + 1}`, pad, pad);
      if (sel != null) {
        c.fillStyle = hex(r.palette[sel]);
        c.fillRect(W - pad - 70, pad, 70, 70);
        c.fillStyle = '#1f1d1a';
        c.font = '30px system-ui, sans-serif';
        wrap(c, opts.describe(sel), W - pad * 3 - 70).slice(0, 2).forEach((l, k) => c.fillText(l, pad, pad + 60 + k * 36));
      }
      const by = p.canvas.height - 90, bw = 230;
      p.button(pad, by, bw, 66, 'Outlines', () => { state.outlines = !state.outlines; drawOverlay(); info.redraw(); }, { active: state.outlines });
      p.button(pad + bw + 16, by, bw, 66, 'Dim others', () => { state.dim = !state.dim; drawOverlay(); info.redraw(); }, { active: state.dim });
      p.button(pad + (bw + 16) * 2, by, bw, 66, 'Line up again', realign);
      p.button(W - pad - 150, by, 150, 66, 'Exit', exit);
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
      c.strokeStyle = '#ff2d95';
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

  function placeOnCanvas(obj, rect, offX, offY, lift = 0.003) {
    const m = new THREE.Matrix4().makeBasis(
      new THREE.Vector3(...rect.xAxis), new THREE.Vector3(...rect.yAxis), new THREE.Vector3(...rect.normal));
    obj.quaternion.setFromRotationMatrix(m);
    obj.position.set(...rect.center)
      .addScaledVector(new THREE.Vector3(...rect.xAxis), offX)
      .addScaledVector(new THREE.Vector3(...rect.yAxis), offY)
      .addScaledVector(new THREE.Vector3(...rect.normal), lift);
  }

  // ---------- lining up ----------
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
    const head = xrCamera().getWorldPosition(new THREE.Vector3());
    const c = new THREE.Vector3(...corner);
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
    state.rect = rect;
    state.mode = 'paint';
    markers.visible = false;
    overlay.scale.set(rect.width, rect.height, 1);
    placeOnCanvas(overlay, rect, 0, 0);
    // numbers beside the canvas on the palette-hand side, info under it
    const side = brushSide === 'right' ? -1 : 1;
    placeOnCanvas(numbers.mesh, rect, side * (rect.width / 2 + 0.03 + numbers.w / 2), rect.height / 2 - numbers.h / 2, 0.01);
    placeOnCanvas(info.mesh, rect, 0, -(rect.height / 2 + 0.03 + info.h / 2), 0.01);
    overlay.visible = true;
    numbers.mesh.visible = true;
    drawOverlay();
    numbers.redraw();
    info.redraw();
    opts.onAligned?.({ corners: state.corners, width: rect.width, height: rect.height });
  }

  function realign() {
    state.mode = 'align';
    state.corners = [];
    state.hint = '';
    markers.clear();
    markers.visible = true;
    overlay.visible = false;
    numbers.mesh.visible = false;
    placedInfo = false;
    info.redraw();
  }

  // ---------- painting ----------
  function select(colour) {
    state.selected = state.selected === colour ? null : colour;
    opts.click?.();
    drawOverlay();
    numbers.redraw();
    info.redraw();
    opts.onSelect?.(state.selected);
  }

  const raycaster = new THREE.Raycaster();
  function onControllerSelect(c) {
    if (state.mode === 'align') {
      const hit = hitPanel(c);
      if (hit) return;
      const p = new THREE.Vector3();
      c.getWorldPosition(p);
      addCorner([p.x, p.y, p.z]);
      return;
    }
    hitPanel(c);
  }
  function hitPanel(c) {
    raycaster.setFromXRController(c);
    const targets = [info.mesh, numbers.mesh].filter((m) => m.visible);
    const hit = raycaster.intersectObjects(targets, false)[0];
    if (!hit?.uv) return false;
    return hit.object.userData.panel.press(hit.uv.x, 1 - hit.uv.y);
  }

  // ---------- frame loop ----------
  const local = new THREE.Vector3();
  function frame(time) {
    const cam = xrCamera();
    if (!placedInfo && state.mode === 'align') {
      const head = new THREE.Vector3(), dir = new THREE.Vector3();
      cam.getWorldPosition(head);
      cam.getWorldDirection(dir);
      dir.y = 0;
      if (dir.lengthSq() > 1e-6 && head.y > 0.3) {
        dir.normalize();
        info.mesh.position.copy(head).addScaledVector(dir, 0.55).add(new THREE.Vector3(0, -0.2, 0));
        info.mesh.lookAt(head.x, info.mesh.position.y, head.z);
        info.mesh.rotateX(-0.25); // tilt toward the eyes a little
        placedInfo = true;
      }
    }

    const ts = tips();
    let pressed = false;
    for (const t of ts) {
      for (const panel of [info, numbers]) {
        if (!panel.mesh.visible) continue;
        local.copy(t.p);
        panel.mesh.worldToLocal(local);
        const key = t.side;
        panel.pokeState[key] ??= {};
        const uv = poke(panel.pokeState[key], [local.x, local.y, local.z], panel.w, panel.h);
        if (uv) pressed = panel.press(uv.x, uv.y) || pressed;
      }
    }

    // corners: hold the brush-hand fingertip still (or the other hand's, if that is the only one)
    cursor.visible = false;
    if (state.mode === 'align' && state.corners.length < 4) {
      const t = ts.find((x) => x.side === brushSide) || ts[0];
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
          if (d.held) addCorner(d.point);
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
  const debug = { state, tips: [], info, numbers, overlayCanvas, THREE };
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

  info.redraw();
  renderer.setAnimationLoop(frame);
  return {
    setSelected(colour) {
      state.selected = colour;
      if (state.mode === 'paint') { drawOverlay(); numbers.redraw(); info.redraw(); }
    },
    exit,
  };
}
