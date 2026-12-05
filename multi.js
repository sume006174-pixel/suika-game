(() => {
'use strict';

// スイカゲーム対戦専用の固定ランダム英数字トピック（ルームコード不要）
const NTFY_TOPIC = 'suika_vs_8k4m9p2x7q3w5n1v';
const NTFY_BASE = 'https://ntfy.sh/' + NTFY_TOPIC;
const SSE_URL = NTFY_BASE + '/sse?since=60s';

const MAX_PLAYERS = 4;
const HEARTBEAT_MS = 20000;  // 20秒ごとのホスト生存確認
const STATE_SYNC_MS = 2500;  // スコア＆危険度は2.5秒ごと・変化時のみ送信
const TIMEOUT_MS = 80000;    // 80秒の余裕あるタイムアウト（75秒以上）
const POST_MIN_GAP = 350;    // 429対策：送信間隔の下限

const RULES = {
  original: {
    name: '🍉 オリジナル',
    short: 'オリジナル',
    desc: '通常ルールでスコア勝負！誰かが脱落しても続行し、全員終了か逆転不可で決着。',
  },
  timelimit: {
    name: '⏱ タイムリミット',
    short: '5分間勝負',
    desc: '5分間のスコア勝負！雲の虹ゲージが0になると自動落下（序盤7秒→中盤4秒→終盤2秒）。',
  },
  attack: {
    name: '⚡ アタック',
    short: 'アタック',
    desc: '生き残り勝負！5回シンカでフルーツをストックし、⚡ボタンで相手へ送り込もう！',
  },
};

const myId = 'p_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6);
let myName = 'ゲスト';
let myJoinedAt = Date.now();

let active = false;
let phase = 'idle'; // 'idle' | 'lobby' | 'playing' | 'result'
let hostId = null;
let selectedRule = 'original';
let matchId = null;
let outSeq = 0;
let players = []; // [{ id, name, joinedAt, lastSeen, score, fill, alive, outOrder }]
let finishedMatchIds = new Set();

// SSE & 送信キュー（429対策＋自動再接続）
let es = null;
let reconnectTimer = null;
let reconnectDelay = 3000;
let seenIds = new Set();
let sendQueue = [];
let sending = false;
let lastPostAt = 0;

let discoveryTimer = null;
let heartbeatTimer = null;
let pruneTimer = null;
let stateSyncTimer = null;
let timeEndFallbackTimer = null;

let pendingMyState = null;
let lastSentState = { score: -1, fillBucket: -1, alive: true };

// コールバック（game.js から登録）
let hooks = {
  onLobbyChange: () => {},
  onConnChange: () => {},
  onMatchStart: () => {},
  onOpponentsUpdate: () => {},
  onIncomingAttack: () => {},
  onMatchFinish: () => {},
};

function comparePriority(a, b) {
  if (a.joinedAt !== b.joinedAt) return a.joinedAt - b.joinedAt;
  return a.id < b.id ? -1 : (a.id > b.id ? 1 : 0);
}

function getMe() {
  return players.find(p => p.id === myId) || null;
}

function isHost() {
  return hostId === myId;
}

// ===== 429対策つき軽量JSON送信キュー =====
function enqueueSend(obj) {
  if (!active) return;
  const payload = Object.assign({
    mid: myId.slice(-4) + '_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 5),
    ts: Date.now(),
  }, obj);

  // stateメッセージは最新1件に集約して通信量を削減
  if (payload.t === 'state') {
    const idx = sendQueue.findIndex(q => q.t === 'state');
    if (idx !== -1) sendQueue[idx] = payload;
    else sendQueue.push(payload);
  } else {
    sendQueue.push(payload);
  }
  drainSendQueue();
}

function drainSendQueue() {
  if (sending || sendQueue.length === 0) return;
  const wait = Math.max(0, POST_MIN_GAP - (Date.now() - lastPostAt));
  if (wait > 0) {
    setTimeout(drainSendQueue, wait);
    return;
  }
  sending = true;
  const msg = sendQueue.shift();
  lastPostAt = Date.now();

  fetch(NTFY_BASE, {
    method: 'POST',
    mode: 'cors',
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    body: JSON.stringify(msg),
  }).then(res => {
    if (res.status === 429) {
      // レート制限時は強制退出せずバックオフして再送（state以外）
      if (msg.t !== 'state') sendQueue.unshift(msg);
      lastPostAt = Date.now() + 2500;
    }
  }).catch(() => {
    // 一時的なオフライン・通信エラーでは退出させない
  }).finally(() => {
    sending = false;
    if (sendQueue.length > 0) setTimeout(drainSendQueue, POST_MIN_GAP);
  });
}

// ===== SSE接続 & 自動再接続 =====
function connectSSE() {
  if (!active) return;
  if (es) { try { es.close(); } catch (_) {} es = null; }
  hooks.onConnChange('connecting');

  try {
    es = new EventSource(SSE_URL);
  } catch (_) {
    scheduleReconnect();
    return;
  }

  es.onopen = () => {
    reconnectDelay = 3000;
    hooks.onConnChange('ok');
  };

  es.onmessage = ev => {
    try {
      const outer = JSON.parse(ev.data);
      if (!outer || outer.event !== 'message' || typeof outer.message !== 'string') return;
      if (outer.id) {
        if (seenIds.has(outer.id)) return;
        seenIds.add(outer.id);
        if (seenIds.size > 300) {
          const first = seenIds.values().next().value;
          seenIds.delete(first);
        }
      }
      const msg = JSON.parse(outer.message);
      if (!msg || !msg.t) return;
      if (msg.mid) {
        if (seenIds.has(msg.mid)) return;
        seenIds.add(msg.mid);
      }
      handleMessage(msg, (outer.time || 0) * 1000);
    } catch (_) {}
  };

  es.onerror = () => {
    hooks.onConnChange('reconnecting');
    // EventSourceが完全にCLOSEDになった場合のみ自動再接続（一時エラーで退出させない）
    if (!es || es.readyState === 2) {
      scheduleReconnect();
    }
  };
}

function scheduleReconnect() {
  if (!active || reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    reconnectDelay = Math.min(12000, reconnectDelay * 1.5);
    connectSSE();
  }, reconnectDelay);
}

// ===== プレイヤー管理 & 複数ホスト自動統合 =====
function upsertPlayer(info, now = Date.now()) {
  let p = players.find(x => x.id === info.id);
  if (p) {
    if (info.name) p.name = info.name;
    if (info.joinedAt && info.joinedAt < p.joinedAt) p.joinedAt = info.joinedAt;
    p.lastSeen = Math.max(p.lastSeen, now);
    return p;
  }
  if (players.length >= MAX_PLAYERS) return null;
  p = {
    id: info.id,
    name: info.name || 'ゲスト',
    joinedAt: info.joinedAt || now,
    lastSeen: now,
    score: 0,
    fill: 0,
    alive: true,
    outOrder: 0,
  };
  players.push(p);
  return p;
}

function broadcastRoom(type = 'room') {
  if (!isHost() || phase !== 'lobby') return;
  enqueueSend({
    t: type,
    hostId: myId,
    hostJoinedAt: myJoinedAt,
    rule: selectedRule,
    players: players.map(p => ({ id: p.id, name: p.name, joinedAt: p.joinedAt })),
  });
}

function syncRoomFromHost(msg, now) {
  hostId = msg.hostId;
  if (msg.rule && RULES[msg.rule]) selectedRule = msg.rule;
  const incoming = Array.isArray(msg.players) ? msg.players : [];
  const nextList = [];
  for (const item of incoming) {
    if (!item || !item.id) continue;
    const prev = players.find(x => x.id === item.id);
    nextList.push({
      id: item.id,
      name: item.name || 'ゲスト',
      joinedAt: item.joinedAt || now,
      lastSeen: Math.max(prev ? prev.lastSeen : 0, now),
      score: prev ? prev.score : 0,
      fill: prev ? prev.fill : 0,
      alive: true,
      outOrder: 0,
    });
  }
  // 自分がまだホスト名簿に含まれていなければ再参加リクエスト
  const hasMe = nextList.some(x => x.id === myId);
  if (!hasMe) {
    if (nextList.length < MAX_PLAYERS) {
      nextList.push({
        id: myId, name: myName, joinedAt: myJoinedAt, lastSeen: now,
        score: 0, fill: 0, alive: true, outOrder: 0,
      });
      enqueueSend({ t: 'hello', id: myId, name: myName, joinedAt: myJoinedAt });
    }
  }
  players = nextList.slice(0, MAX_PLAYERS);
  hooks.onLobbyChange(getLobbySnapshot());
}

function handleMessage(msg, outerTs) {
  const now = Date.now();
  const msgAge = outerTs > 0 ? Math.abs(now - outerTs) : 0;

  if (phase === 'lobby') {
    if (msg.t === 'hello') {
      if (msg.id === myId) return;
      if (msgAge > 65000) return;
      if (isHost()) {
        upsertPlayer({ id: msg.id, name: msg.name, joinedAt: msg.joinedAt }, now);
        broadcastRoom('room');
        hooks.onLobbyChange(getLobbySnapshot());
      } else {
        upsertPlayer({ id: msg.id, name: msg.name, joinedAt: msg.joinedAt }, now);
        hooks.onLobbyChange(getLobbySnapshot());
      }
      return;
    }

    if (msg.t === 'room' || msg.t === 'host_hb') {
      if (msgAge > 65000) return;
      if (msg.hostId === myId) return;

      if (discoveryTimer) { clearTimeout(discoveryTimer); discoveryTimer = null; }

      // 複数ホスト自動統合：同時入室でホストが2人になった場合、(joinedAt, id)が小さい方が勝つ
      if (isHost()) {
        const other = { id: msg.hostId, joinedAt: msg.hostJoinedAt || now };
        const me = { id: myId, joinedAt: myJoinedAt };
        if (comparePriority(other, me) < 0) {
          // 相手にホストを譲って統合
          syncRoomFromHost(msg, now);
          enqueueSend({ t: 'hello', id: myId, name: myName, joinedAt: myJoinedAt });
        } else {
          // 自分がホストとして相手側メンバーを吸収
          const list = Array.isArray(msg.players) ? msg.players : [];
          list.forEach(p => upsertPlayer(p, now));
          broadcastRoom('room');
          hooks.onLobbyChange(getLobbySnapshot());
        }
      } else {
        syncRoomFromHost(msg, now);
      }
      return;
    }

    if (msg.t === 'ping') {
      const p = players.find(x => x.id === msg.id);
      if (p) p.lastSeen = now;
      return;
    }

    if (msg.t === 'leave') {
      if (msg.id === myId) return;
      players = players.filter(x => x.id !== msg.id);
      if (hostId === msg.id) electHost();
      else if (isHost()) broadcastRoom('room');
      hooks.onLobbyChange(getLobbySnapshot());
      return;
    }

    if (msg.t === 'start') {
      if (!msg.matchId || finishedMatchIds.has(msg.matchId)) return;
      if (msgAge > 15000) return; // 過去の古い開始合図は無視
      const list = Array.isArray(msg.players) ? msg.players : [];
      if (!list.some(p => p.id === myId)) return; // 自分が参加していない対戦は無視
      beginMatch(msg);
      return;
    }
    return;
  }

  // ===== 対戦中（phase === 'playing'）=====
  if (phase === 'playing') {
    if (msg.matchId && msg.matchId !== matchId) return;

    if (msg.t === 'state') {
      const p = players.find(x => x.id === msg.id);
      if (!p) return;
      p.lastSeen = now;
      if (typeof msg.score === 'number') p.score = Math.max(0, Math.floor(msg.score));
      if (typeof msg.fill === 'number') p.fill = Math.max(0, Math.min(100, Math.floor(msg.fill)));
      if (typeof msg.alive === 'boolean' && !msg.alive && p.alive) {
        p.alive = false;
        p.outOrder = ++outSeq;
      }
      hooks.onOpponentsUpdate(getOpponents());
      checkMatchEnd();
      return;
    }

    if (msg.t === 'atk') {
      if (msg.to === myId && selectedRule === 'attack') {
        const me = getMe();
        if (me && me.alive) {
          hooks.onIncomingAttack({
            fromId: msg.from,
            fromName: msg.fromName || 'だれか',
            fruit: Math.max(0, Math.min(10, Math.floor(Number(msg.fruit) || 0))),
          });
        }
      }
      return;
    }

    if (msg.t === 'over') {
      const p = players.find(x => x.id === msg.id);
      if (p) {
        p.lastSeen = now;
        if (typeof msg.score === 'number') p.score = Math.max(0, Math.floor(msg.score));
        if (p.alive) {
          p.alive = false;
          p.outOrder = ++outSeq;
        }
      }
      hooks.onOpponentsUpdate(getOpponents());
      checkMatchEnd();
      return;
    }

    if (msg.t === 'leave') {
      const p = players.find(x => x.id === msg.id);
      if (p && p.alive) {
        p.alive = false;
        p.outOrder = ++outSeq;
      }
      hooks.onOpponentsUpdate(getOpponents());
      checkMatchEnd();
      return;
    }

    if (msg.t === 'finish') {
      if (msg.matchId === matchId) {
        finalizeMatch(Array.isArray(msg.standings) ? msg.standings : computeStandings());
      }
      return;
    }
  }
}

function electHost() {
  if (players.length === 0) return;
  const sorted = players.slice().sort(comparePriority);
  hostId = sorted[0].id;
  if (isHost() && phase === 'lobby') broadcastRoom('room');
}

function beginMatch(msg) {
  if (discoveryTimer) { clearTimeout(discoveryTimer); discoveryTimer = null; }
  phase = 'playing';
  matchId = msg.matchId;
  hostId = msg.hostId || hostId;
  selectedRule = RULES[msg.rule] ? msg.rule : 'original';
  outSeq = 0;

  const now = Date.now();
  players = msg.players.map(p => ({
    id: p.id,
    name: p.name || 'ゲスト',
    joinedAt: p.joinedAt || now,
    lastSeen: now,
    score: 0,
    fill: 0,
    alive: true,
    outOrder: 0,
  }));

  pendingMyState = null;
  lastSentState = { score: 0, fillBucket: 0, alive: true };
  startStateSyncTimer();

  hooks.onMatchStart({
    matchId,
    rule: selectedRule,
    ruleInfo: RULES[selectedRule],
    players: players.slice(),
    opponents: getOpponents(),
  });
}

function computeStandings() {
  const list = players.slice();
  if (selectedRule === 'attack') {
    // 生き残り優先、脱落者は遅く脱落した方が上位（同順はスコア順）
    list.sort((a, b) => {
      if (a.alive !== b.alive) return a.alive ? -1 : 1;
      if (b.outOrder !== a.outOrder) return b.outOrder - a.outOrder;
      return b.score - a.score;
    });
  } else {
    // オリジナル / タイムリミット：スコア降順
    list.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (a.alive !== b.alive) return a.alive ? -1 : 1;
      return 0;
    });
  }
  return list.map(p => ({
    id: p.id,
    name: p.name,
    score: p.score,
    alive: p.alive,
  }));
}

function checkMatchEnd() {
  if (phase !== 'playing') return;
  const alive = players.filter(p => p.alive);
  const dead = players.filter(p => !p.alive);
  let shouldEnd = false;

  if (selectedRule === 'attack') {
    if (alive.length <= 1) shouldEnd = true;
  } else if (selectedRule === 'original') {
    if (alive.length === 0) {
      shouldEnd = true;
    } else if (alive.length === 1 && dead.length > 0) {
      const maxDead = Math.max(...dead.map(d => d.score));
      if (alive[0].score > maxDead) shouldEnd = true;
    }
  } else if (selectedRule === 'timelimit') {
    if (alive.length === 0) shouldEnd = true;
  }

  if (shouldEnd) {
    const standings = computeStandings();
    if (isHost()) {
      enqueueSend({ t: 'finish', matchId, rule: selectedRule, standings });
    }
    finalizeMatch(standings);
  }
}

function finalizeMatch(standings) {
  if (phase !== 'playing') return;
  phase = 'result';
  if (matchId) finishedMatchIds.add(matchId);
  stopStateSyncTimer();
  if (timeEndFallbackTimer) { clearTimeout(timeEndFallbackTimer); timeEndFallbackTimer = null; }
  hooks.onMatchFinish({
    rule: selectedRule,
    ruleInfo: RULES[selectedRule],
    standings,
    myId,
  });
}

function startStateSyncTimer() {
  stopStateSyncTimer();
  stateSyncTimer = setInterval(() => {
    if (phase !== 'playing' || !pendingMyState) return;
    const { score, fill, alive } = pendingMyState;
    const fillBucket = Math.round(fill / 5);
    if (
      score !== lastSentState.score ||
      fillBucket !== lastSentState.fillBucket ||
      alive !== lastSentState.alive
    ) {
      lastSentState = { score, fillBucket, alive };
      enqueueSend({ t: 'state', matchId, id: myId, score, fill, alive });
    }
  }, STATE_SYNC_MS);
}

function stopStateSyncTimer() {
  if (stateSyncTimer) { clearInterval(stateSyncTimer); stateSyncTimer = null; }
}

function getOpponents() {
  return players.filter(p => p.id !== myId).map(p => ({
    id: p.id, name: p.name, score: p.score, fill: p.fill, alive: p.alive,
  }));
}

function getLobbySnapshot() {
  return {
    myId,
    hostId,
    isHost: isHost(),
    rule: selectedRule,
    ruleInfo: RULES[selectedRule],
    players: players.map(p => ({ id: p.id, name: p.name, isHost: p.id === hostId, isMe: p.id === myId })),
    canStart: isHost() && players.length >= 2 && players.length <= MAX_PLAYERS,
  };
}

// ===== 公開API =====
window.SuikaMulti = {
  RULES,
  get myId() { return myId; },
  get phase() { return phase; },
  get rule() { return selectedRule; },

  init(cb) {
    hooks = Object.assign(hooks, cb || {});
  },

  enterLobby(name) {
    myName = (name || 'ゲスト').trim().slice(0, 10) || 'ゲスト';
    myJoinedAt = Date.now();
    active = true;
    phase = 'lobby';
    hostId = null;
    matchId = null;
    players = [{
      id: myId, name: myName, joinedAt: myJoinedAt, lastSeen: Date.now(),
      score: 0, fill: 0, alive: true, outOrder: 0,
    }];

    connectSSE();
    enqueueSend({ t: 'hello', id: myId, name: myName, joinedAt: myJoinedAt });

    if (discoveryTimer) clearTimeout(discoveryTimer);
    discoveryTimer = setTimeout(() => {
      discoveryTimer = null;
      if (phase === 'lobby' && !hostId) {
        hostId = myId;
        broadcastRoom('room');
        hooks.onLobbyChange(getLobbySnapshot());
      }
    }, 1600);

    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = setInterval(() => {
      if (!active || phase !== 'lobby') return;
      if (isHost()) broadcastRoom('host_hb');
      else enqueueSend({ t: 'ping', id: myId });
    }, HEARTBEAT_MS);

    if (pruneTimer) clearInterval(pruneTimer);
    pruneTimer = setInterval(() => {
      if (!active || phase !== 'lobby') return;
      const now = Date.now();
      const before = players.length;
      players = players.filter(p => p.id === myId || (now - p.lastSeen) < TIMEOUT_MS);
      if (players.length !== before) {
        if (!players.some(p => p.id === hostId)) electHost();
        else if (isHost()) broadcastRoom('room');
        hooks.onLobbyChange(getLobbySnapshot());
      }
    }, 10000);

    hooks.onLobbyChange(getLobbySnapshot());
  },

  setRule(rule) {
    if (!isHost() || phase !== 'lobby' || !RULES[rule]) return;
    selectedRule = rule;
    broadcastRoom('room');
    hooks.onLobbyChange(getLobbySnapshot());
  },

  requestStartMatch() {
    if (!isHost() || phase !== 'lobby' || players.length < 2) return;
    const mid = 'm_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 5);
    const startMsg = {
      t: 'start',
      matchId: mid,
      hostId: myId,
      rule: selectedRule,
      players: players.map(p => ({ id: p.id, name: p.name, joinedAt: p.joinedAt })),
    };
    enqueueSend(startMsg);
    beginMatch(startMsg);
  },

  reportMyState(score, fill, alive) {
    if (phase !== 'playing') return;
    const me = getMe();
    if (me) {
      me.score = Math.floor(score);
      me.fill = Math.max(0, Math.min(100, Math.floor(fill)));
      me.alive = !!alive;
      me.lastSeen = Date.now();
    }
    pendingMyState = { score: Math.floor(score), fill: Math.max(0, Math.min(100, Math.floor(fill))), alive: !!alive };
    if (selectedRule === 'original') checkMatchEnd();
  },

  reportMyOver(finalScore) {
    if (phase !== 'playing') return;
    const me = getMe();
    const sc = Math.floor(finalScore);
    if (me) {
      me.score = sc;
      if (me.alive) {
        me.alive = false;
        me.outOrder = ++outSeq;
      }
    }
    pendingMyState = { score: sc, fill: 100, alive: false };
    lastSentState = { score: sc, fillBucket: 20, alive: false };
    enqueueSend({ t: 'over', matchId, id: myId, score: sc });
    checkMatchEnd();
  },

  reportTimeUp(finalScore) {
    if (phase !== 'playing' || selectedRule !== 'timelimit') return;
    const me = getMe();
    const sc = Math.floor(finalScore);
    if (me) me.score = sc;
    enqueueSend({ t: 'over', matchId, id: myId, score: sc });
    if (timeEndFallbackTimer) clearTimeout(timeEndFallbackTimer);
    // 相手の最終スコア到着を少し待ってから全員同じ順位表で確定
    timeEndFallbackTimer = setTimeout(() => {
      if (phase !== 'playing') return;
      const standings = computeStandings();
      if (isHost()) enqueueSend({ t: 'finish', matchId, rule: selectedRule, standings });
      finalizeMatch(standings);
    }, 1000);
  },

  sendAttack(fruitLvl) {
    if (phase !== 'playing' || selectedRule !== 'attack') return null;
    const aliveOpps = players.filter(p => p.id !== myId && p.alive);
    if (aliveOpps.length === 0) return null;
    let target;
    if (aliveOpps.length === 1) {
      target = aliveOpps[0];
    } else if (Math.random() < 0.6) {
      // 現スコア1位の生存相手を優先狙い
      target = aliveOpps.slice().sort((a, b) => b.score - a.score)[0];
    } else {
      target = aliveOpps[Math.floor(Math.random() * aliveOpps.length)];
    }
    enqueueSend({
      t: 'atk',
      matchId,
      from: myId,
      fromName: myName,
      to: target.id,
      fruit: fruitLvl,
    });
    return target.name;
  },

  returnToLobby(name) {
    if (name) myName = name.trim().slice(0, 10) || 'ゲスト';
    stopStateSyncTimer();
    if (timeEndFallbackTimer) { clearTimeout(timeEndFallbackTimer); timeEndFallbackTimer = null; }
    phase = 'lobby';
    matchId = null;
    const now = Date.now();
    players.forEach(p => { p.score = 0; p.fill = 0; p.alive = true; p.outOrder = 0; p.lastSeen = now; });
    if (!players.some(p => p.id === myId)) {
      players.push({ id: myId, name: myName, joinedAt: myJoinedAt, lastSeen: now, score: 0, fill: 0, alive: true, outOrder: 0 });
    }
    if (!players.some(p => p.id === hostId)) electHost();
    if (isHost()) broadcastRoom('room');
    else enqueueSend({ t: 'hello', id: myId, name: myName, joinedAt: myJoinedAt });
    hooks.onLobbyChange(getLobbySnapshot());
  },

  leaveAll() {
    if (active) {
      enqueueSend({ t: 'leave', matchId, id: myId });
    }
    active = false;
    phase = 'idle';
    hostId = null;
    matchId = null;
    players = [];
    if (discoveryTimer) { clearTimeout(discoveryTimer); discoveryTimer = null; }
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
    if (pruneTimer) { clearInterval(pruneTimer); pruneTimer = null; }
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    if (timeEndFallbackTimer) { clearTimeout(timeEndFallbackTimer); timeEndFallbackTimer = null; }
    stopStateSyncTimer();
    if (es) { try { es.close(); } catch (_) {} es = null; }
  },
};

window.addEventListener('pagehide', () => {
  if (active && navigator.sendBeacon) {
    try {
      const payload = JSON.stringify({ t: 'leave', matchId, id: myId, mid: 'lv_' + Date.now() });
      navigator.sendBeacon(NTFY_BASE, new Blob([payload], { type: 'text/plain; charset=utf-8' }));
    } catch (_) {}
  }
});
})();
