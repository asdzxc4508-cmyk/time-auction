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
const TIE_MS = 100;            // 마지막 두 사람이 이 시간 안에 같이 떼면 무승부
const MAX_PLAYERS = 12;
const MIN_PLAYERS = 2; // 방장이 시작할 수 있는 최소 인원
const ROUND_CHOICES = [5, 7, 10, 13, 19];
const TIME_CHOICES = [30, 60, 120, 180, 300, 600]; // 초
const STAKE_CHOICES = [0, 100, 500, 1000, 2000, 5000, 10000]; // 1인당 참가비 (게임 안 코인, 0 = 없음). 최종 1등이 전부 가져감
const DAILY_COINS = 1000;   // 하루 한 번 지급
const DAILY_CAP = 5000;     // 이만큼 이상 있으면 그날은 지급 안 함
const COIN_SECRET = process.env.COIN_SECRET || (console.warn('⚠ COIN_SECRET 환경변수가 없어요. 서버가 재시작되면 모든 지갑이 초기화돼요.'), crypto.randomBytes(32).toString('hex'));

const app = express();
app.set('trust proxy', true);
// 검색엔진용: robots.txt와 sitemap.xml (주소는 접속한 도메인을 따라감. 고정하려면 SITE_URL 환경 변수)
const siteUrl = (req) => (process.env.SITE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
app.get('/robots.txt', (req, res) => res.type('text/plain').send(`User-agent: *\nAllow: /\n\nSitemap: ${siteUrl(req)}/sitemap.xml\n`));
app.get('/sitemap.xml', (req, res) => res.type('application/xml').send(
  `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n  <url><loc>${siteUrl(req)}/</loc><changefreq>weekly</changefreq><priority>1.0</priority></url>\n</urlset>\n`));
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

/* ---------------- 기기별 지갑 ----------------
 * 로그인 없이 기기(브라우저)마다 지갑 하나. 서버가 HMAC으로 서명한 토큰을 기기에 저장해 두고,
 * 서버가 재시작돼 메모리가 비면 그 토큰으로 되살린다. 서명이 틀린 토큰은 버린다.
 */
const wallets = new Map(); // id -> { id, coins, day, v }
const sign = (payload) => crypto.createHmac('sha256', COIN_SECRET).update(payload).digest('base64url');
function walletToken(w) {
  const payload = Buffer.from(JSON.stringify({ id: w.id, coins: w.coins, day: w.day, v: w.v })).toString('base64url');
  return payload + '.' + sign(payload);
}
function readToken(tok) {
  if (typeof tok !== 'string' || tok.length > 600) return null;
  const [payload, sig] = tok.split('.');
  if (!payload || !sig) return null;
  const good = sign(payload);
  if (sig.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) return null;
  try {
    const w = JSON.parse(Buffer.from(payload, 'base64url').toString());
    if (typeof w.id !== 'string' || !Number.isFinite(w.coins) || w.coins < 0) return null;
    return { id: w.id, coins: Math.floor(w.coins), day: typeof w.day === 'string' ? w.day : null, v: +w.v || 0 };
  } catch { return null; }
}
// 한국 시간 기준 오늘 날짜 (YYYY-MM-DD)
const todayKST = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
function loadWallet(tok) {
  const fromTok = readToken(tok);
  let w = fromTok && wallets.get(fromTok.id);
  // 서버가 살아 있는 동안은 메모리가 기준 (옛날 토큰을 다시 넣어도 소용없게)
  if (!w || (fromTok && fromTok.v > w.v)) w = fromTok;
  if (!w) w = { id: rid(12), coins: 0, day: null, v: 0 };
  wallets.set(w.id, w);
  return w;
}
// 오늘 아직 안 받았으면 지급. 받은 양을 돌려준다
function applyDaily(w) {
  const today = todayKST();
  if (w.day === today) return 0;
  w.day = today;
  w.v++;
  if (w.coins >= DAILY_CAP) return 0;
  w.coins += DAILY_COINS;
  return DAILY_COINS;
}

function addPlayer(room, name, sid, wallet) {
  const p = {
    pid: rid(6), token: rid(18), name, sid, connected: true, hold: false, joinedAt: now(), wallet,
    get coins() { return this.wallet.coins; },
    set coins(v) { this.wallet.coins = Math.max(0, v); this.wallet.v++; },
  };
  p.shownCoins = p.coins;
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

// 참가비를 낼 수 있는 사람 (판돈이 있으면 코인이 1개라도 있어야 함)
function payers(room) {
  const B = room.settings.B;
  return connectedPlayers(room).filter((p) => !B || p.coins > 0).sort((a, b) => a.joinedAt - b.joinedAt);
}

function startGame(room) {
  const ps = payers(room);
  const order = ps.map((p) => p.pid);
  // 참가비: 모두 같은 금액. 코인이 모자란 사람이 있으면 그 사람 코인만큼만 (올인)
  const stake = room.settings.B;
  const entry = stake ? Math.min(stake, ...ps.map((p) => p.coins)) : 0;
  ps.forEach((p) => { p.coins -= entry; });
  const bank0 = room.settings.T * 1000;
  const bank = {}, win = {};
  order.forEach((pid) => { bank[pid] = bank0; win[pid] = 0; });
  room.players.forEach((p) => (p.hold = false));
  const names = {};
  order.forEach((pid) => { names[pid] = room.players.get(pid).name; });
  room.game = {
    id: rid(4), names, ph: 'ready', r: 1, R: room.settings.R, bank0, order, bank, win,
    stake, entry, pot: entry * order.length, payout: null,
    part: [], act: new Set(), spent: {}, b0: {}, n: 0, res: null, log: [],
    t: now(), firstHoldAt: 0,
  };
  publishCoins(room);
}

function eligible(room) {
  const g = room.game;
  return g.order.filter((pid) => {
    const p = room.players.get(pid);
    return p && p.connected && g.bank[pid] > 0;
  });
}

// 다른 사람에게 보이는 코인은 라운드가 끝날 때만 갱신 (경매 중 누가 참가했는지 새지 않게)
function publishCoins(room) {
  room.players.forEach((p) => (p.shownCoins = p.coins));
  pushWallets(room);
}
function pushWallets(room) {
  for (const p of room.players.values()) {
    if (!p.connected) continue;
    const s = io.sockets.sockets.get(p.sid);
    if (s) s.emit('wallet', { token: walletToken(p.wallet), coins: p.coins });
  }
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
    if (el.length < 2) { g.early = true; return endGame(room); } // 혼자 남으면 더 할 게 없다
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
      g.ph = 'bid'; g.t = t; g.act = new Set(g.part); g.spent = {}; g.b0 = { ...g.bank }; g.n = g.part.length; g.lastOut = null;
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
    // 한 명만 남으면 바로 끝내지 않고 TIE_MS 동안 기다린다.
    // 그 사이 마지막 사람도 손을 떼면 무승부.
    if (g.act.size === 1 && g.lastOut == null) g.lastOut = elapsed;
    if (g.act.size === 0) { finishRound(room, g.lastOut ?? elapsed, true); return true; }
    if (g.act.size === 1 && elapsed - g.lastOut >= TIE_MS) { finishRound(room, g.lastOut); return true; }
    return changed;
  }

  if (g.ph === 'res') {
    if (t - g.t >= RESULT_MS) {
      if (g.r >= g.R || el.length < 2) { g.early = g.r < g.R; return endGame(room); }
      g.r++; g.ph = 'ready'; g.t = t; g.part = []; g.res = null; g.firstHoldAt = 0;
      return true;
    }
  }
  return false;
}

function finishRound(room, elapsed, tie) {
  const g = room.game;
  let w = null;
  if (tie) {
    // 무승부: 마지막 사람들은 각자 뗀 시점까지만 시간을 쓴다 (이미 spent에 기록됨)
  } else if (g.act.size === 1) {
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
  // 최종 1등이 상금을 전부 가져간다 (승리 수 → 남은 시간 순). 나간 사람이 1등이면 남은 사람 중 1등
  if (g.pot > 0) {
    const ranked = [...g.order].sort((a, b) => (g.win[b] || 0) - (g.win[a] || 0) || g.bank[b] - g.bank[a]);
    const champ = ranked.find((pid) => room.players.has(pid));
    const p = champ && room.players.get(champ);
    if (p) { p.coins += g.pot; g.payout = { pid: champ, coins: g.pot }; }
    g.pot = 0;
  }
  publishCoins(room);
  g.ph = 'end'; g.t = now();
  scheduleOnline();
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
    minPlayers: MIN_PLAYERS,
    myCoins: me.coins,
    players: [...room.players.values()]
      .sort((a, b) => a.joinedAt - b.joinedAt)
      .map((p) => ({ pid: p.pid, name: p.name, on: p.connected, coins: p.pid === me.pid ? p.coins : p.shownCoins })),
    game: null,
  };
  if (g) {
    const inGame = g.order.includes(me.pid);
    v.game = {
      id: g.id, ph: g.ph, r: g.r, R: g.R, order: g.order, names: g.names, win: g.win, log: g.log, res: g.res,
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
      stake: g.stake, entry: g.entry, pot: g.pot, payout: g.payout, early: !!g.early,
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

/* ---------------- 접속자 수 ---------------- */
// 접속/종료가 몰려도 1초에 한 번만 모두에게 알린다
let onlineTimer = null;
function onlineStats() {
  let playing = 0, players = 0;
  for (const r of rooms.values()) {
    const on = connectedPlayers(r).length;
    if (!on) continue;
    if (r.game && r.game.ph !== 'end') { playing++; players += on; }
  }
  // 접속 중인 사람 목록 (닉네임 + 지금 어디 있는지). 방 코드는 공개하지 않는다
  const list = [];
  for (const s of io.sockets.sockets.values()) {
    const where = typeof s.data.where === 'function' ? s.data.where() : 'home';
    list.push({ n: s.data.name || '', w: where });
    if (list.length >= 60) break;
  }
  const rank = { game: 0, lobby: 1, home: 2 };
  list.sort((a, b) => rank[a.w] - rank[b.w] || (a.n ? 0 : 1) - (b.n ? 0 : 1));
  return { online: io.engine.clientsCount, playing, players, list };
}
function scheduleOnline() {
  if (onlineTimer) return;
  onlineTimer = setTimeout(() => { onlineTimer = null; io.emit('online', onlineStats()); }, 1000);
}
// 게임이 시작/끝날 때도 바뀌니까 가끔 갱신
setInterval(scheduleOnline, 15000);

io.on('connection', (socket) => {
  let room = null, me = null, wallet = null;
  socket.data.name = '';
  socket.data.where = () => (room ? (room.game && room.game.ph !== 'end' ? 'game' : 'lobby') : 'home');
  socket.emit('online', onlineStats());
  scheduleOnline();
  socket.on('disconnect', scheduleOnline);
  const myWallet = () => wallet || (wallet = loadWallet(null));

  // 접속하자마자 기기에 저장된 지갑 토큰을 보낸다
  socket.on('hello', (d = {}, ack) => {
    wallet = loadWallet(d.wallet);
    socket.data.name = cleanName(d.name); scheduleOnline();
    const got = applyDaily(wallet);
    typeof ack === 'function' && ack({
      token: walletToken(wallet), coins: wallet.coins, daily: got,
      dailyCoins: DAILY_COINS, cap: DAILY_CAP, today: todayKST(),
    });
  });
  const fail = (ack, msg) => typeof ack === 'function' && ack({ ok: false, error: msg });
  const ok = (ack, extra) => typeof ack === 'function' && ack({ ok: true, ...extra });

  function attach(r, p) {
    room = r; me = p;
    socket.join(r.code);
    socket.data.name = p.name; scheduleOnline();
  }

  socket.on('create', (d = {}, ack) => {
    const name = cleanName(d.name);
    if (!name) return fail(ack, '닉네임을 입력해 주세요.');
    if (rooms.size > 2000) return fail(ack, '서버에 방이 너무 많아요. 잠시 후 다시 시도해 주세요.');
    const r = { code: newCode(), notify: new Set(), players: new Map(), hostId: null, settings: { R: 10, T: 180, B: 500 }, game: null, emptySince: 0 };
    const p = addPlayer(r, name, socket.id, myWallet());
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
      back.sid = socket.id; back.connected = true; back.hold = false; back.wallet = myWallet(); back.shownCoins = back.coins;
      const nn = cleanName(d.name); if (nn) back.name = nn;
      attach(r, back); ensureHost(r);
      ok(ack, { code: r.code, token: back.token });
      return broadcast(r);
    }
    const name = cleanName(d.name);
    if (!name) return fail(ack, '닉네임을 입력해 주세요.');
    if (r.players.size >= MAX_PLAYERS) return fail(ack, `방이 꽉 찼어요 (최대 ${MAX_PLAYERS}명).`);
    const p = addPlayer(r, name, socket.id, myWallet());
    attach(r, p); ensureHost(r);
    ok(ack, { code: r.code, token: p.token });
    broadcast(r);
  });

  // 방에 들어가기 전 첫 화면에서 닉네임을 입력하면 접속자 목록에 반영
  socket.on('setname', (d = {}) => {
    const nn = cleanName(d.name);
    if (!me && nn !== socket.data.name) { socket.data.name = nn; scheduleOnline(); }
  });

  socket.on('rename', (d = {}) => {
    if (!me) return;
    const nn = cleanName(d.name); if (!nn) return;
    me.name = nn; socket.data.name = nn; broadcast(room); scheduleOnline();
  });

  socket.on('settings', (d = {}) => {
    if (!room || room.hostId !== me.pid || (room.game && room.game.ph !== 'end')) return;
    if (ROUND_CHOICES.includes(+d.R)) room.settings.R = +d.R;
    if (TIME_CHOICES.includes(+d.T)) room.settings.T = +d.T;
    if (STAKE_CHOICES.includes(+d.B)) room.settings.B = +d.B;
    broadcast(room);
  });

  socket.on('start', (_, ack) => {
    if (!room || room.hostId !== me.pid) return fail(ack, '방장만 시작할 수 있어요.');
    if (room.game && room.game.ph !== 'end') return fail(ack, '이미 게임 중이에요.');
    if (connectedPlayers(room).length < MIN_PLAYERS) return fail(ack, `${MIN_PLAYERS}명 이상 있어야 시작할 수 있어요.`);
    if (payers(room).length < MIN_PLAYERS) return fail(ack, `참가비를 낼 코인이 있는 사람이 ${MIN_PLAYERS}명 이상이어야 해요. 판돈을 '없음'으로 하거나 내일 코인을 받고 하세요.`);
    startGame(room); scheduleOnline();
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
    room.game = null; scheduleOnline();
    broadcast(room);
  });

  socket.on('leave', () => {
    if (!room || !me) return;
    const r = room;
    r.players.delete(me.pid);
    socket.leave(r.code);
    room = null; me = null; scheduleOnline();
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
