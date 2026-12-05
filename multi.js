(() => {
'use strict';

// スイカゲーム対戦専用の固定ランダム英数字トピック（ルームコード不要）
const NTFY_TOPIC = 'suika_vs_8k4m9p2x7q3w5n1v';
const NTFY_BASE = 'https://ntfy.sh/' + NTFY_TOPIC;
// 過去ログ（幽霊部屋）を一切拾わないよう since 指定なしのリアルタイム受信のみを使用
const SSE_URL = NTFY_BASE + '/sse';

const MAX_PLAYERS = 4;
const CONNECT_TIMEOUT_MS = 5000;      // 5秒以上接続が開かなければ自動クリーンリセット
const HOST_BROADCAST_MS = 4000;       // ホスト待機中：4秒ごとにROOM_STATEを定期配信
const GUEST_JOIN_RESEND_MS = 2500;    // 参加者待機中：合流まで2.5秒ごとにJOINを自動再送
const AUTO_RESET_DELAY_MS = 1500;     // 自動リセット後の再接続待機時間（1.5秒）
const HEARTBEAT_MS = 20000;           // 20秒ごとの参加者の生存確認（PING）
const STATE_SYNC_MS = 2500;           // スコア＆詰まり度は2.5秒ごと・変化時のみ送信
const FINISH_RESEND_MS = 3000;        // 終了確定後は結果受信まで3秒ごとにPLAYER_FINISHを再送
const MATCH_RESULT_RETRY_MS = 1500;   // ホストはMATCH_RESULTを1.5秒後に1回念押し再送
const GUEST_RESULT_FAILSAFE_MS = 3000;// ゲストは全員終了検知後3秒でMATCH_RESULT未着でも自動遷移
const SSE_STALE_WAIT_MS = 9000;       // 待機中に9秒以上SSE反応がなければ自動再接続
const POST_TIMEOUT_MS = 6000;         // fetchハング防止タイムアウト
const TIMEOUT_MS = 80000;             // 80秒の余裕あるタイムアウト
const POST_MIN_GAP = 350;             // 429対策：送信間隔の下限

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
let myRole = 'guest'; // 'host' | 'guest'（明示選択・参加者は絶対にホスト昇格しない）
let joinedRoom = false;
let hostId = null;
let selectedRule = 'original';
let matchId = null;
let outSeq = 0;
let players = []; // [{ id, name, lastSeen, score, fill, alive, finished, outOrder, reason }]
let finishedMatchIds = new Set();

let es = null;
let bc = null;
let seenIds = new Set();
let sendQueue = [];
let sending = false;
let lastPostAt = 0;
let lastJoinSentAt = 0;

let sendDrainTimer = null;
let connectWatchdogTimer = null;
let hostBroadcastTimer = null;
let guestJoinTimer = null;
let autoResetTimer = null;
let matchReconnectTimer = null;
let heartbeatTimer = null;
let pruneTimer = null;
let stateSyncTimer = null;
let finishResendTimer = null;
let matchResultRetryTimer = null;
let timeEndFallbackTimer = null;
let resultFallbackTimer = null;

let pendingMyState = null;
let lastSentState = { score: -1, fillBucket: -1, alive: true };
let myFinishPayload = null;
let lastMatchResultMsg = null;
let lastResultReplyAt = 0;
let lastSseActivityAt = 0;
let attackVictoryNotified = false;

// コールバック（game.js から登録）
let hooks = {
  onLobbyChange: () => {},
  onConnChange: () => {},
  onMatchStart: () => {},
  onOpponentsUpdate: () => {},
  onWaitingUpdate: () => {},
  onAttackVictory: () => {},
  onForceFinish: () => {},
  onIncomingAttack: () => {},
  onMatchFinish: () => {},
};

function getMe() {
  return players.find(p => p.id === clientId) || null;
}

function isHost() {
  if (phase === 'lobby') return myRole === 'host';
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
  if (bc) {
    bc.onmessage = null;
    try { bc.close(); } catch (_) {}
    bc = null;
  }

  sendDrainTimer = clearTimer(sendDrainTimer);
  connectWatchdogTimer = clearTimer(connectWatchdogTimer);
  hostBroadcastTimer = clearTimer(hostBroadcastTimer, true);
  guestJoinTimer = clearTimer(guestJoinTimer, true);
  autoResetTimer = clearTimer(autoResetTimer);
  matchReconnectTimer = clearTimer(matchReconnectTimer);
  matchResultRetryTimer = clearTimer(matchResultRetryTimer);
  timeEndFallbackTimer = clearTimer(timeEndFallbackTimer);
  resultFallbackTimer = clearTimer(resultFallbackTimer);
  heartbeatTimer = clearTimer(heartbeatTimer, true);
  pruneTimer = clearTimer(pruneTimer, true);
  stateSyncTimer = clearTimer(stateSyncTimer, true);
  finishResendTimer = clearTimer(finishResendTimer, true);

  sendQueue = [];
  sending = false;
  lastPostAt = 0;
  lastJoinSentAt = 0;
  seenIds.clear();
  finishedMatchIds.clear();

  active = false;
  phase = 'idle';
  joinedRoom = false;
  hostId = null;
  matchId = null;
  outSeq = 0;
  players = [];
  pendingMyState = null;
  lastSentState = { score: -1, fillBucket: -1, alive: true };
  myFinishPayload = null;
  lastMatchResultMsg = null;
  lastResultReplyAt = 0;
  lastSseActivityAt = 0;
  attackVictoryNotified = false;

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

  if (
    payload.t === 'STATE' ||
    payload.t === 'PLAYER_FINISH' ||
    payload.t === 'MATCH_RESULT' ||
    payload.t === 'JOIN' ||
    payload.t === 'ROOM_STATE'
  ) {
    const idx = sendQueue.findIndex(q => q.payload.t === payload.t);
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
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const abortTid = ctrl ? setTimeout(() => ctrl.abort(), POST_TIMEOUT_MS) : null;

  const bodyStr = JSON.stringify(item.payload);
  // 同一ブラウザ内の別タブ間にもntfy.shと同一エンベロープ形式でミラー配信（重複はseenIdsで除外）
  if (bc) {
    try {
      bc.postMessage(JSON.stringify({
        event: 'message',
        id: 'bc_' + item.payload.mid,
        message: bodyStr,
      }));
    } catch (_) {}
  }

  fetch(NTFY_BASE, Object.assign({
    method: 'POST',
    mode: 'cors',
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    body: bodyStr,
  }, ctrl ? { signal: ctrl.signal } : {})).then(res => {
    if (gen !== connGen) return;
    if (res.status === 429) {
      console.warn('[SuikaMulti] POST 429 rate-limited:', item.payload.t);
      if (item.payload.t !== 'STATE') sendQueue.unshift(item);
      lastPostAt = Date.now() + 2500;
    } else if (!res.ok) {
      console.warn('[SuikaMulti] POST error:', res.status, item.payload.t);
      if (item.onFail) item.onFail();
    }
  }).catch(err => {
    if (gen !== connGen) return;
    console.warn('[SuikaMulti] POST failed:', item.payload.t, err && err.name ? err.name : err);
    if (item.onFail) item.onFail();
  }).finally(() => {
    if (abortTid) clearTimeout(abortTid);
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

// ===== 自動クリーンリセット＆再接続（元の役割を維持） =====
function triggerAutoReset() {
  if (autoResetTimer) return;
  const savedName = myName;
  const savedRule = selectedRule;
  const savedRole = myRole;

  resetMultiplayerConnection(false);
  selectedRule = savedRule;
  myRole = savedRole;
  hooks.onConnChange('resetting', '🔄 通信をリセットして再接続中...');
  hooks.onLobbyChange(getLobbySnapshot());

  autoResetTimer = setTimeout(() => {
    autoResetTimer = null;
    enterLobby(savedName, savedRole);
  }, AUTO_RESET_DELAY_MS);
}

function handleSseData(rawData) {
  lastSseActivityAt = Date.now();
  try {
    const outer = JSON.parse(rawData);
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
  } catch (err) {
    console.warn('[SuikaMulti] Message parse error:', err);
  }
}

function ensureLocalChannel(gen) {
  if (bc || typeof BroadcastChannel === 'undefined') return;
  try {
    bc = new BroadcastChannel(NTFY_TOPIC);
    bc.onmessage = ev => {
      if (gen !== connGen || !active) return;
      if (typeof ev.data === 'string') handleSseData(ev.data);
    };
  } catch (_) {}
}

// ===== リアルタイムSSE接続（sinceなし） =====
function openRealtimeSSE(isMatchReconnect = false) {
  if (!active) return;
  const gen = connGen;
  ensureLocalChannel(gen);

  if (es) {
    es.onopen = es.onmessage = es.onerror = null;
    try { es.close(); } catch (_) {}
    es = null;
  }

  connectWatchdogTimer = clearTimer(connectWatchdogTimer);
  if (!isMatchReconnect) {
    if (phase === 'lobby' && myRole === 'host') {
      hooks.onConnChange('ok', '🟢 部屋を公開中');
      broadcastRoomState();
      startHostBroadcastTimer();
    } else if (phase === 'lobby' && myRole === 'guest') {
      hooks.onConnChange('connecting', '🔍 ホストの部屋を探しています…');
      sendJoinRequest();
      startGuestJoinTimer();
    } else {
      hooks.onConnChange('connecting', '🟡 接続中...');
    }
    // 接続失敗時でもclientIdやplayersを壊さない（SSEのみ安全に再接続）
    connectWatchdogTimer = setTimeout(() => {
      connectWatchdogTimer = null;
      if (gen !== connGen || !active) return;
      if (!es || es.readyState !== 1) scheduleMatchSSEReconnect(gen);
    }, CONNECT_TIMEOUT_MS);
  }

  try {
    es = new EventSource(SSE_URL);
  } catch (_) {
    scheduleMatchSSEReconnect(gen);
    return;
  }

  es.onopen = () => {
    if (gen !== connGen || !active) return;
    connectWatchdogTimer = clearTimer(connectWatchdogTimer);
    lastSseActivityAt = Date.now();

    if (phase === 'lobby') {
      if (myRole === 'host') {
        hooks.onConnChange('ok', '🟢 部屋を公開中');
        broadcastRoomState();
        startHostBroadcastTimer();
      } else {
        if (joinedRoom) {
          hooks.onConnChange('ok', '🟢 参加完了！ホストの開始を待っています');
        } else {
          hooks.onConnChange('connecting', '🔍 ホストの部屋を探しています…');
          sendJoinRequest();
          startGuestJoinTimer();
        }
      }
      hooks.onLobbyChange(getLobbySnapshot());
    } else {
      hooks.onConnChange('ok', '🟢 接続中');
      // 待機中に再接続が完了したら、即座に自分の確定終了情報を再送
      if (phase === 'playing' && myFinishPayload) {
        sendMyFinishNow();
      }
    }
  };

  es.addEventListener('keepalive', () => {
    if (gen !== connGen || !active) return;
    lastSseActivityAt = Date.now();
  });

  es.onmessage = ev => {
    if (gen !== connGen || !active) return;
    handleSseData(ev.data);
  };

  es.onerror = () => {
    if (gen !== connGen || !active) return;
    console.warn('[SuikaMulti] SSE error in phase:', phase);
    // 重要：ロビー中でもclientIdやplayersを破棄するtriggerAutoResetは呼ばず、SSEだけを安全に張り直す
    if (es) {
      es.onopen = es.onmessage = es.onerror = null;
      try { es.close(); } catch (_) {}
      es = null;
    }
    if (phase === 'playing' || phase === 'result') {
      hooks.onConnChange('reconnecting', '🟡 再接続中...');
    }
    scheduleMatchSSEReconnect(gen);
  };
}

function scheduleMatchSSEReconnect(gen) {
  if (matchReconnectTimer || gen !== connGen || !active) return;
  matchReconnectTimer = setTimeout(() => {
    matchReconnectTimer = null;
    if (gen !== connGen || !active) return;
    openRealtimeSSE(true);
  }, 2500);
}

function sendMyFinishNow() {
  if (!active || phase !== 'playing' || !myFinishPayload) return;
  enqueueSend(Object.assign({ t: 'PLAYER_FINISH' }, myFinishPayload));
}

function startFinishResendTimer() {
  finishResendTimer = clearTimer(finishResendTimer, true);
  const gen = connGen;
  finishResendTimer = setInterval(() => {
    if (gen !== connGen || !active || phase !== 'playing' || !myFinishPayload) {
      finishResendTimer = clearTimer(finishResendTimer, true);
      return;
    }
    // 待機中のSSE健全性チェック：切断や無応答（9秒以上SSE活動なし）を検知したら自動再接続
    const sseBroken = !es || es.readyState !== 1;
    const sseStale = lastSseActivityAt > 0 && (Date.now() - lastSseActivityAt > SSE_STALE_WAIT_MS);
    if (sseBroken || sseStale) {
      hooks.onConnChange('reconnecting', '🟡 通信を再接続中...');
      openRealtimeSSE(true);
    }
    // 3秒ごとに自分の確定終了情報（PLAYER_FINISH）を再送
    sendMyFinishNow();
    evaluateMatchCompletion();
  }, FINISH_RESEND_MS);
}

// ===== 明示ロール方式（ホスト：4秒ごとにROOM_STATE配信 / 参加者：合流まで2.5秒ごとにJOIN再送） =====
function sendJoinRequest(targetHostId = null, force = false) {
  if (!active || phase !== 'lobby' || myRole !== 'guest') return;
  const now = Date.now();
  if (!force && now - lastJoinSentAt < 1000) return;
  lastJoinSentAt = now;
  const payload = { t: 'JOIN', clientId, name: myName };
  if (targetHostId || hostId) payload.hostId = targetHostId || hostId;
  enqueueSend(payload);
}

function startHostBroadcastTimer() {
  hostBroadcastTimer = clearTimer(hostBroadcastTimer, true);
  if (myRole !== 'host') return;
  const gen = connGen;
  hostBroadcastTimer = setInterval(() => {
    if (gen !== connGen || !active || phase !== 'lobby' || myRole !== 'host') {
      hostBroadcastTimer = clearTimer(hostBroadcastTimer, true);
      return;
    }
    const sseBroken = !es || es.readyState !== 1;
    const sseStale = lastSseActivityAt > 0 && (Date.now() - lastSseActivityAt > 20000);
    if (sseBroken || sseStale) openRealtimeSSE(true);
    broadcastRoomState();
  }, HOST_BROADCAST_MS);
}

function startGuestJoinTimer() {
  guestJoinTimer = clearTimer(guestJoinTimer, true);
  if (myRole !== 'guest' || joinedRoom) return;
  const gen = connGen;
  guestJoinTimer = setInterval(() => {
    if (gen !== connGen || !active || phase !== 'lobby' || myRole !== 'guest' || joinedRoom) {
      guestJoinTimer = clearTimer(guestJoinTimer, true);
      return;
    }
    const sseBroken = !es || es.readyState !== 1;
    const sseStale = lastSseActivityAt > 0 && (Date.now() - lastSseActivityAt > 15000);
    if (sseBroken || sseStale) openRealtimeSSE(true);
    sendJoinRequest();
  }, GUEST_JOIN_RESEND_MS);
}

// ===== プレイヤー管理（自動ホスト昇格は完全廃止） =====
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
    finishedAt: 0,
    outOrder: 0,
    reason: '',
  };
  players.push(p);
  return p;
}

function broadcastRoomState() {
  if (myRole !== 'host' || phase !== 'lobby') return;
  enqueueSend({
    t: 'ROOM_STATE',
    hostId: clientId,
    rule: selectedRule,
    players: players.map(p => ({ id: p.id, name: p.name })),
  });
}

function applyRoomStateAsGuest(msg, now) {
  if (myRole !== 'guest') return;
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
      finishedAt: 0,
      outOrder: 0,
      reason: '',
    });
  }

  const confirmedMe = nextList.some(x => x.id === clientId);
  if (confirmedMe) {
    joinedRoom = true;
    guestJoinTimer = clearTimer(guestJoinTimer, true);
    players = nextList.slice(0, MAX_PLAYERS);
    hooks.onConnChange('ok', '🟢 参加完了！ホストの開始を待っています');
  } else {
    joinedRoom = false;
    players = nextList.slice(0, MAX_PLAYERS);
    if (players.length >= MAX_PLAYERS) {
      hooks.onConnChange('connecting', '⚠️ 満員です（4/4人）空きを待機中…');
    } else {
      hooks.onConnChange('connecting', '🔍 ホストの部屋を探しています…');
      sendJoinRequest(hostId);
    }
    startGuestJoinTimer();
  }
  hooks.onLobbyChange(getLobbySnapshot());
}

// ===== メッセージ受信ハンドラ =====
function handleMessage(msg) {
  const now = Date.now();

  if (phase === 'lobby') {
    if (msg.t === 'JOIN' || msg.t === 'HELLO') {
      const senderId = msg.clientId || msg.id;
      if (!senderId || senderId === clientId) return;
      // ホストはhostId/targetHostの不一致で絶対に弾かず、届いたJOINをすべて受け入れて即ROOM_STATEを返信
      if (myRole === 'host') {
        upsertPlayer(senderId, msg.name, now);
        broadcastRoomState();
        hooks.onLobbyChange(getLobbySnapshot());
      }
      return;
    }

    if (msg.t === 'ROOM_STATE') {
      if (!msg.hostId || msg.hostId === clientId) return;
      // 参加者のみホストのROOM_STATEを反映（ホストは他ホストのROOM_STATEで勝手に降格しない）
      if (myRole === 'guest') {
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
      if (myRole === 'host') {
        const before = players.length;
        players = players.filter(x => x.id !== senderId);
        if (players.length !== before) {
          broadcastRoomState();
          hooks.onLobbyChange(getLobbySnapshot());
        }
      } else {
        // 参加者はホストが抜けても絶対にホスト昇格せず、再度ホスト探しに戻る
        if (hostId === senderId) {
          joinedRoom = false;
          hostId = null;
          players = [{
            id: clientId,
            name: myName,
            lastSeen: now,
            score: 0,
            fill: 0,
            alive: true,
            finished: false,
            finishedAt: 0,
            outOrder: 0,
            reason: '',
          }];
          hooks.onConnChange('connecting', '🔍 ホストの部屋を探しています…');
          sendJoinRequest();
          startGuestJoinTimer();
        } else {
          players = players.filter(x => x.id !== senderId);
        }
        hooks.onLobbyChange(getLobbySnapshot());
      }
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

    // 確定イベント：各プレイヤーの正確な最終スコアを受信（3秒ごとの再送にも冪等対応）
    if (msg.t === 'PLAYER_FINISH' || msg.t === 'OVER') {
      const senderId = msg.clientId || msg.id;
      if (!senderId || senderId === clientId) return;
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
        p.finishedAt = typeof msg.finishedAt === 'number' ? msg.finishedAt : (p.finishedAt || now);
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
        lastMatchResultMsg = {
          t: 'MATCH_RESULT',
          matchId: msg.matchId,
          rule: msg.rule || selectedRule,
          finishedAt: msg.finishedAt || now,
          standings: list,
        };
        finalizeMatch(list, msg.finishedAt || now);
      }
      return;
    }
    return;
  }

  // ===== リザルト表示中（phase === 'result'）=====
  // 既にリザルトへ進んだ後で取り残された端末からPLAYER_FINISHが届いたら、確定済みMATCH_RESULTを再配信して救出
  if (phase === 'result' && lastMatchResultMsg) {
    if ((msg.t === 'PLAYER_FINISH' || msg.t === 'OVER') && msg.matchId === lastMatchResultMsg.matchId) {
      const senderId = msg.clientId || msg.id;
      if (senderId && senderId !== clientId && (now - lastResultReplyAt > 2000)) {
        if (isHost() || (now - lastResultReplyAt > 4500)) {
          lastResultReplyAt = now;
          enqueueSend(Object.assign({}, lastMatchResultMsg));
        }
      }
    }
  }
}

// ===== 対戦進行・全員の最終スコア確定同期 =====
function beginMatch(msg) {
  hostBroadcastTimer = clearTimer(hostBroadcastTimer, true);
  guestJoinTimer = clearTimer(guestJoinTimer, true);
  resultFallbackTimer = clearTimer(resultFallbackTimer);
  timeEndFallbackTimer = clearTimer(timeEndFallbackTimer);
  matchResultRetryTimer = clearTimer(matchResultRetryTimer);
  finishResendTimer = clearTimer(finishResendTimer, true);

  phase = 'playing';
  matchId = msg.matchId;
  hostId = msg.hostId || hostId;
  selectedRule = RULES[msg.rule] ? msg.rule : 'original';
  outSeq = 0;
  myFinishPayload = null;
  lastMatchResultMsg = null;
  lastResultReplyAt = 0;
  attackVictoryNotified = false;

  const now = Date.now();
  players = msg.players.map(p => ({
    id: p.id,
    name: p.name || 'ゲスト',
    lastSeen: now,
    score: 0,
    fill: 0,
    alive: true,
    finished: false,
    finishedAt: 0,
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

  // アタックモード：自分だけが最後の生き残りになった瞬間、勝利確定を通知（即リザルトかスコア延長か選択可）
  if (selectedRule === 'attack' && unfinished.length === 1) {
    if (unfinished[0].id === clientId && !attackVictoryNotified) {
      attackVictoryNotified = true;
      hooks.onAttackVictory({
        matchId,
        players: getMatchPlayersSnapshot(),
      });
    }
    return;
  }

  // 全員の最終スコア（PLAYER_FINISH）が揃った瞬間！
  if (unfinished.length === 0) {
    const standings = computeStandings();
    const finishedAt = Date.now();
    if (isHost()) {
      const resultMsg = {
        t: 'MATCH_RESULT',
        matchId,
        rule: selectedRule,
        finishedAt,
        standings,
      };
      lastMatchResultMsg = resultMsg;
      lastResultReplyAt = finishedAt;
      enqueueSend(Object.assign({}, resultMsg));

      // 取りこぼし防止：1.5秒後にもう1回だけ同じmatchIdで念押し再送
      const gen = connGen;
      const savedMsg = Object.assign({}, resultMsg);
      matchResultRetryTimer = clearTimer(matchResultRetryTimer);
      matchResultRetryTimer = setTimeout(() => {
        matchResultRetryTimer = null;
        if (gen !== connGen || !active) return;
        enqueueSend(Object.assign({}, savedMsg));
      }, MATCH_RESULT_RETRY_MS);

      finalizeMatch(standings, finishedAt);
    } else if (!resultFallbackTimer) {
      // 二重の安全装置：全員のPLAYER_FINISHが揃ってから3秒経ってもMATCH_RESULTが届かなければ自動でリザルト遷移
      const gen = connGen;
      resultFallbackTimer = setTimeout(() => {
        resultFallbackTimer = null;
        if (gen !== connGen || phase !== 'playing') return;
        const fallbackStandings = computeStandings();
        const ts = Date.now();
        lastMatchResultMsg = {
          t: 'MATCH_RESULT',
          matchId,
          rule: selectedRule,
          finishedAt: ts,
          standings: fallbackStandings,
        };
        finalizeMatch(fallbackStandings, ts);
      }, GUEST_RESULT_FAILSAFE_MS);
    }
  }
}

function finalizeMatch(standings, finishedAt = Date.now()) {
  if (phase !== 'playing') return;
  phase = 'result';
  const doneMatchId = matchId;
  if (doneMatchId) finishedMatchIds.add(doneMatchId);

  stateSyncTimer = clearTimer(stateSyncTimer, true);
  finishResendTimer = clearTimer(finishResendTimer, true);
  timeEndFallbackTimer = clearTimer(timeEndFallbackTimer);
  resultFallbackTimer = clearTimer(resultFallbackTimer);
  myFinishPayload = null;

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
    if (gen !== connGen || phase !== 'playing') return;
    // プレイ中もSSEが切断または45秒以上無音なら自動再接続（相手のPLAYER_FINISH取りこぼし防止）
    const sseBroken = !es || es.readyState !== 1;
    const sseStale = lastSseActivityAt > 0 && (Date.now() - lastSseActivityAt > 45000);
    if (sseBroken || sseStale) openRealtimeSSE(true);
    if (!pendingMyState) return;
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

  // 参加者は合流済みなら20秒ごとにPING送信してホストからのタイムアウト除去を防ぐ
  heartbeatTimer = setInterval(() => {
    if (gen !== connGen || !active || phase !== 'lobby') return;
    if (myRole === 'guest' && joinedRoom && hostId) {
      enqueueSend({ t: 'PING', clientId });
    }
  }, HEARTBEAT_MS);

  pruneTimer = setInterval(() => {
    if (gen !== connGen || !active || phase !== 'lobby') return;
    const now = Date.now();
    if (myRole === 'host') {
      const before = players.length;
      players = players.filter(p => p.id === clientId || (now - p.lastSeen) < TIMEOUT_MS);
      if (players.length !== before) {
        broadcastRoomState();
        hooks.onLobbyChange(getLobbySnapshot());
      }
    } else if (joinedRoom && hostId) {
      const host = players.find(p => p.id === hostId);
      if (host && (now - host.lastSeen) >= TIMEOUT_MS) {
        // ホスト応答が途絶えても参加者は絶対にホスト昇格せず、再検索へ戻る
        joinedRoom = false;
        hostId = null;
        players = [{
          id: clientId,
          name: myName,
          lastSeen: now,
          score: 0,
          fill: 0,
          alive: true,
          finished: false,
          finishedAt: 0,
          outOrder: 0,
          reason: '',
        }];
        hooks.onConnChange('connecting', '🔍 ホストの部屋を探しています…');
        sendJoinRequest();
        startGuestJoinTimer();
        hooks.onLobbyChange(getLobbySnapshot());
      }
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
    role: myRole,
    isHost: myRole === 'host',
    joinedRoom: myRole === 'host' ? true : joinedRoom,
    rule: selectedRule,
    ruleInfo: RULES[selectedRule],
    players: players.map(p => ({ id: p.id, name: p.name, isHost: p.id === hostId, isMe: p.id === clientId })),
    canStart: myRole === 'host' && players.length >= 2 && players.length <= MAX_PLAYERS,
  };
}

function enterLobby(name, role = 'guest') {
  const keepRule = selectedRule;
  const targetRole = role === 'host' ? 'host' : 'guest';
  resetMultiplayerConnection(false);
  selectedRule = keepRule;

  myName = (name || 'ゲスト').trim().slice(0, 10) || 'ゲスト';
  myRole = targetRole;
  active = true;
  phase = 'lobby';
  joinedRoom = targetRole === 'host';
  hostId = targetRole === 'host' ? clientId : null;
  matchId = null;
  players = [{
    id: clientId,
    name: myName,
    lastSeen: Date.now(),
    score: 0,
    fill: 0,
    alive: true,
    finished: false,
    finishedAt: 0,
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
  get role() { return myRole; },

  init(cb) {
    hooks = Object.assign(hooks, cb || {});
  },

  resetMultiplayerConnection,
  enterLobby,
  enterAsHost(name) { enterLobby(name, 'host'); },
  enterAsGuest(name) { enterLobby(name, 'guest'); },

  manualReset(name) {
    const targetName = (name || myName || 'ゲスト').trim().slice(0, 10) || 'ゲスト';
    const keepRule = selectedRule;
    const keepRole = myRole;
    resetMultiplayerConnection(true);
    selectedRule = keepRule;
    myRole = keepRole;
    hooks.onConnChange('resetting', '🔄 通信をリセットして再接続中...');
    hooks.onLobbyChange(getLobbySnapshot());
    autoResetTimer = setTimeout(() => {
      autoResetTimer = null;
      enterLobby(targetName, keepRole);
    }, 350);
  },

  setRule(rule) {
    if (myRole !== 'host' || phase !== 'lobby' || !RULES[rule]) return;
    selectedRule = rule;
    broadcastRoomState();
    hooks.onLobbyChange(getLobbySnapshot());
  },

  requestStartMatch() {
    if (myRole !== 'host' || phase !== 'lobby' || players.length < 2) return;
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

  // 自分のゲームオーバー・ギブアップ・タイムアップ・生存勝利時に正確な最終スコアを確定送信（3秒ごとに定期再送）
  reportMyFinish(finalScore, reason = 'gameover') {
    if (phase !== 'playing') return;
    const me = getMe();
    const sc = Math.max(0, Math.floor(finalScore));
    const wonSurvival = reason === 'win';
    const finishedAt = Date.now();
    if (me) {
      if (me.finished) {
        sendMyFinishNow();
        evaluateMatchCompletion();
        return;
      }
      me.score = sc;
      me.alive = wonSurvival;
      me.finished = true;
      me.finishedAt = finishedAt;
      me.reason = reason;
      if (!wonSurvival) me.outOrder = ++outSeq;
    }
    pendingMyState = { score: sc, fill: 100, alive: wonSurvival };
    lastSentState = { score: sc, fillBucket: 20, alive: wonSurvival };
    myFinishPayload = {
      matchId,
      clientId,
      name: myName,
      score: sc,
      finishedAt,
      reason,
    };

    // 通信が切れていれば即再接続を促しつつ、即時送信＆3秒ごとの定期再送を開始
    if (!es || es.readyState !== 1) openRealtimeSSE(true);
    sendMyFinishNow();
    startFinishResendTimer();

    hooks.onOpponentsUpdate(getOpponents());
    hooks.onWaitingUpdate(getMatchPlayersSnapshot());
    evaluateMatchCompletion();

    // タイムリミット終了時：万一相手の通信が途切れていても4秒後に確定
    if (reason === 'timeup' && !timeEndFallbackTimer) {
      const gen = connGen;
      timeEndFallbackTimer = setTimeout(() => {
        timeEndFallbackTimer = null;
        if (gen !== connGen || phase !== 'playing') return;
        players.forEach(p => { if (!p.finished) { p.finished = true; p.reason = 'timeup'; } });
        evaluateMatchCompletion();
      }, 4000);
    }
  },

  // 待機画面「🔄 結果を再確認」用：SSEを確認・復帰し、自分の確定終了情報を今すぐ再送
  resyncFinish() {
    if (!active || phase !== 'playing') return false;
    const sseBroken = !es || es.readyState !== 1;
    const sseStale = lastSseActivityAt > 0 && (Date.now() - lastSseActivityAt > 5000);
    if (sseBroken || sseStale) {
      hooks.onConnChange('reconnecting', '🟡 再接続して再確認中...');
      openRealtimeSSE(true);
    }
    if (myFinishPayload) {
      sendMyFinishNow();
      startFinishResendTimer();
    }
    hooks.onWaitingUpdate(getMatchPlayersSnapshot());
    evaluateMatchCompletion();
    return true;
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
    const keepRole = myRole;
    if (!active || !es || es.readyState !== 1) {
      enterLobby(myName, keepRole);
      return;
    }
    stateSyncTimer = clearTimer(stateSyncTimer, true);
    finishResendTimer = clearTimer(finishResendTimer, true);
    hostBroadcastTimer = clearTimer(hostBroadcastTimer, true);
    guestJoinTimer = clearTimer(guestJoinTimer, true);
    matchResultRetryTimer = clearTimer(matchResultRetryTimer);
    timeEndFallbackTimer = clearTimer(timeEndFallbackTimer);
    resultFallbackTimer = clearTimer(resultFallbackTimer);
    myFinishPayload = null;
    lastMatchResultMsg = null;
    attackVictoryNotified = false;
    phase = 'lobby';
    matchId = null;

    const now = Date.now();
    if (myRole === 'host') {
      // ホストはそのままホストとしてロビー再開（4秒ごとROOM_STATE配信を再開）
      hostId = clientId;
      joinedRoom = true;
      players.forEach(p => {
        p.score = 0; p.fill = 0; p.alive = true; p.finished = false; p.finishedAt = 0; p.outOrder = 0; p.reason = ''; p.lastSeen = now;
      });
      if (!players.some(p => p.id === clientId)) {
        players.push({ id: clientId, name: myName, lastSeen: now, score: 0, fill: 0, alive: true, finished: false, finishedAt: 0, outOrder: 0, reason: '' });
      }
      hooks.onConnChange('ok', '🟢 部屋を公開中');
      broadcastRoomState();
      startHostBroadcastTimer();
    } else {
      // 参加者はそのまま参加者として戻り、ホストのロビー再開を待って2.5秒ごとJOIN再送
      joinedRoom = false;
      hostId = null;
      players = [{
        id: clientId,
        name: myName,
        lastSeen: now,
        score: 0,
        fill: 0,
        alive: true,
        finished: false,
        finishedAt: 0,
        outOrder: 0,
        reason: '',
      }];
      hooks.onConnChange('connecting', '🔍 ホストの部屋を探しています…');
      sendJoinRequest();
      startGuestJoinTimer();
    }
    startLobbyTimers();
    hooks.onLobbyChange(getLobbySnapshot());
  },

  leaveAll() {
    resetMultiplayerConnection(true);
  },
};

// 画面復帰・ネットワーク復帰時の自動リカバリ（ロビー中＆対戦中）
function handleForegroundRecovery() {
  if (!active) return;
  if (phase === 'lobby') {
    const sseBroken = !es || es.readyState !== 1;
    const sseStale = lastSseActivityAt > 0 && (Date.now() - lastSseActivityAt > 15000);
    if (sseBroken || sseStale) {
      openRealtimeSSE(true);
    }
    if (myRole === 'host') {
      broadcastRoomState();
      startHostBroadcastTimer();
    } else if (!joinedRoom) {
      sendJoinRequest();
      startGuestJoinTimer();
    }
    return;
  }
  if (phase !== 'playing') return;
  const sseBroken = !es || es.readyState !== 1;
  const sseStale = lastSseActivityAt > 0 && (Date.now() - lastSseActivityAt > 12000);
  if (sseBroken || sseStale) {
    hooks.onConnChange('reconnecting', '🟡 復帰・再接続中...');
    openRealtimeSSE(true);
  }
  if (myFinishPayload) {
    sendMyFinishNow();
    startFinishResendTimer();
    evaluateMatchCompletion();
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') handleForegroundRecovery();
});
window.addEventListener('online', handleForegroundRecovery);

window.addEventListener('pagehide', () => {
  if (active && navigator.sendBeacon) {
    try {
      const payload = JSON.stringify({ t: 'LEAVE', matchId, clientId, mid: 'lv_' + Date.now().toString(36) });
      navigator.sendBeacon(NTFY_BASE, new Blob([payload], { type: 'text/plain; charset=utf-8' }));
    } catch (_) {}
  }
});
})();
