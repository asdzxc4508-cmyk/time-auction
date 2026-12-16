// 시간 경매 — 멀티플레이 게임 서버
// 실행: npm install && npm start  →  http://localhost:3000
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const COUNTDOWN_MS = 5000;     // 카운트다운 길이
const READY_TIMEOUT_MS = 15000; // 누군가 누른 뒤 이 시간이 지나면 누른 사람끼리 시작
const RESULT_MS = 4500;        // 라운드 결과 표시 시간
const MAX_PLAYERS = 12;
const ROUND_CHOICES = [5, 7, 10, 13, 19];
const TIME_CHOICES = [60, 120, 180, 300, 600]; // 초

const app = express();
app.use(express.static(path.join(__dirname, 'public')));
app.get('/health', (_, res) => res.send('ok'));
const server = http.createServer(app);
const io = new Server(server, { pingInterval: 10000, pingTimeout: 8000 });

const rooms = new Map(); // code -> room
const now = () => Date.now();
const rid = (n = 12) => crypto.randomBytes(n).toString('base64url');
const cleanName = (s) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 10);

function newCode() {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (;;) {
    let c = '';
    for (let i = 0; i < 4; i++) c += A[crypto.randomInt(A.length)];
    if (!rooms.has(c)) return c;
  }
}

function addPlayer(room, name, sid) {
  const p = { pid: rid(6), token: rid(18), name, sid, connected: true, hold: false, joinedAt: now() };
  room.players.set(p.pid, p);
  return p;
}

function connectedPlayers(room) {
  return [...room.players.values()].filter((p) => p.connected);
}

function ensureHost(room) {
  const h = room.players.get(room.hostId);
  if (h && h.connected) return;
  const next = connectedPlayers(room).sort((a, b) => a.joinedAt - b.joinedAt)[0];
  if (next) room.hostId = next.pid;
}

/* ---------------- 게임 로직 ---------------- */

function startGame(room) {
  const order = connectedPlayers(room).sort((a, b) => a.joinedAt - b.joinedAt).map((p) => p.pid);
  const bank0 = room.settings.T * 1000;
  const bank = {}, win = {};
  order.forEach((pid) => { bank[pid] = bank0; win[pid] = 0; });
  room.players.forEach((p) => (p.hold = false));
  room.game = {
    id: rid(4), ph: 'ready', r: 1, R: room.settings.R, bank0, order, bank, win,
    part: [], act: new Set(), spent: {}, b0: {}, n: 0, res: null, log: [],
    t: now(), firstHoldAt: 0,
  };
}

function eligible(room) {
  const g = room.game;
  return g.order.filter((pid) => {
    const p = room.players.get(pid);
    return p && p.connected && g.bank[pid] > 0;
  });
}

const isHolding = (room, pid) => {
  const p = room.players.get(pid);
  return !!(p && p.connected && p.hold);
};

// 게임 상태를 한 단계 진행. 바뀌었으면 true
function step(room) {
  const g = room.game;
  if (!g || g.ph === 'end') return false;
  const t = now();
  const el = eligible(room);

  if (g.ph === 'ready') {
    if (!el.length) return endGame(room);
    const h = el.filter((pid) => isHolding(room, pid));
    if (h.length && !g.firstHoldAt) g.firstHoldAt = t;
    if (!h.length) g.firstHoldAt = 0;
    if (h.length && (h.length === el.length || t - g.firstHoldAt >= READY_TIMEOUT_MS)) {
      g.ph = 'cd'; g.t = t; g.part = h;
      return true;
    }
    return false;
  }

  if (g.ph === 'cd') {
    const before = g.part.length;
    const dropped = g.part.filter((pid) => !isHolding(room, pid));
    dropped.forEach((pid) => room.notify.add(pid));
    g.part = g.part.filter((pid) => isHolding(room, pid));
    if (t - g.t >= COUNTDOWN_MS) {
      g.ph = 'bid'; g.t = t; g.act = new Set(g.part); g.spent = {}; g.b0 = { ...g.bank }; g.n = g.part.length;
      if (g.act.size <= 1) finishRound(room, 0);
      return true;
    }
    return g.part.length !== before;
  }

  if (g.ph === 'bid') {
    const elapsed = t - g.t;
    let changed = false;
    for (const pid of [...g.act]) {
      const cap = g.b0[pid];
      if (!isHolding(room, pid) || elapsed >= cap) {
        g.act.delete(pid);
        g.spent[pid] = Math.min(elapsed, cap);
        const p = room.players.get(pid);
        if (p) p.hold = false;
        room.notify.add(pid);
        changed = true;
      }
    }
    if (g.act.size <= 1) { finishRound(room, elapsed); return true; }
    return changed;
  }

  if (g.ph === 'res') {
    if (t - g.t >= RESULT_MS) {
      if (g.r >= g.R || !el.length) return endGame(room);
      g.r++; g.ph = 'ready'; g.t = t; g.part = []; g.res = null; g.firstHoldAt = 0;
      return true;
    }
  }
  return false;
}

function finishRound(room, elapsed) {
  const g = room.game;
  let w = null;
  if (g.act.size === 1) {
    w = [...g.act][0];
    g.spent[w] = Math.min(elapsed, g.b0[w]);
  }
  for (const pid in g.spent) g.bank[pid] = Math.max(0, g.b0[pid] - g.spent[pid]);
  if (w) g.win[w] = (g.win[w] || 0) + 1;
  g.res = { w, n: g.n };
  g.log.push({ r: g.r, w, n: g.n });
  g.act = new Set();
  g.ph = 'res'; g.t = now();
  room.players.forEach((p) => (p.hold = false));
}

function endGame(room) {
  const g = room.game;
  g.ph = 'end'; g.t = now();
  room.players.forEach((p) => (p.hold = false));
  return true;
}

/* ---------------- 전송: 사람마다 자기 정보만 ---------------- */

function viewFor(room, me) {
  const g = room.game;
  const v = {
    code: room.code,
    me: me.pid,
    host: room.hostId,
    settings: room.settings,
    players: [...room.players.values()]
      .sort((a, b) => a.joinedAt - b.joinedAt)
      .map((p) => ({ pid: p.pid, name: p.name, on: p.connected })),
    game: null,
  };
  if (g) {
    const inGame = g.order.includes(me.pid);
    v.game = {
      id: g.id, ph: g.ph, r: g.r, R: g.R, order: g.order, win: g.win, log: g.log, res: g.res,
      el: now() - g.t,                       // 현재 단계가 시작된 지 얼마나 지났나
      cdMs: COUNTDOWN_MS, readyTimeoutMs: READY_TIMEOUT_MS,
      firstHoldEl: g.firstHoldAt ? now() - g.firstHoldAt : null,
      inGame,
      myBank: !inGame ? null
        : g.ph === 'bid'
          ? (g.spent[me.pid] != null ? g.b0[me.pid] - g.spent[me.pid] : (g.b0[me.pid] ?? g.bank[me.pid]))
          : g.bank[me.pid],
      inRound: inGame && (g.ph === 'cd' || g.ph === 'bid') ? g.part.includes(me.pid) : false,
      stillIn: g.ph === 'bid' ? g.act.has(me.pid) : false,
      bank0: g.bank0,
      banks: g.ph === 'end' ? g.bank : null, // 남의 시간은 게임이 끝나야 공개
    };
  }
  return v;
}

function broadcast(room) {
  for (const p of room.players.values()) {
    if (!p.connected) continue;
    const s = io.sockets.sockets.get(p.sid);
    if (s) s.emit('state', viewFor(room, p));
  }
}

// 단계가 바뀌면 모두에게, 같은 단계 안에서 누가 빠진 것뿐이면 그 사람에게만 보낸다
// (남이 손을 뗀 순간이 네트워크로 새어 나가지 않게)
const phaseKey = (room) => (room.game ? room.game.id + room.game.r + room.game.ph : 'none');
function advance(room) {
  room.notify = room.notify || new Set();
  const k0 = phaseKey(room);
  let changed = false, guard = 0;
  while (step(room) && guard++ < 5) changed = true;
  if (changed) {
    if (phaseKey(room) !== k0) broadcast(room);
    else sendTo(room, room.notify);
  }
  room.notify.clear();
}
function sendTo(room, pids) {
  for (const pid of pids) {
    const p = room.players.get(pid);
    if (!p || !p.connected) continue;
    const s = io.sockets.sockets.get(p.sid);
    if (s) s.emit('state', viewFor(room, p));
  }
}

setInterval(() => {
  for (const room of rooms.values()) if (room.game && room.game.ph !== 'end') advance(room);
}, 40);

// 오래 비어 있는 방 정리
setInterval(() => {
  const t = now();
  for (const [code, room] of rooms) {
    const anyone = connectedPlayers(room).length > 0;
    if (anyone) room.emptySince = 0;
    else if (!room.emptySince) room.emptySince = t;
    else if (t - room.emptySince > 10 * 60 * 1000) rooms.delete(code);
    // 대기실에서 1분 넘게 연결이 끊긴 사람은 목록에서 뺀다
    if (!room.game || room.game.ph === 'end') {
      for (const [pid, p] of room.players) {
        if (!p.connected && t - (p.leftAt || t) > 60 * 1000) room.players.delete(pid);
      }
    }
  }
}, 15000);

/* ---------------- 소켓 이벤트 ---------------- */

io.on('connection', (socket) => {
  let room = null, me = null;
  const fail = (ack, msg) => typeof ack === 'function' && ack({ ok: false, error: msg });
  const ok = (ack, extra) => typeof ack === 'function' && ack({ ok: true, ...extra });

  function attach(r, p) {
    room = r; me = p;
    socket.join(r.code);
  }

  socket.on('create', (d = {}, ack) => {
    const name = cleanName(d.name);
    if (!name) return fail(ack, '닉네임을 입력해 주세요.');
    if (rooms.size > 2000) return fail(ack, '서버에 방이 너무 많아요. 잠시 후 다시 시도해 주세요.');
    const r = { code: newCode(), notify: new Set(), players: new Map(), hostId: null, settings: { R: 10, T: 180 }, game: null, emptySince: 0 };
    const p = addPlayer(r, name, socket.id);
    r.hostId = p.pid;
    rooms.set(r.code, r);
    attach(r, p);
    ok(ack, { code: r.code, token: p.token });
    broadcast(r);
  });

  socket.on('join', (d = {}, ack) => {
    const code = String(d.code || '').toUpperCase().trim();
    const r = rooms.get(code);
    if (!r) return fail(ack, '그런 방이 없어요. 코드를 확인해 주세요.');
    // 재접속
    const back = d.token && [...r.players.values()].find((p) => p.token === d.token);
    if (back) {
      const old = io.sockets.sockets.get(back.sid);
      if (old && old.id !== socket.id) old.disconnect(true);
      back.sid = socket.id; back.connected = true; back.hold = false;
      const nn = cleanName(d.name); if (nn) back.name = nn;
      attach(r, back); ensureHost(r);
      ok(ack, { code: r.code, token: back.token });
      return broadcast(r);
    }
    const name = cleanName(d.name);
    if (!name) return fail(ack, '닉네임을 입력해 주세요.');
    if (r.players.size >= MAX_PLAYERS) return fail(ack, `방이 꽉 찼어요 (최대 ${MAX_PLAYERS}명).`);
    const p = addPlayer(r, name, socket.id);
    attach(r, p); ensureHost(r);
    ok(ack, { code: r.code, token: p.token });
    broadcast(r);
  });

  socket.on('rename', (d = {}) => {
    if (!me) return;
    const nn = cleanName(d.name); if (!nn) return;
    me.name = nn; broadcast(room);
  });

  socket.on('settings', (d = {}) => {
    if (!room || room.hostId !== me.pid || (room.game && room.game.ph !== 'end')) return;
    if (ROUND_CHOICES.includes(+d.R)) room.settings.R = +d.R;
    if (TIME_CHOICES.includes(+d.T)) room.settings.T = +d.T;
    broadcast(room);
  });

  socket.on('start', (_, ack) => {
    if (!room || room.hostId !== me.pid) return fail(ack, '방장만 시작할 수 있어요.');
    if (room.game && room.game.ph !== 'end') return fail(ack, '이미 게임 중이에요.');
    if (connectedPlayers(room).length < 2) return fail(ack, '2명 이상 있어야 시작할 수 있어요.');
    startGame(room);
    ok(ack);
    broadcast(room);
  });

  socket.on('hold', (v) => {
    if (!room || !me || !room.game) return;
    const g = room.game;
    const want = !!v;
    if (want) {
      // 누를 수 있는 때: 준비 단계, 또는 카운트다운 중 이미 참가자인 경우만
      if (!g.order.includes(me.pid) || g.bank[me.pid] <= 0) return;
      if (g.ph === 'ready') me.hold = true;
      else if (g.ph === 'cd' && g.part.includes(me.pid)) me.hold = true;
      else return;
    } else {
      me.hold = false;
    }
    if (g.ph === 'ready') broadcastReadyHint(room);
    advance(room);
  });

  socket.on('lobby', () => {
    if (!room || room.hostId !== me.pid || !room.game || room.game.ph !== 'end') return;
    room.game = null;
    broadcast(room);
  });

  socket.on('leave', () => {
    if (!room || !me) return;
    const r = room;
    r.players.delete(me.pid);
    socket.leave(r.code);
    room = null; me = null;
    if (r.players.size === 0) rooms.delete(r.code);
    else { ensureHost(r); advance(r); broadcast(r); }
  });

  socket.on('disconnect', () => {
    if (!room || !me) return;
    if (me.sid !== socket.id) return; // 새 탭으로 이미 넘어간 경우
    me.connected = false; me.hold = false; me.leftAt = now();
    ensureHost(room);
    advance(room);
    broadcast(room);
  });
});

// 준비 단계에서 '누군가 눌렀다'는 사실(15초 타이머 시작)만 알려준다
function broadcastReadyHint(room) {
  const g = room.game;
  const had = !!g.firstHoldAt;
  const any = eligible(room).some((pid) => isHolding(room, pid));
  if (any !== had) { g.firstHoldAt = any ? now() : 0; broadcast(room); }
}

server.listen(PORT, () => console.log(`시간 경매 서버 실행 중: http://localhost:${PORT}`));
