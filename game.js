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
const COOLDOWN = 450, MULTI_COOLDOWN = 600, OVER_LIMIT = 2500, SETTLE_AGE = 1200;
const MIRROR_BALLS = 100, MELON_LEVEL = 9; // メロン = 10段階目（0始まりで9）
const RANK_KEY = 'suika_ranking_v1';
const MATCH_KEY = 'suika_matches_v1';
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
  countdown(go) {
    try {
      if (!this.ctx || !this.seOn) return;
      const t = this.ctx.currentTime;
      if (go) {
        [523.25, 659.25, 783.99, 1046.5].forEach((f, i) => this.tone(f, t + i * 0.03, 0.35, 'triangle', 0.18));
      } else {
        this.tone(587.33, t, 0.14, 'triangle', 0.2);
      }
    } catch (_) {}
  },
  charge() {
    try {
      if (!this.ctx || !this.seOn) return;
      const t = this.ctx.currentTime;
      [659.25, 880, 1174.66].forEach((f, i) => this.tone(f, t + i * 0.05, 0.2, 'triangle', 0.15));
    } catch (_) {}
  },
  attackSend() {
    try {
      if (!this.ctx || !this.seOn) return;
      const t = this.ctx.currentTime;
      this.tone(320, t, 0.18, 'sawtooth', 0.1, 960);
      this.tone(880, t + 0.08, 0.18, 'triangle', 0.15, 1320);
    } catch (_) {}
  },
  incoming() {
    try {
      if (!this.ctx || !this.seOn) return;
      const t = this.ctx.currentTime;
      this.tone(740, t, 0.12, 'triangle', 0.2, 520);
      this.tone(740, t + 0.15, 0.16, 'triangle', 0.2, 440);
    } catch (_) {}
  },
  win() {
    try {
      if (!this.ctx || !this.seOn) return;
      const t = this.ctx.currentTime;
      [523.25, 659.25, 783.99, 1046.5, 1318.5].forEach((f, i) => {
        this.tone(f, t + i * 0.08, 0.35, 'triangle', 0.18);
      });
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

// ===== モード別スコアランキング（オンライン共有 & ローカルフォールバック・TOP 100） =====
const MAX_RANK = 100;
const SEED_MODE_KEY = 'suika_100balls_seedmode';
const SOLO_MODES = {
  normal: {
    key: 'normal',
    name: '🍉 ノーマル',
    short: 'ノーマル',
    pill: '🍉 ノーマル',
    rankKey: RANK_KEY,
    bestKey: 'suika_best',
  },
  '100balls': {
    key: '100balls',
    name: '🎯 100球チャレンジ',
    short: '100球',
    pill: '🎯 100球',
    rankKey: 'suika_ranking_100balls',
    bestKey: 'suika_best_100balls',
  },
  timelimit: {
    key: 'timelimit',
    name: '⏱️ タイムリミット（3分）',
    short: '3分',
    pill: '⏱️ 3分',
    rankKey: 'suika_ranking_timelimit',
    bestKey: 'suika_best_timelimit',
  },
};

function normalizeRankMode(m) {
  if (m === '100balls') return '100balls';
  if (m === 'timelimit') return 'timelimit';
  return 'normal';
}

let activeRankMode = 'normal'; // ランキングモーダルで表示中のモードタブ
const lastRankEntryIds = { normal: null, '100balls': null, timelimit: null };
const remoteRankings = { normal: null, '100balls': null, timelimit: null };
const remoteRankingTotals = { normal: null, '100balls': null, timelimit: null };
const rankingModes = { normal: 'local', '100balls': 'local', timelimit: 'local' }; // 'online' | 'loading' | 'local'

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

function formatDateTime(d = new Date()) {
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${formatDate(d)} ${hh}:${mm}`;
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
    .slice(0, MAX_RANK);
}

function loadLocalRanking(mode = 'normal') {
  const m = normalizeRankMode(mode);
  try {
    const raw = localStorage.getItem(SOLO_MODES[m].rankKey);
    if (!raw) return [];
    return normalizeRankingList(JSON.parse(raw));
  } catch (_) {
    return [];
  }
}

function loadRanking(mode = activeRankMode) {
  const m = normalizeRankMode(mode);
  return remoteRankings[m] !== null ? remoteRankings[m] : loadLocalRanking(m);
}

function loadBestForMode(mode = 'normal') {
  const m = normalizeRankMode(mode);
  const topLocal = loadLocalRanking(m)[0];
  let saved = 0;
  try { saved = +(localStorage.getItem(SOLO_MODES[m].bestKey) || 0); } catch (_) {}
  return Math.max(Number.isFinite(saved) ? saved : 0, topLocal ? topLocal.score : 0);
}

function saveBestForMode(mode, val) {
  const m = normalizeRankMode(mode);
  try { localStorage.setItem(SOLO_MODES[m].bestKey, String(Math.max(0, Math.floor(val)))); } catch (_) {}
}

function saveLocalEntry(entry, mode = 'normal') {
  const m = normalizeRankMode(mode);
  const list = loadLocalRanking(m);
  list.push(entry);
  list.sort((a, b) => b.score - a.score);
  const topList = list.slice(0, MAX_RANK);
  try { localStorage.setItem(SOLO_MODES[m].rankKey, JSON.stringify(topList)); } catch (_) {}
  const idx = topList.findIndex(x => x.id === entry.id);
  return idx !== -1 ? idx + 1 : 0;
}

function fetchWithTimeout(url, options = {}, timeoutMs = 8000) {
  if (typeof AbortController === 'undefined') return fetch(url, options);
  const ctrl = new AbortController();
  const tid = setTimeout(() => ctrl.abort(), timeoutMs);
  return fetch(url, Object.assign({}, options, { signal: ctrl.signal }))
    .finally(() => clearTimeout(tid));
}

async function fetchSharedRanking(mode = activeRankMode) {
  const m = normalizeRankMode(mode);
  if (!hasRemoteApi()) {
    rankingModes[m] = 'local';
    if (m === activeRankMode) updateRankBadge();
    return loadLocalRanking(m);
  }
  rankingModes[m] = 'loading';
  if (m === activeRankMode) updateRankBadge();
  try {
    const base = RANKING_API_URL.trim();
    const sep = base.includes('?') ? '&' : '?';
    const res = await fetchWithTimeout(`${base}${sep}mode=${encodeURIComponent(m)}&t=${Date.now()}`, {
      method: 'GET',
      mode: 'cors',
      redirect: 'follow',
      cache: 'no-store',
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    const rawList = Array.isArray(data)
      ? data
      : (data && Array.isArray(data.top100) ? data.top100 : (data && Array.isArray(data.top10) ? data.top10 : null));
    if (!rawList) throw new Error('Invalid payload');
    remoteRankings[m] = normalizeRankingList(rawList);
    remoteRankingTotals[m] = (data && typeof data.total === 'number' && data.total >= remoteRankings[m].length)
      ? Math.floor(data.total)
      : remoteRankings[m].length;
    rankingModes[m] = 'online';
    if (m === activeRankMode) updateRankBadge();
    return remoteRankings[m];
  } catch (_) {
    // 通信エラー・オフライン時はローカルランキングへ自動フォールバック
    remoteRankings[m] = null;
    remoteRankingTotals[m] = null;
    rankingModes[m] = 'local';
    if (m === activeRankMode) updateRankBadge();
    return loadLocalRanking(m);
  }
}

async function submitScoreToRanking(sc, mode = 'normal') {
  const m = normalizeRankMode(mode);
  lastRankEntryIds[m] = null;
  if (!(sc > 0)) return { rank: 0, online: false, mode: m };
  const entry = {
    id: Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6),
    name: getNickname(),
    score: Math.floor(sc),
    date: formatDate(new Date()),
    mode: m,
  };
  const localRank = saveLocalEntry(entry, m);
  if (localRank > 0) lastRankEntryIds[m] = entry.id;

  if (!hasRemoteApi()) {
    rankingModes[m] = 'local';
    if (m === activeRankMode) updateRankBadge();
    return { rank: localRank, online: false, mode: m };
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
    const resList = data && Array.isArray(data.top100) ? data.top100 : (data && Array.isArray(data.top10) ? data.top10 : null);
    if (resList) {
      remoteRankings[m] = normalizeRankingList(resList);
      remoteRankingTotals[m] = (data && typeof data.total === 'number' && data.total >= remoteRankings[m].length)
        ? Math.floor(data.total)
        : remoteRankings[m].length;
      rankingModes[m] = 'online';
      if (m === activeRankMode) updateRankBadge();
      const idx = remoteRankings[m].findIndex(x => x.id === entry.id);
      const sharedRank = idx !== -1 ? idx + 1 : (typeof data.rank === 'number' && data.rank >= 1 && data.rank <= MAX_RANK ? data.rank : 0);
      lastRankEntryIds[m] = sharedRank > 0 ? entry.id : null;
      return { rank: sharedRank, online: true, mode: m };
    }
    throw new Error('Invalid response');
  } catch (_) {
    remoteRankings[m] = null;
    remoteRankingTotals[m] = null;
    rankingModes[m] = 'local';
    if (m === activeRankMode) updateRankBadge();
    return { rank: localRank, online: false, mode: m };
  }
}

// ===== 対戦戦歴（オンライン共有 & ローカル併用・直近100戦） =====
const MAX_MATCHES = 100;
let remoteMatches = null;
let remoteMatchesTotal = null;
let matchMode = 'local'; // 'online' | 'loading' | 'local'
let activeModalTab = 'score'; // 'score' | 'match'
const savedMatchIds = new Set();
const submittedScoreMatchIds = new Set();

function normalizeMatchRecord(r) {
  if (!r || typeof r !== 'object') return null;
  const members = Array.isArray(r.members) ? r.members
    .filter(m => m && typeof m === 'object')
    .map((m, idx) => ({
      rank: Math.max(1, Math.floor(Number(m.rank) || (idx + 1))),
      name: sanitizeNickname(m.name) || 'ゲスト',
      score: Math.max(0, Math.floor(Number(m.score) || 0)),
      alive: !!m.alive,
    }))
    .sort((a, b) => a.rank - b.rank) : [];
  if (members.length === 0) return null;
  const winner = sanitizeNickname(r.winner) || (members[0] ? members[0].name : 'ゲスト');
  return {
    matchId: String(r.matchId || ('m_' + Date.now().toString(36))),
    date: typeof r.date === 'string' && r.date ? r.date : formatDateTime(),
    rule: typeof r.rule === 'string' && r.rule ? r.rule : 'オリジナル',
    ruleKey: typeof r.ruleKey === 'string' ? r.ruleKey : '',
    winner,
    members,
    summary: typeof r.summary === 'string' && r.summary
      ? r.summary
      : members.map(m => `${m.rank}位 ${m.name}(${m.score})`).join(' / '),
  };
}

function mergeMatchLists(primary, secondary) {
  const map = new Map();
  const add = list => {
    (list || []).forEach(raw => {
      const rec = normalizeMatchRecord(raw);
      if (rec && !map.has(rec.matchId)) map.set(rec.matchId, rec);
    });
  };
  add(primary);
  add(secondary);
  return Array.from(map.values())
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))
    .slice(0, MAX_MATCHES);
}

function loadLocalMatches() {
  try {
    const raw = localStorage.getItem(MATCH_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return mergeMatchLists(parsed, []);
  } catch (_) {
    return [];
  }
}

function loadMatches() {
  return remoteMatches !== null ? mergeMatchLists(remoteMatches, loadLocalMatches()) : loadLocalMatches();
}

function saveLocalMatch(rec) {
  const norm = normalizeMatchRecord(rec);
  if (!norm) return null;
  const merged = mergeMatchLists([norm], loadLocalMatches());
  try { localStorage.setItem(MATCH_KEY, JSON.stringify(merged)); } catch (_) {}
  return norm;
}

async function fetchSharedMatches() {
  if (!hasRemoteApi()) {
    matchMode = 'local';
    updateMatchBadge();
    return loadLocalMatches();
  }
  matchMode = 'loading';
  updateMatchBadge();
  try {
    const base = RANKING_API_URL.trim();
    const sep = base.includes('?') ? '&' : '?';
    const res = await fetchWithTimeout(`${base}${sep}type=matches&t=${Date.now()}`, {
      method: 'GET',
      mode: 'cors',
      redirect: 'follow',
      cache: 'no-store',
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    if (!data || !Array.isArray(data.matches)) throw new Error('No matches field');
    remoteMatches = mergeMatchLists(data.matches, []);
    remoteMatchesTotal = (typeof data.total === 'number' && data.total >= remoteMatches.length) ? Math.floor(data.total) : remoteMatches.length;
    matchMode = 'online';
    updateMatchBadge();
    return loadMatches();
  } catch (_) {
    remoteMatches = null;
    remoteMatchesTotal = null;
    matchMode = 'local';
    updateMatchBadge();
    return loadLocalMatches();
  }
}

async function postMatchHistory(rec, retriesLeft = 1) {
  const norm = saveLocalMatch(rec);
  if (!norm || !hasRemoteApi()) return false;
  try {
    const res = await fetchWithTimeout(RANKING_API_URL.trim(), {
      method: 'POST',
      mode: 'cors',
      redirect: 'follow',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(Object.assign({ type: 'match' }, norm)),
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    if (data && data.ok && Array.isArray(data.matches)) {
      remoteMatches = mergeMatchLists(data.matches, []);
      matchMode = 'online';
      updateMatchBadge();
      if (rankOpen && activeModalTab === 'match') renderMatchHistory();
      return true;
    }
    return false;
  } catch (_) {
    if (retriesLeft > 0) {
      setTimeout(() => { postMatchHistory(norm, retriesLeft - 1); }, 1800);
    }
    return false;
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
  if (nextLvl == null) {
    if (is100BallsActive()) {
      g.fillStyle = '#b48a62';
      g.font = '900 22px system-ui, sans-serif';
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.fillText('ー', 60, 62);
    }
    return;
  }
  const r = FRUITS[nextLvl].r, s = 34 / Math.max(r, 20);
  g.save(); g.translate(60, 66); g.scale(s, s); drawFruit(g, nextLvl, r); g.restore();
}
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
  g.strokeStyle = 'rgba(200,146,90,.5)';
  g.lineWidth = 2; g.setLineDash([3, 3]);
  g.beginPath(); g.ellipse(w / 2, h / 2, Math.max(2, w / 2 - 4), Math.max(2, h / 2 - 4), 0, 0, TAU); g.stroke();
  g.restore();
  let x = gap;
  sizes.forEach((r, i) => {
    x += r;
    const cy = h / 2 + 2;
    g.save(); g.translate(x, cy);
    if (curLvl != null && i === curLvl + 1) {
      g.fillStyle = 'rgba(255,220,120,.8)'; circ(g, 0, 0, r + 3);
    }
    const sc = r / FRUITS[i].r;
    g.scale(sc, sc); drawFruit(g, i, FRUITS[i].r); g.restore();
    x += r + gap;
  });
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
let score = 0;
let best = loadBestForMode('normal');
let startBest = best;
let cooldownUntil = 0, aimX = VIEW_W / 2, aiming = false;
let running = false, over = false, rankOpen = false, giveupOpen = false, victoryPromptOpen = false, homeConfirmOpen = false, overTimer = 0, danger = false;
let mergeQueue = [], particles = [], rings = [], popups = [];
let physicsNow = performance.now();

// ===== 1人プレイ & 対戦モード状態 =====
const TIMELIMIT_MS = 180000; // 3分間（180秒）
let gameMode = 'solo';       // 'solo' | 'multi'
let soloMode = 'normal';     // 'normal' | '100balls' | 'timelimit'
let soloBallsSeedMode = (function () {
  try { return localStorage.getItem(SEED_MODE_KEY) === 'daily' ? 'daily' : 'random'; } catch (_) { return 'random'; }
})();
let soloMelonCelebrated = false;
let melonCutinTimer = null;
let multiRule = 'mirror50';  // 'mirror50' | 'timelimit' | 'attack'
let multiSeed = 1;
let mirrorQueue = [];
let mirrorNextIdx = 0;
let mirrorDropsLeft = MIRROR_BALLS;
let mirrorSettling = false;
let mirrorSettleIdle = 0;
let mirrorSettleTotal = 0;
let countdownActive = false;
let countdownTimers = [];
let multiTimeLeft = TIMELIMIT_MS;
let autoDropLimit = 5000;
let autoDropLeft = 5000;
let attackMerges = 0;
let attackStock = [];
let attackVictoryWon = false;
let battleAlertTimer = null;

const randLvl = () => Math.floor(Math.random() * 5);

function is100BallsActive() {
  return (gameMode === 'multi' && multiRule === 'mirror50') || (gameMode === 'solo' && soloMode === '100balls');
}

function isTimeLimitActive() {
  return (gameMode === 'multi' && multiRule === 'timelimit') || (gameMode === 'solo' && soloMode === 'timelimit');
}

function getDropCooldown() {
  return (gameMode === 'multi' || (gameMode === 'solo' && soloMode === 'timelimit')) ? MULTI_COOLDOWN : COOLDOWN;
}

// 日本時間（JST）の日付文字列（YYYY-MM-DD）を取得
function getJstDateString(d = new Date()) {
  const jst = new Date(d.getTime() + 9 * 60 * 60 * 1000);
  const y = jst.getUTCFullYear();
  const m = String(jst.getUTCMonth() + 1).padStart(2, '0');
  const day = String(jst.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function hashStringToSeed(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return (h % 2147483646) + 1;
}

// シード付き決定的擬似乱数（Mulberry32）：全端末で1球目〜100球目まで完全に同一のツモ順を生成
function createSeededRng(seed) {
  let a = (Math.floor(Number(seed)) || 1) >>> 0;
  return function () {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function buildMirrorQueue(seed) {
  const rng = createSeededRng(seed);
  const q = [];
  for (let i = 0; i < MIRROR_BALLS; i++) {
    q.push(Math.floor(rng() * 5));
  }
  return q;
}

function updateMirrorBarUI() {
  const rem = $('mirrorRemain');
  if (rem) rem.textContent = String(Math.max(0, mirrorDropsLeft));
  const box = $('mirrorBallsBox');
  if (box) box.classList.toggle('low', mirrorDropsLeft <= 10);
  const pill = $('mirrorTargetPill');
  if (pill) {
    if (gameMode === 'multi') {
      pill.innerHTML = '目標：<b>🍈メロン</b>';
    } else if (soloMelonCelebrated) {
      pill.innerHTML = '<b>🍈 メロン達成！</b>';
    } else if (soloBallsSeedMode === 'daily') {
      const mmdd = getJstDateString().slice(5).replace('-', '/');
      pill.innerHTML = `📅 今日のツモ <b>${mmdd}</b>`;
    } else {
      pill.innerHTML = '🎲 <b>ランダムツモ</b>';
    }
  }
}

function showMelonCutin() {
  const el = $('melonCutin');
  if (!el) return;
  el.classList.add('show');
  if (melonCutinTimer) clearTimeout(melonCutinTimer);
  melonCutinTimer = setTimeout(() => { el.classList.remove('show'); }, 3200);
}
function hideMelonCutin() {
  const el = $('melonCutin');
  if (!el) return;
  if (melonCutinTimer) { clearTimeout(melonCutinTimer); melonCutinTimer = null; }
  el.classList.remove('show');
}

function getAutoDropDuration() {
  const sec = multiTimeLeft / 1000;
  if (sec > 120) return 5000; // 残り 3:00〜2:00：約5.0秒
  if (sec > 60) return 3000;  // 残り 2:00〜1:00：約3.0秒
  if (sec > 30) return 1800;  // 残り 1:00〜0:30：約1.8秒
  return 1000;                // 残り 0:30〜0:00：約1.0秒（終盤ラッシュ！）
}

function resetAutoDropGauge() {
  autoDropLimit = getAutoDropDuration();
  autoDropLeft = autoDropLimit;
}

function showBattleAlert(msg) {
  const el = $('battleAlert');
  if (!el) return;
  el.textContent = msg;
  el.classList.add('show');
  if (battleAlertTimer) clearTimeout(battleAlertTimer);
  battleAlertTimer = setTimeout(() => { el.classList.remove('show'); }, 2400);
}
function hideBattleAlert() {
  const el = $('battleAlert');
  if (!el) return;
  if (battleAlertTimer) { clearTimeout(battleAlertTimer); battleAlertTimer = null; }
  el.classList.remove('show');
}

function updateBattleTimerUI() {
  const el = $('battleTimer');
  if (!el) return;
  const totalSec = Math.ceil(Math.max(0, multiTimeLeft) / 1000);
  const m = Math.floor(totalSec / 60);
  const s = String(totalSec % 60).padStart(2, '0');
  el.textContent = `${m}:${s}`;
  el.classList.toggle('warn', totalSec <= 60 && totalSec > 20);
  el.classList.toggle('urgent', totalSec <= 20);
}

function renderAttackBar() {
  const cnt = $('atkCount');
  if (cnt) cnt.textContent = `${attackMerges}/5`;
  const pips = $('atkPips');
  if (pips) {
    const spans = pips.children;
    for (let i = 0; i < spans.length; i++) spans[i].classList.toggle('on', i < attackMerges);
  }
  for (let i = 0; i < 2; i++) {
    const c = $('atkSlot' + i);
    if (!c) continue;
    const slotEl = c.parentElement;
    const g = c.getContext('2d');
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, c.width, c.height);
    const lvl = attackStock[i];
    if (lvl != null) {
      if (slotEl) slotEl.classList.add('filled');
      const r = FRUITS[lvl].r, s = 20 / Math.max(r, 15);
      g.save(); g.translate(32, 34); g.scale(s, s); drawFruit(g, lvl, r); g.restore();
    } else if (slotEl) {
      slotEl.classList.remove('filled');
    }
  }
  const btn = $('btnAttack');
  if (btn) {
    const canFire = gameMode === 'multi' && multiRule === 'attack' && running && !over && !countdownActive && attackStock.length > 0;
    btn.disabled = !canFire;
    btn.classList.toggle('ready', canFire);
  }
}

function onAttackMerge(mergedLvl) {
  if (gameMode !== 'multi' || multiRule !== 'attack') return;
  attackMerges++;
  if (attackMerges >= 5) {
    attackMerges = 0;
    // 2個目が満タンになると古いストックを自動発射してから新ストックを格納
    if (attackStock.length >= 2) fireAttack(true);
    attackStock.push(mergedLvl);
    Audio.charge();
  }
  renderAttackBar();
}

function fireAttack(isAuto = false) {
  if (gameMode !== 'multi' || multiRule !== 'attack' || !running || over || countdownActive) return;
  if (attackStock.length === 0 || !window.SuikaMulti) return;
  const fruitLvl = attackStock.shift();
  renderAttackBar();
  const targetName = SuikaMulti.sendAttack(fruitLvl);
  if (targetName) {
    Audio.attackSend();
    const fname = FRUITS[fruitLvl].name;
    showBattleAlert(isAuto ? `⚡ 自動発射！${targetName}へ${fname}を送った！` : `⚡ ${targetName}へ${fname}をアタック！`);
  }
}

function handleIncomingAttack({ fromName, fruit }) {
  if (gameMode !== 'multi' || multiRule !== 'attack' || !running || over) return;
  const lvl = Math.max(0, Math.min(FRUITS.length - 1, fruit));
  const r = FRUITS[lvl].r;
  const minX = IN_L + r + 8;
  const maxX = Math.max(minX, IN_R - r - 8);
  const dropX = minX + Math.random() * (maxX - minX);
  const now = performance.now();
  makeFruit(lvl, dropX, CLOUD_Y + 24 + r, now, true, now);
  burst(dropX, CLOUD_Y + 24 + r, lvl, false);
  Audio.incoming();
  showBattleAlert(`⚠️ ${fromName}から${FRUITS[lvl].name}が飛んできた！`);
}

function computeFillPercent(now) {
  let minY = FLOOR;
  for (const b of Composite.allBodies(world)) {
    if (b.label !== 'fruit' || b.merging) continue;
    if (now - b.born <= SETTLE_AGE * 0.7) continue;
    const topY = b.position.y - FRUITS[b.fruit].r;
    if (topY < minY) minY = topY;
  }
  const pct = ((FLOOR - minY) / (FLOOR - DEAD_Y)) * 100;
  return Math.max(0, Math.min(100, Math.round(pct)));
}

function setScore(v) {
  score = v; $('score').textContent = score;
  if (gameMode === 'solo' && score > best) {
    best = score;
    saveBestForMode(soloMode, best);
  }
  $('best').textContent = best;
}

function syncGiveupBtn() {
  const btn = $('btnGiveup');
  if (btn) btn.disabled = !(running && !over && !countdownActive);
}

function applyModeClasses() {
  const isMulti = gameMode === 'multi';
  const isSolo = !isMulti;
  document.body.classList.toggle('multi-active', isMulti);
  document.body.classList.toggle('multi-mirror50', isMulti && multiRule === 'mirror50');
  document.body.classList.toggle('multi-timelimit', isMulti && multiRule === 'timelimit');
  document.body.classList.toggle('multi-attack', isMulti && multiRule === 'attack');
  document.body.classList.toggle('solo-100balls', isSolo && soloMode === '100balls');
  document.body.classList.toggle('solo-timelimit', isSolo && soloMode === 'timelimit');
  const pill = $('soloModePill');
  if (pill) pill.textContent = SOLO_MODES[soloMode] ? SOLO_MODES[soloMode].pill : '🍉 ノーマル';
  const tag = $('battleRuleTag');
  if (tag && window.SuikaMulti) {
    tag.textContent = isMulti && SuikaMulti.RULES[multiRule] ? SuikaMulti.RULES[multiRule].name : '';
  }
  // レイアウト高さ変更に合わせてCanvasを即再計算
  lastSize = '';
  resize();
}

function reset() {
  Composite.allBodies(world).filter(b => b.label === 'fruit').forEach(b => Composite.remove(world, b));
  particles = []; rings = []; popups = []; mergeQueue = [];
  aiming = false;
  if (gameMode === 'solo') {
    best = loadBestForMode(soloMode);
    lastRankEntryIds[soloMode] = null;
  } else {
    lastRankEntryIds.normal = null;
  }
  multiTimeLeft = TIMELIMIT_MS;
  attackMerges = 0;
  attackStock = [];
  attackVictoryWon = false;
  soloMelonCelebrated = false;
  victoryPromptOpen = false;
  mirrorSettling = false;
  mirrorSettleIdle = 0;
  mirrorSettleTotal = 0;
  hideBattleAlert();
  hideMelonCutin();
  if ($('spectateBanner')) $('spectateBanner').classList.remove('show');
  if ($('victoryBanner')) $('victoryBanner').classList.remove('show');
  if ($('victoryOverlay')) $('victoryOverlay').classList.remove('show');
  setScore(0); over = false; overTimer = 0; danger = false;
  if (is100BallsActive()) {
    const seed = gameMode === 'multi'
      ? multiSeed
      : (soloBallsSeedMode === 'daily'
        ? hashStringToSeed(getJstDateString())
        : (Math.floor(Math.random() * 2147483646) + 1));
    mirrorQueue = buildMirrorQueue(seed);
    mirrorDropsLeft = MIRROR_BALLS;
    curLvl = mirrorQueue[0];
    nextLvl = mirrorQueue[1];
    mirrorNextIdx = 2;
  } else {
    mirrorQueue = [];
    mirrorDropsLeft = MIRROR_BALLS;
    mirrorNextIdx = 0;
    curLvl = randLvl();
    nextLvl = randLvl();
  }
  cooldownUntil = 0; startBest = best;
  resetAutoDropGauge();
  updateBattleTimerUI();
  updateMirrorBarUI();
  renderAttackBar();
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
      onAttackMerge(FRUITS.length - 1);
      continue;
    }
    const nl = l + 1, nr = FRUITS[nl].r;
    x = Math.max(IN_L + nr, Math.min(IN_R - nr, x));
    y = Math.min(FLOOR - nr, y);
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
    onAttackMerge(nl);
    if (is100BallsActive() && !over) {
      if (mirrorSettling) mirrorSettleIdle = 0;
      if (nl >= MELON_LEVEL) {
        if (gameMode === 'multi' && multiRule === 'mirror50') {
          triggerMirrorMelonWin();
          return;
        } else if (gameMode === 'solo' && soloMode === '100balls' && !soloMelonCelebrated) {
          soloMelonCelebrated = true;
          Audio.win();
          burst(x, y, nl, true);
          updateMirrorBarUI();
          showMelonCutin();
        }
      }
    }
  }
}

function triggerMirrorMelonWin() {
  if (over || gameMode !== 'multi' || multiRule !== 'mirror50') return;
  over = true;
  aiming = false;
  mirrorSettling = false;
  syncGiveupBtn();
  Audio.win();
  showBattleAlert('🍈 メロン達成！一番乗りで勝利！');
  if (window.SuikaMulti) {
    SuikaMulti.reportTargetCleared(score);
    if (SuikaMulti.phase === 'playing') {
      showWaitingOverlay();
      updateWaitSyncStatus('🍈 メロン達成！勝利結果を確定中…', false);
    }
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

// ===== 入力 =====
function toWorldX(cx) {
  const r = canvas.getBoundingClientRect();
  return (cx - r.left - offX) / scale;
}
function getCloudX() {
  return aimX - (curLvl != null ? FRUITS[curLvl].r * .2 : 0);
}
function clampAim() {
  const r = curLvl != null ? FRUITS[curLvl].r : 15;
  aimX = Math.max(IN_L + r + 1, Math.min(IN_R - r - 1, aimX));
}

stage.addEventListener('pointerdown', e => {
  if (e.target && e.target.closest && e.target.closest('#victoryBanner')) return;
  if (!running || over || rankOpen || giveupOpen || countdownActive || victoryPromptOpen || homeConfirmOpen) return;
  Audio.unlock();
  aiming = true;
  aimX = toWorldX(e.clientX);
  clampAim();
});

window.addEventListener('pointermove', e => {
  if (!running || over || rankOpen || giveupOpen || countdownActive || victoryPromptOpen || homeConfirmOpen) return;
  if (aiming || e.pointerType === 'mouse') {
    aimX = toWorldX(e.clientX);
    clampAim();
  }
});

window.addEventListener('pointerup', () => {
  if (aiming) { aiming = false; drop(); }
});

window.addEventListener('pointercancel', () => {
  aiming = false;
});

window.addEventListener('blur', () => { aiming = false; });
document.addEventListener('visibilitychange', () => {
  if (document.hidden) aiming = false;
});
window.addEventListener('contextmenu', e => e.preventDefault());

function drop() {
  const now = performance.now();
  if (!running || over || rankOpen || giveupOpen || countdownActive || victoryPromptOpen || homeConfirmOpen || curLvl == null || now < cooldownUntil) return;
  if (is100BallsActive() && mirrorDropsLeft <= 0) return;
  clampAim();
  makeFruit(curLvl, aimX, CLOUD_Y + 22 + FRUITS[curLvl].r, now, true, -1);
  Audio.drop();
  curLvl = null;
  cooldownUntil = now + getDropCooldown();
  if (is100BallsActive()) {
    mirrorDropsLeft = Math.max(0, mirrorDropsLeft - 1);
    updateMirrorBarUI();
    if (mirrorDropsLeft === 0) {
      mirrorSettling = true;
      mirrorSettleIdle = 0;
      mirrorSettleTotal = 0;
      showBattleAlert('🎯 100球目落下！連鎖が落ち着くと確定…');
    }
  }
  resetAutoDropGauge();
}

// iOSのズーム・スクロール抑止（ランキング一覧・戦歴一覧・入力欄の操作は確実に許可）
function getTouchEl(target) {
  return target && target.nodeType === 1 ? target : (target && target.parentElement ? target.parentElement : null);
}
['gesturestart', 'gesturechange', 'dblclick'].forEach(t => document.addEventListener(t, e => e.preventDefault(), { passive: false }));
document.addEventListener('touchmove', e => {
  const el = getTouchEl(e.target);
  if (el && el.closest && el.closest('.rank-list, .match-list, .match-summary, input')) return;
  e.preventDefault();
}, { passive: false });
let lastTouch = 0;
document.addEventListener('touchend', e => {
  const n = Date.now();
  const el = getTouchEl(e.target);
  if (n - lastTouch < 350 && (!el || !el.closest || !el.closest('button, input, label, .rank-list, .match-list'))) e.preventDefault();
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
  const st = rankingModes[activeRankMode] || 'local';
  if (st === 'online') {
    b.textContent = '🌐 共有TOP100';
    b.classList.add('online');
  } else if (st === 'loading') {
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
  const m = normalizeRankMode(activeRankMode);
  document.querySelectorAll('#rankModeTabs .rmode-tab').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.rmode === m);
  });
  updateRankBadge();
  const list = loadRanking(m);
  const totalCount = remoteRankings[m] !== null && remoteRankingTotals[m] !== null
    ? Math.max(remoteRankingTotals[m], list.length)
    : list.length;
  const meta = $('rankCountMeta');
  if (meta) meta.textContent = `${SOLO_MODES[m].name}：全${totalCount}件中 ${MAX_RANK}位まで表示`;
  const medals = ['🥇', '🥈', '🥉'];
  const displayCount = Math.min(MAX_RANK, Math.max(10, list.length));
  const curId = lastRankEntryIds[m];
  for (let i = 0; i < displayCount; i++) {
    const item = list[i];
    const li = document.createElement('li');
    li.className = 'rank-row' + (i < 3 ? ' top' + (i + 1) : '') + (!item ? ' empty' : '') + (item && item.id && item.id === curId ? ' current' : '');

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

    if (item && item.id && item.id === curId) {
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

function setRankMode(mode) {
  activeRankMode = normalizeRankMode(mode);
  renderRanking();
  if (hasRemoteApi()) {
    const targetMode = activeRankMode;
    fetchSharedRanking(targetMode).then(() => {
      if (rankOpen && activeModalTab === 'score' && activeRankMode === targetMode) renderRanking();
    });
  }
}

function updateMatchBadge() {
  const b = $('matchModeBadge');
  if (!b) return;
  if (matchMode === 'online') {
    b.textContent = '🌐 共有戦歴';
    b.classList.add('online');
  } else if (matchMode === 'loading') {
    b.textContent = '更新中...';
    b.classList.remove('online');
  } else {
    b.textContent = '📱 端末内';
    b.classList.remove('online');
  }
}

function renderMatchHistory() {
  const sumEl = $('matchSummary');
  const ul = $('matchList');
  if (!ul || !sumEl) return;
  updateMatchBadge();
  const list = loadMatches();
  const totalMatches = remoteMatches !== null && remoteMatchesTotal !== null ? Math.max(remoteMatchesTotal, list.length) : list.length;
  const cap = $('matchCaption');
  if (cap) cap.textContent = `全${totalMatches}戦中 最新${MAX_MATCHES}戦まで表示`;

  // ニックネーム別の通算勝利数・勝敗サマリーを集計
  const stats = new Map();
  list.forEach(m => {
    (m.members || []).forEach(mem => {
      const name = mem.name || 'ゲスト';
      const cur = stats.get(name) || { name, wins: 0, losses: 0 };
      if (mem.rank === 1) cur.wins++;
      else cur.losses++;
      stats.set(name, cur);
    });
  });

  sumEl.innerHTML = '';
  const sortedStats = Array.from(stats.values()).sort((a, b) => (b.wins !== a.wins ? b.wins - a.wins : a.losses - b.losses));
  sortedStats.forEach(st => {
    const chip = document.createElement('span');
    chip.className = 'win-chip';
    chip.textContent = `${st.wins > 0 ? '👑 ' : ''}${st.name}`;
    const b = document.createElement('b');
    b.textContent = `${st.wins}勝${st.losses}敗`;
    chip.appendChild(b);
    sumEl.appendChild(chip);
  });

  ul.innerHTML = '';
  if (list.length === 0) {
    const empty = document.createElement('li');
    empty.className = 'match-empty';
    empty.textContent = 'まだ対戦戦歴がありません。みんなで対戦して記録を残そう！';
    ul.appendChild(empty);
    return;
  }

  list.forEach(m => {
    const li = document.createElement('li');
    li.className = 'match-card';

    const head = document.createElement('div');
    head.className = 'mc-head';
    const dt = document.createElement('span');
    dt.className = 'mc-date';
    dt.textContent = m.date;
    const rl = document.createElement('span');
    rl.className = 'mc-rule';
    rl.textContent = m.rule;
    const win = document.createElement('span');
    win.className = 'mc-winner';
    win.textContent = `👑 ${m.winner}`;
    head.appendChild(dt); head.appendChild(rl); head.appendChild(win);

    const memWrap = document.createElement('div');
    memWrap.className = 'mc-members';
    (m.members || []).forEach(mem => {
      const isWin = mem.rank === 1;
      const chip = document.createElement('span');
      chip.className = 'mc-member' + (isWin ? ' win' : '');
      chip.textContent = `${mem.rank}位 ${mem.name} `;
      const sc = document.createElement('b');
      sc.textContent = (mem.score || 0).toLocaleString('ja-JP');
      const res = document.createElement('span');
      res.className = 'mc-res';
      res.textContent = isWin ? '勝' : '敗';
      chip.appendChild(sc);
      chip.appendChild(res);
      memWrap.appendChild(chip);
    });

    li.appendChild(head);
    li.appendChild(memWrap);
    ul.appendChild(li);
  });
}

function setModalTab(tab) {
  activeModalTab = tab === 'match' ? 'match' : 'score';
  const isScore = activeModalTab === 'score';
  if ($('tabScore')) { $('tabScore').classList.toggle('active', isScore); $('tabScore').setAttribute('aria-selected', String(isScore)); }
  if ($('tabMatch')) { $('tabMatch').classList.toggle('active', !isScore); $('tabMatch').setAttribute('aria-selected', String(!isScore)); }
  if ($('panelScore')) $('panelScore').classList.toggle('active', isScore);
  if ($('panelMatch')) $('panelMatch').classList.toggle('active', !isScore);
  if (isScore) {
    const targetMode = activeRankMode;
    renderRanking();
    if (hasRemoteApi()) {
      fetchSharedRanking(targetMode).then(() => {
        if (rankOpen && activeModalTab === 'score' && activeRankMode === targetMode) renderRanking();
      });
    }
  } else {
    renderMatchHistory();
    if (hasRemoteApi()) fetchSharedMatches().then(() => { if (rankOpen && activeModalTab === 'match') renderMatchHistory(); });
  }
}

function openRanking(defaultTab = 'score', defaultMode = null) {
  Audio.unlock();
  aiming = false;
  rankOpen = true;
  if (defaultMode) activeRankMode = normalizeRankMode(defaultMode);
  $('rankOverlay').classList.add('show');
  setModalTab(defaultTab);
}
function closeRanking() {
  if ($('nickRank')) $('nickRank').blur();
  rankOpen = false;
  $('rankOverlay').classList.remove('show');
  last = performance.now();
}

function openGiveup() {
  if (!running || over || countdownActive) return;
  Audio.unlock();
  aiming = false;
  giveupOpen = true;
  const txt = $('giveupText');
  if (txt) {
    txt.innerHTML = gameMode === 'multi'
      ? 'この対戦をギブアップ（脱落）しますか？<br><small class="confirm-note">現在のスコアで終了扱いになります</small>'
      : 'ゲームを終了（ギブアップ）しますか？<br><small class="confirm-note">現在のスコアはランキングに記録されます</small>';
  }
  $('giveupOverlay').classList.add('show');
}
function closeGiveup() {
  giveupOpen = false;
  $('giveupOverlay').classList.remove('show');
  last = performance.now();
}

// ===== 対戦UIレンダリング（ロビー・対戦相手バー・カウントダウン・リザルト） =====
function clearCountdownTimers() {
  countdownTimers.forEach(id => clearTimeout(id));
  countdownTimers = [];
  countdownActive = false;
  if ($('countdownOverlay')) $('countdownOverlay').classList.remove('show');
}

function renderOpponentsBar(opponents) {
  const bar = $('oppBar');
  if (!bar) return;
  bar.innerHTML = '';
  (opponents || []).slice(0, 3).forEach(op => {
    const card = document.createElement('div');
    const isDanger = op.alive && op.fill >= 80;
    card.className = 'opp-card' + (!op.alive ? ' dead' : (isDanger ? ' danger' : ''));

    const top = document.createElement('div');
    top.className = 'opp-top';
    const nm = document.createElement('span');
    nm.className = 'opp-name';
    nm.textContent = op.name || 'ゲスト';
    const st = document.createElement('span');
    st.className = 'opp-state';
    st.textContent = op.alive ? (isDanger ? '⚠️' : '🟢') : '💀';
    top.appendChild(nm);
    top.appendChild(st);

    const mid = document.createElement('div');
    mid.className = 'opp-mid';
    const sc = document.createElement('span');
    sc.className = 'opp-score';
    sc.textContent = (op.score || 0).toLocaleString('ja-JP');
    const meter = document.createElement('div');
    meter.className = 'opp-meter';
    const fill = document.createElement('div');
    fill.className = 'opp-meter-fill' + (op.fill >= 80 ? ' hot' : (op.fill >= 55 ? ' warn' : ''));
    fill.style.width = `${Math.max(4, Math.min(100, op.fill || 0))}%`;
    meter.appendChild(fill);
    mid.appendChild(sc);
    mid.appendChild(meter);

    card.appendChild(top);
    card.appendChild(mid);
    bar.appendChild(card);
  });
}

function renderLobby(snap) {
  if (!snap) return;

  const banner = $('lobbyRoleBanner');
  if (banner) {
    banner.textContent = snap.isHost ? '👑 あなたはホストです' : '🙋 あなたは参加者です';
    banner.classList.toggle('host', !!snap.isHost);
    banner.classList.toggle('guest', !snap.isHost);
  }

  const cnt = $('lobbyCount');
  if (cnt) cnt.textContent = String(snap.players.length);

  const ul = $('lobbyPlayers');
  if (ul) {
    ul.innerHTML = '';
    for (let i = 0; i < 4; i++) {
      const p = snap.players[i];
      const li = document.createElement('li');
      li.className = 'lobby-player' + (p ? (p.isMe ? ' me' : '') : ' empty');
      const nm = document.createElement('span');
      if (p) {
        nm.textContent = p.name;
      } else if (!snap.isHost && !snap.joinedRoom && i === 1) {
        nm.textContent = '🔍 ホストの部屋を探しています…';
      } else {
        nm.textContent = '待機中...';
      }
      li.appendChild(nm);
      if (p) {
        const badges = document.createElement('span');
        badges.className = 'lp-badges';
        if (p.isHost) {
          const b = document.createElement('span'); b.className = 'lp-badge host'; b.textContent = '👑 ホスト';
          badges.appendChild(b);
        }
        if (p.isMe) {
          const b = document.createElement('span'); b.className = 'lp-badge you'; b.textContent = 'あなた';
          badges.appendChild(b);
        }
        li.appendChild(badges);
      }
      ul.appendChild(li);
    }
  }

  document.querySelectorAll('#ruleTabs .rule-tab').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.rule === snap.rule);
    btn.disabled = !snap.isHost;
  });
  const note = $('lobbyRuleNote');
  if (note) note.textContent = snap.isHost ? '（タップして変更）' : '（ホストが選択中）';
  const desc = $('ruleDesc');
  if (desc && snap.ruleInfo) desc.textContent = snap.ruleInfo.desc;

  const startBtn = $('btnMatchStart');
  if (startBtn) {
    startBtn.disabled = !snap.canStart;
    if (!snap.isHost) {
      startBtn.textContent = snap.joinedRoom
        ? 'ホストの開始を待っています...'
        : '🔍 ホストの部屋を探しています…';
    } else if (snap.players.length < 2) {
      startBtn.textContent = '2人以上集まると開始できます';
    } else {
      startBtn.textContent = `対戦スタート！（${snap.players.length}人）`;
    }
  }
}

function runCountdown(onGo) {
  clearCountdownTimers();
  countdownActive = true;
  syncGiveupBtn();
  renderAttackBar();
  const ov = $('countdownOverlay');
  const txt = $('countdownText');
  if (!ov || !txt) { countdownActive = false; onGo(); return; }
  ov.classList.add('show');

  const steps = ['3', '2', '1', 'GO!'];
  steps.forEach((label, idx) => {
    const tid = setTimeout(() => {
      txt.textContent = label;
      txt.style.animation = 'none';
      void txt.offsetWidth;
      txt.style.animation = '';
      Audio.countdown(label === 'GO!');
      if (label === 'GO!') {
        const endId = setTimeout(() => {
          ov.classList.remove('show');
          countdownActive = false;
          last = performance.now();
          resetAutoDropGauge();
          syncGiveupBtn();
          renderAttackBar();
          onGo();
        }, 550);
        countdownTimers.push(endId);
      }
    }, idx * 800);
    countdownTimers.push(tid);
  });
}

function updateWaitSyncStatus(text, isWarn = false) {
  const el = $('waitSyncStatus');
  if (!el) return;
  el.textContent = text;
  el.classList.toggle('warn', !!isWarn);
}

function renderWaitingOverlay(playersList) {
  const ov = $('waitOverlay');
  if (!ov || !ov.classList.contains('show')) return;
  if ($('waitMyScore')) $('waitMyScore').textContent = score.toLocaleString('ja-JP');
  const ul = $('waitList');
  if (!ul) return;
  ul.innerHTML = '';
  const all = playersList || [];
  const opps = all.filter(p => !p.isMe);
  const unfinishedCount = all.filter(p => !p.finished).length;
  opps.forEach(p => {
    const li = document.createElement('li');
    li.className = 'wait-row' + (p.finished ? ' done' : '');
    const nm = document.createElement('span');
    nm.className = 'wait-name';
    nm.textContent = p.name || 'ゲスト';
    const sc = document.createElement('span');
    sc.className = 'wait-score';
    sc.textContent = (p.score || 0).toLocaleString('ja-JP');
    const bg = document.createElement('span');
    bg.className = 'wait-badge ' + (p.finished ? 'done' : 'playing');
    const isAttackSoleWinner = multiRule === 'attack' && !p.finished && unfinishedCount === 1;
    bg.textContent = p.finished ? '終了済' : (isAttackSoleWinner ? '👑 勝利確定' : 'プレイ中');
    li.appendChild(nm); li.appendChild(sc); li.appendChild(bg);
    ul.appendChild(li);
  });
}

function showWaitingOverlay() {
  const ov = $('waitOverlay');
  if (!ov) return;
  ov.classList.add('show');
  updateWaitSyncStatus('🟢 通信中・結果を自動確認中', false);
  if (window.SuikaMulti) renderWaitingOverlay(SuikaMulti.getWaitingSnapshot());
}

function hideWaitingOverlay() {
  if ($('waitOverlay')) $('waitOverlay').classList.remove('show');
  closeHomeConfirm();
}

function openHomeConfirm() {
  Audio.unlock();
  aiming = false;
  homeConfirmOpen = true;
  if ($('homeConfirmOverlay')) $('homeConfirmOverlay').classList.add('show');
}
function closeHomeConfirm() {
  homeConfirmOpen = false;
  if ($('homeConfirmOverlay')) $('homeConfirmOverlay').classList.remove('show');
  last = performance.now();
}

function openAttackVictoryPrompt() {
  if (gameMode !== 'multi' || over || attackVictoryWon) return;
  attackVictoryWon = true;
  victoryPromptOpen = true;
  aiming = false;
  Audio.win();
  if ($('victoryScore')) $('victoryScore').textContent = score.toLocaleString('ja-JP');
  if ($('victoryOverlay')) $('victoryOverlay').classList.add('show');
}

function finishAsAttackWinner() {
  victoryPromptOpen = false;
  if ($('victoryOverlay')) $('victoryOverlay').classList.remove('show');
  if ($('victoryBanner')) $('victoryBanner').classList.remove('show');
  if (gameMode !== 'multi' || over) return;
  over = true;
  aiming = false;
  syncGiveupBtn();
  renderAttackBar();
  if (window.SuikaMulti) {
    SuikaMulti.reportMyFinish(score, 'win');
    if (SuikaMulti.phase === 'playing') showWaitingOverlay();
  }
}

function showBattleResult({ matchId, rule, ruleInfo, standings, myId, isHost, finishedAt, targetWinnerId, targetWinnerName }) {
  clearCountdownTimers();
  closeGiveup();
  closeHomeConfirm();
  hideWaitingOverlay();
  victoryPromptOpen = false;
  mirrorSettling = false;
  if ($('victoryOverlay')) $('victoryOverlay').classList.remove('show');
  if ($('victoryBanner')) $('victoryBanner').classList.remove('show');
  running = false;
  over = true;
  aiming = false;
  syncGiveupBtn();
  if ($('spectateBanner')) $('spectateBanner').classList.remove('show');
  hideBattleAlert();

  const badge = $('resultRuleBadge');
  if (badge && ruleInfo) badge.textContent = ruleInfo.name;
  const ul = $('resultList');
  if (ul) {
    ul.innerHTML = '';
    const medals = ['🥇', '🥈', '🥉', '4位'];
    (standings || []).forEach((st, idx) => {
      const li = document.createElement('li');
      li.className = 'res-row' + (idx < 3 ? ' r' + (idx + 1) : '') + (st.id === myId ? ' me' : '');
      const pos = document.createElement('span');
      pos.className = 'res-pos';
      pos.textContent = idx < 3 ? `${medals[idx]} ${idx + 1}位` : `${idx + 1}位`;
      const nm = document.createElement('span');
      nm.className = 'res-name';
      nm.textContent = st.name + (st.id === myId ? '（あなた）' : '');
      const sc = document.createElement('span');
      sc.className = 'res-score';
      sc.textContent = (st.score || 0).toLocaleString('ja-JP');
      const isMelonWin = !!(st.targetCleared || (targetWinnerId && st.id === targetWinnerId));
      const tag = document.createElement('span');
      tag.className = 'res-tag' + (isMelonWin || st.alive ? '' : ' dead');
      if (isMelonWin) {
        tag.textContent = '🍈 達成';
      } else if (rule === 'mirror50') {
        tag.textContent = (st.reason === 'balls100' || st.reason === 'balls50') ? '100球完了' : '終了';
      } else if (rule === 'attack') {
        tag.textContent = st.alive ? '生存' : '脱落';
      } else {
        tag.textContent = st.alive ? '完走' : '終了';
      }
      li.appendChild(pos); li.appendChild(nm); li.appendChild(sc); li.appendChild(tag);
      ul.appendChild(li);
    });
  }
  const myRank = (standings || []).findIndex(s => s.id === myId) + 1;
  const title = $('resultTitle');
  if (title) {
    if (rule === 'mirror50' && targetWinnerName) {
      title.textContent = `🍈 ${targetWinnerName}がメロン一番乗りで勝利！`;
    } else {
      title.textContent = myRank === 1 ? '🎉 優勝！1位おめでとう！' : `🏆 対戦リザルト（${myRank || '-'}位）`;
    }
  }
  $('resultOverlay').classList.add('show');

  const safeMatchId = matchId || ('m_' + Date.now().toString(36));

  // 対戦終了時：各自の確定最終スコアを対応モードのTOP 100ランキングへ確実に反映（matchId単位で二重送信防止）
  const myEntry = (standings || []).find(s => s.id === myId);
  if (myEntry && myEntry.score > 0 && !submittedScoreMatchIds.has(safeMatchId)) {
    submittedScoreMatchIds.add(safeMatchId);
    const battleRankMode = rule === 'mirror50' ? '100balls' : (rule === 'timelimit' ? 'timelimit' : 'normal');
    const prevBest = loadBestForMode(battleRankMode);
    if (myEntry.score > prevBest) {
      saveBestForMode(battleRankMode, myEntry.score);
      if (battleRankMode === soloMode) {
        best = myEntry.score;
        $('best').textContent = best;
      }
    }
    submitScoreToRanking(myEntry.score, battleRankMode);
  }

  // 対戦戦歴を保存（matchId重複チェック付き：全端末localStorage保存＋ホストから1回だけGASへPOST）
  if (standings && standings.length > 0 && !savedMatchIds.has(safeMatchId)) {
    savedMatchIds.add(safeMatchId);
    const members = standings.map((s, idx) => ({
      rank: idx + 1,
      name: s.name || 'ゲスト',
      score: Math.max(0, Math.floor(s.score || 0)),
      alive: !!s.alive,
    }));
    const ruleLabel = (ruleInfo && ruleInfo.short) || rule || 'ミラー100球';
    const record = {
      matchId: safeMatchId,
      date: formatDateTime(new Date(finishedAt || Date.now())),
      rule: ruleLabel,
      ruleKey: rule || 'mirror50',
      winner: members[0] ? members[0].name : 'ゲスト',
      members,
      summary: members.map(m => `${m.rank}位 ${m.name}(${m.score})`).join(' / '),
    };
    saveLocalMatch(record);
    if (isHost) {
      postMatchHistory(record, 1);
    }
  }
}

function returnToTitle() {
  clearCountdownTimers();
  closeRanking();
  closeGiveup();
  closeHomeConfirm();
  hideWaitingOverlay();
  hideMelonCutin();
  victoryPromptOpen = false;
  attackVictoryWon = false;
  if ($('victoryOverlay')) $('victoryOverlay').classList.remove('show');
  if ($('victoryBanner')) $('victoryBanner').classList.remove('show');
  if (window.SuikaMulti) SuikaMulti.resetMultiplayerConnection(true);
  gameMode = 'solo';
  running = false;
  over = false;
  if ($('soloOverlay')) $('soloOverlay').classList.remove('show');
  $('roleOverlay').classList.remove('show');
  $('lobbyOverlay').classList.remove('show');
  $('resultOverlay').classList.remove('show');
  $('overOverlay').classList.remove('show');
  if ($('spectateBanner')) $('spectateBanner').classList.remove('show');
  applyModeClasses();
  syncGiveupBtn();
  $('startOverlay').classList.add('show');
}

if (window.SuikaMulti) {
  SuikaMulti.init({
    apiUrl: RANKING_API_URL,
    onLobbyChange: snap => renderLobby(snap),
    onConnChange: (st, msg) => {
      const el = $('lobbyStatus');
      if (el) {
        el.classList.toggle('ok', st === 'ok');
        el.classList.toggle('resetting', st === 'resetting');
        if (msg) {
          el.textContent = msg;
        } else if (st === 'ok') {
          el.textContent = '🟢 接続中';
        } else if (st === 'resetting') {
          el.textContent = '🔄 通信をリセットして再接続中...';
        } else if (st === 'reconnecting') {
          el.textContent = '🟡 通信を再試行中...';
        } else {
          el.textContent = '🟡 接続中...';
        }
      }
      if ($('waitOverlay') && $('waitOverlay').classList.contains('show')) {
        if (st === 'ok') updateWaitSyncStatus('🟢 通信中・結果を自動確認中', false);
        else updateWaitSyncStatus(msg || '🟡 通信を再試行中...', true);
      }
    },
    onMatchStart: info => {
      gameMode = 'multi';
      multiRule = info.rule || 'mirror50';
      multiSeed = (typeof info.seed === 'number' && info.seed > 0) ? Math.floor(info.seed) : 1;
      victoryPromptOpen = false;
      attackVictoryWon = false;
      closeHomeConfirm();
      hideWaitingOverlay();
      if ($('victoryOverlay')) $('victoryOverlay').classList.remove('show');
      if ($('victoryBanner')) $('victoryBanner').classList.remove('show');
      if ($('soloOverlay')) $('soloOverlay').classList.remove('show');
      $('roleOverlay').classList.remove('show');
      $('lobbyOverlay').classList.remove('show');
      $('resultOverlay').classList.remove('show');
      $('overOverlay').classList.remove('show');
      applyModeClasses();
      renderOpponentsBar(info.opponents);
      running = true;
      reset();
      runCountdown(() => {});
    },
    onOpponentsUpdate: opps => renderOpponentsBar(opps),
    onWaitingUpdate: list => renderWaitingOverlay(list),
    onAttackVictory: () => openAttackVictoryPrompt(),
    onForceFinish: reason => {
      if (gameMode !== 'multi' || over) return;
      over = true;
      aiming = false;
      syncGiveupBtn();
      renderAttackBar();
      if (window.SuikaMulti) SuikaMulti.reportMyFinish(score, reason || 'win');
    },
    onIncomingAttack: data => handleIncomingAttack(data),
    onMatchFinish: res => showBattleResult(res),
  });
}

const btnSe = $('btnSe'), btnBgm = $('btnBgm');
const syncBtns = () => { btnSe.classList.toggle('off', !Audio.seOn); btnBgm.classList.toggle('off', !Audio.bgmOn); };
btnSe.onclick = () => { Audio.unlock(); Audio.setSe(!Audio.seOn); syncBtns(); };
btnBgm.onclick = () => { Audio.unlock(); Audio.setBgm(!Audio.bgmOn); syncBtns(); };
syncBtns();
initNicknameInputs();

function refreshSoloSelectorUI() {
  if ($('bestSoloNormal')) $('bestSoloNormal').textContent = loadBestForMode('normal').toLocaleString('ja-JP');
  if ($('bestSolo100')) $('bestSolo100').textContent = loadBestForMode('100balls').toLocaleString('ja-JP');
  if ($('bestSoloTime')) $('bestSoloTime').textContent = loadBestForMode('timelimit').toLocaleString('ja-JP');
  const mmdd = getJstDateString().slice(5).replace('-', '/');
  if ($('dailyDateBadge')) $('dailyDateBadge').textContent = `(${mmdd})`;
  if ($('btnSeedRandom')) $('btnSeedRandom').classList.toggle('active', soloBallsSeedMode === 'random');
  if ($('btnSeedDaily')) $('btnSeedDaily').classList.toggle('active', soloBallsSeedMode === 'daily');
}

function startSoloMode(mode) {
  if ($('nickStart')) saveNickname($('nickStart').value);
  if (window.SuikaMulti) SuikaMulti.resetMultiplayerConnection(true);
  Audio.unlock();
  gameMode = 'solo';
  soloMode = normalizeRankMode(mode);
  if ($('soloOverlay')) $('soloOverlay').classList.remove('show');
  $('startOverlay').classList.remove('show');
  $('overOverlay').classList.remove('show');
  applyModeClasses();
  running = true;
  reset();
}

$('btnRank').onclick = () => openRanking('score', gameMode === 'solo' ? soloMode : 'normal');
$('btnStartRank').onclick = () => { if ($('nickStart')) saveNickname($('nickStart').value); openRanking('score', 'normal'); };
$('btnOverRank').onclick = () => openRanking('score', soloMode);
$('tabScore').onclick = () => setModalTab('score');
$('tabMatch').onclick = () => setModalTab('match');
document.querySelectorAll('#rankModeTabs .rmode-tab').forEach(btn => {
  btn.onclick = () => {
    Audio.unlock();
    setRankMode(btn.dataset.rmode);
  };
});
$('btnRankClose').onclick = closeRanking;
$('rankOverlay').addEventListener('click', e => { if (e.target === $('rankOverlay')) closeRanking(); });

$('btnGiveup').onclick = openGiveup;
$('btnGiveupCancel').onclick = closeGiveup;
$('btnGiveupOk').onclick = () => { closeGiveup(); gameOver(true, 'giveup'); };
$('giveupOverlay').addEventListener('click', e => { if (e.target === $('giveupOverlay')) closeGiveup(); });

$('btnAttack').onclick = () => { Audio.unlock(); fireAttack(false); };

$('btnStart').onclick = () => {
  if ($('nickStart')) saveNickname($('nickStart').value);
  Audio.unlock();
  refreshSoloSelectorUI();
  $('startOverlay').classList.remove('show');
  if ($('soloOverlay')) $('soloOverlay').classList.add('show');
};
$('btnSoloNormal').onclick = () => startSoloMode('normal');
$('btnSolo100').onclick = () => startSoloMode('100balls');
$('btnSoloTime').onclick = () => startSoloMode('timelimit');
$('btnSeedRandom').onclick = () => {
  Audio.unlock();
  soloBallsSeedMode = 'random';
  try { localStorage.setItem(SEED_MODE_KEY, 'random'); } catch (_) {}
  refreshSoloSelectorUI();
};
$('btnSeedDaily').onclick = () => {
  Audio.unlock();
  soloBallsSeedMode = 'daily';
  try { localStorage.setItem(SEED_MODE_KEY, 'daily'); } catch (_) {}
  refreshSoloSelectorUI();
};
$('btnSoloBack').onclick = returnToTitle;
$('btnMulti').onclick = () => {
  if ($('nickStart')) saveNickname($('nickStart').value);
  Audio.unlock();
  $('startOverlay').classList.remove('show');
  $('roleOverlay').classList.add('show');
};
$('btnRoleHost').onclick = () => {
  const nick = $('nickStart') ? saveNickname($('nickStart').value) : getNickname();
  Audio.unlock();
  $('roleOverlay').classList.remove('show');
  $('lobbyOverlay').classList.add('show');
  if (window.SuikaMulti) SuikaMulti.enterAsHost(nick);
};
$('btnRoleGuest').onclick = () => {
  const nick = $('nickStart') ? saveNickname($('nickStart').value) : getNickname();
  Audio.unlock();
  $('roleOverlay').classList.remove('show');
  $('lobbyOverlay').classList.add('show');
  if (window.SuikaMulti) SuikaMulti.enterAsGuest(nick);
};
$('btnRoleBack').onclick = returnToTitle;
document.querySelectorAll('#ruleTabs .rule-tab').forEach(btn => {
  btn.onclick = () => {
    Audio.unlock();
    if (window.SuikaMulti) SuikaMulti.setRule(btn.dataset.rule);
  };
});
$('btnMatchStart').onclick = () => { Audio.unlock(); if (window.SuikaMulti) SuikaMulti.requestStartMatch(); };
$('btnLobbyReset').onclick = () => { Audio.unlock(); if (window.SuikaMulti) SuikaMulti.manualReset(getNickname()); };
$('btnLobbyBack').onclick = returnToTitle;
$('btnRematch').onclick = () => {
  Audio.unlock();
  $('resultOverlay').classList.remove('show');
  $('lobbyOverlay').classList.add('show');
  if (window.SuikaMulti) SuikaMulti.returnToLobby(getNickname());
};
$('btnResultHistory').onclick = () => openRanking('match');
$('btnResultHome').onclick = returnToTitle;
$('btnOverHome').onclick = returnToTitle;

$('btnVictoryFinish').onclick = () => { Audio.unlock(); finishAsAttackWinner(); };
$('btnVictoryBannerFinish').onclick = () => { Audio.unlock(); finishAsAttackWinner(); };
$('btnVictoryContinue').onclick = () => {
  Audio.unlock();
  victoryPromptOpen = false;
  if ($('victoryOverlay')) $('victoryOverlay').classList.remove('show');
  if ($('victoryBanner')) $('victoryBanner').classList.add('show');
  last = performance.now();
};

$('btnWaitResync').onclick = () => {
  Audio.unlock();
  updateWaitSyncStatus('🔄 終了情報を再送・最新状態を確認中...', true);
  if (window.SuikaMulti) SuikaMulti.resyncFinish();
  setTimeout(() => {
    if ($('waitOverlay') && $('waitOverlay').classList.contains('show')) {
      updateWaitSyncStatus('🟢 通信中・結果を自動確認中', false);
    }
  }, 1500);
};
$('btnWaitHome').onclick = openHomeConfirm;
$('btnHomeConfirmCancel').onclick = closeHomeConfirm;
$('btnHomeConfirmOk').onclick = () => { closeHomeConfirm(); returnToTitle(); };
$('homeConfirmOverlay').addEventListener('click', e => { if (e.target === $('homeConfirmOverlay')) closeHomeConfirm(); });
$('btnRetry').onclick = () => {
  if (window.SuikaMulti) SuikaMulti.resetMultiplayerConnection(true);
  Audio.unlock(); closeRanking(); closeGiveup(); $('overOverlay').classList.remove('show');
  gameMode = 'solo'; applyModeClasses(); running = true; reset();
};

function updateRankInBanner(rank, mode = soloMode) {
  const rankEl = $('rankInMsg');
  if (!rankEl) return;
  if (rank >= 1 && rank <= MAX_RANK) {
    const m = normalizeRankMode(mode);
    const label = m === 'normal' ? '' : `${SOLO_MODES[m].short}ランキング `;
    rankEl.textContent = `🏆 ${label}${rank}位にランクイン！`;
    rankEl.classList.add('show');
  } else {
    rankEl.textContent = '';
    rankEl.classList.remove('show');
  }
}

function gameOver(immediate = false, reason = 'gameover') {
  if (over) return;
  over = true;
  aiming = false;
  mirrorSettling = false;
  hideMelonCutin();
  syncGiveupBtn();
  renderAttackBar();
  Audio.over();

  if (gameMode === 'multi') {
    // 対戦モード：正確な最終スコアをPLAYER_FINISHで送信し、全員揃うまで待機画面を表示
    victoryPromptOpen = false;
    if ($('victoryOverlay')) $('victoryOverlay').classList.remove('show');
    if ($('victoryBanner')) $('victoryBanner').classList.remove('show');
    const finalReason = (multiRule === 'attack' && attackVictoryWon) ? 'win' : reason;
    if (window.SuikaMulti) SuikaMulti.reportMyFinish(score, finalReason);
    if (window.SuikaMulti && SuikaMulti.phase === 'playing') {
      showWaitingOverlay();
    }
    return;
  }

  const finalSc = score;
  const playedMode = normalizeRankMode(soloMode);
  const titleEl = $('overTitle');
  if (titleEl) {
    if (playedMode === '100balls' && (reason === 'balls100' || reason === 'balls50')) {
      titleEl.textContent = '🎯 100球チャレンジ完了！';
    } else if (playedMode === 'timelimit' && reason === 'timeup') {
      titleEl.textContent = '⏱️ タイムアップ！';
    } else {
      titleEl.textContent = 'ゲームオーバー';
    }
  }
  const modeBadge = $('overModeBadge');
  if (modeBadge) {
    if (playedMode === '100balls') {
      modeBadge.textContent = soloBallsSeedMode === 'daily'
        ? `🎯 100球チャレンジ（📅 今日のツモ ${getJstDateString().slice(5).replace('-', '/')}）`
        : '🎯 100球チャレンジ（🎲 ランダム）';
    } else {
      modeBadge.textContent = SOLO_MODES[playedMode].name;
    }
  }
  $('finalScore').textContent = finalSc.toLocaleString('ja-JP');
  $('finalBest').textContent = best.toLocaleString('ja-JP');
  $('newRecord').classList.toggle('show', finalSc > startBest && finalSc > 0);
  updateRankInBanner(0, playedMode);

  submitScoreToRanking(finalSc, playedMode).then(({ rank }) => {
    updateRankInBanner(rank, playedMode);
    if (rankOpen && activeModalTab === 'score' && activeRankMode === playedMode) renderRanking();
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
  ctx.shadowColor = 'rgba(120,80,40,.25)'; ctx.shadowBlur = 6; ctx.shadowOffsetY = 2;
  ctx.fillStyle = '#fff';
  [[-24, 4, 12], [-10, -6, 16], [8, -8, 17], [24, 2, 13], [0, 6, 15], [-16, 8, 11], [16, 8, 11]].forEach(([dx, dy, r]) => circ(ctx, x + dx, y + dy, r));
  ctx.restore();

  ctx.fillStyle = 'rgba(255,140,160,.5)';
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
  drawBox(now);
  const holdY = curLvl != null ? CLOUD_Y + 22 + FRUITS[curLvl].r : 0;

  if (running && !over) {
    ctx.save();
    ctx.strokeStyle = 'rgba(255,255,255,.9)';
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
  if (curLvl != null && !over) drawFruitAt(curLvl, aimX, holdY, 0);
  const cxCloud = getCloudX();
  drawCloud(cxCloud, CLOUD_Y, now);

  // タイムリミットモード（1人用・対戦共通）：雲の近くに虹のゲージ（自動落下タイマー）を描画
  if (isTimeLimitActive() && running && !over && !countdownActive && curLvl != null) {
    const ratio = Math.max(0, Math.min(1, autoDropLeft / Math.max(1, autoDropLimit)));
    const gw = 66, gh = 8;
    const gx = Math.max(IN_L + 4, Math.min(IN_R - gw - 4, cxCloud - gw / 2));
    const gy = CLOUD_Y + 18;
    ctx.save();
    ctx.fillStyle = 'rgba(70, 45, 25, 0.35)';
    rrect(ctx, gx - 1.5, gy - 1.5, gw + 3, gh + 3, 5); ctx.fill();
    if (ratio > 0.01) {
      const rg = ctx.createLinearGradient(gx, gy, gx + gw, gy);
      rg.addColorStop(0.0, '#ff4d6d');
      rg.addColorStop(0.2, '#ff9e00');
      rg.addColorStop(0.4, '#ffe600');
      rg.addColorStop(0.6, '#38b000');
      rg.addColorStop(0.8, '#00b4d8');
      rg.addColorStop(1.0, '#8338ec');
      ctx.fillStyle = rg;
      rrect(ctx, gx, gy, gw * ratio, gh, 4); ctx.fill();
    }
    if (ratio < 0.28) {
      const pulse = 0.4 + 0.6 * Math.abs(Math.sin(now / 85));
      ctx.strokeStyle = `rgba(255, 60, 60, ${pulse.toFixed(2)})`;
      ctx.lineWidth = 2;
      rrect(ctx, gx - 1.5, gy - 1.5, gw + 3, gh + 3, 5); ctx.stroke();
    }
    ctx.restore();
  }
}

// ===== メインループ =====
let last = performance.now(), acc = 0, prevCur = -2, frameCount = 0;
function loop(now) {
  if (!Number.isFinite(now)) now = performance.now();
  const dt = Math.max(0, Math.min(50, now - last));
  last = now;
  const paused = rankOpen || giveupOpen || countdownActive || victoryPromptOpen || homeConfirmOpen;
  if (running && !over && !paused) {
    acc = Math.min(acc + dt, STEP * 4);
    while (acc >= STEP) {
      physicsNow = now;
      Engine.update(engine, STEP);
      acc -= STEP;
    }
    if (curLvl == null && now >= cooldownUntil) {
      if (is100BallsActive()) {
        if (mirrorDropsLeft > 0) {
          curLvl = nextLvl;
          nextLvl = mirrorNextIdx < mirrorQueue.length ? mirrorQueue[mirrorNextIdx++] : null;
          clampAim();
          drawNext();
        }
      } else {
        curLvl = nextLvl; nextLvl = randLvl(); clampAim(); drawNext();
        resetAutoDropGauge();
      }
    }

    // 100球チャレンジ／ミラー100球：100球目を落としたあと、進化連鎖が落ち着いたら確定
    if (is100BallsActive() && mirrorSettling && !over) {
      mirrorSettleIdle += dt;
      mirrorSettleTotal += dt;
      if (mirrorSettleIdle >= 2000 || mirrorSettleTotal >= 5500) {
        mirrorSettling = false;
        gameOver(true, gameMode === 'multi' ? 'balls50' : 'balls100');
      }
    }

    // タイムリミットモード（1人用・対戦共通）：3分間カウントダウン & 段階加速虹ゲージ自動落下
    if (isTimeLimitActive()) {
      multiTimeLeft = Math.max(0, multiTimeLeft - dt);
      updateBattleTimerUI();
      if (multiTimeLeft <= 0) {
        if (gameMode === 'multi') {
          over = true;
          aiming = false;
          syncGiveupBtn();
          renderAttackBar();
          Audio.over();
          if (window.SuikaMulti) {
            SuikaMulti.reportMyFinish(score, 'timeup');
            if (SuikaMulti.phase === 'playing') showWaitingOverlay();
          }
        } else {
          gameOver(true, 'timeup');
        }
      } else if (curLvl != null && now >= cooldownUntil) {
        autoDropLeft -= dt;
        if (autoDropLeft <= 0) drop();
      }
    }

    // ゲームオーバー判定
    if (!over) {
      let isOver = false;
      for (const b of Composite.allBodies(world)) {
        if (b.label !== 'fruit' || b.merging) continue;
        if (now - b.born > SETTLE_AGE && b.position.y - FRUITS[b.fruit].r < DEAD_Y) { isOver = true; break; }
      }
      danger = isOver;
      overTimer = isOver ? overTimer + dt : 0;
      if (overTimer > OVER_LIMIT) gameOver(false);
    }

    // 対戦中：ローカルのスコア＆詰まり度を通信モジュールへ連携（送信は2.5秒ごと変化時のみ）
    if (gameMode === 'multi' && window.SuikaMulti) {
      SuikaMulti.reportMyState(score, computeFillPercent(now), !over);
    }
  }
  if (curLvl !== prevCur) { prevCur = curLvl; drawRing(); }
  render(now, paused ? 0 : dt);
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
  fetchSharedRanking('normal').then(() => { if (rankOpen && activeModalTab === 'score' && activeRankMode === 'normal') renderRanking(); });
}
requestAnimationFrame(safeLoop);

// テスト・デバッグ用フック
window.__suika = {
  engine, FRUITS,
  makeFruit: (l, x, y) => makeFruit(l, x, y, performance.now() - 5000, false, performance.now()),
  loadRanking,
  get score() { return score; },
  get over() { return over; },
  get nextLvl() { return nextLvl; },
  get curLvl() { return curLvl; },
  get frames() { return frameCount; },
  get particles() { return particles.length; },
  ctx, canvas,
};

if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' })
    .then(reg => { reg.update().catch(() => {}); })
    .catch(() => {});
}
})();
