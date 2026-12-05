(() => {
'use strict';

// スイカゲーム対戦専用の固定ランダム英数字トピック（ルームコード不要）
const NTFY_TOPIC = 'suika_vs_8k4m9p2x7q3w5n1v';
const NTFY_BASE = 'https://ntfy.sh/' + NTFY_TOPIC;
// 過去ログ（幽霊部屋）を一切拾わないよう since 指定なしのリアルタイム受信のみを使用
const SSE_URL = NTFY_BASE + '/sse';

const MAX_PLAYERS = 4;
const CONNECT_TIMEOUT_MS = 5000; // 5秒以上接続が開かなければ自動クリーンリセット
const HELLO_WAIT_MS = 2500;      // HELLO送信後2.5秒返事がなければ新ホスト開設
const JOIN_VERIFY_MS = 5000;     // JOIN送信後5秒以内に合流できなければ自動リセット
const AUTO_RESET_DELAY_MS = 1500;// 自動リセット後の再接続待機時間（1.5秒）
const HEARTBEAT_MS = 20000;      // 20秒ごとのホスト生存確認
const STATE_SYNC_MS = 2500;      // スコア＆詰まり度は2.5秒ごと・変化時のみ送信
const TIMEOUT_MS = 80000;        // 80秒の余裕あるタイムアウト
const POST_MIN_GAP = 350;        // 429対策：送信間隔の下限

const RULES = {
  original: {
    name: '🍉 オリジナル',
    short: 'オリジナル',
    desc: '通常ルールでスコア勝負！全員終了で最終スコアが確定し、順位を決定。',
  },
  timelimit: {
    name: '⏱ タイムリミット',
    short: 'タイムリミット',
    desc: '5分間のスコア勝負！雲の虹ゲージが0になると自動落下（序盤7秒→中盤4秒→終盤2秒）。',
  },
  attack: {
    name: '⚡ アタック',
    short: 'アタック',
    desc: '生き残り勝負！5回シンカでフルーツをストックし、⚡ボタンで相手へ送り込もう！',
  },
};

function makeClientId() {
  const rand = Math.random().toString(36).slice(2, 10).padEnd(8, '0');
  return 'c_' + rand + '_' + Date.now().toString(36);
}

let clientId = makeClientId();
let myName = 'ゲスト';
let connGen = 0;

let active = false;
let phase = 'idle'; // 'idle' | 'lobby' | 'playing' | 'result'
let hostId = null;
let selectedRule = 'original';
let matchId = null;
let outSeq = 0;
let players = []; // [{ id, name, lastSeen, score, fill, alive, finished, outOrder, reason }]
let finishedMatchIds = new Set();

let es = null;
let seenIds = new Set();
let sendQueue = [];
let sending = false;
let lastPostAt = 0;

let sendDrainTimer = null;
let connectWatchdogTimer = null;
let helloWaitTimer = null;
let joinVerifyTimer = null;
let autoResetTimer = null;
let matchReconnectTimer = null;
let heartbeatTimer = null;
let pruneTimer = null;
let stateSyncTimer = null;
let timeEndFallbackTimer = null;
let resultFallbackTimer = null;

let pendingMyState = null;
let lastSentState = { score: -1, fillBucket: -1, alive: true };

// コールバック（game.js から登録）
let hooks = {
  onLobbyChange: () => {},
  onConnChange: () => {},
  onMatchStart: () => {},
  onOpponentsUpdate: () => {},
  onWaitingUpdate: () => {},
  onForceFinish: () => {},
  onIncomingAttack: () => {},
  onMatchFinish: () => {},
};

function getMe() {
  return players.find(p => p.id === clientId) || null;
}

function isHost() {
  return hostId !== null && hostId === clientId;
}

function clearTimer(id, isInterval = false) {
  if (!id) return null;
  if (isInterval) clearInterval(id);
  else clearTimeout(id);
  return null;
}

// ===== 完全クリーンリセット処理 =====
function resetMultiplayerConnection(sendLeave = false) {
  if (sendLeave && active && clientId) {
    try {
      const leavePayload = JSON.stringify({
        t: 'LEAVE',
        matchId: matchId || null,
        clientId,
        mid: 'lv_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 5),
        ts: Date.now(),
      });
      fetch(NTFY_BASE, {
        method: 'POST',
        mode: 'cors',
        keepalive: true,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        body: leavePayload,
      }).catch(() => {});
    } catch (_) {}
  }

  connGen++;

  if (es) {
    es.onopen = null;
    es.onmessage = null;
    es.onerror = null;
    try { es.close(); } catch (_) {}
    es = null;
  }

  sendDrainTimer = clearTimer(sendDrainTimer);
  connectWatchdogTimer = clearTimer(connectWatchdogTimer);
  helloWaitTimer = clearTimer(helloWaitTimer);
  joinVerifyTimer = clearTimer(joinVerifyTimer);
  autoResetTimer = clearTimer(autoResetTimer);
  matchReconnectTimer = clearTimer(matchReconnectTimer);
  timeEndFallbackTimer = clearTimer(timeEndFallbackTimer);
  resultFallbackTimer = clearTimer(resultFallbackTimer);
  heartbeatTimer = clearTimer(heartbeatTimer, true);
  pruneTimer = clearTimer(pruneTimer, true);
  stateSyncTimer = clearTimer(stateSyncTimer, true);

  sendQueue = [];
  sending = false;
  lastPostAt = 0;
  seenIds.clear();
  finishedMatchIds.clear();

  active = false;
  phase = 'idle';
  hostId = null;
  matchId = null;
  outSeq = 0;
  players = [];
  pendingMyState = null;
  lastSentState = { score: -1, fillBucket: -1, alive: true };

  clientId = makeClientId();
}

// ===== 429対策つき軽量JSON送信キュー =====
function enqueueSend(obj, onFail) {
  if (!active) return;
  const gen = connGen;
  const payload = Object.assign({
    mid: clientId.slice(2, 6) + '_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 5),
    ts: Date.now(),
  }, obj);

  if (payload.t === 'STATE') {
    const idx = sendQueue.findIndex(q => q.payload.t === 'STATE');
    if (idx !== -1) sendQueue[idx] = { payload, gen, onFail };
    else sendQueue.push({ payload, gen, onFail });
  } else {
    sendQueue.push({ payload, gen, onFail });
  }
  drainSendQueue();
}

function drainSendQueue() {
  if (!active || sending || sendQueue.length === 0) return;
  const wait = Math.max(0, POST_MIN_GAP - (Date.now() - lastPostAt));
  if (wait > 0) {
    if (!sendDrainTimer) {
      const gen = connGen;
      sendDrainTimer = setTimeout(() => {
        sendDrainTimer = null;
        if (gen === connGen) drainSendQueue();
      }, wait);
    }
    return;
  }

  const item = sendQueue.shift();
  if (!item || item.gen !== connGen) {
    if (sendQueue.length > 0) drainSendQueue();
    return;
  }

  sending = true;
  lastPostAt = Date.now();
  const gen = item.gen;

  fetch(NTFY_BASE, {
    method: 'POST',
    mode: 'cors',
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    body: JSON.stringify(item.payload),
  }).then(res => {
    if (gen !== connGen) return;
    if (res.status === 429) {
      if (item.payload.t !== 'STATE') sendQueue.unshift(item);
      lastPostAt = Date.now() + 2500;
    } else if (!res.ok && item.onFail) {
      item.onFail();
    }
  }).catch(() => {
    if (gen !== connGen) return;
    if (item.onFail) item.onFail();
  }).finally(() => {
    if (gen !== connGen) return;
    sending = false;
    if (sendQueue.length > 0) {
      sendDrainTimer = setTimeout(() => {
        sendDrainTimer = null;
        if (gen === connGen) drainSendQueue();
      }, POST_MIN_GAP);
    }
  });
}

// ===== 自動クリーンリセット＆再接続 =====
function triggerAutoReset() {
  if (autoResetTimer) return;
  const savedName = myName;
  const savedRule = selectedRule;

  resetMultiplayerConnection(false);
  selectedRule = savedRule;
  hooks.onConnChange('resetting', '🔄 通信をリセットして再接続中...');
  hooks.onLobbyChange(getLobbySnapshot());

  autoResetTimer = setTimeout(() => {
    autoResetTimer = null;
    enterLobby(savedName);
  }, AUTO_RESET_DELAY_MS);
}

// ===== リアルタイムSSE接続（sinceなし） =====
function openRealtimeSSE(isMatchReconnect = false) {
  if (!active) return;
  const gen = connGen;

  if (es) {
    es.onopen = es.onmessage = es.onerror = null;
    try { es.close(); } catch (_) {}
    es = null;
  }

  connectWatchdogTimer = clearTimer(connectWatchdogTimer);
  if (!isMatchReconnect) {
    hooks.onConnChange('connecting', '🟡 接続中...');
    connectWatchdogTimer = setTimeout(() => {
      connectWatchdogTimer = null;
      if (gen !== connGen || !active) return;
      if (phase === 'lobby') triggerAutoReset();
    }, CONNECT_TIMEOUT_MS);
  }

  try {
    es = new EventSource(SSE_URL);
  } catch (_) {
    if (phase === 'lobby') triggerAutoReset();
    else scheduleMatchSSEReconnect(gen);
    return;
  }

  es.onopen = () => {
    if (gen !== connGen || !active) return;
    connectWatchdogTimer = clearTimer(connectWatchdogTimer);

    if (phase === 'lobby') {
      hooks.onConnChange('ok', '🟢 接続中');
      startHelloDiscovery(gen);
    } else {
      hooks.onConnChange('ok', '🟢 接続中');
    }
  };

  es.onmessage = ev => {
    if (gen !== connGen || !active) return;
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
      handleMessage(msg);
    } catch (_) {}
  };

  es.onerror = () => {
    if (gen !== connGen || !active) return;
    if (phase === 'lobby') {
      triggerAutoReset();
    } else if (phase === 'playing') {
      hooks.onConnChange('reconnecting', '🟡 再接続中...');
      if (!es || es.readyState === 2) scheduleMatchSSEReconnect(gen);
    }
  };
}

function scheduleMatchSSEReconnect(gen) {
  if (matchReconnectTimer || gen !== connGen || !active) return;
  matchReconnectTimer = setTimeout(() => {
    matchReconnectTimer = null;
    if (gen !== connGen || !active || phase !== 'playing') return;
    openRealtimeSSE(true);
  }, 2500);
}

// ===== リアルタイム呼びかけ（HELLO → 2.5秒待機 → 新ホスト開設） =====
function startHelloDiscovery(gen) {
  helloWaitTimer = clearTimer(helloWaitTimer);
  joinVerifyTimer = clearTimer(joinVerifyTimer);

  enqueueSend(
    { t: 'HELLO', clientId, name: myName },
    () => { if (gen === connGen && phase === 'lobby') triggerAutoReset(); }
  );

  helloWaitTimer = setTimeout(() => {
    helloWaitTimer = null;
    if (gen !== connGen || !active || phase !== 'lobby') return;
    if (!hostId) {
      hostId = clientId;
      broadcastRoomState();
      hooks.onLobbyChange(getLobbySnapshot());
    }
  }, HELLO_WAIT_MS);
}

function startJoinVerifyTimer() {
  joinVerifyTimer = clearTimer(joinVerifyTimer);
  const gen = connGen;
  joinVerifyTimer = setTimeout(() => {
    joinVerifyTimer = null;
    if (gen !== connGen || !active || phase !== 'lobby') return;
    if (!isHost() && (!hostId || !players.some(p => p.id === clientId))) {
      triggerAutoReset();
    }
  }, JOIN_VERIFY_MS);
}

// ===== プレイヤー管理 & 複数ホスト自動統合 =====
function upsertPlayer(id, name, now = Date.now()) {
  if (!id) return null;
  let p = players.find(x => x.id === id);
  if (p) {
    if (name) p.name = name;
    p.lastSeen = Math.max(p.lastSeen, now);
    return p;
  }
  if (players.length >= MAX_PLAYERS) return null;
  p = {
    id,
    name: name || 'ゲスト',
    lastSeen: now,
    score: 0,
    fill: 0,
    alive: true,
    finished: false,
    outOrder: 0,
    reason: '',
  };
  players.push(p);
  return p;
}

function broadcastRoomState() {
  if (!isHost() || phase !== 'lobby') return;
  enqueueSend({
    t: 'ROOM_STATE',
    hostId: clientId,
    rule: selectedRule,
    players: players.map(p => ({ id: p.id, name: p.name })),
  });
}

function applyRoomStateAsGuest(msg, now) {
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
      lastSeen: Math.max(prev ? prev.lastSeen : 0, now),
      score: prev ? prev.score : 0,
      fill: prev ? prev.fill : 0,
      alive: true,
      finished: false,
      outOrder: 0,
      reason: '',
    });
  }

  const confirmedMe = nextList.some(x => x.id === clientId);
  if (confirmedMe) {
    joinVerifyTimer = clearTimer(joinVerifyTimer);
    players = nextList.slice(0, MAX_PLAYERS);
  } else {
    players = nextList.slice(0, MAX_PLAYERS);
    if (players.length < MAX_PLAYERS) {
      enqueueSend({ t: 'JOIN', clientId, name: myName, targetHost: hostId });
      startJoinVerifyTimer();
    }
  }
  hooks.onLobbyChange(getLobbySnapshot());
}

function electHost() {
  if (players.length === 0) return;
  const sorted = players.slice().sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  hostId = sorted[0].id;
  if (isHost() && phase === 'lobby') broadcastRoomState();
}

// ===== メッセージ受信ハンドラ =====
function handleMessage(msg) {
  const now = Date.now();

  if (phase === 'lobby') {
    if (msg.t === 'HELLO' || msg.t === 'JOIN') {
      const senderId = msg.clientId || msg.id;
      if (!senderId || senderId === clientId) return;
      if (msg.t === 'JOIN' && msg.targetHost && msg.targetHost !== clientId) return;
      if (isHost()) {
        upsertPlayer(senderId, msg.name, now);
        broadcastRoomState();
        hooks.onLobbyChange(getLobbySnapshot());
      }
      return;
    }

    if (msg.t === 'ROOM_STATE') {
      if (!msg.hostId || msg.hostId === clientId) return;
      helloWaitTimer = clearTimer(helloWaitTimer);

      if (isHost()) {
        if (msg.hostId < clientId) {
          hostId = msg.hostId;
          applyRoomStateAsGuest(msg, now);
          if (!players.some(p => p.id === clientId)) {
            enqueueSend({ t: 'JOIN', clientId, name: myName, targetHost: msg.hostId });
            startJoinVerifyTimer();
          }
        } else {
          const incoming = Array.isArray(msg.players) ? msg.players : [];
          incoming.forEach(p => upsertPlayer(p.id, p.name, now));
          broadcastRoomState();
          hooks.onLobbyChange(getLobbySnapshot());
        }
      } else {
        applyRoomStateAsGuest(msg, now);
      }
      return;
    }

    if (msg.t === 'PING') {
      const senderId = msg.clientId || msg.id;
      const p = players.find(x => x.id === senderId);
      if (p) p.lastSeen = now;
      return;
    }

    if (msg.t === 'LEAVE') {
      const senderId = msg.clientId || msg.id;
      if (!senderId || senderId === clientId) return;
      players = players.filter(x => x.id !== senderId);
      if (hostId === senderId) electHost();
      else if (isHost()) broadcastRoomState();
      hooks.onLobbyChange(getLobbySnapshot());
      return;
    }

    if (msg.t === 'START') {
      if (!msg.matchId || finishedMatchIds.has(msg.matchId)) return;
      const list = Array.isArray(msg.players) ? msg.players : [];
      if (!list.some(p => p.id === clientId)) return;
      beginMatch(msg);
      return;
    }
    return;
  }

  // ===== 対戦中（phase === 'playing'）=====
  if (phase === 'playing') {
    if (msg.matchId && msg.matchId !== matchId) return;

    if (msg.t === 'STATE') {
      const senderId = msg.clientId || msg.id;
      if (senderId === clientId) return;
      const p = players.find(x => x.id === senderId);
      if (!p || p.finished) return; // 確定済みスコアを古いSTATEで上書きしない
      p.lastSeen = now;
      if (typeof msg.score === 'number') p.score = Math.max(0, Math.floor(msg.score));
      if (typeof msg.fill === 'number') p.fill = Math.max(0, Math.min(100, Math.floor(msg.fill)));
      hooks.onOpponentsUpdate(getOpponents());
      hooks.onWaitingUpdate(getMatchPlayersSnapshot());
      return;
    }

    if (msg.t === 'ATK') {
      if (msg.to === clientId && selectedRule === 'attack') {
        const me = getMe();
        if (me && !me.finished) {
          hooks.onIncomingAttack({
            fromId: msg.from,
            fromName: msg.fromName || 'だれか',
            fruit: Math.max(0, Math.min(10, Math.floor(Number(msg.fruit) || 0))),
          });
        }
      }
      return;
    }

    // 確定イベント：各プレイヤーの正確な最終スコアを受信
    if (msg.t === 'PLAYER_FINISH' || msg.t === 'OVER') {
      const senderId = msg.clientId || msg.id;
      const p = players.find(x => x.id === senderId);
      if (p) {
        p.lastSeen = now;
        if (typeof msg.score === 'number' && Number.isFinite(msg.score)) {
          p.score = Math.max(0, Math.floor(msg.score));
        }
        if (msg.name) p.name = msg.name;
        const wonSurvival = msg.reason === 'win';
        p.reason = msg.reason || 'gameover';
        p.alive = wonSurvival;
        if (!p.finished) {
          p.finished = true;
          if (!wonSurvival) p.outOrder = ++outSeq;
        }
      }
      hooks.onOpponentsUpdate(getOpponents());
      hooks.onWaitingUpdate(getMatchPlayersSnapshot());
      evaluateMatchCompletion();
      return;
    }

    if (msg.t === 'LEAVE') {
      const senderId = msg.clientId || msg.id;
      const p = players.find(x => x.id === senderId);
      if (p && !p.finished) {
        p.alive = false;
        p.finished = true;
        p.reason = 'leave';
        p.outOrder = ++outSeq;
      }
      // ホストが途中離脱した場合は残存メンバー内で新ホストを繰り上げ
      if (hostId === senderId) {
        const remaining = players.filter(x => x.id !== senderId);
        if (remaining.length > 0) {
          remaining.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
          hostId = remaining[0].id;
        }
      }
      hooks.onOpponentsUpdate(getOpponents());
      hooks.onWaitingUpdate(getMatchPlayersSnapshot());
      evaluateMatchCompletion();
      return;
    }

    // ホストからの確定結果（MATCH_RESULT）：全員の画面に正確な順位＆スコアを同時反映
    if (msg.t === 'MATCH_RESULT' || msg.t === 'FINISH') {
      if (msg.matchId === matchId) {
        const list = Array.isArray(msg.standings) ? msg.standings : computeStandings();
        finalizeMatch(list, msg.finishedAt || now);
      }
      return;
    }
  }
}

// ===== 対戦進行・全員の最終スコア確定同期 =====
function beginMatch(msg) {
  helloWaitTimer = clearTimer(helloWaitTimer);
  joinVerifyTimer = clearTimer(joinVerifyTimer);
  resultFallbackTimer = clearTimer(resultFallbackTimer);
  timeEndFallbackTimer = clearTimer(timeEndFallbackTimer);

  phase = 'playing';
  matchId = msg.matchId;
  hostId = msg.hostId || hostId;
  selectedRule = RULES[msg.rule] ? msg.rule : 'original';
  outSeq = 0;

  const now = Date.now();
  players = msg.players.map(p => ({
    id: p.id,
    name: p.name || 'ゲスト',
    lastSeen: now,
    score: 0,
    fill: 0,
    alive: true,
    finished: false,
    outOrder: 0,
    reason: '',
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
    list.sort((a, b) => {
      if (a.alive !== b.alive) return a.alive ? -1 : 1;
      if (b.outOrder !== a.outOrder) return b.outOrder - a.outOrder;
      return b.score - a.score;
    });
  } else {
    list.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (a.alive !== b.alive) return a.alive ? -1 : 1;
      return 0;
    });
  }
  return list.map((p, idx) => ({
    rank: idx + 1,
    id: p.id,
    name: p.name,
    score: Math.max(0, Math.floor(p.score || 0)),
    alive: !!p.alive,
    reason: p.reason || '',
  }));
}

function evaluateMatchCompletion() {
  if (phase !== 'playing') return;
  const unfinished = players.filter(p => !p.finished);

  // アタックモード：残り1人が生存確定した瞬間、その勝者端末に正確な最終スコア送信を促す
  if (selectedRule === 'attack' && unfinished.length === 1) {
    if (unfinished[0].id === clientId) {
      hooks.onForceFinish('win');
    }
    return;
  }

  // 全員の最終スコア（PLAYER_FINISH）が揃った瞬間！
  if (unfinished.length === 0) {
    const standings = computeStandings();
    const finishedAt = Date.now();
    if (isHost()) {
      enqueueSend({
        t: 'MATCH_RESULT',
        matchId,
        rule: selectedRule,
        finishedAt,
        standings,
      });
      finalizeMatch(standings, finishedAt);
    } else if (!resultFallbackTimer) {
      // ホストのMATCH_RESULT配信を待ちつつ、万一ホスト応答がない場合の安全フォールバック
      const gen = connGen;
      resultFallbackTimer = setTimeout(() => {
        resultFallbackTimer = null;
        if (gen !== connGen || phase !== 'playing') return;
        finalizeMatch(computeStandings(), Date.now());
      }, 2200);
    }
  }
}

function finalizeMatch(standings, finishedAt = Date.now()) {
  if (phase !== 'playing') return;
  phase = 'result';
  const doneMatchId = matchId;
  if (doneMatchId) finishedMatchIds.add(doneMatchId);

  stateSyncTimer = clearTimer(stateSyncTimer, true);
  timeEndFallbackTimer = clearTimer(timeEndFallbackTimer);
  resultFallbackTimer = clearTimer(resultFallbackTimer);

  // 順位番号を確実に補完
  const normalized = (standings || []).map((s, idx) => ({
    rank: idx + 1,
    id: s.id,
    name: s.name || 'ゲスト',
    score: Math.max(0, Math.floor(Number(s.score) || 0)),
    alive: !!s.alive,
    reason: s.reason || '',
  }));

  hooks.onMatchFinish({
    matchId: doneMatchId,
    rule: selectedRule,
    ruleInfo: RULES[selectedRule],
    standings: normalized,
    myId: clientId,
    isHost: isHost(),
    finishedAt,
  });
}

function startStateSyncTimer() {
  stateSyncTimer = clearTimer(stateSyncTimer, true);
  const gen = connGen;
  stateSyncTimer = setInterval(() => {
    if (gen !== connGen || phase !== 'playing' || !pendingMyState) return;
    const me = getMe();
    if (me && me.finished) return; // 確定後はSTATEを送らない
    const { score, fill, alive } = pendingMyState;
    const fillBucket = Math.round(fill / 5);
    if (
      score !== lastSentState.score ||
      fillBucket !== lastSentState.fillBucket ||
      alive !== lastSentState.alive
    ) {
      lastSentState = { score, fillBucket, alive };
      enqueueSend({ t: 'STATE', matchId, clientId, score, fill, alive });
    }
  }, STATE_SYNC_MS);
}

function startLobbyTimers() {
  heartbeatTimer = clearTimer(heartbeatTimer, true);
  pruneTimer = clearTimer(pruneTimer, true);
  const gen = connGen;

  heartbeatTimer = setInterval(() => {
    if (gen !== connGen || !active || phase !== 'lobby') return;
    if (isHost()) broadcastRoomState();
    else if (hostId) enqueueSend({ t: 'PING', clientId });
  }, HEARTBEAT_MS);

  pruneTimer = setInterval(() => {
    if (gen !== connGen || !active || phase !== 'lobby') return;
    const now = Date.now();
    const before = players.length;
    players = players.filter(p => p.id === clientId || (now - p.lastSeen) < TIMEOUT_MS);
    if (players.length !== before) {
      if (!players.some(p => p.id === hostId)) electHost();
      else if (isHost()) broadcastRoomState();
      hooks.onLobbyChange(getLobbySnapshot());
    }
  }, 10000);
}

function getOpponents() {
  return players.filter(p => p.id !== clientId).map(p => ({
    id: p.id, name: p.name, score: p.score, fill: p.fill, alive: !p.finished, finished: p.finished,
  }));
}

function getMatchPlayersSnapshot() {
  return players.map(p => ({
    id: p.id,
    name: p.name,
    score: p.score,
    fill: p.fill,
    alive: p.alive,
    finished: p.finished,
    isMe: p.id === clientId,
  }));
}

function getLobbySnapshot() {
  return {
    myId: clientId,
    hostId,
    isHost: isHost(),
    rule: selectedRule,
    ruleInfo: RULES[selectedRule],
    players: players.map(p => ({ id: p.id, name: p.name, isHost: p.id === hostId, isMe: p.id === clientId })),
    canStart: isHost() && players.length >= 2 && players.length <= MAX_PLAYERS,
  };
}

function enterLobby(name) {
  const keepRule = selectedRule;
  resetMultiplayerConnection(false);
  selectedRule = keepRule;

  myName = (name || 'ゲスト').trim().slice(0, 10) || 'ゲスト';
  active = true;
  phase = 'lobby';
  hostId = null;
  matchId = null;
  players = [{
    id: clientId,
    name: myName,
    lastSeen: Date.now(),
    score: 0,
    fill: 0,
    alive: true,
    finished: false,
    outOrder: 0,
    reason: '',
  }];

  startLobbyTimers();
  hooks.onLobbyChange(getLobbySnapshot());
  openRealtimeSSE(false);
}

// ===== 公開API =====
window.resetMultiplayerConnection = resetMultiplayerConnection;

window.SuikaMulti = {
  RULES,
  get myId() { return clientId; },
  get phase() { return phase; },
  get rule() { return selectedRule; },

  init(cb) {
    hooks = Object.assign(hooks, cb || {});
  },

  resetMultiplayerConnection,
  enterLobby,

  manualReset(name) {
    const targetName = (name || myName || 'ゲスト').trim().slice(0, 10) || 'ゲスト';
    const keepRule = selectedRule;
    resetMultiplayerConnection(true);
    selectedRule = keepRule;
    hooks.onConnChange('resetting', '🔄 通信をリセットして再接続中...');
    hooks.onLobbyChange(getLobbySnapshot());
    autoResetTimer = setTimeout(() => {
      autoResetTimer = null;
      enterLobby(targetName);
    }, 350);
  },

  setRule(rule) {
    if (!isHost() || phase !== 'lobby' || !RULES[rule]) return;
    selectedRule = rule;
    broadcastRoomState();
    hooks.onLobbyChange(getLobbySnapshot());
  },

  requestStartMatch() {
    if (!isHost() || phase !== 'lobby' || players.length < 2) return;
    const mid = 'm_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 5);
    const startMsg = {
      t: 'START',
      matchId: mid,
      hostId: clientId,
      rule: selectedRule,
      players: players.map(p => ({ id: p.id, name: p.name })),
    };
    enqueueSend(startMsg);
    beginMatch(startMsg);
  },

  reportMyState(score, fill, alive) {
    if (phase !== 'playing') return;
    const me = getMe();
    if (me && me.finished) return;
    const sc = Math.max(0, Math.floor(score));
    const fl = Math.max(0, Math.min(100, Math.floor(fill)));
    if (me) {
      me.score = sc;
      me.fill = fl;
      me.alive = !!alive;
      me.lastSeen = Date.now();
    }
    pendingMyState = { score: sc, fill: fl, alive: !!alive };
  },

  // 自分のゲームオーバー・ギブアップ・タイムアップ・生存勝利時に正確な最終スコアを確定送信
  reportMyFinish(finalScore, reason = 'gameover') {
    if (phase !== 'playing') return;
    const me = getMe();
    const sc = Math.max(0, Math.floor(finalScore));
    const wonSurvival = reason === 'win';
    if (me) {
      if (me.finished) return;
      me.score = sc;
      me.alive = wonSurvival;
      me.finished = true;
      me.reason = reason;
      if (!wonSurvival) me.outOrder = ++outSeq;
    }
    pendingMyState = { score: sc, fill: 100, alive: wonSurvival };
    lastSentState = { score: sc, fillBucket: 20, alive: wonSurvival };

    enqueueSend({
      t: 'PLAYER_FINISH',
      matchId,
      clientId,
      name: myName,
      score: sc,
      reason,
    });

    hooks.onOpponentsUpdate(getOpponents());
    hooks.onWaitingUpdate(getMatchPlayersSnapshot());
    evaluateMatchCompletion();

    // タイムリミット終了時：万一相手の通信が途切れていても3.5秒後に確定
    if (reason === 'timeup' && !timeEndFallbackTimer) {
      const gen = connGen;
      timeEndFallbackTimer = setTimeout(() => {
        timeEndFallbackTimer = null;
        if (gen !== connGen || phase !== 'playing') return;
        players.forEach(p => { if (!p.finished) { p.finished = true; p.reason = 'timeup'; } });
        evaluateMatchCompletion();
      }, 3500);
    }
  },

  getWaitingSnapshot() {
    return getMatchPlayersSnapshot();
  },

  sendAttack(fruitLvl) {
    if (phase !== 'playing' || selectedRule !== 'attack') return null;
    const aliveOpps = players.filter(p => p.id !== clientId && !p.finished);
    if (aliveOpps.length === 0) return null;
    let target;
    if (aliveOpps.length === 1) {
      target = aliveOpps[0];
    } else if (Math.random() < 0.6) {
      target = aliveOpps.slice().sort((a, b) => b.score - a.score)[0];
    } else {
      target = aliveOpps[Math.floor(Math.random() * aliveOpps.length)];
    }
    enqueueSend({
      t: 'ATK',
      matchId,
      from: clientId,
      fromName: myName,
      to: target.id,
      fruit: fruitLvl,
    });
    return target.name;
  },

  returnToLobby(name) {
    if (name) myName = name.trim().slice(0, 10) || 'ゲスト';
    if (!active || !es || es.readyState !== 1) {
      enterLobby(myName);
      return;
    }
    stateSyncTimer = clearTimer(stateSyncTimer, true);
    timeEndFallbackTimer = clearTimer(timeEndFallbackTimer);
    resultFallbackTimer = clearTimer(resultFallbackTimer);
    phase = 'lobby';
    matchId = null;
    const now = Date.now();
    players.forEach(p => {
      p.score = 0; p.fill = 0; p.alive = true; p.finished = false; p.outOrder = 0; p.reason = ''; p.lastSeen = now;
    });
    if (!players.some(p => p.id === clientId)) {
      players.push({ id: clientId, name: myName, lastSeen: now, score: 0, fill: 0, alive: true, finished: false, outOrder: 0, reason: '' });
    }
    if (!players.some(p => p.id === hostId)) electHost();
    if (isHost()) broadcastRoomState();
    else enqueueSend({ t: 'HELLO', clientId, name: myName });
    hooks.onLobbyChange(getLobbySnapshot());
  },

  leaveAll() {
    resetMultiplayerConnection(true);
  },
};

window.addEventListener('pagehide', () => {
  if (active && navigator.sendBeacon) {
    try {
      const payload = JSON.stringify({ t: 'LEAVE', matchId, clientId, mid: 'lv_' + Date.now().toString(36) });
      navigator.sendBeacon(NTFY_BASE, new Blob([payload], { type: 'text/plain; charset=utf-8' }));
    } catch (_) {}
  }
});
})();
