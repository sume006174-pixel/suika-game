(() => {
'use strict';

// ============================================================
// スイカゲーム 高速マルチ対戦通信モジュール（Google Apps Script CacheService 方式）
// ・ntfy.sh / EventSource は一切使用せず、RANKING_API_URL への fetch POST に統一
// ・サーバー側 CacheService + LockService が単一の正として部屋・順位を管理
// ============================================================

const MAX_PLAYERS = 4;
const LOBBY_POLL_MS = 2000;      // ロビー待機中の同期周期（2秒）
const PLAY_POLL_MS = 1800;       // 対戦中・終了待機中の同期周期（1.8秒）
const POST_TIMEOUT_MS = 8000;    // 1回のAPIリクエストのタイムアウト（8秒）

const RULES = {
  mirror50: {
    name: '🎯 ミラー100球',
    short: 'ミラー100球',
    desc: '全員同じツモ順で100球勝負！先に🍈メロンを作れば即勝利、達成者なしは100球後のスコア勝負！',
  },
  timelimit: {
    name: '⏱ タイムリミット',
    short: 'タイムリミット',
    desc: '3分間のスピード勝負！虹ゲージが5秒→3秒→1.8秒→終盤1秒へ段階加速！',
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

let apiUrl = '';
let clientId = makeClientId();
let myName = 'ゲスト';
let connGen = 0;

let active = false;
let phase = 'idle';   // 'idle' | 'lobby' | 'playing' | 'result'
let myRole = 'guest'; // 'host' | 'guest'（明示選択・参加者は絶対にホスト昇格しない）
let joinedRoom = false;
let roomId = null;
let hostId = null;
let selectedRule = 'mirror50';
let matchId = null;
let matchSeed = 1;
let players = [];
let finishedMatchIds = new Set();
let seenAttackIds = new Set();

let pollTimer = null;
let pollInFlight = false;
let autoResetTimer = null;
let timeEndFallbackTimer = null;

let myLiveState = { score: 0, fill: 0, alive: true };
let myFinishState = null; // { finished: true, finalScore, reason }
let pendingAttacks = [];  // [{ fruitLevel, targetId }]
let attackVictoryNotified = false;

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

function clearTimer(id, isInterval = false) {
  if (!id) return null;
  if (isInterval) clearInterval(id);
  else clearTimeout(id);
  return null;
}

function getApiUrl() {
  return typeof apiUrl === 'string' ? apiUrl.trim() : '';
}

function hasApiUrl() {
  return /^https?:\/\//i.test(getApiUrl());
}

// ===== GAS API 共通POST（CORSプリフライト回避のため text/plain でJSON送信） =====
async function postVs(payload, gen) {
  const url = getApiUrl();
  if (!url) return null;
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const tid = ctrl ? setTimeout(() => ctrl.abort(), POST_TIMEOUT_MS) : null;
  try {
    const res = await fetch(url, Object.assign({
      method: 'POST',
      mode: 'cors',
      redirect: 'follow',
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      body: JSON.stringify(payload),
    }, ctrl ? { signal: ctrl.signal } : {}));
    if (gen !== connGen) return null;
    if (!res.ok) {
      console.warn('[SuikaMulti] HTTP error:', res.status, payload.type);
      return null;
    }
    const data = await res.json();
    if (gen !== connGen) return null;
    return data && typeof data === 'object' ? data : null;
  } catch (err) {
    if (gen === connGen) {
      console.warn('[SuikaMulti] POST failed:', payload.type, err && err.name ? err.name : err);
    }
    return null;
  } finally {
    if (tid) clearTimeout(tid);
  }
}

// ===== 完全クリーンリセット処理 =====
function resetMultiplayerConnection(sendLeave = false) {
  if (sendLeave && active && roomId && clientId && hasApiUrl()) {
    try {
      const body = JSON.stringify({ type: 'vs_leave', roomId, clientId });
      fetch(getApiUrl(), {
        method: 'POST',
        mode: 'cors',
        redirect: 'follow',
        keepalive: true,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        body,
      }).catch(() => {});
    } catch (_) {}
  }

  connGen++;
  pollTimer = clearTimer(pollTimer);
  autoResetTimer = clearTimer(autoResetTimer);
  timeEndFallbackTimer = clearTimer(timeEndFallbackTimer);
  pollInFlight = false;

  active = false;
  phase = 'idle';
  joinedRoom = false;
  roomId = null;
  hostId = null;
  matchId = null;
  players = [];
  finishedMatchIds.clear();
  seenAttackIds.clear();
  myLiveState = { score: 0, fill: 0, alive: true };
  myFinishState = null;
  pendingAttacks = [];
  attackVictoryNotified = false;

  clientId = makeClientId();
}

// ===== サーバーから返った最新roomをローカル状態＆UIへ反映 =====
function applyRoomSnapshot(room, incomingAttacks = []) {
  if (!active) return;

  if (!room) {
    if (phase === 'lobby' && myRole === 'guest') {
      joinedRoom = false;
      roomId = null;
      hostId = null;
      players = [{
        id: clientId, name: myName, isHost: false,
        score: 0, fill: 0, alive: true, finished: false, finalScore: 0, reason: '',
      }];
      hooks.onConnChange('connecting', '🔍 ホストの部屋を探しています…');
      hooks.onLobbyChange(getLobbySnapshot());
    }
    return;
  }

  roomId = room.roomId || roomId;
  hostId = room.hostId || hostId;
  if (room.rule && RULES[room.rule]) selectedRule = room.rule;

  const members = Array.isArray(room.members) ? room.members : [];
  players = members.map(m => ({
    id: m.id,
    name: m.name || 'ゲスト',
    isHost: m.id === room.hostId,
    score: Math.max(0, Math.floor(Number(m.score) || 0)),
    fill: Math.max(0, Math.min(100, Math.floor(Number(m.fill) || 0))),
    alive: !!m.alive,
    finished: !!m.finished,
    targetCleared: !!m.targetCleared,
    finalScore: Math.max(0, Math.floor(Number(m.finalScore != null ? m.finalScore : m.score) || 0)),
    outOrder: Number(m.outOrder) || 0,
    reason: m.reason || '',
  }));

  // ----- ロビー待機中 -----
  if (phase === 'lobby') {
    if (room.status === 'playing' && room.matchId && !finishedMatchIds.has(room.matchId)) {
      if (players.some(p => p.id === clientId)) {
        beginMatchFromRoom(room);
        return;
      }
    }

    if (myRole === 'host') {
      joinedRoom = true;
      hooks.onConnChange('ok', '🟢 部屋を公開中');
    } else {
      const amIn = players.some(p => p.id === clientId);
      joinedRoom = amIn;
      if (amIn) {
        hooks.onConnChange('ok', '🟢 参加完了！ホストの開始を待っています');
      } else if (players.length >= MAX_PLAYERS) {
        hooks.onConnChange('connecting', '⚠️ 満員です（4/4人）空きを待機中…');
      } else {
        hooks.onConnChange('connecting', '🔍 ホストの部屋を探しています…');
      }
    }
    hooks.onLobbyChange(getLobbySnapshot());
    return;
  }

  // ----- 対戦中（プレイ中・終了待機中） -----
  if (phase === 'playing') {
    hooks.onConnChange('ok', '🟢 通信中');
    hooks.onOpponentsUpdate(getOpponents());
    hooks.onWaitingUpdate(getMatchPlayersSnapshot());

    // 受信したアタックを重複除外して盤面へ渡す
    if (selectedRule === 'attack' && !myFinishState && Array.isArray(incomingAttacks)) {
      for (const atk of incomingAttacks) {
        if (!atk) continue;
        if (atk.id && seenAttackIds.has(atk.id)) continue;
        if (atk.id) seenAttackIds.add(atk.id);
        hooks.onIncomingAttack({
          fromId: atk.fromId,
          fromName: atk.fromName || 'だれか',
          fruit: Math.max(0, Math.min(10, Math.floor(Number(atk.fruitLevel != null ? atk.fruitLevel : atk.fruit) || 0))),
        });
      }
    }

    // サーバー側で全員finishedまたはメロン達成→自動確定（status === 'finished'）されたら即リザルト遷移
    if (room.status === 'finished') {
      const standings = Array.isArray(room.standings) && room.standings.length > 0
        ? room.standings
        : computeLocalStandings();
      finalizeMatch(standings, room.finishedAt || Date.now(), room.targetWinnerId || null, room.targetWinnerName || '');
      return;
    }

    // アタックモード：自分だけが最後の生き残りになったら勝利確定ダイアログを表示
    if (selectedRule === 'attack' && !myFinishState && !attackVictoryNotified && players.length >= 2) {
      const unfinished = players.filter(p => !p.finished);
      if (unfinished.length === 1 && unfinished[0].id === clientId) {
        attackVictoryNotified = true;
        hooks.onAttackVictory({
          matchId,
          players: getMatchPlayersSnapshot(),
        });
      }
    }
  }
}

function beginMatchFromRoom(room) {
  timeEndFallbackTimer = clearTimer(timeEndFallbackTimer);
  phase = 'playing';
  matchId = room.matchId || ('m_' + Date.now().toString(36));
  matchSeed = (typeof room.seed === 'number' && room.seed > 0) ? Math.floor(room.seed) : 1;
  hostId = room.hostId || hostId;
  selectedRule = RULES[room.rule] ? room.rule : 'mirror50';
  myLiveState = { score: 0, fill: 0, alive: true };
  myFinishState = null;
  pendingAttacks = [];
  seenAttackIds.clear();
  attackVictoryNotified = false;

  hooks.onMatchStart({
    matchId,
    seed: matchSeed,
    rule: selectedRule,
    ruleInfo: RULES[selectedRule],
    players: players.slice(),
    opponents: getOpponents(),
    startAt: room.startAt || 0,
  });

  scheduleNextPoll(PLAY_POLL_MS);
}

function computeLocalStandings() {
  const list = players.slice();
  if (selectedRule === 'attack') {
    list.sort((a, b) => {
      if (a.alive !== b.alive) return a.alive ? -1 : 1;
      if ((b.outOrder || 0) !== (a.outOrder || 0)) return (b.outOrder || 0) - (a.outOrder || 0);
      return (b.finalScore || b.score || 0) - (a.finalScore || a.score || 0);
    });
  } else {
    list.sort((a, b) => {
      if (!!a.targetCleared !== !!b.targetCleared) return a.targetCleared ? -1 : 1;
      return (b.finalScore || b.score || 0) - (a.finalScore || a.score || 0);
    });
  }
  return list.map((p, idx) => ({
    rank: idx + 1,
    id: p.id,
    name: p.name || 'ゲスト',
    score: Math.max(0, Math.floor(p.finished ? (p.finalScore || p.score || 0) : (p.score || 0))),
    alive: !!p.alive,
    targetCleared: !!p.targetCleared,
    reason: p.reason || '',
  }));
}

function finalizeMatch(standings, finishedAt = Date.now(), targetWinnerId = null, targetWinnerName = '') {
  if (phase !== 'playing') return;
  phase = 'result';
  pollTimer = clearTimer(pollTimer);
  timeEndFallbackTimer = clearTimer(timeEndFallbackTimer);

  const doneMatchId = matchId;
  if (doneMatchId) finishedMatchIds.add(doneMatchId);

  const normalized = (standings || []).map((s, idx) => ({
    rank: idx + 1,
    id: s.id,
    name: s.name || 'ゲスト',
    score: Math.max(0, Math.floor(Number(s.score) || 0)),
    alive: !!s.alive,
    targetCleared: !!(s.targetCleared || (targetWinnerId && s.id === targetWinnerId)),
    reason: s.reason || '',
  }));

  hooks.onMatchFinish({
    matchId: doneMatchId,
    rule: selectedRule,
    ruleInfo: RULES[selectedRule],
    standings: normalized,
    myId: clientId,
    isHost: myRole === 'host',
    finishedAt,
    targetWinnerId: targetWinnerId || null,
    targetWinnerName: targetWinnerName || '',
  });
}

// ===== ポーリング制御（失敗しても勝手に退出せず次の周期で自動再試行） =====
function scheduleNextPoll(delayMs) {
  pollTimer = clearTimer(pollTimer);
  if (!active || (phase !== 'lobby' && phase !== 'playing')) return;
  const gen = connGen;
  pollTimer = setTimeout(() => {
    pollTimer = null;
    if (gen !== connGen || !active) return;
    runPollCycle();
  }, delayMs);
}

async function runPollCycle() {
  if (!active || (phase !== 'lobby' && phase !== 'playing')) return;
  if (pollInFlight) {
    scheduleNextPoll(phase === 'playing' ? PLAY_POLL_MS : LOBBY_POLL_MS);
    return;
  }
  const gen = connGen;
  pollInFlight = true;

  try {
    // ロビー中のゲスト未合流時は vs_join で部屋を検索＆1発合流
    if (phase === 'lobby' && myRole === 'guest' && !joinedRoom) {
      const data = await postVs({
        type: 'vs_join',
        clientId,
        name: myName,
      }, gen);
      if (gen !== connGen || !active) return;
      if (data && data.ok) {
        applyRoomSnapshot(data.room || null);
      } else {
        hooks.onConnChange('reconnecting', '🟡 通信を再試行中...');
      }
      return;
    }

    // ロビー中のホスト未作成時（初回失敗リカバリ）は vs_create を再試行
    if (phase === 'lobby' && myRole === 'host' && !roomId) {
      const data = await postVs({
        type: 'vs_create',
        clientId,
        name: myName,
        rule: selectedRule,
      }, gen);
      if (gen !== connGen || !active) return;
      if (data && data.ok && data.room) {
        applyRoomSnapshot(data.room);
      } else {
        hooks.onConnChange('reconnecting', '🟡 部屋作成を再試行中...');
      }
      return;
    }

    // 通常同期（ロビー待機中・対戦中・終了待機中すべて vs_sync 1回で完結）
    const outgoingAttacks = pendingAttacks.splice(0, pendingAttacks.length);
    const payload = {
      type: 'vs_sync',
      roomId,
      clientId,
      name: myName,
    };
    if (phase === 'playing') {
      if (myFinishState) {
        payload.score = myFinishState.finalScore;
        payload.finalScore = myFinishState.finalScore;
        payload.fill = 100;
        payload.alive = myFinishState.reason === 'win' || myFinishState.reason === 'balls50' || myFinishState.reason === 'melon';
        payload.finished = true;
        payload.reason = myFinishState.reason;
        if (myFinishState.targetCleared) payload.targetCleared = true;
      } else {
        payload.score = myLiveState.score;
        payload.fill = myLiveState.fill;
        payload.alive = myLiveState.alive;
        payload.finished = false;
      }
      if (outgoingAttacks.length === 1) {
        payload.attack = outgoingAttacks[0];
      } else if (outgoingAttacks.length > 1) {
        payload.attacks = outgoingAttacks;
      }
    }

    const data = await postVs(payload, gen);
    if (gen !== connGen || !active) return;

    if (data && data.ok) {
      applyRoomSnapshot(data.room || null, data.incomingAttacks || []);
    } else {
      // 通信失敗時は送れなかったアタックを戻し、退出させずに次周期で自動再試行
      if (outgoingAttacks.length > 0) {
        pendingAttacks = outgoingAttacks.concat(pendingAttacks);
      }
      hooks.onConnChange('reconnecting', '🟡 通信を再試行中...');
    }
  } finally {
    if (gen === connGen) {
      pollInFlight = false;
      if (active && (phase === 'lobby' || phase === 'playing')) {
        scheduleNextPoll(phase === 'playing' ? PLAY_POLL_MS : LOBBY_POLL_MS);
      }
    }
  }
}

function getOpponents() {
  return players.filter(p => p.id !== clientId).map(p => ({
    id: p.id,
    name: p.name,
    score: p.finished ? (p.finalScore || p.score) : p.score,
    fill: p.fill,
    alive: !p.finished,
    finished: p.finished,
  }));
}

function getMatchPlayersSnapshot() {
  return players.map(p => ({
    id: p.id,
    name: p.name,
    score: p.finished ? (p.finalScore || p.score) : p.score,
    fill: p.fill,
    alive: p.alive,
    finished: p.finished,
    isMe: p.id === clientId,
  }));
}

function getLobbySnapshot() {
  return {
    myId: clientId,
    roomId,
    hostId,
    role: myRole,
    isHost: myRole === 'host',
    joinedRoom: myRole === 'host' ? !!roomId : joinedRoom,
    rule: selectedRule,
    ruleInfo: RULES[selectedRule],
    players: players.map(p => ({
      id: p.id,
      name: p.name,
      isHost: p.isHost || p.id === hostId,
      isMe: p.id === clientId,
    })),
    canStart: myRole === 'host' && !!roomId && players.length >= 2 && players.length <= MAX_PLAYERS,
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
  joinedRoom = false;
  roomId = null;
  hostId = targetRole === 'host' ? clientId : null;
  players = [{
    id: clientId,
    name: myName,
    isHost: targetRole === 'host',
    score: 0,
    fill: 0,
    alive: true,
    finished: false,
    finalScore: 0,
    reason: '',
  }];

  if (!hasApiUrl()) {
    hooks.onConnChange('resetting', '⚠️ RANKING_API_URL が未設定です');
    hooks.onLobbyChange(getLobbySnapshot());
    return;
  }

  hooks.onConnChange(
    'connecting',
    targetRole === 'host' ? '🟡 部屋を作成中...' : '🔍 ホストの部屋を探しています…'
  );
  hooks.onLobbyChange(getLobbySnapshot());

  // 初回リクエストを即座に実行（ホストは vs_create / 参加者は vs_join）
  runPollCycle();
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
    if (cb && typeof cb.apiUrl === 'string') apiUrl = cb.apiUrl;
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

  async setRule(rule) {
    if (myRole !== 'host' || phase !== 'lobby' || !RULES[rule]) return;
    selectedRule = rule;
    hooks.onLobbyChange(getLobbySnapshot());
    if (!roomId) return;
    const gen = connGen;
    const data = await postVs({
      type: 'vs_rule',
      roomId,
      clientId,
      rule: selectedRule,
    }, gen);
    if (gen === connGen && active && data && data.ok && data.room) {
      applyRoomSnapshot(data.room);
    }
  },

  async requestStartMatch() {
    if (myRole !== 'host' || phase !== 'lobby' || !roomId || players.length < 2) return;
    const gen = connGen;
    hooks.onConnChange('connecting', '🚀 対戦を開始しています...');
    const data = await postVs({
      type: 'vs_start',
      roomId,
      clientId,
      rule: selectedRule,
      seed: Math.floor(Math.random() * 2147483646) + 1,
    }, gen);
    if (gen !== connGen || !active) return;
    if (data && data.ok && data.room) {
      applyRoomSnapshot(data.room);
    } else {
      hooks.onConnChange('reconnecting', '🟡 開始に失敗しました。もう一度押してください');
    }
  },

  reportMyState(score, fill, alive) {
    if (phase !== 'playing' || myFinishState) return;
    const sc = Math.max(0, Math.floor(score));
    const fl = Math.max(0, Math.min(100, Math.floor(fill)));
    myLiveState = { score: sc, fill: fl, alive: !!alive };
    const me = players.find(p => p.id === clientId);
    if (me && !me.finished) {
      me.score = sc;
      me.fill = fl;
      me.alive = !!alive;
    }
  },

  // ミラー100球でメロン(10段階目)を最速作成：サーバーへ即座にtargetCleared=trueを送信して勝利確定
  reportTargetCleared(finalScore) {
    if (phase !== 'playing') return;
    const sc = Math.max(0, Math.floor(finalScore));
    myFinishState = { finished: true, targetCleared: true, finalScore: sc, reason: 'melon' };
    const me = players.find(p => p.id === clientId);
    if (me) {
      me.finished = true;
      me.targetCleared = true;
      me.finalScore = sc;
      me.score = sc;
      me.alive = true;
      me.reason = 'melon';
    }
    hooks.onOpponentsUpdate(getOpponents());
    hooks.onWaitingUpdate(getMatchPlayersSnapshot());
    if (!pollInFlight) {
      pollTimer = clearTimer(pollTimer);
      runPollCycle();
    }
  },

  reportMyFinish(finalScore, reason = 'gameover') {
    if (phase !== 'playing') return;
    const sc = Math.max(0, Math.floor(finalScore));
    if (!myFinishState) {
      myFinishState = { finished: true, finalScore: sc, reason };
      const me = players.find(p => p.id === clientId);
      if (me) {
        me.finished = true;
        me.finalScore = sc;
        me.score = sc;
        me.alive = reason === 'win' || reason === 'balls50' || reason === 'melon';
        me.reason = reason;
      }
    }
    hooks.onOpponentsUpdate(getOpponents());
    hooks.onWaitingUpdate(getMatchPlayersSnapshot());

    // 即座に vs_sync を1回走らせてサーバーへ確定スコアを届ける
    if (!pollInFlight) {
      pollTimer = clearTimer(pollTimer);
      runPollCycle();
    }

    // タイムリミット終了時：万一相手が切断していても6秒後にローカル確定
    if (reason === 'timeup' && !timeEndFallbackTimer) {
      const gen = connGen;
      timeEndFallbackTimer = setTimeout(() => {
        timeEndFallbackTimer = null;
        if (gen !== connGen || phase !== 'playing') return;
        players.forEach(p => { if (!p.finished) { p.finished = true; p.reason = 'timeup'; } });
        finalizeMatch(computeLocalStandings(), Date.now());
      }, 6000);
    }
  },

  resyncFinish() {
    if (!active || phase !== 'playing') return false;
    if (!pollInFlight) {
      pollTimer = clearTimer(pollTimer);
      runPollCycle();
    }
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
    pendingAttacks.push({
      fruitLevel: Math.max(0, Math.min(10, Math.floor(Number(fruitLvl) || 0))),
      targetId: target.id,
    });
    return target.name;
  },

  async returnToLobby(name) {
    if (name) myName = name.trim().slice(0, 10) || 'ゲスト';
    const keepRole = myRole;
    const keepRule = selectedRule;

    pollTimer = clearTimer(pollTimer);
    timeEndFallbackTimer = clearTimer(timeEndFallbackTimer);
    myLiveState = { score: 0, fill: 0, alive: true };
    myFinishState = null;
    pendingAttacks = [];
    seenAttackIds.clear();
    attackVictoryNotified = false;
    matchId = null;

    if (!active || !hasApiUrl()) {
      enterLobby(myName, keepRole);
      return;
    }

    phase = 'lobby';
    selectedRule = keepRule;

    if (keepRole === 'host') {
      joinedRoom = false;
      players = [{
        id: clientId, name: myName, isHost: true,
        score: 0, fill: 0, alive: true, finished: false, finalScore: 0, reason: '',
      }];
      hooks.onConnChange('connecting', '🟡 ロビーを再開中...');
      hooks.onLobbyChange(getLobbySnapshot());
      const gen = connGen;
      const data = await postVs({
        type: 'vs_reset',
        roomId,
        clientId,
        name: myName,
      }, gen);
      if (gen !== connGen || !active) return;
      if (data && data.ok && data.room) {
        applyRoomSnapshot(data.room);
      } else {
        roomId = null;
      }
      scheduleNextPoll(LOBBY_POLL_MS);
    } else {
      joinedRoom = false;
      roomId = null;
      hostId = null;
      players = [{
        id: clientId, name: myName, isHost: false,
        score: 0, fill: 0, alive: true, finished: false, finalScore: 0, reason: '',
      }];
      hooks.onConnChange('connecting', '🔍 ホストの部屋を探しています…');
      hooks.onLobbyChange(getLobbySnapshot());
      runPollCycle();
    }
  },

  leaveAll() {
    resetMultiplayerConnection(true);
  },
};

// 画面復帰・ネットワーク復帰時に即座に同期を再開
function handleForegroundRecovery() {
  if (!active || (phase !== 'lobby' && phase !== 'playing')) return;
  if (!pollInFlight) {
    pollTimer = clearTimer(pollTimer);
    runPollCycle();
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') handleForegroundRecovery();
});
window.addEventListener('online', handleForegroundRecovery);

window.addEventListener('pagehide', () => {
  if (active && roomId && clientId && hasApiUrl() && navigator.sendBeacon) {
    try {
      const payload = JSON.stringify({ type: 'vs_leave', roomId, clientId });
      navigator.sendBeacon(getApiUrl(), new Blob([payload], { type: 'text/plain; charset=utf-8' }));
    } catch (_) {}
  }
});
})();
