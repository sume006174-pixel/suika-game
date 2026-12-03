// ===== 共有ランキングAPI設定 =====
// Googleスプレッドシート（Apps Script ウェブアプリ）のURLを設定するとオンライン共有ランキングが有効になります
// 例: const RANKING_API_URL = "https://script.google.com/macros/s/AKfycb.../exec";
// 空文字のままでも端末内のローカルランキング（localStorage）として動作します
const RANKING_API_URL = "https://script.google.com/macros/s/AKfycbxKmtpFrAIsjRohcI_BeXXtqTaos7eTCculuuR8P8qUiwLzUQb18Aq0qAecpyLvioPh/exec";

(() => {
'use strict';
const { Engine, Bodies, Body, Composite, Events } = Matter;

// ===== 定数 =====
const TAU = Math.PI * 2;
const FRUITS = [
  { name: 'サクランボ',   r: 13,  color: '#e8243c', score: 0 },
  { name: 'イチゴ',       r: 18,  color: '#ff4d5e', score: 1 },
  { name: 'ブドウ',       r: 25,  color: '#9b59d0', score: 3 },
  { name: 'デコポン',     r: 29,  color: '#ffa62b', score: 6 },
  { name: '柿',           r: 36,  color: '#ff7f24', score: 10 },
  { name: 'リンゴ',       r: 45,  color: '#e8323c', score: 15 },
  { name: '梨',           r: 53,  color: '#f0d868', score: 21 },
  { name: '桃',           r: 62,  color: '#ffb0c0', score: 28 },
  { name: 'パイナップル', r: 72,  color: '#f7c531', score: 36 },
  { name: 'メロン',       r: 84,  color: '#b5dc76', score: 45 },
  { name: 'スイカ',       r: 100, color: '#3fae49', score: 55 },
];
const DOUBLE_SUIKA = 66;
const WALL = 12, IN_L = 12, IN_R = 412, VIEW_W = 424;
const BOX_TOP = 130, DEAD_Y = 150, FLOOR = 660, VIEW_H = 672;
const CLOUD_Y = 26;
const COOLDOWN = 450, OVER_LIMIT = 2500, SETTLE_AGE = 1200;
const CHERRY_HOLD_MS = 5000;
const SHAKE_HOLD_MS = 5000;
const SHAKE_DURATION = 3000;
const SHAKE_SAFE_MS = 5000; // シェイク3秒 + 終了後2秒の計5秒間はゲームオーバー判定停止
const PEACH_IDX = 7; // 8番目のフルーツ（桃）
const RANK_KEY = 'suika_ranking_v1';
const NICK_KEY = 'suika_nickname';
const STEP = 1000 / 60;

// ===== 色・安全描画ユーティリティ =====
function mix(hex, t) { // t>0 白へ, t<0 黒へ
  const n = parseInt(hex.slice(1), 16);
  let r = n >> 16, g = (n >> 8) & 255, b = n & 255;
  const k = Math.abs(t) / 100, to = t > 0 ? 255 : 0;
  r = Math.round(r + (to - r) * k); g = Math.round(g + (to - g) * k); b = Math.round(b + (to - b) * k);
  return `rgb(${r},${g},${b})`;
}
function rng(seed) { return () => { seed = (seed * 16807) % 2147483647; return (seed - 1) / 2147483646; }; }

// 半径が0以下やNaNでも絶対に例外を出さない安全ラッパー
function circ(g, x, y, r) {
  if (!(r > 0) || !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(r)) return;
  g.beginPath(); g.arc(x, y, r, 0, TAU); g.fill();
}
function ellip(g, x, y, rx, ry, rot = 0) {
  if (!(rx > 0) || !(ry > 0) || !Number.isFinite(x) || !Number.isFinite(y)) return;
  g.beginPath(); g.ellipse(x, y, rx, ry, rot, 0, TAU); g.fill();
}
function rrect(g, x, y, w, h, r) { // roundRect非対応Safari向け
  if (!(w > 0) || !(h > 0)) return;
  r = Math.max(0, Math.min(r, w / 2, h / 2));
  g.beginPath(); g.moveTo(x + r, y);
  g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath();
}

// ===== フルーツ描画 =====
function leaf(g, x, y, len, w, ang, col = '#4caf50') {
  g.save(); g.translate(x, y); g.rotate(ang);
  g.fillStyle = col; g.beginPath(); g.moveTo(0, 0);
  g.quadraticCurveTo(len * .5, -w, len, 0); g.quadraticCurveTo(len * .5, w, 0, 0); g.fill();
  g.strokeStyle = 'rgba(255,255,255,.4)'; g.lineWidth = Math.max(.5, w * .15);
  g.beginPath(); g.moveTo(len * .1, 0); g.lineTo(len * .85, 0); g.stroke();
  g.restore();
}
function stem(g, x1, y1, cx, cy, x2, y2, w, col = '#7a4a22') {
  g.strokeStyle = col; g.lineWidth = Math.max(.5, w); g.lineCap = 'round';
  g.beginPath(); g.moveTo(x1, y1); g.quadraticCurveTo(cx, cy, x2, y2); g.stroke();
}

function drawFruit(g, l, r) {
  if (!(r > 0)) return;
  const f = FRUITS[l], R = rng(l * 977 + 13);
  g.save();
  // 背面装飾
  if (l === 3) { g.fillStyle = mix(f.color, -8); circ(g, 0, -r * .86, r * .32); }
  if (l === 8) {
    for (let i = -3; i <= 3; i++) {
      g.save(); g.translate(0, -r * .8); g.rotate(i * .32);
      g.fillStyle = i % 2 ? '#3d9b3f' : '#57b947';
      g.beginPath(); g.moveTo(-r * .1, 0); g.lineTo(0, -r * (.62 - Math.abs(i) * .07)); g.lineTo(r * .1, 0); g.fill();
      g.restore();
    }
  }
  // 本体
  const grd = g.createRadialGradient(-r * .35, -r * .4, Math.max(.1, r * .08), 0, 0, r);
  grd.addColorStop(0, mix(f.color, 45)); grd.addColorStop(.55, f.color); grd.addColorStop(1, mix(f.color, -22));
  g.fillStyle = grd; circ(g, 0, 0, r);
  // 模様（クリップ）
  g.save(); g.beginPath(); g.arc(0, 0, r, 0, TAU); g.clip();
  switch (l) {
    case 1: // イチゴのつぶ
      g.fillStyle = '#ffe9a0';
      for (let y = -r; y < r; y += r * .34) for (let x = -r; x < r; x += r * .34) {
        const ox = ((y / (r * .34)) | 0) % 2 ? r * .17 : 0;
        ellip(g, x + ox, y, r * .045, r * .075);
      }
      break;
    case 2: // ブドウのつぶ
      g.strokeStyle = 'rgba(255,255,255,.28)'; g.lineWidth = Math.max(.5, r * .05);
      for (let i = 0; i < 7; i++) { const a = i / 7 * TAU; g.beginPath(); g.arc(Math.cos(a) * r * .72, Math.sin(a) * r * .72, r * .32, 0, TAU); g.stroke(); }
      break;
    case 3: case 6: { // デコポン・梨の点々
      g.fillStyle = l === 3 ? 'rgba(200,100,0,.25)' : 'rgba(140,100,30,.35)';
      for (let i = 0; i < 40; i++) circ(g, (R() * 2 - 1) * r, (R() * 2 - 1) * r, r * (.025 + R() * .02));
      break; }
    case 7: // 桃の割れ目と色
      g.fillStyle = 'rgba(255,240,170,.45)'; circ(g, r * .2, r * .55, r * .7);
      g.strokeStyle = 'rgba(220,90,120,.45)'; g.lineWidth = Math.max(.5, r * .06);
      g.beginPath(); g.moveTo(r * .05, -r); g.quadraticCurveTo(-r * .35, -r * .3, -r * .1, r * .1); g.stroke();
      break;
    case 8: // パイナップルの格子
      g.strokeStyle = 'rgba(160,90,10,.45)'; g.lineWidth = Math.max(.5, r * .04);
      for (let k = -4; k <= 4; k++) {
        g.beginPath(); g.moveTo(k * r * .34 - r, -r); g.lineTo(k * r * .34 + r, r); g.stroke();
        g.beginPath(); g.moveTo(k * r * .34 + r, -r); g.lineTo(k * r * .34 - r, r); g.stroke();
      }
      break;
    case 9: // メロンの網目
      g.strokeStyle = 'rgba(245,255,225,.75)'; g.lineWidth = Math.max(.5, r * .035);
      for (let i = 0; i < 9; i++) {
        const y0 = -r + i * r * .25; g.beginPath(); g.moveTo(-r, y0);
        for (let x = -r; x <= r; x += r * .2) g.lineTo(x, y0 + (R() - .5) * r * .18);
        g.stroke();
        const x0 = -r + i * r * .25; g.beginPath(); g.moveTo(x0, -r);
        for (let y = -r; y <= r; y += r * .2) g.lineTo(x0 + (R() - .5) * r * .18, y);
        g.stroke();
      }
      break;
    case 10: // スイカの縞
      g.strokeStyle = '#1c6b2a'; g.lineWidth = Math.max(.5, r * .13); g.lineJoin = 'round';
      for (let k = -3; k <= 3; k++) {
        g.beginPath();
        for (let y = -r, i = 0; y <= r; y += r * .16, i++) {
          const x = k * r * .32 + (i % 2 ? r * .06 : -r * .06);
          i ? g.lineTo(x, y) : g.moveTo(x, y);
        }
        g.stroke();
      }
      break;
  }
  g.restore();
  // 縁取り
  const lw = Math.max(1, r * .05);
  if (r > lw) {
    g.save();
    g.strokeStyle = mix(f.color, -35); g.globalAlpha = .55; g.lineWidth = lw;
    g.beginPath(); g.arc(0, 0, r - lw / 2, 0, TAU); g.stroke();
    g.restore();
  }
  // 上部装飾
  switch (l) {
    case 0: stem(g, 0, -r * .8, r * .1, -r * 1.3, r * .45, -r * 1.35, r * .14, '#5a8a2a'); leaf(g, r * .4, -r * 1.33, r * .5, r * .2, -.3); break;
    case 1:
      for (let i = 0; i < 5; i++) leaf(g, 0, -r * .82, r * .42, r * .15, -Math.PI / 2 + (i - 2) * .55, '#3f9d3c');
      break;
    case 2: stem(g, 0, -r * .85, 0, -r * 1.05, r * .1, -r * 1.2, r * .12); leaf(g, r * .05, -r * 1.05, r * .55, r * .22, -.5, '#5bb04a'); break;
    case 3: leaf(g, r * .05, -r * 1.12, r * .45, r * .16, -.4); break;
    case 4:
      for (let i = 0; i < 4; i++) {
        g.save(); g.translate(0, -r * .86); g.scale(1, .55); g.rotate(i * Math.PI / 2 + .78);
        g.fillStyle = '#3e7d2c'; ellip(g, r * .2, 0, r * .22, r * .12); g.restore();
      }
      g.fillStyle = '#6b4220'; circ(g, 0, -r * .88, r * .06);
      break;
    case 5: stem(g, 0, -r * .78, r * .02, -r * 1.0, r * .08, -r * 1.18, r * .08); leaf(g, r * .06, -r * 1.02, r * .45, r * .17, -.35); break;
    case 6: stem(g, 0, -r * .85, r * .02, -r * 1.0, -r * .05, -r * 1.12, r * .07); break;
    case 7: leaf(g, 0, -r * .92, r * .4, r * .14, -.4); leaf(g, 0, -r * .92, r * .35, r * .13, -2.6); break;
    case 9:
      g.strokeStyle = '#6b8a2a'; g.lineWidth = Math.max(.5, r * .06); g.lineCap = 'round';
      g.beginPath(); g.moveTo(0, -r * .9); g.lineTo(0, -r * 1.06); g.moveTo(-r * .1, -r * 1.06); g.lineTo(r * .1, -r * 1.06); g.stroke();
      break;
    case 10: stem(g, 0, -r * .92, r * .04, -r * 1.04, -r * .02, -r * 1.1, r * .05, '#5a7a22'); break;
  }
  // 顔
  const ey = r * .02, ex = r * .28, es = Math.max(1.2, r * .085);
  g.fillStyle = 'rgba(255,120,150,.45)';
  ellip(g, -r * .5, r * .2, r * .13, r * .08);
  ellip(g, r * .5, r * .2, r * .13, r * .08);
  g.fillStyle = '#3a2416';
  ellip(g, -ex, ey, es * .85, es * 1.1);
  ellip(g, ex, ey, es * .85, es * 1.1);
  g.fillStyle = '#fff';
  circ(g, -ex + es * .3, ey - es * .45, es * .38); circ(g, ex + es * .3, ey - es * .45, es * .38);
  g.strokeStyle = '#3a2416'; g.lineWidth = Math.max(.8, r * .055); g.lineCap = 'round';
  g.beginPath(); g.arc(0, r * .14, Math.max(.5, r * .12), .2 * Math.PI, .8 * Math.PI); g.stroke();
  // ツヤ
  g.fillStyle = 'rgba(255,255,255,.45)';
  ellip(g, -r * .45, -r * .5, r * .2, r * .11, -.7);
  g.restore();
}

// ===== オーディオ（iOS Safari完全安全化） =====
const Audio = {
  ctx: null, master: null, se: null, bgm: null, bgmTimer: null,
  seOn: localStorage.getItem('suika_se') !== '0',
  bgmOn: localStorage.getItem('suika_bgm') !== '0',
  unlock() {
    try {
      if (!this.ctx) {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return;
        this.ctx = new AC();
        this.master = this.ctx.createGain(); this.master.gain.value = .8; this.master.connect(this.ctx.destination);
        this.se = this.ctx.createGain(); this.se.connect(this.master);
        this.bgm = this.ctx.createGain(); this.bgm.gain.value = this.bgmOn ? .5 : 0; this.bgm.connect(this.master);
        const b = this.ctx.createBuffer(1, 1, 22050), s = this.ctx.createBufferSource();
        s.buffer = b; s.connect(this.ctx.destination); s.start(0);
        this.startBgm();
      }
      if (this.ctx && this.ctx.state !== 'running') {
        const p = this.ctx.resume();
        if (p && typeof p.catch === 'function') p.catch(() => {});
      }
    } catch (_) {}
  },
  tone(freq, t, dur, type = 'sine', vol = .3, to = null, dest = this.se) {
    try {
      const c = this.ctx;
      if (!c || !dest || c.state !== 'running') return;
      if (!Number.isFinite(freq) || freq <= 20 || freq > 16000) return;
      const start = Math.max(c.currentTime, t);
      const d = Math.max(0.03, dur);
      const v = Math.max(0.001, vol);
      const o = c.createOscillator(), g = c.createGain();
      o.type = type;
      o.frequency.setValueAtTime(freq, start);
      if (to && Number.isFinite(to) && to > 20 && to <= 16000) {
        o.frequency.exponentialRampToValueAtTime(to, start + d * .5);
      }
      g.gain.setValueAtTime(0.0001, start);
      g.gain.linearRampToValueAtTime(v, start + 0.008);
      g.gain.exponentialRampToValueAtTime(0.0005, start + d);
      o.connect(g); g.connect(dest);
      o.onended = () => { try { o.disconnect(); g.disconnect(); } catch (_) {} };
      o.start(start); o.stop(start + d + 0.02);
    } catch (_) {}
  },
  pop(level) {
    try {
      if (!this.ctx || !this.seOn) return;
      const t = this.ctx.currentTime, base = 330 * Math.pow(1.12, Math.max(0, Math.min(12, level)));
      this.tone(base, t, .16, 'sine', .4, base * 2.1);
      this.tone(base * 1.5, t + .01, .1, 'triangle', .12, base * 3);
      const sc = [1, 1.25, 1.5, 2, 2.5, 3];
      const n = Math.min(sc.length, Math.floor(level / 2));
      for (let i = 0; i < n; i++) this.tone(base * 2 * sc[i], t + .05 + i * .045, .25, 'triangle', .09);
      if (level >= 10) [523, 659, 784, 1047, 1319].forEach((f, i) => this.tone(f, t + .1 + i * .08, .5, 'triangle', .14));
    } catch (_) {}
  },
  drop() {
    try {
      if (!this.ctx || !this.seOn) return;
      this.tone(260, this.ctx.currentTime, .12, 'sine', .18, 120);
    } catch (_) {}
  },
  secret(on) {
    try {
      if (!this.ctx || !this.seOn) return;
      const t = this.ctx.currentTime;
      const notes = on ? [523, 659, 784, 1047] : [784, 659, 523];
      notes.forEach((f, i) => this.tone(f, t + i * .07, .25, 'triangle', .16));
    } catch (_) {}
  },
  denied() {
    try {
      if (!this.ctx || !this.seOn) return;
      const t = this.ctx.currentTime;
      this.tone(240, t, .11, 'triangle', .14, 200);
      this.tone(190, t + .12, .14, 'triangle', .14, 160);
    } catch (_) {}
  },
  godShake() {
    try {
      if (!this.ctx || !this.seOn) return;
      const t = this.ctx.currentTime;
      // 華やかなファンファーレ＋3秒間のリズミカルなシェイク効果音
      [523.25, 659.25, 783.99, 987.77, 1046.5, 1318.5, 1568.0].forEach((f, i) => {
        this.tone(f, t + i * 0.055, 0.36, 'triangle', 0.18);
      });
      for (let i = 0; i < 18; i++) {
        const st = t + 0.15 + i * 0.15;
        const f1 = i % 2 === 0 ? 190 : 250;
        const f2 = i % 2 === 0 ? 340 : 160;
        this.tone(f1, st, 0.11, 'sine', 0.16, f2);
        if (i % 3 === 0) this.tone(880 + (i % 4) * 140, st + 0.03, 0.14, 'triangle', 0.08);
      }
    } catch (_) {}
  },
  over() {
    try {
      if (!this.ctx || !this.seOn) return;
      const t = this.ctx.currentTime;
      [523, 440, 349, 262].forEach((f, i) => this.tone(f, t + i * .18, .35, 'triangle', .18));
    } catch (_) {}
  },
  startBgm() {
    if (this.bgmTimer) return;
    const mel = [72,0,76,79, 81,0,79,76, 74,0,76,72, 69,0,72,0, 72,0,76,79, 84,0,81,79, 76,79,74,76, 72,0,0,0];
    const bass = [48, 45, 41, 43];
    const spb = 60 / 96 / 2;
    let step = 0, next = (this.ctx ? this.ctx.currentTime : 0) + .2;
    const hz = m => 440 * Math.pow(2, (m - 69) / 12);
    this.bgmTimer = setInterval(() => {
      try {
        if (!this.ctx || this.ctx.state !== 'running' || !this.bgmOn) return;
        const now = this.ctx.currentTime;
        if (next < now - 0.05) next = now + 0.05;
        let guard = 0;
        while (next < now + .3 && guard++ < 4) {
          const m = mel[step % mel.length];
          if (m) { this.tone(hz(m), next, .6, 'triangle', .07, null, this.bgm); this.tone(hz(m + 12), next, .3, 'sine', .02, null, this.bgm); }
          if (step % 8 === 0) this.tone(hz(bass[(step / 8 | 0) % 4]), next, 1.6, 'sine', .09, null, this.bgm);
          if (step % 8 === 4) this.tone(hz(bass[(step / 8 | 0) % 4] + 7), next, .8, 'sine', .05, null, this.bgm);
          step++; next += spb;
        }
      } catch (_) {}
    }, 100);
  },
  setBgm(on) {
    this.bgmOn = on; try { localStorage.setItem('suika_bgm', on ? '1' : '0'); } catch (_) {}
    try { if (this.bgm && this.ctx) this.bgm.gain.setTargetAtTime(on ? .5 : 0.0001, this.ctx.currentTime, .08); } catch (_) {}
  },
  setSe(on) { this.seOn = on; try { localStorage.setItem('suika_se', on ? '1' : '0'); } catch (_) {} },
};

// ===== スコアランキング（オンライン共有 & ローカルフォールバック・TOP 10） =====
let lastRankEntryId = null;
let remoteRanking = null;
let rankingMode = 'local'; // 'online' | 'loading' | 'local'

function hasRemoteApi() {
  return typeof RANKING_API_URL === 'string' && /^https?:\/\//i.test(RANKING_API_URL.trim());
}

function sanitizeNickname(raw) {
  return String(raw || '').replace(/[\r\n\t\u0000-\u001f]/g, '').trim().slice(0, 10);
}

function getRawNickname() {
  try { return sanitizeNickname(localStorage.getItem(NICK_KEY)); } catch (_) { return ''; }
}

function getNickname() {
  return getRawNickname() || 'ゲスト';
}

function saveNickname(raw) {
  const clean = sanitizeNickname(raw);
  try { localStorage.setItem(NICK_KEY, clean); } catch (_) {}
  const s = document.getElementById('nickStart');
  const r = document.getElementById('nickRank');
  if (s && s.value !== clean) s.value = clean;
  if (r && r.value !== clean) r.value = clean;
  return clean || 'ゲスト';
}

function formatDate(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}/${m}/${day}`;
}

function normalizeRankingList(arr) {
  if (!Array.isArray(arr)) return [];
  return arr
    .filter(x => x && typeof x.score === 'number' && Number.isFinite(x.score) && x.score >= 0)
    .map(x => ({
      id: x.id ? String(x.id) : '',
      name: sanitizeNickname(x.name) || 'ゲスト',
      score: Math.floor(x.score),
      date: typeof x.date === 'string' && x.date ? x.date : formatDate(),
    }))
    .sort((a, b) => b.score - a.score)
    .slice(0, 10);
}

function loadLocalRanking() {
  try {
    const raw = localStorage.getItem(RANK_KEY);
    if (!raw) return [];
    return normalizeRankingList(JSON.parse(raw));
  } catch (_) {
    return [];
  }
}

function loadRanking() {
  return remoteRanking !== null ? remoteRanking : loadLocalRanking();
}

function saveLocalEntry(entry) {
  const list = loadLocalRanking();
  list.push(entry);
  list.sort((a, b) => b.score - a.score);
  const top10 = list.slice(0, 10);
  try { localStorage.setItem(RANK_KEY, JSON.stringify(top10)); } catch (_) {}
  const idx = top10.findIndex(x => x.id === entry.id);
  return idx !== -1 ? idx + 1 : 0;
}

function fetchWithTimeout(url, options = {}, timeoutMs = 8000) {
  if (typeof AbortController === 'undefined') return fetch(url, options);
  const ctrl = new AbortController();
  const tid = setTimeout(() => ctrl.abort(), timeoutMs);
  return fetch(url, Object.assign({}, options, { signal: ctrl.signal }))
    .finally(() => clearTimeout(tid));
}

async function fetchSharedRanking() {
  if (!hasRemoteApi()) {
    rankingMode = 'local';
    updateRankBadge();
    return loadLocalRanking();
  }
  rankingMode = 'loading';
  updateRankBadge();
  try {
    const base = RANKING_API_URL.trim();
    const sep = base.includes('?') ? '&' : '?';
    const res = await fetchWithTimeout(`${base}${sep}t=${Date.now()}`, {
      method: 'GET',
      mode: 'cors',
      redirect: 'follow',
      cache: 'no-store',
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    const rawList = Array.isArray(data) ? data : (data && Array.isArray(data.top10) ? data.top10 : null);
    if (!rawList) throw new Error('Invalid payload');
    remoteRanking = normalizeRankingList(rawList);
    rankingMode = 'online';
    updateRankBadge();
    return remoteRanking;
  } catch (_) {
    // 通信エラー・オフライン時はローカルランキングへ自動フォールバック
    remoteRanking = null;
    rankingMode = 'local';
    updateRankBadge();
    return loadLocalRanking();
  }
}

async function submitScoreToRanking(sc) {
  lastRankEntryId = null;
  if (!(sc > 0)) return { rank: 0, online: false };
  const entry = {
    id: Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6),
    name: getNickname(),
    score: Math.floor(sc),
    date: formatDate(new Date()),
  };
  const localRank = saveLocalEntry(entry);
  if (localRank > 0) lastRankEntryId = entry.id;

  if (!hasRemoteApi()) {
    rankingMode = 'local';
    updateRankBadge();
    return { rank: localRank, online: false };
  }

  try {
    // CORSプリフライトを発生させないよう Content-Type: text/plain でJSON文字列をPOST
    const res = await fetchWithTimeout(RANKING_API_URL.trim(), {
      method: 'POST',
      mode: 'cors',
      redirect: 'follow',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(entry),
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    if (data && Array.isArray(data.top10)) {
      remoteRanking = normalizeRankingList(data.top10);
      rankingMode = 'online';
      updateRankBadge();
      const idx = remoteRanking.findIndex(x => x.id === entry.id);
      const sharedRank = idx !== -1 ? idx + 1 : (typeof data.rank === 'number' && data.rank >= 1 && data.rank <= 10 ? data.rank : 0);
      lastRankEntryId = sharedRank > 0 ? entry.id : null;
      return { rank: sharedRank, online: true };
    }
    throw new Error('Invalid response');
  } catch (_) {
    remoteRanking = null;
    rankingMode = 'local';
    updateRankBadge();
    return { rank: localRank, online: false };
  }
}

// ===== DOM / キャンバス =====
const $ = id => document.getElementById(id);
const canvas = $('game'), ctx = canvas.getContext('2d'), stage = $('stage');
let dpr = 1, scale = 1, offX = 0, offY = 0;
let cache = [];
let curLvl = null, nextLvl = null;

function buildCache() {
  const ps = Math.max(0.5, scale * dpr);
  cache = FRUITS.map((f, l) => {
    const size = f.r * 2.8, c = document.createElement('canvas');
    c.width = c.height = Math.max(4, Math.ceil(size * ps));
    const g = c.getContext('2d');
    const actualPs = c.width / size;
    g.scale(actualPs, actualPs); g.translate(size / 2, size / 2);
    drawFruit(g, l, f.r);
    return c;
  });
}

let lastSize = '';
function resize() {
  dpr = Math.min(window.devicePixelRatio || 1, 3);
  const w = Math.floor(stage.clientWidth), h = Math.floor(stage.clientHeight);
  if (w < 10 || h < 10) return;
  const key = w + 'x' + h + '@' + dpr;
  if (key === lastSize) return;
  lastSize = key;
  canvas.style.width = w + 'px'; canvas.style.height = h + 'px';
  canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
  scale = Math.min(canvas.width / VIEW_W, canvas.height / VIEW_H) / dpr;
  offX = Math.round((w - VIEW_W * scale) / 2 * dpr) / dpr;
  offY = Math.round((h - VIEW_H * scale) / 2 * dpr) / dpr;
  buildCache(); drawNext(); drawRing();
}

function drawNext() {
  const c = $('next'), g = c.getContext('2d');
  g.setTransform(1, 0, 0, 1, 0, 0); g.clearRect(0, 0, c.width, c.height);
  if (nextLvl == null) return;
  const r = FRUITS[nextLvl].r, s = 34 / Math.max(r, 20);
  g.save(); g.translate(60, 66); g.scale(s, s); drawFruit(g, nextLvl, r); g.restore();
}
let ringSuika = { x: 0, y: 0, r: 18 };
let ringPeach = { x: 0, y: 0, r: 14 };
function drawRing() {
  const c = $('ring'), w = Math.floor(c.clientWidth), h = Math.floor(c.clientHeight);
  if (w < 24 || h < 16) return;
  const d = Math.min(window.devicePixelRatio || 1, 3);
  c.width = Math.round(w * d); c.height = Math.round(h * d);
  const g = c.getContext('2d');
  g.setTransform(d, 0, 0, d, 0, 0);
  g.clearRect(0, 0, w, h);
  const sizes = FRUITS.map((_, i) => 6 + i * 1.15);
  const total = sizes.reduce((a, b) => a + b * 2, 0), gap = Math.max(1, (w - total) / 12);
  g.save();
  g.strokeStyle = cherryMode ? 'rgba(224,99,119,.6)' : 'rgba(200,146,90,.5)';
  g.lineWidth = 2; g.setLineDash([3, 3]);
  g.beginPath(); g.ellipse(w / 2, h / 2, Math.max(2, w / 2 - 4), Math.max(2, h / 2 - 4), 0, 0, TAU); g.stroke();
  g.restore();
  let x = gap;
  sizes.forEach((r, i) => {
    x += r;
    const cy = h / 2 + 2;
    if (i === PEACH_IDX) ringPeach = { x, y: cy, r };
    if (i === FRUITS.length - 1) ringSuika = { x, y: cy, r };
    g.save(); g.translate(x, cy);
    if (shakeRemaining > 0 && i === PEACH_IDX) {
      g.fillStyle = 'rgba(255,195,90,.85)'; circ(g, 0, 0, r + 3.6);
    } else if (cherryMode && (i === 0 || i === FRUITS.length - 1)) {
      g.fillStyle = 'rgba(255,150,175,.65)'; circ(g, 0, 0, r + 3.2);
    } else if (curLvl != null && i === curLvl + 1) {
      g.fillStyle = 'rgba(255,220,120,.8)'; circ(g, 0, 0, r + 3);
    }
    const sc = r / FRUITS[i].r;
    g.scale(sc, sc); drawFruit(g, i, FRUITS[i].r); g.restore();
    x += r + gap;
  });
}

// ===== トースト通知 =====
let toastTimer = null;
function showToast(msg) {
  const el = $('toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.add('show');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.classList.remove('show'); }, 2800);
}
function hideToast() {
  const el = $('toast');
  if (!el) return;
  if (toastTimer) { clearTimeout(toastTimer); toastTimer = null; }
  el.classList.remove('show');
}

// ===== 物理エンジン =====
const engine = Engine.create({ positionIterations: 10, velocityIterations: 8 });
engine.gravity.y = 1.2;
const world = engine.world;
const wallOpt = { isStatic: true, friction: .2, restitution: .1, label: 'wall' };
Composite.add(world, [
  Bodies.rectangle(IN_L - 50, -200, 100, 1800, wallOpt),
  Bodies.rectangle(IN_R + 50, -200, 100, 1800, wallOpt),
  Bodies.rectangle(VIEW_W / 2, FLOOR + 50, 1200, 100, wallOpt),
]);

function makeFruit(l, x, y, bornTime, dropped, popStart = -1) {
  const b = Bodies.circle(x, y, FRUITS[l].r, {
    restitution: .18, friction: .06, frictionStatic: .4, frictionAir: .008,
    density: .0011, slop: .02, label: 'fruit',
  });
  b.fruit = l; b.born = bornTime; b.dropped = dropped; b.merging = false; b.popT = popStart;
  Composite.add(world, b);
  return b;
}

// ===== ゲーム状態 =====
const initialTop = loadRanking()[0];
let score = 0;
let best = Math.max(+(localStorage.getItem('suika_best') || 0), initialTop ? initialTop.score : 0);
let startBest = best;
let cooldownUntil = 0, aimX = VIEW_W / 2, aiming = false;
let running = false, over = false, rankOpen = false, giveupOpen = false, overTimer = 0, danger = false;
let mergeQueue = [], particles = [], rings = [], popups = [];
let physicsNow = performance.now();

// 隠し裏技1「オールさくらんぼモード」＆ 隠し裏技2「神シェイク」状態
let cherryMode = false;
let godShakeUsed = false;
let shakeRemaining = 0;     // 残りシェイク時間（ms）
let shakeSafeRemaining = 0; // 残りゲームオーバー無効時間（ms）
let shakeLidBody = null;    // シェイク中の一時的な箱上端のフタ
let shakeBannerTimer = null;

// シンカの輪の長押し状態（スイカ or 桃）
let ringHold = { type: null, pointerId: null, start: 0, holding: false, triggered: false };

const randLvl = () => (cherryMode ? 0 : Math.floor(Math.random() * 5));

function setScore(v) {
  score = v; $('score').textContent = score;
  if (score > best) { best = score; try { localStorage.setItem('suika_best', best); } catch (_) {} }
  $('best').textContent = best;
}

function setCherryMode(on) {
  cherryMode = !!on;
  if (cherryMode) {
    nextLvl = 0;
    drawNext();
    drawRing();
    showToast('🍒 裏技発動！さくらんぼモード');
    Audio.secret(true);
    burst(getCloudX(), CLOUD_Y + 4, 0, false);
  } else {
    drawRing();
    showToast('☁️ さくらんぼモード解除');
    Audio.secret(false);
  }
}

function showShakeBanner() {
  const el = $('shakeBanner');
  if (!el) return;
  el.classList.add('show');
  if (shakeBannerTimer) clearTimeout(shakeBannerTimer);
  shakeBannerTimer = setTimeout(() => { el.classList.remove('show'); }, 2700);
}
function hideShakeBanner() {
  const el = $('shakeBanner');
  if (!el) return;
  if (shakeBannerTimer) { clearTimeout(shakeBannerTimer); shakeBannerTimer = null; }
  el.classList.remove('show');
}

function ensureShakeLid(enable) {
  if (enable) {
    if (!shakeLidBody) {
      // 箱の上端(BOX_TOP)に見えないフタを設置して飛び出しを完全防止
      shakeLidBody = Bodies.rectangle(VIEW_W / 2, BOX_TOP - 46, VIEW_W + 240, 100, {
        isStatic: true, friction: 0.04, restitution: 0.45, label: 'lid',
      });
      Composite.add(world, shakeLidBody);
    }
  } else if (shakeLidBody) {
    Composite.remove(world, shakeLidBody);
    shakeLidBody = null;
  }
}

function startGodShake() {
  if (shakeRemaining > 0) return;
  godShakeUsed = true;
  aiming = false;
  shakeRemaining = SHAKE_DURATION;
  shakeSafeRemaining = SHAKE_SAFE_MS;
  danger = false;
  overTimer = 0;

  // フタより上に浮いている落下直後のフルーツがあれば箱内側へ安全に収めてからフタを閉じる
  for (const b of Composite.allBodies(world)) {
    if (b.label !== 'fruit') continue;
    const r = FRUITS[b.fruit].r;
    if (b.position.y < BOX_TOP + 6 + r) {
      Body.setPosition(b, {
        x: Math.max(IN_L + r, Math.min(IN_R - r, b.position.x)),
        y: BOX_TOP + 6 + r,
      });
      Body.setVelocity(b, { x: b.velocity.x || 0, y: Math.max(0, b.velocity.y || 0) });
    }
  }
  ensureShakeLid(true);
  showShakeBanner();
  Audio.godShake();
  drawRing();
  burst((IN_L + IN_R) / 2, (BOX_TOP + FLOOR) / 2, 7, true);
}

function endGodShake() {
  shakeRemaining = 0;
  ensureShakeLid(false);
  drawRing();
}

function applyGodShakeStep() {
  const el = SHAKE_DURATION - shakeRemaining; // 0..3000ms
  const prog = Math.max(0, Math.min(1, el / SHAKE_DURATION));
  // 終了直前0.35秒はなめらかに減衰させて自然に落ち着かせる
  const intensity = prog < 0.88 ? 1 : Math.max(0, (1 - prog) / 0.12);
  const cx = (IN_L + IN_R) / 2;
  const cy = (BOX_TOP + FLOOR) / 2 + 12;
  // 前半と後半で渦の回転方向を切り替えてしっかりかき混ぜる
  const dir = el < 1500 ? 1 : -1;
  const waveX = Math.sin(el * 0.043) * 1.2 * intensity;
  const waveY = (Math.cos(el * 0.055) * 1.4 - 0.5) * intensity;

  for (const b of Composite.allBodies(world)) {
    if (b.label !== 'fruit' || b.merging) continue;
    const dx = b.position.x - cx, dy = b.position.y - cy;
    const dist = Math.hypot(dx, dy) || 1;
    // 渦巻き接線ベクトル + 中央へ寄せて合体連鎖を促す向心ベクトル
    const tx = (-dy / dist) * dir, ty = (dx / dist) * dir;
    const pull = Math.min(1, dist / 170) * 0.45;
    const rx = (-dx / dist) * pull, ry = (-dy / dist) * pull;
    const bottomLift = b.position.y > FLOOR - 150 ? -0.7 * intensity : 0;

    let vx = (b.velocity.x || 0) * 0.955 + (tx * 1.38 + rx + waveX) * intensity;
    let vy = (b.velocity.y || 0) * 0.955 + (ty * 1.38 + ry + waveY + bottomLift) * intensity;
    const spd = Math.hypot(vx, vy);
    if (spd > 15.5) { vx = (vx / spd) * 15.5; vy = (vy / spd) * 15.5; }
    Body.setVelocity(b, { x: vx, y: vy });
    Body.setAngularVelocity(b, Math.max(-0.26, Math.min(0.26, (b.angularVelocity || 0) + dir * 0.016 * intensity)));
  }

  // キラキラ星パーティクルを箱内に散りばめる
  if (Math.random() < 0.65 * intensity) {
    const cols = ['#ffe066', '#ffb0c0', '#ffffff', '#ffd166', '#b8f2e6'];
    const px = IN_L + 24 + Math.random() * (IN_R - IN_L - 48);
    const py = BOX_TOP + 24 + Math.random() * (FLOOR - BOX_TOP - 48);
    particles.push({
      x: px, y: py,
      vx: (Math.random() - 0.5) * 2.6,
      vy: (Math.random() - 0.5) * 2.6 - 0.6,
      life: 0, max: 320 + Math.random() * 260,
      col: cols[(Math.random() * cols.length) | 0],
      size: 2.6 + Math.random() * 2.8,
      star: true,
    });
  }
}

function syncGiveupBtn() {
  const btn = $('btnGiveup');
  if (btn) btn.disabled = !(running && !over);
}

function reset() {
  endGodShake();
  shakeSafeRemaining = 0;
  godShakeUsed = false;
  hideShakeBanner();
  Composite.allBodies(world).filter(b => b.label === 'fruit').forEach(b => Composite.remove(world, b));
  particles = []; rings = []; popups = []; mergeQueue = [];
  cherryMode = false;
  cancelRingHold();
  aiming = false;
  lastRankEntryId = null;
  hideToast();
  setScore(0); over = false; overTimer = 0; danger = false;
  curLvl = randLvl(); nextLvl = randLvl(); cooldownUntil = 0; startBest = best;
  drawNext(); drawRing(); syncGiveupBtn();
}

// 衝突コールバックではキュー登録のみ行い、物理ステップ完了後(afterUpdate)でボディ操作を行う
Events.on(engine, 'collisionStart', onCollide);
Events.on(engine, 'collisionActive', onCollide);
Events.on(engine, 'afterUpdate', () => {
  processMerges(physicsNow);
  keepInside();
});

function onCollide(e) {
  if (!running || over) return;
  for (const p of e.pairs) {
    const a = p.bodyA, b = p.bodyB;
    if (!a || !b || a.label !== 'fruit' || b.label !== 'fruit') continue;
    if (a.fruit !== b.fruit || a.merging || b.merging) continue;
    a.merging = b.merging = true; // 排他ロック：3つ同時接触でも二重進化しない
    mergeQueue.push([a, b]);
  }
}

function processMerges(now) {
  if (mergeQueue.length === 0) return;
  const batch = mergeQueue;
  mergeQueue = [];
  for (const [a, b] of batch) {
    if (!Composite.get(world, a.id, 'body') || !Composite.get(world, b.id, 'body')) continue;
    const l = a.fruit;
    let x = (a.position.x + b.position.x) / 2;
    let y = (a.position.y + b.position.y) / 2;
    const vx = ((a.velocity.x || 0) + (b.velocity.x || 0)) * 0.25;
    const vy = ((a.velocity.y || 0) + (b.velocity.y || 0)) * 0.25;
    Composite.remove(world, a);
    Composite.remove(world, b);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;

    if (l >= FRUITS.length - 1) {
      setScore(score + DOUBLE_SUIKA);
      burst(x, y, l, true);
      popups.push({ x, y, text: '+' + DOUBLE_SUIKA, t: 0 });
      Audio.pop(l + 1);
      continue;
    }
    const nl = l + 1, nr = FRUITS[nl].r;
    x = Math.max(IN_L + nr, Math.min(IN_R - nr, x));
    y = Math.min(FLOOR - nr, y);
    if (shakeRemaining > 0) y = Math.max(BOX_TOP + 6 + nr, y);
    const nb = makeFruit(nl, x, y, now - SETTLE_AGE + 500, false, now);
    Body.setVelocity(nb, {
      x: Math.max(-8, Math.min(8, vx)),
      y: Math.max(-8, Math.min(8, vy)),
    });
    setScore(score + FRUITS[nl].score);
    for (const o of Composite.allBodies(world)) {
      if (o.label !== 'fruit' || o === nb || o.merging) continue;
      const dx = o.position.x - x, dy = o.position.y - y;
      const d = Math.hypot(dx, dy);
      const reach = nr + FRUITS[o.fruit].r + 12;
      if (d > 0.001 && d < reach) {
        const k = (1 - d / reach) * 3.0;
        const nvx = Math.max(-10, Math.min(10, (o.velocity.x || 0) + (dx / d) * k));
        const nvy = Math.max(-10, Math.min(10, (o.velocity.y || 0) + (dy / d) * k - k * 0.3));
        Body.setVelocity(o, { x: nvx, y: nvy });
      }
    }
    burst(x, y, nl, false);
    popups.push({ x, y: y - nr * .3, text: '+' + FRUITS[nl].score, t: 0 });
    Audio.pop(nl);
  }
}

// 壁抜け防止
function keepInside() {
  for (const b of Composite.allBodies(world)) {
    if (b.label !== 'fruit') continue;
    const r = FRUITS[b.fruit].r;
    let x = b.position.x, y = b.position.y, vx = b.velocity.x || 0, vy = b.velocity.y || 0, fix = false;
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      x = VIEW_W / 2; y = BOX_TOP + r; vx = 0; vy = 0; fix = true;
    }
    if (x < IN_L + r) { x = IN_L + r; vx = Math.abs(vx) * .2; fix = true; }
    if (x > IN_R - r) { x = IN_R - r; vx = -Math.abs(vx) * .2; fix = true; }
    if (y > FLOOR - r) { y = FLOOR - r; vy = -Math.abs(vy) * .2; fix = true; }
    if (shakeRemaining > 0 && y < BOX_TOP + 6 + r) { y = BOX_TOP + 6 + r; vy = Math.abs(vy) * .35; fix = true; }
    if (fix) { Body.setPosition(b, { x, y }); Body.setVelocity(b, { x: vx, y: vy }); }
  }
}

// ===== 演出 =====
function burst(x, y, l, big) {
  const f = FRUITS[Math.min(l, 10)], n = 10 + l * 2 + (big ? 30 : 0);
  const cols = [f.color, mix(f.color, 40), '#fff6b0', '#ffffff'];
  for (let i = 0; i < n; i++) {
    const a = Math.random() * TAU, s = (1.5 + Math.random() * 3.5) * (big ? 2 : 1) * (1 + l * .05);
    particles.push({
      x, y, vx: Math.cos(a) * s, vy: Math.sin(a) * s - 1, life: 0, max: 400 + Math.random() * 400,
      col: cols[i % 4], size: 2 + Math.random() * (2 + l * .3), star: Math.random() < .35,
    });
  }
  rings.push({ x, y, r: f.r * .6, max: f.r * (big ? 2.5 : 1.5), t: 0 });
}
function star(g, x, y, s, rot) {
  if (!(s > 0) || !Number.isFinite(x) || !Number.isFinite(y)) return;
  g.save(); g.translate(x, y); g.rotate(rot); g.beginPath();
  for (let i = 0; i < 10; i++) { const r = i % 2 ? s * .45 : s, a = i * Math.PI / 5; g.lineTo(Math.sin(a) * r, -Math.cos(a) * r); }
  g.closePath(); g.fill(); g.restore();
}

// ===== 入力（通常落下 & シンカの輪：スイカ5秒長押し／桃5秒長押し裏技） =====
function toWorldX(cx) {
  const r = canvas.getBoundingClientRect();
  return (cx - r.left - offX) / scale;
}
function getCloudX() {
  return aimX - (curLvl != null ? FRUITS[curLvl].r * .2 : 0);
}
function hitRingTarget(target, cx, cy, margin = 0) {
  const c = $('ring');
  if (!c) return false;
  const rect = c.getBoundingClientRect();
  const px = cx - rect.left, py = cy - rect.top;
  return Math.hypot(px - target.x, py - target.y) <= target.r + margin;
}
function clampAim() {
  const r = curLvl != null ? FRUITS[curLvl].r : 15;
  aimX = Math.max(IN_L + r + 1, Math.min(IN_R - r - 1, aimX));
}
function cancelRingHold() {
  ringHold.type = null;
  ringHold.pointerId = null;
  ringHold.start = 0;
  ringHold.holding = false;
  ringHold.triggered = false;
}

$('ringbox').addEventListener('pointerdown', e => {
  if (!running || over || rankOpen || giveupOpen) return;
  Audio.unlock();
  if (hitRingTarget(ringSuika, e.clientX, e.clientY, 9)) {
    // シンカの輪の一番右「スイカ」長押し開始（オールさくらんぼモード）
    ringHold = { type: 'suika', pointerId: e.pointerId, start: performance.now(), holding: true, triggered: false };
    aiming = false;
    e.stopPropagation();
    return;
  }
  if (hitRingTarget(ringPeach, e.clientX, e.clientY, 6)) {
    // シンカの輪の8番目「桃」長押し開始（神シェイク）
    ringHold = { type: 'peach', pointerId: e.pointerId, start: performance.now(), holding: true, triggered: false };
    aiming = false;
    e.stopPropagation();
  }
});

stage.addEventListener('pointerdown', e => {
  if (!running || over || rankOpen || giveupOpen || shakeRemaining > 0) return;
  if (ringHold.pointerId !== null) return;
  Audio.unlock();
  aiming = true;
  aimX = toWorldX(e.clientX);
  clampAim();
});

window.addEventListener('pointermove', e => {
  if (!running || over || rankOpen || giveupOpen) return;
  if (ringHold.pointerId !== null && e.pointerId === ringHold.pointerId) {
    if (ringHold.holding) {
      const target = ringHold.type === 'suika' ? ringSuika : ringPeach;
      if (!hitRingTarget(target, e.clientX, e.clientY, 14)) {
        // 5秒未満で指が対象フルーツから外れたらカウントをリセット
        ringHold.holding = false;
        ringHold.start = 0;
      }
    }
    return;
  }
  if (shakeRemaining > 0) return;
  if (aiming || (e.pointerType === 'mouse' && ringHold.pointerId === null)) {
    aimX = toWorldX(e.clientX);
    clampAim();
  }
});

window.addEventListener('pointerup', e => {
  if (ringHold.pointerId !== null && e.pointerId === ringHold.pointerId) {
    cancelRingHold();
    return; // 長押し解除時はフルーツを誤落下させない
  }
  if (aiming) { aiming = false; if (shakeRemaining <= 0) drop(); }
});

window.addEventListener('pointercancel', e => {
  if (ringHold.pointerId !== null && e.pointerId === ringHold.pointerId) {
    cancelRingHold();
    return;
  }
  aiming = false;
});

window.addEventListener('blur', () => { cancelRingHold(); aiming = false; });
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { cancelRingHold(); aiming = false; }
});
window.addEventListener('contextmenu', e => e.preventDefault());

function drop() {
  const now = performance.now();
  if (!running || over || rankOpen || giveupOpen || shakeRemaining > 0 || ringHold.pointerId !== null || curLvl == null || now < cooldownUntil) return;
  clampAim();
  makeFruit(curLvl, aimX, CLOUD_Y + 22 + FRUITS[curLvl].r, now, true, -1);
  Audio.drop();
  curLvl = null; cooldownUntil = now + COOLDOWN;
}

// iOSのズーム・スクロール抑止（ランキング一覧内の縦スクロールと入力欄操作は許可）
['gesturestart', 'gesturechange', 'dblclick'].forEach(t => document.addEventListener(t, e => e.preventDefault(), { passive: false }));
document.addEventListener('touchmove', e => {
  if (e.target && e.target.closest && (e.target.closest('.rank-list') || e.target.closest('input'))) return;
  e.preventDefault();
}, { passive: false });
let lastTouch = 0;
document.addEventListener('touchend', e => {
  const n = Date.now();
  if (n - lastTouch < 350 && (!e.target || !e.target.closest || !e.target.closest('button, input, label'))) e.preventDefault();
  lastTouch = n;
}, { passive: false });

// ===== ニックネーム欄・ランキングUI・ボタン =====
function initNicknameInputs() {
  const saved = getRawNickname();
  ['nickStart', 'nickRank'].forEach(id => {
    const el = $(id);
    if (!el) return;
    el.value = saved;
    el.addEventListener('input', () => saveNickname(el.value));
    el.addEventListener('change', () => saveNickname(el.value));
    el.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); el.blur(); } });
    el.addEventListener('blur', () => {
      saveNickname(el.value);
      window.scrollTo(0, 0);
      setTimeout(resize, 100);
    });
  });
}

function updateRankBadge() {
  const b = $('rankModeBadge');
  if (!b) return;
  if (rankingMode === 'online') {
    b.textContent = '🌐 共有TOP10';
    b.classList.add('online');
  } else if (rankingMode === 'loading') {
    b.textContent = '更新中...';
    b.classList.remove('online');
  } else {
    b.textContent = '📱 端末内';
    b.classList.remove('online');
  }
}

function renderRanking() {
  const ul = $('rankList');
  if (!ul) return;
  ul.innerHTML = '';
  updateRankBadge();
  const list = loadRanking();
  const medals = ['🥇', '🥈', '🥉'];
  for (let i = 0; i < 10; i++) {
    const item = list[i];
    const li = document.createElement('li');
    li.className = 'rank-row' + (i < 3 ? ' top' + (i + 1) : '') + (!item ? ' empty' : '') + (item && item.id && item.id === lastRankEntryId ? ' current' : '');

    const pos = document.createElement('span');
    pos.className = 'rank-pos' + (i >= 3 ? ' no-medal' : '');
    pos.textContent = i < 3 ? `${medals[i]} ${i + 1}位` : `${i + 1}位`;

    const nm = document.createElement('span');
    nm.className = 'rank-name';
    nm.textContent = item ? (item.name || 'ゲスト') : '---';

    const sc = document.createElement('span');
    sc.className = 'rank-score';
    sc.textContent = item ? item.score.toLocaleString('ja-JP') : '---';

    li.appendChild(pos);
    li.appendChild(nm);

    if (item && item.id && item.id === lastRankEntryId) {
      const badge = document.createElement('span');
      badge.className = 'rank-new';
      badge.textContent = 'NEW';
      li.appendChild(badge);
    }

    li.appendChild(sc);

    const dt = document.createElement('span');
    dt.className = 'rank-date';
    dt.textContent = item ? item.date : '----/--/--';
    li.appendChild(dt);

    ul.appendChild(li);
  }
}

function openRanking() {
  Audio.unlock();
  cancelRingHold();
  aiming = false;
  renderRanking();
  rankOpen = true;
  $('rankOverlay').classList.add('show');
  if (hasRemoteApi()) {
    fetchSharedRanking().then(() => { if (rankOpen) renderRanking(); });
  }
}
function closeRanking() {
  if ($('nickRank')) $('nickRank').blur();
  rankOpen = false;
  $('rankOverlay').classList.remove('show');
  last = performance.now();
}

function openGiveup() {
  if (!running || over) return;
  Audio.unlock();
  cancelRingHold();
  aiming = false;
  giveupOpen = true;
  $('giveupOverlay').classList.add('show');
}
function closeGiveup() {
  giveupOpen = false;
  $('giveupOverlay').classList.remove('show');
  last = performance.now();
}

const btnSe = $('btnSe'), btnBgm = $('btnBgm');
const syncBtns = () => { btnSe.classList.toggle('off', !Audio.seOn); btnBgm.classList.toggle('off', !Audio.bgmOn); };
btnSe.onclick = () => { Audio.unlock(); Audio.setSe(!Audio.seOn); syncBtns(); };
btnBgm.onclick = () => { Audio.unlock(); Audio.setBgm(!Audio.bgmOn); syncBtns(); };
syncBtns();
initNicknameInputs();

$('btnRank').onclick = openRanking;
$('btnOverRank').onclick = openRanking;
$('btnRankClose').onclick = closeRanking;
$('rankOverlay').addEventListener('click', e => { if (e.target === $('rankOverlay')) closeRanking(); });

$('btnGiveup').onclick = openGiveup;
$('btnGiveupCancel').onclick = closeGiveup;
$('btnGiveupOk').onclick = () => { closeGiveup(); gameOver(true); };
$('giveupOverlay').addEventListener('click', e => { if (e.target === $('giveupOverlay')) closeGiveup(); });

$('btnStart').onclick = () => {
  if ($('nickStart')) saveNickname($('nickStart').value);
  Audio.unlock();
  $('startOverlay').classList.remove('show');
  running = true;
  reset();
};
$('btnRetry').onclick = () => { Audio.unlock(); closeRanking(); closeGiveup(); $('overOverlay').classList.remove('show'); running = true; reset(); };

function updateRankInBanner(rank) {
  const rankEl = $('rankInMsg');
  if (!rankEl) return;
  if (rank >= 1 && rank <= 10) {
    rankEl.textContent = `🏆 ${rank}位にランクイン！`;
    rankEl.classList.add('show');
  } else {
    rankEl.textContent = '';
    rankEl.classList.remove('show');
  }
}

function gameOver(immediate = false) {
  if (over) return;
  over = true;
  endGodShake();
  shakeSafeRemaining = 0;
  hideShakeBanner();
  cancelRingHold();
  aiming = false;
  syncGiveupBtn();
  Audio.over();
  const finalSc = score;
  $('finalScore').textContent = finalSc.toLocaleString('ja-JP');
  $('finalBest').textContent = best.toLocaleString('ja-JP');
  $('newRecord').classList.toggle('show', finalSc > startBest && finalSc > 0);
  updateRankInBanner(0);

  submitScoreToRanking(finalSc).then(({ rank }) => {
    updateRankInBanner(rank);
    if (rankOpen) renderRanking();
  });

  if (immediate) $('overOverlay').classList.add('show');
  else setTimeout(() => $('overOverlay').classList.add('show'), 900);
}

// ===== 描画 =====
function drawBox(t) {
  ctx.save();
  const gl = ctx.createLinearGradient(IN_L, 0, IN_R, 0);
  gl.addColorStop(0, 'rgba(255,255,255,.55)'); gl.addColorStop(.5, 'rgba(255,248,230,.35)'); gl.addColorStop(1, 'rgba(255,255,255,.5)');
  ctx.fillStyle = gl; ctx.fillRect(IN_L, BOX_TOP, IN_R - IN_L, FLOOR - BOX_TOP);
  ctx.fillStyle = 'rgba(255,255,255,.35)'; ctx.fillRect(IN_L + 14, BOX_TOP + 6, 8, FLOOR - BOX_TOP - 20);
  if (danger) { const a = .5 + .5 * Math.sin(t / 90); ctx.strokeStyle = `rgba(235,40,40,${(.4 + a * .6).toFixed(3)})`; ctx.lineWidth = 3; }
  else { ctx.strokeStyle = 'rgba(200,120,70,.55)'; ctx.lineWidth = 2; }
  ctx.setLineDash([8, 6]); ctx.beginPath(); ctx.moveTo(IN_L, DEAD_Y); ctx.lineTo(IN_R, DEAD_Y); ctx.stroke();
  ctx.restore();
}
function drawFrame() {
  ctx.save();
  const wood = (x, y, w, h) => {
    const g = ctx.createLinearGradient(x, y, x + w, y + h);
    g.addColorStop(0, '#d9a066'); g.addColorStop(.5, '#b97a40'); g.addColorStop(1, '#9c6230');
    ctx.fillStyle = g; rrect(ctx, x, y, w, h, 5); ctx.fill();
    ctx.strokeStyle = 'rgba(90,50,20,.25)'; ctx.lineWidth = 1; ctx.stroke();
  };
  wood(0, BOX_TOP - 6, WALL, FLOOR - BOX_TOP + 18);
  wood(IN_R, BOX_TOP - 6, WALL, FLOOR - BOX_TOP + 18);
  wood(0, FLOOR, VIEW_W, WALL);
  ctx.restore();
}
function drawCloud(x, y, t) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  y += Math.sin(t / 400) * 2;
  ctx.save();
  ctx.save();
  if (cherryMode) {
    ctx.shadowColor = 'rgba(210,55,85,.28)'; ctx.shadowBlur = 7; ctx.shadowOffsetY = 2;
    const cg = ctx.createLinearGradient(x, y - 24, x, y + 20);
    cg.addColorStop(0, '#fff0f3');
    cg.addColorStop(0.55, '#ffc6d2');
    cg.addColorStop(1, '#ffa3b7');
    ctx.fillStyle = cg;
  } else {
    ctx.shadowColor = 'rgba(120,80,40,.25)'; ctx.shadowBlur = 6; ctx.shadowOffsetY = 2;
    ctx.fillStyle = '#fff';
  }
  [[-24, 4, 12], [-10, -6, 16], [8, -8, 17], [24, 2, 13], [0, 6, 15], [-16, 8, 11], [16, 8, 11]].forEach(([dx, dy, r]) => circ(ctx, x + dx, y + dy, r));
  ctx.restore();

  // さくらんぼモード中は頭に小さな葉っぱと茎のワンポイント
  if (cherryMode) {
    stem(ctx, x + 2, y - 22, x + 5, y - 30, x + 11, y - 31, 1.8, '#6a9a2f');
    leaf(ctx, x + 9, y - 30, 9, 3.8, -0.35, '#58b44b');
  }

  ctx.fillStyle = cherryMode ? 'rgba(232,45,80,.5)' : 'rgba(255,140,160,.5)';
  ellip(ctx, x - 13, y + 6, 4.3, 2.7);
  ellip(ctx, x + 13, y + 6, 4.3, 2.7);
  ctx.fillStyle = '#3a2416';
  const blink = (t % 3200) < 120 ? .25 : 1;
  ellip(ctx, x - 7, y + 1, 2, 2.6 * blink);
  ellip(ctx, x + 7, y + 1, 2, 2.6 * blink);
  ctx.strokeStyle = '#3a2416'; ctx.lineWidth = 1.4; ctx.lineCap = 'round';
  ctx.beginPath(); ctx.arc(x, y + 5, 3, .15 * Math.PI, .85 * Math.PI); ctx.stroke();
  ctx.restore();
}
function drawFruitAt(l, x, y, ang, s = 1) {
  const img = cache[l];
  if (!img || !Number.isFinite(x) || !Number.isFinite(y)) return;
  if (!(s > 0.05) || !Number.isFinite(s)) s = 1;
  const r = FRUITS[l].r, size = r * 2.8;
  ctx.save();
  ctx.translate(x, y);
  if (Number.isFinite(ang) && ang !== 0) ctx.rotate(ang);
  if (s !== 1) ctx.scale(s, s);
  ctx.drawImage(img, -size / 2, -size / 2, size, size);
  ctx.restore();
}
const easeBack = k => { const c = 2.2; return 1 + (c + 1) * Math.pow(k - 1, 3) + c * Math.pow(k - 1, 2); };

function render(now, dt) {
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = 1;
  ctx.shadowBlur = 0;
  ctx.shadowOffsetX = 0;
  ctx.shadowOffsetY = 0;
  ctx.setLineDash([]);
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  ctx.setTransform(dpr * scale, 0, 0, dpr * scale, dpr * offX, dpr * offY);
  const holdY = curLvl != null ? CLOUD_Y + 22 + FRUITS[curLvl].r : 0;

  // 神シェイク中は箱と中身をブルブル振動させる
  ctx.save();
  if (shakeRemaining > 0) {
    const k = Math.min(1, shakeRemaining / 350);
    const jx = Math.sin(now * 0.095) * 4.5 * k;
    const jy = Math.cos(now * 0.115) * 4.0 * k;
    ctx.translate(jx, jy);
  }
  drawBox(now);

  // 神シェイク中の渦エフェクト＆上端マジックバリア（見えないフタの可視演出）
  if (shakeRemaining > 0) {
    ctx.save();
    const cx = (IN_L + IN_R) / 2, cy = (BOX_TOP + FLOOR) / 2 + 12;
    const dir = (SHAKE_DURATION - shakeRemaining) < 1500 ? 1 : -1;
    ctx.translate(cx, cy);
    ctx.rotate((now / 140) * dir);
    ctx.strokeStyle = 'rgba(255, 190, 120, 0.35)';
    ctx.lineWidth = 3;
    ctx.setLineDash([18, 14]);
    ctx.beginPath(); ctx.arc(0, 0, 115, 0, TAU); ctx.stroke();
    ctx.beginPath(); ctx.arc(0, 0, 65, 0, TAU); ctx.stroke();
    ctx.restore();

    ctx.save();
    ctx.strokeStyle = 'rgba(255, 180, 90, 0.85)';
    ctx.lineWidth = 4;
    ctx.setLineDash([10, 6]);
    ctx.beginPath(); ctx.moveTo(IN_L, BOX_TOP + 2); ctx.lineTo(IN_R, BOX_TOP + 2); ctx.stroke();
    ctx.restore();
  }

  if (running && !over && shakeRemaining <= 0) {
    ctx.save();
    ctx.strokeStyle = cherryMode ? 'rgba(255,220,230,.92)' : 'rgba(255,255,255,.9)';
    ctx.lineWidth = 1.5; ctx.setLineDash([4, 6]);
    ctx.beginPath(); ctx.moveTo(aimX, curLvl != null ? holdY + FRUITS[curLvl].r : CLOUD_Y + 30); ctx.lineTo(aimX, FLOOR); ctx.stroke();
    ctx.restore();
  }

  for (const b of Composite.allBodies(world)) {
    if (b.label !== 'fruit') continue;
    let s = 1;
    if (b.popT > 0) {
      const k = (now - b.popT) / 220;
      if (k >= 0 && k < 1) s = Math.max(0.2, .55 + .45 * easeBack(k));
      else if (k >= 1) b.popT = -1;
    }
    drawFruitAt(b.fruit, b.position.x, b.position.y, b.angle, s);
  }

  if (rings.length > 0) {
    ctx.save();
    const aliveRings = [];
    for (const r of rings) {
      r.t += dt;
      if (r.t >= 350) continue;
      aliveRings.push(r);
      const k = Math.max(0, Math.min(1, r.t / 350));
      const rad = r.r + (r.max - r.r) * k;
      if (rad > 0) {
        ctx.strokeStyle = `rgba(255,255,255,${((1 - k) * .9).toFixed(3)})`;
        ctx.lineWidth = Math.max(0.5, 4 * (1 - k) + 1);
        ctx.beginPath(); ctx.arc(r.x, r.y, rad, 0, TAU); ctx.stroke();
      }
    }
    rings = aliveRings;
    ctx.restore();
  }

  if (particles.length > 0) {
    ctx.save();
    const aliveParticles = [];
    const stepScale = dt / 16;
    for (const p of particles) {
      p.life += dt;
      if (p.life >= p.max) continue;
      aliveParticles.push(p);
      p.x += p.vx * stepScale; p.y += p.vy * stepScale;
      p.vy += .12 * stepScale; p.vx *= .985;
      const k = Math.max(0, Math.min(1, 1 - p.life / p.max));
      if (k <= 0.002) continue;
      ctx.globalAlpha = k;
      ctx.fillStyle = p.col;
      if (p.star) star(ctx, p.x, p.y, Math.max(0.5, p.size * 1.6), p.life / 100);
      else circ(ctx, p.x, p.y, Math.max(0.2, p.size * k));
    }
    particles = aliveParticles;
    ctx.restore();
  }

  if (popups.length > 0) {
    ctx.save();
    ctx.font = '900 22px "Hiragino Maru Gothic ProN", sans-serif';
    ctx.textAlign = 'center';
    ctx.lineJoin = 'round';
    const alivePopups = [];
    for (const p of popups) {
      p.t += dt;
      if (p.t >= 800) continue;
      alivePopups.push(p);
      const k = Math.max(0, Math.min(1, p.t / 800));
      ctx.globalAlpha = 1 - k;
      ctx.lineWidth = 4; ctx.strokeStyle = '#fff'; ctx.fillStyle = '#e8682a';
      ctx.strokeText(p.text, p.x, p.y - k * 30);
      ctx.fillText(p.text, p.x, p.y - k * 30);
    }
    popups = alivePopups;
    ctx.restore();
  }

  drawFrame();
  ctx.restore(); // 箱振動トランスフォーム終了

  if (curLvl != null && !over && shakeRemaining <= 0) drawFruitAt(curLvl, aimX, holdY, 0);
  drawCloud(getCloudX(), CLOUD_Y, now);
}

// ===== メインループ =====
let last = performance.now(), acc = 0, prevCur = -2, frameCount = 0;
function loop(now) {
  if (!Number.isFinite(now)) now = performance.now();
  const dt = Math.max(0, Math.min(50, now - last));
  last = now;
  if (running && !over && !rankOpen && !giveupOpen) {
    // シンカの輪5秒長押し判定（スイカ：オールさくらんぼ / 桃：神シェイク）
    if (ringHold.holding && !ringHold.triggered && ringHold.start > 0) {
      const elapsed = performance.now() - ringHold.start;
      if (ringHold.type === 'suika' && elapsed >= CHERRY_HOLD_MS) {
        ringHold.triggered = true;
        setCherryMode(!cherryMode);
      } else if (ringHold.type === 'peach' && elapsed >= SHAKE_HOLD_MS) {
        ringHold.triggered = true;
        if (godShakeUsed) {
          showToast('🍑 神シェイクはこのゲームで使用済みです');
          Audio.denied();
        } else {
          startGodShake();
        }
      }
    }

    if (shakeRemaining > 0) {
      shakeRemaining = Math.max(0, shakeRemaining - dt);
      if (shakeRemaining <= 0) endGodShake();
    }
    if (shakeSafeRemaining > 0) {
      shakeSafeRemaining = Math.max(0, shakeSafeRemaining - dt);
    }

    acc = Math.min(acc + dt, STEP * 4);
    while (acc >= STEP) {
      physicsNow = now;
      if (shakeRemaining > 0) applyGodShakeStep();
      Engine.update(engine, STEP);
      acc -= STEP;
    }
    if (curLvl == null && now >= cooldownUntil) { curLvl = nextLvl; nextLvl = randLvl(); clampAim(); drawNext(); }

    // ゲームオーバー判定（神シェイク3秒＋直後2秒の計5秒間は一時停止）
    if (shakeSafeRemaining > 0) {
      danger = false;
      overTimer = 0;
    } else {
      let isOver = false;
      for (const b of Composite.allBodies(world)) {
        if (b.label !== 'fruit' || b.merging) continue;
        if (now - b.born > SETTLE_AGE && b.position.y - FRUITS[b.fruit].r < DEAD_Y) { isOver = true; break; }
      }
      danger = isOver;
      overTimer = isOver ? overTimer + dt : 0;
      if (overTimer > OVER_LIMIT) gameOver(false);
    }
  }
  if (curLvl !== prevCur) { prevCur = curLvl; drawRing(); }
  render(now, (rankOpen || giveupOpen) ? 0 : dt);
  frameCount++;
}

function safeLoop(now) {
  requestAnimationFrame(safeLoop);
  try { loop(now); } catch (err) { console.error('Loop error:', err); }
}

const onResize = () => { resize(); setTimeout(resize, 350); };
window.addEventListener('resize', onResize);
window.addEventListener('orientationchange', onResize);
if (window.visualViewport) visualViewport.addEventListener('resize', onResize);
if (window.ResizeObserver) new ResizeObserver(() => resize()).observe(stage);
$('best').textContent = best;
nextLvl = randLvl();
syncGiveupBtn();
resize();
// 起動時に共有ランキング（RANKING_API_URL設定時）を事前取得
if (hasRemoteApi()) {
  fetchSharedRanking().then(() => { if (rankOpen) renderRanking(); });
}
requestAnimationFrame(safeLoop);

// テスト・デバッグ用フック
window.__suika = {
  engine, FRUITS,
  makeFruit: (l, x, y) => makeFruit(l, x, y, performance.now() - 5000, false, performance.now()),
  loadRanking,
  get score() { return score; },
  get over() { return over; },
  get cherryMode() { return cherryMode; },
  get godShakeUsed() { return godShakeUsed; },
  get shaking() { return shakeRemaining > 0; },
  get suikaHolding() { return ringHold.holding && ringHold.type === 'suika'; },
  get peachHolding() { return ringHold.holding && ringHold.type === 'peach'; },
  get nextLvl() { return nextLvl; },
  get curLvl() { return curLvl; },
  get frames() { return frameCount; },
  get particles() { return particles.length; },
  getRingSuikaScreenPos() {
    const r = $('ring').getBoundingClientRect();
    return { x: r.left + ringSuika.x, y: r.top + ringSuika.y };
  },
  getRingPeachScreenPos() {
    const r = $('ring').getBoundingClientRect();
    return { x: r.left + ringPeach.x, y: r.top + ringPeach.y };
  },
  ctx, canvas,
};

if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' })
    .then(reg => { reg.update().catch(() => {}); })
    .catch(() => {});
}
})();
