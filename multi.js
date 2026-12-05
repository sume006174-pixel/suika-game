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

function makeClientId() {
  // 辞書順比較が偏らないようランダム英数字を先頭に配置
  const rand = Math.random().toString(36).slice(2, 10).padEnd(8, '0');
  return 'c_' + rand + '_' + Date.now().toString(36);
}

let clientId = makeClientId();
let myName = 'ゲスト';
let connGen = 0; // 世代番号：古い接続・古いタイマーの割り込みを完全に遮断

let active = false;
let phase = 'idle'; // 'idle' | 'lobby' | 'playing' | 'result'
let hostId = null;
let selectedRule = 'original';
let matchId = null;
let outSeq = 0;
let players = []; // [{ id, name, lastSeen, score, fill, alive, outOrder }]
let finishedMatchIds = new Set();

// 通信・タイマーリソース（resetMultiplayerConnectionですべて確実に破棄）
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
  // 退室通知が必要な場合は破棄前に1回だけ非同期送信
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

  // 世代を進めて進行中のあらゆるコールバック・fetch結果を無効化
  connGen++;

  // EventSourceを確実にcloseして破棄
  if (es) {
    es.onopen = null;
    es.onmessage = null;
    es.onerror = null;
    try { es.close(); } catch (_) {}
    es = null;
  }

  // すべてのタイマーを完全にクリア
  sendDrainTimer = clearTimer(sendDrainTimer);
  connectWatchdogTimer = clearTimer(connectWatchdogTimer);
  helloWaitTimer = clearTimer(helloWaitTimer);
  joinVerifyTimer = clearTimer(joinVerifyTimer);
  autoResetTimer = clearTimer(autoResetTimer);
  matchReconnectTimer = clearTimer(matchReconnectTimer);
  timeEndFallbackTimer = clearTimer(timeEndFallbackTimer);
  heartbeatTimer = clearTimer(heartbeatTimer, true);
  pruneTimer = clearTimer(pruneTimer, true);
  stateSyncTimer = clearTimer(stateSyncTimer, true);

  // 送信キュー・受信済みID・部屋データ・対戦状態をすべて初期化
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

  // 新しいランダムclientIdを採番し直す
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

// ===== 自動クリーンリセット＆再接続（ロビー合流・接続失敗時） =====
function triggerAutoReset() {
  if (autoResetTimer) return;
  const savedName = myName;
  const savedRule = selectedRule;

  // 完全クリーンリセットを実行し、画面にステータス通知
  resetMultiplayerConnection(false);
  selectedRule = savedRule;
  hooks.onConnChange('resetting', '🔄 通信をリセットして再接続中...');
  hooks.onLobbyChange(getLobbySnapshot());

  // 1.5秒後にゼロから再接続＆再合流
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
    // 5秒以上接続が開かない場合は自動クリーンリセットして再接続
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
      // 接続が開いた直後に「今生きている部屋はある？」とHELLOを1回だけPOST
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
      // ロビーでの接続エラーは即座に完全クリーンリセット→1.5秒後に自動再接続
      triggerAutoReset();
    } else if (phase === 'playing') {
      // 対戦中の一時エラーでは強制退出させずSSEのみ再接続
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
    () => {
      // HELLO送信自体が通信失敗した場合もクリーンリセットで回復
      if (gen === connGen && phase === 'lobby') triggerAutoReset();
    }
  );

  // HELLO送信から2.5秒待っても生きているホストからROOM_STATEが返らなければ新ホスト開設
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
    // ホストのROOM_STATEに自分が反映されず合流失敗した場合は自動クリーンリセット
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
    outOrder: 0,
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
      outOrder: 0,
    });
  }

  const confirmedMe = nextList.some(x => x.id === clientId);
  if (confirmedMe) {
    // 合流完了！
    joinVerifyTimer = clearTimer(joinVerifyTimer);
    players = nextList.slice(0, MAX_PLAYERS);
  } else {
    // まだホスト名簿に自分が載っていなければJOINを送信して合流確認を待つ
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
  // clientId 辞書順で最小のプレイヤーを新ホストに選出
  const sorted = players.slice().sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  hostId = sorted[0].id;
  if (isHost() && phase === 'lobby') broadcastRoomState();
}

// ===== メッセージ受信ハンドラ =====
function handleMessage(msg) {
  const now = Date.now();

  if (phase === 'lobby') {
    // 1. 新規参加者の呼びかけ（HELLO）または合流申請（JOIN）
    if (msg.t === 'HELLO' || msg.t === 'JOIN') {
      const senderId = msg.clientId || msg.id;
      if (!senderId || senderId === clientId) return;
      if (msg.t === 'JOIN' && msg.targetHost && msg.targetHost !== clientId) return;
      if (isHost()) {
        upsertPlayer(senderId, msg.name, now);
        // 生きているホストが即座に最新のROOM_STATEを返信して合流完了させる
        broadcastRoomState();
        hooks.onLobbyChange(getLobbySnapshot());
      }
      return;
    }

    // 2. ホストからの部屋状態通知（ROOM_STATE）
    if (msg.t === 'ROOM_STATE') {
      if (!msg.hostId || msg.hostId === clientId) return;
      helloWaitTimer = clearTimer(helloWaitTimer);

      // 複数ホスト自動統合：clientId が辞書順で小さい方を唯一のホストにする
      if (isHost()) {
        if (msg.hostId < clientId) {
          // 相手の方が辞書順で小さい → 自分はゲストへ降格し、JOINを送り直す
          hostId = msg.hostId;
          applyRoomStateAsGuest(msg, now);
          if (!players.some(p => p.id === clientId)) {
            enqueueSend({ t: 'JOIN', clientId, name: myName, targetHost: msg.hostId });
            startJoinVerifyTimer();
          }
        } else {
          // 自分の方が辞書順で小さい → 相手側メンバーを吸収し、自分が唯一のホストとしてROOM_STATEを再送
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

    // 3. ゲスト生存確認（PING）
    if (msg.t === 'PING') {
      const senderId = msg.clientId || msg.id;
      const p = players.find(x => x.id === senderId);
      if (p) p.lastSeen = now;
      return;
    }

    // 4. 退室通知（LEAVE）
    if (msg.t === 'LEAVE') {
      const senderId = msg.clientId || msg.id;
      if (!senderId || senderId === clientId) return;
      players = players.filter(x => x.id !== senderId);
      if (hostId === senderId) electHost();
      else if (isHost()) broadcastRoomState();
      hooks.onLobbyChange(getLobbySnapshot());
      return;
    }

    // 5. 対戦開始合図（START）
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
      const p = players.find(x => x.id === senderId);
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

    if (msg.t === 'ATK') {
      if (msg.to === clientId && selectedRule === 'attack') {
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

    if (msg.t === 'OVER') {
      const senderId = msg.clientId || msg.id;
      const p = players.find(x => x.id === senderId);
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

    if (msg.t === 'LEAVE') {
      const senderId = msg.clientId || msg.id;
      const p = players.find(x => x.id === senderId);
      if (p && p.alive) {
        p.alive = false;
        p.outOrder = ++outSeq;
      }
      hooks.onOpponentsUpdate(getOpponents());
      checkMatchEnd();
      return;
    }

    if (msg.t === 'FINISH') {
      if (msg.matchId === matchId) {
        finalizeMatch(Array.isArray(msg.standings) ? msg.standings : computeStandings());
      }
      return;
    }
  }
}

// ===== 対戦進行 =====
function beginMatch(msg) {
  helloWaitTimer = clearTimer(helloWaitTimer);
  joinVerifyTimer = clearTimer(joinVerifyTimer);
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
  return list.map(p => ({ id: p.id, name: p.name, score: p.score, alive: p.alive }));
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
      enqueueSend({ t: 'FINISH', matchId, rule: selectedRule, standings });
    }
    finalizeMatch(standings);
  }
}

function finalizeMatch(standings) {
  if (phase !== 'playing') return;
  phase = 'result';
  if (matchId) finishedMatchIds.add(matchId);
  stateSyncTimer = clearTimer(stateSyncTimer, true);
  timeEndFallbackTimer = clearTimer(timeEndFallbackTimer);
  hooks.onMatchFinish({
    rule: selectedRule,
    ruleInfo: RULES[selectedRule],
    standings,
    myId: clientId,
  });
}

function startStateSyncTimer() {
  stateSyncTimer = clearTimer(stateSyncTimer, true);
  const gen = connGen;
  stateSyncTimer = setInterval(() => {
    if (gen !== connGen || phase !== 'playing' || !pendingMyState) return;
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
    id: p.id, name: p.name, score: p.score, fill: p.fill, alive: p.alive,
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
  // 必ず更地にしてから新しいclientIdとリアルタイムSSEで入室する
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
    outOrder: 0,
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

  // ロビーの「🔄 通信リセット」ボタン用：完全更地にして即再接続・再合流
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
    const sc = Math.floor(score);
    const fl = Math.max(0, Math.min(100, Math.floor(fill)));
    if (me) {
      me.score = sc;
      me.fill = fl;
      me.alive = !!alive;
      me.lastSeen = Date.now();
    }
    pendingMyState = { score: sc, fill: fl, alive: !!alive };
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
    enqueueSend({ t: 'OVER', matchId, clientId, score: sc });
    checkMatchEnd();
  },

  reportTimeUp(finalScore) {
    if (phase !== 'playing' || selectedRule !== 'timelimit') return;
    const me = getMe();
    const sc = Math.floor(finalScore);
    if (me) me.score = sc;
    enqueueSend({ t: 'OVER', matchId, clientId, score: sc });
    timeEndFallbackTimer = clearTimer(timeEndFallbackTimer);
    const gen = connGen;
    timeEndFallbackTimer = setTimeout(() => {
      if (gen !== connGen || phase !== 'playing') return;
      const standings = computeStandings();
      if (isHost()) enqueueSend({ t: 'FINISH', matchId, rule: selectedRule, standings });
      finalizeMatch(standings);
    }, 1000);
  },

  sendAttack(fruitLvl) {
    if (phase !== 'playing' || selectedRule !== 'attack') return null;
    const aliveOpps = players.filter(p => p.id !== clientId && p.alive);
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
    // SSEが切断されていた場合は完全クリーンリセットで再入室
    if (!active || !es || es.readyState !== 1) {
      enterLobby(myName);
      return;
    }
    stateSyncTimer = clearTimer(stateSyncTimer, true);
    timeEndFallbackTimer = clearTimer(timeEndFallbackTimer);
    phase = 'lobby';
    matchId = null;
    const now = Date.now();
    players.forEach(p => { p.score = 0; p.fill = 0; p.alive = true; p.outOrder = 0; p.lastSeen = now; });
    if (!players.some(p => p.id === clientId)) {
      players.push({ id: clientId, name: myName, lastSeen: now, score: 0, fill: 0, alive: true, outOrder: 0 });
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
