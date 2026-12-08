// 冬日小龙直播间 — AR Demo
// MediaPipe Face Landmarker（关键点 + blendshape）驱动 Canvas 2D 贴图与粒子物理。
// 所有视觉素材由 manifest.json 配置；缺图时自动画占位框，方便边设计边联调。

const MP_VERSION = "0.10.14";
const MP_URL = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MP_VERSION}/vision_bundle.mjs`;
const WASM_URL = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MP_VERSION}/wasm`;
const MODEL_URL = "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task";

const params = new URLSearchParams(location.search);
const MOCK = params.has("mock");
let DEBUG = params.has("debug");

// 旧浏览器（Safari < 16）没有 roundRect，退化为普通矩形
if (!CanvasRenderingContext2D.prototype.roundRect) CanvasRenderingContext2D.prototype.roundRect = function (x, y, w, h) { this.rect(x, y, w, h); };

// ---------------- 参数 ----------------
const CFG = {
  maxParticles: 900,    // 对象池上限（雪花 + 礼物 + 火花）
  maxDpr: 2,
  detectBudgetMs: 18,   // 推理慢于此 → 检测降到 15Hz
  calibFrames: 30,
  faceLostMs: 500,
  bins: 24,             // 每个积雪面的分段数
  pileMax: 0.10,        // 单段最大积雪厚度（占贴图高度的比例）
  slope: 0.02,          // 相邻段高度差超过此值就向两侧滑落（安息角）
};

// 表情：迟滞阈值 + 去抖 + 冷却。摇头单独用“方向反转计数”判断。
const GESTURES = {
  roar:  { on: 0.50, off: 0.30, hold: 2, cooldown: 1000, key: "o" },
  smile: { on: 0.50, off: 0.32, hold: 2, cooldown: 0,    key: "s" },
  blink: { on: 0.55, off: 0.35, hold: 1, cooldown: 0,    key: "b" },
};
for (const g of Object.values(GESTURES)) Object.assign(g, { active: false, streak: 0, last: -1e9, forced: false, value: 0 });
const SHAKE = { lastYaw: null, lastT: 0, lastSign: 0, reversals: [], last: -1e9, cooldown: 900, minSpeed: 0.6, forced: false };

// ---------------- DOM ----------------
const $ = (id) => document.getElementById(id);
const stage = $("stage"), video = $("video"), canvas = $("fx"), ctx = canvas.getContext("2d");
const hud = $("hud"), goBtn = $("go"), errBox = $("err");
const chips = Object.fromEntries([...document.querySelectorAll(".chip")].map((c) => [c.dataset.k, c]));

let W = 0, H = 0, DPR = 1;
function resize() {
  DPR = Math.min(window.devicePixelRatio || 1, CFG.maxDpr);
  W = innerWidth; H = innerHeight;
  canvas.width = Math.round(W * DPR); canvas.height = Math.round(H * DPR);
}
addEventListener("resize", resize); resize();

const rand = (a, b) => a + Math.random() * (b - a);
const pick = (a) => a[(Math.random() * a.length) | 0];
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

// ---------------- 素材 ----------------
let M = null;            // manifest
const IMG = {};          // 路径 → Image（加载失败为 null → 画占位）
const img = (src) => (src ? IMG[src] || null : null);
function loadImg(src) {
  return new Promise((res) => {
    if (!src || src in IMG) return res();
    const im = new Image();
    im.onload = () => { IMG[src] = im; res(); };
    im.onerror = () => { IMG[src] = null; res(); };
    im.src = src;
  });
}
async function loadAssets() {
  const r = await fetch("manifest.json", { cache: "no-cache" });
  M = await r.json();
  const paths = [];
  for (const o of M.outfits) for (const part of [o.hood, o.collar]) if (part) paths.push(part.src, part.roar, ...(part.layers || []).map((l) => l.src));
  paths.push(M.mascot.idle, M.mascot.blink, M.mascot.happy, M.mascot.roar, ...Object.values(M.gifts));
  await Promise.all(paths.map(loadImg));
}

function makeSprite(draw, size = 64) {
  const c = document.createElement("canvas"); c.width = c.height = size * 2;
  const g = c.getContext("2d"); g.scale(2, 2); draw(g, size); return c;
}
const emojiSprite = (e) => makeSprite((g, s) => { g.font = `${s * 0.8}px "Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji",sans-serif`; g.textAlign = "center"; g.textBaseline = "middle"; g.fillText(e, s / 2, s / 2 + s * 0.05); });
const SPR = {
  flake: makeSprite((g, s) => {
    const r = g.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s / 2);
    r.addColorStop(0, "rgba(255,255,255,1)"); r.addColorStop(0.45, "rgba(235,245,255,.85)"); r.addColorStop(1, "rgba(220,235,255,0)");
    g.fillStyle = r; g.fillRect(0, 0, s, s);
  }, 32),
  spark: makeSprite((g, s) => { const r = g.createRadialGradient(s/2, s/2, 0, s/2, s/2, s/2); r.addColorStop(0, "#fff"); r.addColorStop(0.3, "rgba(180,230,255,.9)"); r.addColorStop(1, "rgba(120,160,255,0)"); g.fillStyle = r; g.fillRect(0, 0, s, s); }),
  box: emojiSprite("🎁"), heart: emojiSprite("💙"), santa: emojiSprite("🛷"), deer: emojiSprite("🦌"),
};
const giftSprite = (k, fallback) => img(M?.gifts?.[k]) || fallback;

// ---------------- 粒子对象池 ----------------
const T_SNOW = 0, T_BOX = 1, T_SPARK = 2, T_HEART = 3;
const pool = Array.from({ length: CFG.maxParticles }, () => ({ alive: false }));
let aliveCount = 0;
function spawn(type, x, y, vx, vy, o = {}) {
  for (let i = 0; i < pool.length; i++) {
    const p = pool[i]; if (p.alive) continue;
    p.alive = true; p.type = type; p.x = x; p.y = y; p.vx = vx; p.vy = vy;
    p.rot = o.rot ?? 0; p.vr = o.vr ?? 0; p.size = o.size ?? 10; p.life = 0; p.maxLife = o.life ?? 10;
    p.g = o.g ?? 140; p.drag = o.drag ?? 1.0; p.noStick = o.noStick ?? 0; p.phase = Math.random() * 6.28;
    aliveCount++; return p;
  }
  return null;
}
const kill = (p) => { p.alive = false; aliveCount--; };

// ---------------- 人脸 ----------------
const face = {
  present: false, lastSeen: -1e9,
  target: { topX: 0, topY: 0, chinX: 0, chinY: 0, faceW: 160, roll: 0, mouthX: 0, mouthY: 0, cx: 0, cy: 0 },
  cur: null, yaw: 0,
  raw: { roar: 0, smile: 0, blink: 0 }, base: { roar: 0, smile: 0, blink: 0 }, calibN: 0,
};
function mapper() {
  const vw = video.videoWidth || 640, vh = video.videoHeight || 480;
  const s = Math.max(W / vw, H / vh), dw = vw * s, dh = vh * s, ox = (W - dw) / 2, oy = (H - dh) / 2;
  return (p) => [W - (ox + p.x * dw), oy + p.y * dh];
}
const LM = { top: 10, chin: 152, left: 234, right: 454, eyeA: 33, eyeB: 263, nose: 1, lipU: 13, lipD: 14 };

function ingestLandmarks(l, bs, now) {
  const m = mapper();
  const [tx, ty] = m(l[LM.top]), [cx, cy] = m(l[LM.chin]);
  const [ax, ay] = m(l[LM.left]), [bx, by] = m(l[LM.right]);
  let [e1x, e1y] = m(l[LM.eyeA]), [e2x, e2y] = m(l[LM.eyeB]);
  if (e1x > e2x) [e1x, e1y, e2x, e2y] = [e2x, e2y, e1x, e1y];
  const [ux, uy] = m(l[LM.lipU]), [dx, dy] = m(l[LM.lipD]);
  Object.assign(face.target, {
    topX: tx, topY: ty, chinX: cx, chinY: cy, faceW: Math.hypot(bx - ax, by - ay),
    roll: Math.atan2(e2y - e1y, e2x - e1x), mouthX: (ux + dx) / 2, mouthY: (uy + dy) / 2, cx: (tx + cx) / 2, cy: (ty + cy) / 2,
  });
  if (!face.cur) face.cur = { ...face.target };
  // 偏航（左右转头）代理值：鼻尖相对两颊中点的偏移，按脸宽归一化
  face.yaw = (l[LM.nose].x - (l[LM.left].x + l[LM.right].x) / 2) / Math.max(1e-3, Math.abs(l[LM.right].x - l[LM.left].x));
  const s = {}; for (const c of bs) s[c.categoryName] = c.score;
  face.raw.roar = s.jawOpen ?? 0;
  face.raw.smile = ((s.mouthSmileLeft ?? 0) + (s.mouthSmileRight ?? 0)) / 2;
  face.raw.blink = Math.min(s.eyeBlinkLeft ?? 0, s.eyeBlinkRight ?? 0); // 双眼同时闭才算，避免单眼抖动
  face.present = true; face.lastSeen = now;
}
function calibrate() {
  if (face.calibN >= CFG.calibFrames) return true;
  face.calibN++;
  for (const k in face.base) face.base[k] += (Math.min(face.raw[k], 0.3) - face.base[k]) / face.calibN;
  return false;
}
function updateGestures(now, calibrated) {
  for (const [k, g] of Object.entries(GESTURES)) {
    const b = face.base[k];
    g.value = face.present && calibrated ? Math.max(0, (face.raw[k] - b) / (1 - b)) : 0;
    const want = g.forced || (g.active ? g.value > g.off : g.value > g.on);
    g.streak = want ? g.streak + 1 : 0;
    const was = g.active;
    if (!g.active && (g.forced || g.streak >= g.hold) && now - g.last >= g.cooldown) { g.active = true; g.last = now; onGesture(k); }
    else if (g.active && !want) g.active = false;
    if (k !== "smile" && was !== g.active) chips[k]?.classList.toggle("on", g.active);
  }
  chips.blink?.classList.toggle("on", GESTURES.blink.active || GESTURES.smile.active);
  detectShake(now);
}
// 摇头：偏航速度超过阈值且 0.9s 内方向反转 ≥2 次。单次快速转头不会误触发。
function detectShake(now) {
  if (SHAKE.forced) { SHAKE.forced = false; return fireShake(now, pick([-1, 1])); }
  if (!face.present) { SHAKE.lastYaw = null; return; }
  if (SHAKE.lastYaw !== null) {
    const dt = Math.max(0.001, (now - SHAKE.lastT) / 1000), v = (face.yaw - SHAKE.lastYaw) / dt;
    if (Math.abs(v) > SHAKE.minSpeed) {
      const s = Math.sign(v);
      if (SHAKE.lastSign && s !== SHAKE.lastSign) SHAKE.reversals.push(now);
      SHAKE.lastSign = s;
    }
  }
  SHAKE.lastYaw = face.yaw; SHAKE.lastT = now;
  SHAKE.reversals = SHAKE.reversals.filter((t) => now - t < 900);
  if (SHAKE.reversals.length >= 2 && now - SHAKE.last > SHAKE.cooldown) fireShake(now, -SHAKE.lastSign);
}
function fireShake(now, dir) {
  SHAKE.last = now; SHAKE.reversals = [];
  chips.shake.classList.add("on"); setTimeout(() => chips.shake.classList.remove("on"), 500);
  if (parts.head) { fling(parts.head, dir); kickSwing(parts.head, dir * 5); }
  if (parts.collar) fling(parts.collar, dir);
  setTimeout(() => { mascot.shakeT = 0.7; }, 250);              // 挂件稍后模仿摇头
  setTimeout(() => fling(parts.mascot, -dir), 520);
}

// ---------------- 贴图部件 + 积雪面 ----------------
// 部件 = 一张贴在锚点上的图（可无图）+ 一条积雪曲线。坐标换算：图片比例坐标 (u,v) ↔ 屏幕坐标。
function makePart(spec) {
  const list = Array.isArray(spec.snow) ? spec.snow : spec.snow ? [spec.snow] : [];  // 一个部件可以有多条积雪线（如挂件的头顶 + 后背）
  return { spec, ax: 0, ay: 0, w: 1, h: 1, ang: 0, vx: 0, vy: 0, accX: 0, init: false,
    layers: (spec.layers || []).map((l) => ({ l, th: 0, om: 0 })),   // 分层素材 + 每层的摆动状态
    surfs: list.map((sn) => ({ sn, pile: new Float32Array(CFG.bins), spill: 0 })), visible: false };
}
const parts = { head: null, collar: null, mascot: null };
let outfit = null;

function partImage(part, roaring) {
  const s = part.spec; if (!s) return null;
  return (roaring && img(s.roar)) || img(s.src);
}
function aspect(part) { const im = partImage(part); return im ? im.height / im.width : (part.spec.aspect ?? 1); }
function toLocal(pt, x, y) {
  const dx = x - pt.ax, dy = y - pt.ay, c = Math.cos(-pt.ang), s = Math.sin(-pt.ang);
  return [(dx * c - dy * s) / pt.w + pt.spec.anchorX, (dx * s + dy * c) / pt.h + pt.spec.anchorY];
}
function toWorld(pt, u, v) {
  const lx = (u - pt.spec.anchorX) * pt.w, ly = (v - pt.spec.anchorY) * pt.h, c = Math.cos(pt.ang), s = Math.sin(pt.ang);
  return [pt.ax + lx * c - ly * s, pt.ay + lx * s + ly * c];
}
const surfV = (sn, u) => { const t = (2 * (u - sn.x0)) / (sn.x1 - sn.x0) - 1; return sn.y + sn.arc * t * t; };
const binU = (sn, i) => sn.x0 + ((i + 0.5) / CFG.bins) * (sn.x1 - sn.x0);

function layoutParts(dt) {
  const c = face.cur, ok = face.present && c;
  for (const [key, pt] of [["head", parts.head], ["collar", parts.collar]]) {
    if (!pt) continue;
    pt.visible = !!ok; if (!ok) continue;
    pt.w = c.faceW * pt.spec.width; pt.h = pt.w * aspect(pt);
    const px = pt.ax, py = pt.ay;
    if (key === "head") { pt.ax = c.topX; pt.ay = c.topY; pt.ang = c.roll; }
    else { pt.ax = c.chinX; pt.ay = c.chinY; pt.ang = c.roll * 0.4; }
    // 锚点加速度（世界坐标 → 部件局部 x），用来驱动耳片/胡须的惯性摆动
    if (pt.init && dt > 0) {
      const vx = (pt.ax - px) / dt, vy = (pt.ay - py) / dt, ax = (vx - pt.vx) / dt, ay = (vy - pt.vy) / dt;
      pt.accX = pt.accX * 0.5 + (ax * Math.cos(pt.ang) + ay * Math.sin(pt.ang)) * 0.5; pt.vx = vx; pt.vy = vy;
    }
    pt.init = true;
  }
  const mp = parts.mascot, sz = M.mascot.size * Math.min(1, W / 420);
  mp.w = sz * mascot.scale; mp.h = mp.w * aspect(mp); mp.ax = mascot.x; mp.ay = mascot.y; mp.ang = mascot.rot; mp.visible = true;
}

// 弹簧摆：θ'' = -k(θ - θ静止) - 阻尼·θ' - 惯性增益·(局部加速度/脸宽)。θ静止 抵消头部倾斜，让耳片始终下垂
function updateSwing(pt, dt) {
  if (!pt || !pt.visible) return;
  const F = pt.w / pt.spec.width;
  for (const L of pt.layers) {
    const sw = L.l.swing; if (!sw) continue;
    const rest = -pt.ang * (sw.hang ?? 1);
    const acc = -sw.k * (L.th - rest) - sw.damp * L.om + sw.gain * clamp(pt.accX / F, -400, 400);   // 头往右加速 → 下摆向左甩（顺时针为正）
    L.om += acc * dt; L.th = clamp(L.th + L.om * dt, -1.2, 1.2);
  }
}
function kickSwing(pt, amount) { if (pt) for (const L of pt.layers) if (L.l.swing) L.om += amount * rand(0.7, 1.3); }

function collideSnow(p) {
  for (const pt of [parts.head, parts.collar, parts.mascot]) {
    if (!pt || !pt.visible) continue;
    const dx = p.x - pt.ax, dy = p.y - pt.ay, r = Math.max(pt.w, pt.h);
    if (dx * dx + dy * dy > r * r) continue;              // 包围圆快速剔除
    const [u, v] = toLocal(pt, p.x, p.y);
    for (const S of pt.surfs) {
      const sn = S.sn; if (u < sn.x0 || u > sn.x1) continue;
      const i = Math.min(CFG.bins - 1, ((u - sn.x0) / (sn.x1 - sn.x0) * CFG.bins) | 0);
      const top = surfV(sn, u) - S.pile[i];
      if (v >= top && v <= top + 0.06) { S.pile[i] += (p.size / pt.h) * 0.22 * (pt.spec.snowGain ?? 1); return true; }
    }
  }
  return false;
}

// 积雪自然滑落：坡度过陡就向低处流，最外两段的雪会掉下去
function relax(pt) {
  if (!pt || !pt.visible) return;
  for (const S of pt.surfs) {
    const P = S.pile, n = CFG.bins, sn = S.sn;
    for (let k = 0; k < 2; k++) for (let i = 0; i < n - 1; i++) {
      const d = P[i] - P[i + 1];
      if (Math.abs(d) > CFG.slope) { const m = (Math.abs(d) - CFG.slope) / 2 * Math.sign(d); P[i] -= m; P[i + 1] += m; }
    }
    for (let i = 0; i < n; i++) if (P[i] > CFG.pileMax) { const e = P[i] - CFG.pileMax; P[i] = CFG.pileMax; if (i > 0) P[i - 1] += e / 2; if (i < n - 1) P[i + 1] += e / 2; }
    for (const i of [0, n - 1]) {
      if (P[i] > 0.012) { S.spill += P[i] - 0.012; P[i] = 0.012; }
      if (S.spill > 0.01) {
        S.spill -= 0.01;
        const u = binU(sn, i), [x, y] = toWorld(pt, u, surfV(sn, u) - P[i]);
        spawn(T_SNOW, x, y, (i === 0 ? -1 : 1) * rand(20, 60), 10, { size: rand(8, 13), noStick: 0.35 });
      }
    }
  }
}

function fling(pt, dir) {
  if (!pt || !pt.visible) return;
  for (const S of pt.surfs) {
    const sn = S.sn;
    for (let i = 0; i < CFG.bins; i++) {
      const amt = S.pile[i]; if (amt < 0.003) continue;
      const u = binU(sn, i), [x, y] = toWorld(pt, u, surfV(sn, u) - amt * 0.5);
      const n = Math.min(6, Math.ceil(amt / 0.012));
      for (let k = 0; k < n; k++) spawn(T_SNOW, x + rand(-4, 4), y, dir * rand(200, 520) + (u - 0.5) * 600, rand(-520, -220), { g: 420, drag: 0.7, size: rand(8, 15), noStick: 0.6, life: 4 });
      S.pile[i] = 0;
    }
    S.spill = 0;
  }
}
const pileOf = (pt) => (pt ? pt.surfs.reduce((a, S) => a + S.pile.reduce((x, y) => x + y, 0), 0) : 0);

// 换装时旧装上的积雪抖落
function setOutfit(id) {
  const o = M.outfits.find((x) => x.id === id) || M.outfits[0];
  for (const pt of [parts.head, parts.collar]) if (pt) fling(pt, pick([-1, 1]));
  outfit = o;
  parts.head = o.hood ? makePart(o.hood) : null;
  parts.collar = o.collar ? makePart(o.collar) : null;
  renderPicker();
  if (face.cur) for (let i = 0; i < 40; i++) { const a = rand(0, 6.283), sp = rand(150, 450); spawn(T_SPARK, face.cur.cx, face.cur.cy, Math.cos(a) * sp, Math.sin(a) * sp, { g: 0, drag: 2.2, life: 0.7, size: rand(16, 30) }); }
  punch(0.08);
}

// ---------------- 挂件小龙 ----------------
const mascot = { x: 0, y: 0, baseY: 0, jy: 0, jv: 0, rot: 0, shakeT: 0, roarT: 0, scale: 1, bubble: null, bubbleT: 0 };
const FANS = ["小鹿酱", "雪球球", "Kiki", "阿橙", "momo", "七七", "Leo", "糯米团"];
function say(text) { mascot.bubble = text; mascot.bubbleT = 2.0; }
function mascotHop(v = 520) { if (mascot.jy >= -1) mascot.jv = -v; }

function updateMascot(dt) {
  const sz = M.mascot.size * Math.min(1, W / 420);
  mascot.x = W - sz * 0.62 - 8; mascot.baseY = H * 0.6;
  mascot.jv += 2200 * dt; mascot.jy += mascot.jv * dt;
  if (mascot.jy > 0) { mascot.jy = 0; mascot.jv = 0; }
  const bob = Math.sin(performance.now() / 500) * 3;
  mascot.y = mascot.baseY + mascot.jy + bob;
  mascot.shakeT = Math.max(0, mascot.shakeT - dt);
  mascot.rot = mascot.shakeT > 0 ? Math.sin(mascot.shakeT * 38) * 0.32 * (mascot.shakeT / 0.7) : face.cur && face.present ? face.cur.roll * 0.5 : 0;
  mascot.roarT = Math.max(0, mascot.roarT - dt);
  mascot.scale += ((mascot.roarT > 0 ? 1.12 : 1) - mascot.scale) * Math.min(1, dt * 12);
  mascot.bubbleT = Math.max(0, mascot.bubbleT - dt);
}
function mascotMood() {
  if (mascot.roarT > 0) return "roar";
  if (GESTURES.blink.active) return "blink";
  if (GESTURES.smile.active || mascot.jy < -2) return "happy";
  return "idle";
}

// ---------------- 礼物（模拟观众端） ----------------
let snowQueue = 0, votes = 0, pending = false;
const sleighs = [];
const monster = () => M.outfits.find((o) => o.votesNeeded);

function giftSnow(from = pick(FANS)) {
  snowQueue += 140;
  mascotHop(); say(`谢谢 ${from} 的雪花！`);
  addVotes(6);
}
function giftSleigh(from = pick(FANS)) {
  sleighs.push({ x: -160, y: H * rand(0.12, 0.2), t: 0 });
  snowQueue += 80; mascotHop(760); say(`哇！${from} 送来圣诞雪橇！`);
  for (let i = 0; i < 8; i++) setTimeout(() => spawn(T_HEART, mascot.x + rand(-20, 20), mascot.y - 40, rand(-60, 60), rand(-300, -200), { g: -40, drag: 0.6, life: 2, size: rand(22, 32) }), i * 90);
  punch(0.1);
  addVotes(15);
}
function addVotes(n) {
  const m = monster(); if (!m || outfit?.id === m.id) return;
  votes = Math.min(m.votesNeeded, votes + n); updateVote();
  if (votes >= m.votesNeeded && !pending) {
    pending = true; $("confirmText").textContent = `粉丝投票：想看你换上「${m.name}」！`; $("confirm").classList.remove("hidden");
    if (MOCK) setTimeout(() => $("yes").click(), 1500);
  }
}
function updateVote() {
  const m = monster(); if (!m) return;
  const done = outfit?.id === m.id;
  $("voteText").textContent = done ? `已换上「${m.name}」· 点挂件可换回` : `粉丝投票：${m.name} ${votes}/${m.votesNeeded}`;
  $("voteFill").style.width = `${done ? 100 : (votes / m.votesNeeded) * 100}%`;
}
$("yes").onclick = () => { $("confirm").classList.add("hidden"); pending = false; votes = 0; setOutfit(monster().id); updateVote(); say("新造型！大家喜欢吗？"); };
$("no").onclick = () => { $("confirm").classList.add("hidden"); pending = false; votes = 0; updateVote(); };
$("btnSnow").onclick = () => giftSnow();
$("btnSleigh").onclick = () => giftSleigh();

function renderPicker() {
  const p = $("picker"); p.querySelectorAll("button").forEach((b) => b.remove());
  for (const o of M.outfits) {
    const b = document.createElement("button"); b.textContent = o.name; b.className = o.id === outfit?.id ? "cur" : "";
    b.onclick = () => { setOutfit(o.id); p.classList.add("hidden"); updateVote(); }; p.appendChild(b);
  }
}

// “鱼眼”拉近：直播镜头推近感，用 CSS 缩放实现（GPU 合成，几乎零成本）
function punch(amount) {
  stage.animate([{ transform: "scale(1)" }, { transform: `scale(${1 + amount})`, offset: 0.35 }, { transform: "scale(1)" }], { duration: 520, easing: "cubic-bezier(.2,.8,.2,1)" });
  $("vignette").animate([{ opacity: 0 }, { opacity: 1, offset: 0.35 }, { opacity: 0 }], { duration: 520 });
}

// ---------------- 表情事件 ----------------
const rings = [];
function onGesture(k) {
  if (k !== "roar") return;
  const c = face.cur; if (!c || !face.present) return;
  rings.push({ x: c.mouthX, y: c.mouthY, r: c.faceW * 0.3, life: 0 });
  for (const p of pool) {             // 咆哮冲击波吹散空中的雪
    if (!p.alive) continue;
    const dx = p.x - c.mouthX, dy = p.y - c.mouthY, d = Math.hypot(dx, dy) || 1, f = 1100 * Math.max(0, 1 - d / (Math.max(W, H) * 0.7));
    p.vx += (dx / d) * f; p.vy += (dy / d) * f; p.noStick = Math.max(p.noStick, 0.4);
  }
  punch(0.06); kickSwing(parts.head, 7);
  setTimeout(() => { mascot.roarT = 0.8; rings.push({ x: mascot.x, y: mascot.y, r: 30, life: 0, small: true }); }, 180);
}

// ---------------- 物理步进 ----------------
let snowAcc = 0;
function step(dt) {
  const c = face.cur;
  if (c) { const k = 1 - Math.pow(0.0005, dt); for (const key in face.target) c[key] += (face.target[key] - c[key]) * k; }
  updateMascot(dt);
  layoutParts(dt);

  if (snowQueue > 0) {                    // 雪花礼物：约 3 秒内撒完
    snowAcc += dt * 50;
    while (snowAcc >= 1 && snowQueue > 0) { snowAcc--; snowQueue--; spawn(T_SNOW, rand(-20, W + 20), rand(-40, -10), rand(-20, 20), rand(40, 90), { size: rand(7, 14) }); }
  }
  // 平时零星飘雪，营造氛围
  if (Math.random() < dt * 3) spawn(T_SNOW, rand(0, W), -10, rand(-10, 10), 50, { size: rand(5, 9) });

  for (let i = sleighs.length - 1; i >= 0; i--) {
    const s = sleighs[i]; s.t += dt; s.x += (W + 320) / 3.2 * dt;
    if (Math.random() < dt * 5) spawn(T_BOX, s.x - 30, s.y + 20, rand(-40, 40), rand(-80, 0), { g: 700, drag: 0.3, size: rand(30, 40), vr: rand(-3, 3), life: 4 });
    for (let k = 0; k < 2; k++) spawn(T_SPARK, s.x - 50, s.y + rand(-5, 15), rand(-120, -40), rand(-20, 30), { g: 30, drag: 1.5, life: 0.8, size: rand(10, 20) });
    if (s.x > W + 200) sleighs.splice(i, 1);
  }

  for (const p of pool) {
    if (!p.alive) continue;
    p.life += dt; p.noStick = Math.max(0, p.noStick - dt);
    if (p.life > p.maxLife || p.y > H + 60 || p.x < -150 || p.x > W + 150 || p.y < -600) { kill(p); continue; }
    p.vy += p.g * dt; const dr = Math.exp(-p.drag * dt); p.vx *= dr; p.vy *= dr;
    if (p.type === T_SNOW) {
      if (p.g < 200) p.vx += Math.sin(p.life * 2 + p.phase) * 40 * dt;   // 飘落摆动
      else if (p.vy > 0 && p.noStick === 0) p.g = 140;                     // 被甩飞的雪落下后恢复轻飘
      if (p.vy > 0 && p.noStick === 0 && collideSnow(p)) { kill(p); continue; }
    }
    if (p.type === T_HEART) p.vx += Math.sin(p.life * 6 + p.phase) * 200 * dt;
    p.x += p.vx * dt; p.y += p.vy * dt; p.rot += p.vr * dt;
  }
  relax(parts.head); relax(parts.collar); relax(parts.mascot);
  updateSwing(parts.head, dt); updateSwing(parts.collar, dt);

  for (let i = rings.length - 1; i >= 0; i--) if ((rings[i].life += dt) > 0.6) rings.splice(i, 1);
}

// ---------------- 绘制 ----------------
function withPart(pt) {
  const c = Math.cos(pt.ang) * DPR, s = Math.sin(pt.ang) * DPR;
  ctx.setTransform(c, s, -s, c, pt.ax * DPR, pt.ay * DPR);
}
function drawPart(pt, label, roaring) {
  if (!pt || !pt.visible) return;
  withPart(pt);
  const x0 = -pt.spec.anchorX * pt.w, y0 = -pt.spec.anchorY * pt.h, im = partImage(pt, roaring);
  if (pt.layers.length) {                              // 分层素材：逐层按挂点、轴心、摆角绘制
    const F = pt.w / pt.spec.width, c0 = Math.cos(pt.ang) * DPR, s0 = Math.sin(pt.ang) * DPR;
    for (const L of pt.layers) {
      const l = L.l, li = img(l.src), w = l.w * F, h = li ? w * li.height / li.width : w;
      const a = (l.rot || 0) + L.th, ca = Math.cos(a), sa = Math.sin(a), tx = l.at[0] * F, ty = l.at[1] * F;
      ctx.setTransform(c0 * ca - s0 * sa, s0 * ca + c0 * sa, -(c0 * sa + s0 * ca), -s0 * sa + c0 * ca, (pt.ax * DPR) + c0 * tx - s0 * ty, (pt.ay * DPR) + s0 * tx + c0 * ty);
      if (li) ctx.drawImage(li, -l.pivot[0] * w, -l.pivot[1] * h, w, h);
    }
    withPart(pt);
  } else if (im) ctx.drawImage(im, x0, y0, pt.w, pt.h);
  else if (pt.spec.src) {                              // 素材缺失：占位框
    ctx.setLineDash([6, 5]); ctx.lineWidth = 2; ctx.strokeStyle = "rgba(255,255,255,.7)"; ctx.fillStyle = "rgba(255,255,255,.12)";
    ctx.beginPath(); ctx.roundRect(x0, y0, pt.w, pt.h, 18); ctx.fill(); ctx.stroke(); ctx.setLineDash([]);
    ctx.fillStyle = "rgba(255,255,255,.85)"; ctx.font = "12px -apple-system, sans-serif"; ctx.textAlign = "center";
    ctx.fillText(`${label} 待上传`, x0 + pt.w / 2, y0 + 16);
  }
  drawPile(pt);
}
function drawPile(pt) { for (const S of pt.surfs) drawSurf(pt, S); }
function drawSurf(pt, S) {
  const P = S.pile, sn = S.sn, n = CFG.bins;
  let any = false; for (let i = 0; i < n; i++) if (P[i] > 0.002) { any = true; break; }
  if (DEBUG) {                                         // 调试：画出积雪线
    ctx.strokeStyle = "rgba(37,244,238,.8)"; ctx.lineWidth = 1.5; ctx.beginPath();
    for (let i = 0; i <= 20; i++) { const u = sn.x0 + (i / 20) * (sn.x1 - sn.x0), x = (u - pt.spec.anchorX) * pt.w, y = (surfV(sn, u) - pt.spec.anchorY) * pt.h; i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); }
    ctx.stroke();
  }
  if (!any) return;
  const X = (u) => (u - pt.spec.anchorX) * pt.w, Y = (v) => (v - pt.spec.anchorY) * pt.h;
  ctx.beginPath(); ctx.moveTo(X(sn.x0), Y(surfV(sn, sn.x0)));
  let px = X(sn.x0), py = Y(surfV(sn, sn.x0));
  for (let i = 0; i < n; i++) {
    const u = binU(sn, i), x = X(u), y = Y(surfV(sn, u) - P[i]);
    ctx.quadraticCurveTo(px, py, (px + x) / 2, (py + y) / 2); px = x; py = y;
  }
  ctx.lineTo(X(sn.x1), Y(surfV(sn, sn.x1)));
  for (let i = n - 1; i >= 0; i--) { const u = binU(sn, i); ctx.lineTo(X(u), Y(surfV(sn, u) + 0.006)); }
  ctx.closePath();
  ctx.fillStyle = "#f5f9ff"; ctx.fill();
  ctx.strokeStyle = "rgba(160,185,230,.9)"; ctx.lineWidth = 1.2; ctx.stroke();
}
function drawMascot() {
  const pt = parts.mascot, mood = mascotMood(), m = M.mascot;
  withPart(pt);
  // 没有对应表情图时，用动作表达：眨眼 → 轻微压扁
  if (mood === "blink" && !img(m.blink) && img(m.idle)) { const c = Math.cos(pt.ang) * DPR, s = Math.sin(pt.ang) * DPR, k = 0.93; ctx.setTransform(c, s, -s * k, c * k, pt.ax * DPR, pt.ay * DPR); }
  const x0 = -pt.spec.anchorX * pt.w, y0 = -pt.spec.anchorY * pt.h;
  const im = img(m[mood]) || img(m.idle);
  if (im) ctx.drawImage(im, x0, y0, pt.w, pt.h);
  else {                                               // 占位挂件（素材缺失时显示）
    const w = pt.w, h = pt.h;
    ctx.fillStyle = "#e9dcc9"; ctx.beginPath(); ctx.ellipse(0, h * 0.08, w * 0.4, h * 0.38, 0, 0, 6.283); ctx.fill();
    ctx.fillStyle = "#2b2230";
    if (mood === "blink") { ctx.fillRect(-w * 0.17, -h * 0.02, w * 0.12, 3); ctx.fillRect(w * 0.05, -h * 0.02, w * 0.12, 3); }
    else { ctx.beginPath(); ctx.arc(-w * 0.11, 0, w * 0.045, 0, 6.283); ctx.arc(w * 0.11, 0, w * 0.045, 0, 6.283); ctx.fill(); }
    ctx.beginPath();
    if (mood === "roar") ctx.ellipse(0, h * 0.17, w * 0.1, h * 0.09, 0, 0, 6.283);
    else if (mood === "happy") ctx.arc(0, h * 0.1, w * 0.09, 0.15, Math.PI - 0.15);
    else ctx.ellipse(0, h * 0.15, w * 0.05, h * 0.02, 0, 0, 6.283);
    mood === "happy" ? (ctx.lineWidth = 3, ctx.strokeStyle = "#2b2230", ctx.stroke()) : ctx.fill();
    ctx.setLineDash([5, 4]); ctx.strokeStyle = "rgba(255,255,255,.6)"; ctx.lineWidth = 1.5; ctx.strokeRect(x0, y0, w, h); ctx.setLineDash([]);
    ctx.fillStyle = "rgba(255,255,255,.85)"; ctx.font = "10px -apple-system, sans-serif"; ctx.textAlign = "center"; ctx.fillText(`mascot_${mood}.png 待上传`, 0, y0 - 4);
  }
  drawPile(pt);
  if (mascot.bubbleT > 0 && mascot.bubble) {
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0); ctx.globalAlpha = Math.min(1, mascot.bubbleT * 3);
    ctx.font = "13px -apple-system, sans-serif"; const tw = ctx.measureText(mascot.bubble).width + 20;
    const bx = Math.min(W - tw - 6, mascot.x - tw / 2), by = mascot.y - pt.h * 0.75 - 34;
    ctx.fillStyle = "rgba(255,255,255,.95)"; ctx.beginPath(); ctx.roundRect(bx, by, tw, 28, 14); ctx.fill();
    ctx.fillStyle = "#222"; ctx.textAlign = "left"; ctx.fillText(mascot.bubble, bx + 10, by + 19); ctx.globalAlpha = 1;
  }
}

function render() {
  ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, canvas.width, canvas.height);
  const c = face.cur, roaring = GESTURES.roar.active;

  if (MOCK && c) {                                     // 演示模式：画一张示意脸
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    const fh = c.chinY - c.topY;
    ctx.save(); ctx.translate(c.cx, c.cy); ctx.rotate(c.roll);
    ctx.fillStyle = "rgba(255,220,200,.22)"; ctx.beginPath(); ctx.ellipse(0, 0, c.faceW / 2, fh / 2, 0, 0, 6.283); ctx.fill();
    ctx.fillStyle = "rgba(255,235,220,.08)"; ctx.fillRect(-c.faceW * 1.4, fh / 2 + 10, c.faceW * 2.8, H);  // 身体示意
    ctx.fillStyle = "#1c1020";
    const bl = GESTURES.blink.active ? 2 : 7;
    ctx.fillRect(-c.faceW * 0.2 - 6, -fh * 0.05, 12, bl); ctx.fillRect(c.faceW * 0.2 - 6, -fh * 0.05, 12, bl);
    ctx.beginPath(); ctx.ellipse(0, fh * 0.25, c.faceW * 0.14, 3 + GESTURES.roar.value * fh * 0.12, 0, 0, 6.283); ctx.fill();
    ctx.restore();
  }

  drawPart(parts.collar, parts.collar?.spec.src || "collar", false);
  drawPart(parts.head, (roaring && parts.head?.spec.roar) || parts.head?.spec.src || "hood", roaring);

  for (const p of pool) {
    if (!p.alive) continue;
    const fadeOut = Math.min(1, (p.maxLife - p.life) * 2);
    ctx.globalAlpha = Math.max(0, Math.min(1, fadeOut, p.life * 10));
    const s = DPR, cs = Math.cos(p.rot) * s, sn = Math.sin(p.rot) * s;
    ctx.setTransform(cs, sn, -sn, cs, p.x * DPR, p.y * DPR);
    if (p.type === T_SNOW) { const im = giftSprite("snowflake", SPR.flake); ctx.drawImage(im, -p.size / 2, -p.size / 2, p.size, p.size); }
    else if (p.type === T_SPARK) { const z = p.size * (1 - p.life / p.maxLife * 0.6); ctx.globalCompositeOperation = "lighter"; ctx.drawImage(SPR.spark, -z / 2, -z / 2, z, z); ctx.globalCompositeOperation = "source-over"; }
    else if (p.type === T_BOX) ctx.drawImage(giftSprite("box", SPR.box), -p.size / 2, -p.size / 2, p.size, p.size);
    else ctx.drawImage(SPR.heart, -p.size / 2, -p.size / 2, p.size, p.size);
  }
  ctx.globalAlpha = 1;

  for (const s of sleighs) {
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    const im = img(M.gifts.sleigh), bob = Math.sin(s.t * 6) * 6;
    if (im) { const w = 220, h = (im.height / im.width) * w; ctx.drawImage(im, s.x - w / 2, s.y - h / 2 + bob, w, h); }
    else { ctx.drawImage(SPR.deer, s.x + 40, s.y - 30 + bob, 56, 56); ctx.drawImage(SPR.santa, s.x - 40, s.y - 26 + bob, 64, 64);
    }
  }

  drawMascot();

  ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
  for (const r of rings) {
    const t = r.life / 0.6, R = r.small ? r.r + t * 120 : r.r + t * Math.max(W, H) * 0.6;
    ctx.strokeStyle = `rgba(170,220,255,${1 - t})`; ctx.lineWidth = (r.small ? 3 : 8) * (1 - t) + 1;
    ctx.beginPath(); ctx.arc(r.x, r.y, R, 0, 6.283); ctx.stroke();
  }
  ctx.textAlign = "center"; ctx.font = "15px -apple-system, sans-serif"; ctx.fillStyle = "rgba(255,255,255,.85)";
  if (!MOCK && started && !face.present) ctx.fillText("未检测到人脸，请正对镜头", W / 2, H * 0.45);
  else if (!MOCK && started && face.calibN < CFG.calibFrames) ctx.fillText("校准中…请保持自然表情", W / 2, H * 0.22);

  if (DEBUG) {
    let y = H - 170; ctx.font = "11px ui-monospace, monospace"; ctx.textAlign = "left";
    const rows = [...Object.entries(GESTURES).map(([k, g]) => [k, g.value, g.on, g.active]), ["yaw", Math.abs(face.yaw) * 2, 2, SHAKE.reversals.length > 0]];
    for (const [k, v, on, act] of rows) {
      ctx.fillStyle = "rgba(0,0,0,.5)"; ctx.fillRect(12, y, 120, 12);
      ctx.fillStyle = act ? "#fe2c55" : "#25f4ee"; ctx.fillRect(12, y, 120 * clamp(v, 0, 1), 12);
      if (on <= 1) { ctx.fillStyle = "#fff"; ctx.fillRect(12 + 120 * on, y - 2, 2, 16); }
      ctx.fillStyle = "#fff"; ctx.fillText(`${k} ${v.toFixed(2)}`, 138, y + 10); y += 17;
    }
  }
}

// ---------------- 检测（与渲染解耦 + 自适应降频） ----------------
let landmarker = null, delegate = "-", started = false;
let lastVideoTime = -1, lastDetect = 0, inferMs = 0, detectInterval = 33, detectCount = 0;
function detect(now) {
  if (MOCK) return mockDetect(now);
  if (!landmarker || video.readyState < 2) return;
  if (video.currentTime === lastVideoTime || now - lastDetect < detectInterval) return;
  lastVideoTime = video.currentTime; lastDetect = now;
  const t0 = performance.now(), res = landmarker.detectForVideo(video, now), dt = performance.now() - t0;
  inferMs = inferMs ? inferMs * 0.9 + dt * 0.1 : dt;
  detectInterval = inferMs > CFG.detectBudgetMs ? 66 : 33;
  detectCount++;
  if (res.faceLandmarks?.length && res.faceBlendshapes?.length) {
    ingestLandmarks(res.faceLandmarks[0], res.faceBlendshapes[0].categories, now);
    updateGestures(now, calibrate());
  } else {
    if (now - face.lastSeen > CFG.faceLostMs) face.present = false;
    updateGestures(now, true);
  }
}

// 演示模式：合成一张脸，14 秒一轮：收礼 → 摇头 → 咆哮 → 笑 → 眨眼
let mockGiftLoop = -1;
function mockDetect(now) {
  if (now - lastDetect < 33) return; lastDetect = now; detectCount++;
  const t = now / 1000, ph = t % 14, loop = Math.floor(t / 14);
  const shaking = ph > 5 && ph < 6.4, yaw = shaking ? Math.sin((ph - 5) * 2 * Math.PI * 3) * 0.22 : Math.sin(t * 0.6) * 0.05;
  const fw = Math.min(W, H) * 0.36, cx = W * 0.45 + yaw * fw * 0.8, cy = H * 0.4 + Math.sin(t * 0.9) * 10, fh = fw * 1.25;
  const roll = Math.sin(t * 0.5) * 0.08;
  Object.assign(face.target, { topX: cx + Math.sin(roll) * fh / 2, topY: cy - fh / 2, chinX: cx - Math.sin(roll) * fh / 2, chinY: cy + fh / 2, faceW: fw, roll, mouthX: cx, mouthY: cy + fh * 0.25, cx, cy });
  if (!face.cur) face.cur = { ...face.target };
  face.yaw = yaw;
  face.raw = { roar: ph > 7.5 && ph < 8.6 ? 0.9 : 0.05, smile: ph > 10 && ph < 11.5 ? 0.85 : 0.05, blink: (ph > 12.2 && ph < 12.5) || (ph > 12.8 && ph < 13.1) ? 0.95 : 0.02 };
  face.present = true; face.lastSeen = now; face.calibN = CFG.calibFrames;
  if (loop !== mockGiftLoop && ph > 0.3) { mockGiftLoop = loop; giftSnow(); if (loop % 2 === 1) setTimeout(() => giftSleigh(), 1200); else setTimeout(() => giftSnow(), 1500); }
  updateGestures(now, true);
}

// ---------------- 主循环 ----------------
let lastT = 0, frames = 0, statT = 0, rafId = 0;
function loop(now) {
  rafId = requestAnimationFrame(loop);
  const dt = Math.min(0.033, (now - (lastT || now)) / 1000); lastT = now;
  detect(now); step(dt); render(); frames++;
  if (now - statT > 500) {
    const fps = (frames * 1000) / (now - statT), hz = (detectCount * 1000) / (now - statT);
    frames = 0; detectCount = 0; statT = now;
    const pileSum = pileOf(parts.head) + pileOf(parts.collar) + pileOf(parts.mascot);
    hud.textContent = `FPS ${fps.toFixed(0)}  检测 ${hz.toFixed(0)}Hz\n推理 ${MOCK ? "mock" : inferMs.toFixed(1) + "ms"} (${delegate})\n粒子 ${aliveCount}/${CFG.maxParticles}  造型 ${outfit?.name}`;
    window.__stats = { fps, hz, inferMs, aliveCount, outfit: outfit?.id, pile: +pileSum.toFixed(3), mascotPile: +pileOf(parts.mascot).toFixed(3) };
  }
}
document.addEventListener("visibilitychange", () => {
  if (document.hidden) { cancelAnimationFrame(rafId); video.pause?.(); }
  else if (started) { lastT = 0; video.play?.().catch(() => {}); rafId = requestAnimationFrame(loop); }
});

// ---------------- 交互 ----------------
addEventListener("pointerdown", (e) => {
  if (!started || e.target.closest("button, #picker, #confirm")) return;
  const pt = parts.mascot;
  if (Math.hypot(e.clientX - pt.ax, e.clientY - pt.ay) < pt.w * 0.6) { $("picker").classList.toggle("hidden"); mascotHop(400); }
  else $("picker").classList.add("hidden");
});
addEventListener("keydown", (e) => {
  const k = e.key.toLowerCase();
  if (k === "h") hud.classList.toggle("hidden");
  if (k === "d") DEBUG = !DEBUG;
  if (k === "1") giftSnow();
  if (k === "2") giftSleigh();
  if (k === "x") SHAKE.forced = true;
  for (const g of Object.values(GESTURES)) if (g.key === k) g.forced = true;
  if (MOCK && k === "x") detectShake(performance.now());
});
addEventListener("keyup", (e) => { for (const g of Object.values(GESTURES)) if (g.key === e.key.toLowerCase()) g.forced = false; });

// ---------------- 启动 ----------------
async function loadModel() {
  const { FaceLandmarker, FilesetResolver } = await import(MP_URL);
  const fileset = await FilesetResolver.forVisionTasks(WASM_URL);
  const opts = (d) => ({ baseOptions: { modelAssetPath: MODEL_URL, delegate: d }, runningMode: "VIDEO", numFaces: 1, outputFaceBlendshapes: true, outputFacialTransformationMatrixes: false });
  try { landmarker = await FaceLandmarker.createFromOptions(fileset, opts("GPU")); delegate = "GPU"; }
  catch (e) { console.warn("GPU 不可用，回退 CPU", e); landmarker = await FaceLandmarker.createFromOptions(fileset, opts("CPU")); delegate = "CPU"; }
}
async function startCamera() {
  if (!window.isSecureContext) throw new Error("摄像头需要 HTTPS 或 localhost。");
  if (!navigator.mediaDevices?.getUserMedia) throw new Error("当前浏览器不支持摄像头 API。");
  video.srcObject = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: "user", width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30 } } });
  await video.play();
}
function camErrorText(e) {
  if (e.name === "NotAllowedError") return "摄像头权限被拒绝。请在地址栏允许摄像头后刷新。";
  if (e.name === "NotFoundError") return "没有找到摄像头，可以试试演示模式。";
  if (e.name === "NotReadableError") return "摄像头被其他应用占用，关闭后刷新。";
  return e.message || String(e);
}
function begin() {
  started = true;
  $("start").classList.add("hidden");
  for (const id of ["guide", "bar"]) $(id).classList.remove("hidden");
  if (DEBUG || MOCK) hud.classList.remove("hidden");
  rafId = requestAnimationFrame(loop);
}
function initScene() {
  parts.mascot = makePart({ anchorX: 0.5, anchorY: 0.5, snow: M.mascot.snow, aspect: M.mascot.aspect ?? 1, snowGain: M.mascot.snowGain ?? 1 });
  outfit = M.outfits.find((o) => o.id === params.get("outfit")) || M.outfits[0]; parts.head = outfit.hood ? makePart(outfit.hood) : null; parts.collar = outfit.collar ? makePart(outfit.collar) : null;
  renderPicker(); updateVote();
}

const assetsReady = loadAssets().then(initScene);
if (MOCK) {
  video.classList.add("hidden");
  document.body.style.background = "radial-gradient(circle at 50% 35%, #1b2f52, #000 75%)";
  assetsReady.then(() => { goBtn.disabled = false; goBtn.textContent = "开始演示"; goBtn.onclick = begin; })
    .catch((e) => { errBox.textContent = "素材清单加载失败：请用本地服务器打开（见 README）。"; console.error(e); });
} else {
  const ready = Promise.all([assetsReady, loadModel()]).then(() => { goBtn.disabled = false; goBtn.textContent = "开启摄像头"; })
    .catch((e) => { console.error(e); errBox.textContent = "加载失败，请检查网络后刷新。"; goBtn.textContent = "加载失败"; });
  goBtn.onclick = async () => {
    goBtn.disabled = true; goBtn.textContent = "请求摄像头…";
    try { await ready; await startCamera(); begin(); }
    catch (e) { errBox.textContent = camErrorText(e); goBtn.disabled = false; goBtn.textContent = "重试"; }
  };
}
