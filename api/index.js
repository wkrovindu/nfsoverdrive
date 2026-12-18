'use strict';
/**
 * NFS: OVERDRIVE - Vercel serverless backend (port of api.php)
 * Database: Upstash Redis (REST). Accounts, rooms, friends etc. are stored as JSON values,
 * live race positions in a Redis hash per room.
 */
const crypto = require('crypto');

/* ------------------------------------------------------------ config */
const REDIS_URL   = process.env.KV_REST_API_URL   || process.env.UPSTASH_REDIS_REST_URL;
const REDIS_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
const SESSION_SECRET = process.env.SESSION_SECRET ||
  crypto.createHash('sha256').update('nfs-overdrive:' + (REDIS_TOKEN || 'dev')).digest('hex');
const COOKIE = 'nfs_session';
const SESSION_DAYS = 30;

const MIN_PLAYERS_LIMIT = 2;
const MAX_PLAYERS_LIMIT = 5;
const CAR_COUNT = 10;
const ROOM_TTL = 600;
const LOBBY_STALE = 45;
const START_DELAY_MS = 5000;
const POLE_RESPAWN_MS = 20000;

/* ------------------------------------------------------------ redis */
async function redis(args) {
  const r = await fetch(REDIS_URL, {
    method: 'POST', headers: { Authorization: 'Bearer ' + REDIS_TOKEN }, body: JSON.stringify(args)
  });
  const j = await r.json();
  if (j.error) throw new Error('Redis: ' + j.error);
  return j.result;
}
async function pipeline(cmds) {
  const r = await fetch(REDIS_URL + '/pipeline', {
    method: 'POST', headers: { Authorization: 'Bearer ' + REDIS_TOKEN }, body: JSON.stringify(cmds)
  });
  const j = await r.json();
  if (!Array.isArray(j)) throw new Error('Redis pipeline failed');
  return j.map(x => { if (x.error) throw new Error('Redis: ' + x.error); return x.result; });
}

const STORES = { users: {}, friends: {}, requests: [], rooms: {}, invites: [], saves: {} };
const k = name => 'nfs:' + name;
async function readStore(name) {
  const raw = await redis(['GET', k(name)]);
  if (!raw) return structuredClone(STORES[name]);
  try {
    const v = JSON.parse(raw);
    return (v && typeof v === 'object') ? v : structuredClone(STORES[name]);
  } catch { return structuredClone(STORES[name]); }
}
async function writeStore(name, data) { await redis(['SET', k(name), JSON.stringify(data)]); }

const RELEASE = "if redis.call('get',KEYS[1])==ARGV[1] then return redis.call('del',KEYS[1]) else return 0 end";
/** Read-modify-write under a lock so two players cannot overwrite each other. fn mutates `data` in place. */
async function lockedUpdate(name, fn) {
  const lockKey = k('lock:' + name), token = crypto.randomBytes(8).toString('hex');
  let got = false;
  for (let i = 0; i < 60 && !got; i++) {
    got = (await redis(['SET', lockKey, token, 'NX', 'PX', '5000'])) === 'OK';
    if (!got) await new Promise(r => setTimeout(r, 40 + Math.random() * 40));
  }
  if (!got) throw new Resp({ ok: false, message: 'Server is busy, please try again.' }, 503);
  try {
    const data = await readStore(name);
    const result = await fn(data);
    await writeStore(name, data);
    return result;
  } finally {
    await redis(['EVAL', RELEASE, '1', lockKey, token]).catch(() => {});
  }
}

/* ------------------------------------------------------------ helpers */
class Resp extends Error { constructor(body, status = 200) { super('resp'); this.body = body; this.status = status; } }
const respond = (body, status = 200) => { throw new Resp(body, status); };

const now_ms = () => Date.now();
const time = () => Math.floor(Date.now() / 1000);
const hex = n => crypto.randomBytes(n).toString('hex');
const num = v => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const toInt = v => Math.trunc(num(v));
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  return 'scrypt$' + salt.toString('hex') + '$' + crypto.scryptSync(pw, salt, 32).toString('hex');
}
function verifyPassword(pw, stored) {
  const [alg, saltHex, hashHex] = String(stored || '').split('$');
  if (alg !== 'scrypt' || !saltHex || !hashHex) return false;
  const a = crypto.scryptSync(pw, Buffer.from(saltHex, 'hex'), 32), b = Buffer.from(hashHex, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function sign(payload) { return crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url'); }
function makeSession(uid) {
  const p = Buffer.from(JSON.stringify({ uid, exp: time() + SESSION_DAYS * 86400 })).toString('base64url');
  return p + '.' + sign(p);
}
function readSession(req) {
  const m = (req.headers.cookie || '').split(/;\s*/).find(c => c.startsWith(COOKIE + '='));
  if (!m) return null;
  const [p, sig] = m.slice(COOKIE.length + 1).split('.');
  if (!p || !sig) return null;
  const good = sign(p);
  if (sig.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) return null;
  try {
    const d = JSON.parse(Buffer.from(p, 'base64url').toString());
    return d.exp > time() ? String(d.uid) : null;
  } catch { return null; }
}
const cookieStr = (value, maxAge) =>
  `${COOKIE}=${value}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${maxAge}`;

async function readBody(req) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) return req.body;
  let raw = typeof req.body === 'string' ? req.body : Buffer.isBuffer(req.body) ? req.body.toString() : '';
  if (!raw) { raw = await new Promise(res => { let d = ''; req.on('data', c => d += c); req.on('end', () => res(d)); req.on('error', () => res('')); }); }
  try { const v = JSON.parse(raw || '{}'); return (v && typeof v === 'object') ? v : {}; } catch { return {}; }
}

const public_user = u => ({ uid: u.uid, username: u.username });
const clean_username = v => String(v ?? '').trim();
const find_user_by_name = (users, name) =>
  Object.values(users).find(u => u.username.toLowerCase() === name.toLowerCase()) || null;
const clean_car = v => clamp(toInt(v) || 0, 1, CAR_COUNT);
const clean_code = v => { const c = String(v ?? '').trim().toUpperCase(); return /^[A-F0-9]{6}$/.test(c) ? c : ''; };
const room_code = rooms => { let c; do { c = hex(3).toUpperCase(); } while (rooms[c]); return c; };
const liveKey = code => k('live:' + code);
const dropLive = code => redis(['DEL', liveKey(code)]).catch(() => {});

async function clean_expired_rooms(rooms) {
  const t = time();
  for (const code of Object.keys(rooms)) {
    if ((rooms[code].expiresAt | 0) <= t) { delete rooms[code]; await dropLive(code); }
  }
}
const player_index = (room, uid) => (room.players || []).findIndex(p => p.uid === uid);
async function remove_user_from_rooms(rooms, uid, except = '') {
  for (const code of Object.keys(rooms)) {
    if (code === except) continue;
    const room = rooms[code], i = player_index(room, uid);
    if (i < 0) continue;
    room.players.splice(i, 1);
    if (!room.players.length) { delete rooms[code]; await dropLive(code); continue; }
    if (room.host === uid) room.host = room.players[0].uid;
  }
}
function prune_room(room, now) {
  if ((room.status || 'open') !== 'open') return true;
  room.players = (room.players || []).filter(p => now - (p.seen ?? now) <= LOBBY_STALE);
  if (!room.players.length) return false;
  if (!room.players.some(p => p.uid === room.host)) room.host = room.players[0].uid;
  return true;
}
const room_view = room => ({
  code: room.code, host: room.host, status: room.status, maxPlayers: room.maxPlayers | 0, laps: room.laps | 0,
  players: (room.players || []).map(p => ({ uid: p.uid, username: p.username, car: p.car | 0 })),
  startAt: room.startAt || 0, raceId: room.raceId || 0
});

/* ------------------------------------------------------------ actions */
async function handle(req, inp) {
  const action = String(inp.action ?? '');

  if (action === 'register') {
    const username = clean_username(inp.username), email = String(inp.email ?? '').trim(), password = String(inp.password ?? '');
    if (!/^[A-Za-z0-9_]{3,20}$/.test(username)) respond({ ok: false, message: 'Username must be 3–20 characters (letters, numbers, underscore).' }, 400);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) respond({ ok: false, message: 'Enter a valid email address.' }, 400);
    if (password.length < 6) respond({ ok: false, message: 'Password must be at least 6 characters.' }, 400);
    const result = await lockedUpdate('users', users => {
      if (find_user_by_name(users, username)) return { err: 'That username is already taken.' };
      if (Object.values(users).some(u => u.email.toLowerCase() === email.toLowerCase())) return { err: 'That email is already registered.' };
      const uid = hex(12);
      const user = { uid, username, email, password: hashPassword(password), createdAt: time() };
      users[uid] = user;
      return { user };
    });
    if (result.err) respond({ ok: false, message: result.err }, 409);
    return { body: { ok: true, user: public_user(result.user) }, cookie: cookieStr(makeSession(result.user.uid), SESSION_DAYS * 86400) };
  }
  if (action === 'login') {
    const username = clean_username(inp.username), password = String(inp.password ?? '');
    const user = find_user_by_name(await readStore('users'), username);
    if (!user || !verifyPassword(password, user.password)) respond({ ok: false, message: 'Incorrect username or password.' }, 401);
    return { body: { ok: true, user: public_user(user) }, cookie: cookieStr(makeSession(user.uid), SESSION_DAYS * 86400) };
  }
  const sessUid = readSession(req);
  if (action === 'me') {
    if (!sessUid) respond({ ok: true, user: null });
    const u = (await readStore('users'))[sessUid];
    respond({ ok: true, user: u ? public_user(u) : null });
  }
  if (action === 'logout') return { body: { ok: true }, cookie: cookieStr('', 0) };

  if (!sessUid) respond({ ok: false, message: 'Please log in first.' }, 401);
  const uid = sessUid;
  const users = await readStore('users');
  if (!users[uid]) respond({ ok: false, message: 'Account not found. Please log in again.' }, 401);
  const me = users[uid];

  /* live race sync */
  if (action === 'sync') {
    const code = clean_code(inp.code);
    const rooms = await readStore('rooms');
    const room = rooms[code];
    if (!room || player_index(room, uid) < 0) respond({ ok: false, message: 'You are not in this room.' }, 403);
    const now = now_ms();
    if (room.expiresAt - time() < ROOM_TTL - 60) {
      await lockedUpdate('rooms', r => { if (r[code]) r[code].expiresAt = time() + ROOM_TTL; });
    }
    const lk = liveKey(code), cmds = [];
    const s = inp.s;
    if (s && typeof s === 'object') {
      const f = (key, lo, hi) => clamp(num(s[key]), lo, hi);
      const rec = {
        x: f('x', -5000, 5000), z: f('z', -5000, 5000), r: f('r', -50, 50), v: f('v', -200, 200),
        lap: Math.trunc(f('lap', 1, 50)), t: f('t', -1, 1), dr: Math.trunc(f('dr', 0, 99999999)),
        st: f('st', 0, 10), fin: toInt(s.fin), at: now
      };
      cmds.push(['HSET', lk, 'p:' + uid, JSON.stringify(rec)]);
    }
    if (Array.isArray(inp.broke)) {
      const a = ['HSET', lk];
      for (const i of inp.broke.slice(0, 10)) { const n = toInt(i); if (n >= 0 && n < 400) a.push('pole:' + n, String(now)); }
      if (a.length > 2) cmds.push(a);
    }
    cmds.push(['EXPIRE', lk, '1800'], ['HGETALL', lk]);
    const res = await pipeline(cmds);
    let flat = res[res.length - 1] || [];
    const live = {};
    if (Array.isArray(flat)) { for (let i = 0; i + 1 < flat.length; i += 2) live[flat[i]] = flat[i + 1]; } else Object.assign(live, flat);
    const poles = [], expired = [];
    for (const [field, val] of Object.entries(live)) {
      if (!field.startsWith('pole:')) continue;
      const age = now - toInt(val);
      if (age >= POLE_RESPAWN_MS) expired.push(field); else poles.push({ i: toInt(field.slice(5)), age });
    }
    if (expired.length) redis(['HDEL', lk, ...expired]).catch(() => {});
    const out = [];
    for (const p of room.players) {
      let st = live['p:' + p.uid];
      if (!st) continue;
      if (typeof st === 'string') { try { st = JSON.parse(st); } catch { continue; } }
      out.push({ uid: p.uid, username: p.username, car: p.car | 0, ...st, age: now - st.at });
    }
    respond({ ok: true, now, status: room.status, raceId: room.raceId || 0, players: out, poles });
  }

  /* rooms */
  if (action === 'create_room') {
    const car = clean_car(inp.car ?? 1);
    const max = clamp(toInt(inp.maxPlayers ?? 5), MIN_PLAYERS_LIMIT, MAX_PLAYERS_LIMIT);
    const laps = clamp(toInt(inp.laps ?? 3), 1, 10);
    const room = await lockedUpdate('rooms', async rooms => {
      await clean_expired_rooms(rooms);
      await remove_user_from_rooms(rooms, uid);
      const code = room_code(rooms), t = time();
      rooms[code] = { code, host: uid, status: 'open', maxPlayers: max, laps, startAt: 0, raceId: 0,
        players: [{ uid, username: me.username, car, seen: t }], createdAt: t, expiresAt: t + ROOM_TTL };
      return rooms[code];
    });
    respond({ ok: true, room: room_view(room) });
  }
  if (action === 'join_room' || action === 'respond_invite') {
    let code, car = clean_car(inp.car ?? 1);
    if (action === 'join_room') code = clean_code(inp.code);
    else {
      const id = String(inp.inviteId ?? ''), accept = inp.accept === true;
      code = await lockedUpdate('invites', invites => {
        for (const item of invites) {
          if (item.id === id && item.to === uid && item.status === 'pending') { item.status = accept ? 'accepted' : 'rejected'; return String(item.code); }
        }
        return null;
      });
      if (code === null) respond({ ok: false, message: 'Invitation not found or already used.' }, 404);
      if (!accept) respond({ ok: true });
    }
    const res = await lockedUpdate('rooms', async rooms => {
      await clean_expired_rooms(rooms);
      const gone = { err: action === 'join_room' ? 'This room has expired or does not exist. Create a new room.' : 'Room not found or no longer open. Ask your friend to create a new room.', status: 404 };
      if (!code || !rooms[code]) return gone;
      const room = rooms[code], now = time();
      if (player_index(room, uid) >= 0) return { room };
      if (!prune_room(room, now)) return gone;
      if (room.status !== 'open') return { err: action === 'join_room' ? 'The race in this room has already started.' : 'That race has already started.', status: 409 };
      if (room.players.length >= (room.maxPlayers | 0)) return { err: action === 'join_room' ? 'This room is full.' : 'That room is full.', status: 409 };
      room.players.push({ uid, username: me.username, car, seen: now });
      if (action === 'join_room') room.expiresAt = now + ROOM_TTL;
      await remove_user_from_rooms(rooms, uid, code);
      return { room: rooms[code] };
    });
    if (res.err) respond({ ok: false, message: res.err }, res.status);
    respond({ ok: true, room: room_view(res.room) });
  }
  if (action === 'room_state') {
    const code = clean_code(inp.code);
    const res = await lockedUpdate('rooms', async rooms => {
      if (!code || !rooms[code]) return null;
      const room = rooms[code], now = time(), i = player_index(room, uid);
      if (i < 0) return null;
      room.players[i].seen = now;
      room.expiresAt = now + ROOM_TTL;
      if (!prune_room(room, now)) { delete rooms[code]; await dropLive(code); return null; }
      if (room.status === 'racing' && now - Math.floor((room.startAt || 0) / 1000) > 900) { room.status = 'open'; room.startAt = 0; await dropLive(code); }
      return room;
    });
    if (!res) respond({ ok: false, message: 'You are no longer in this room.' }, 404);
    respond({ ok: true, room: room_view(res), now: now_ms() });
  }
  if (action === 'set_car') {
    const code = clean_code(inp.code), car = clean_car(inp.car ?? 1);
    await lockedUpdate('rooms', rooms => {
      if (!rooms[code]) return;
      const i = player_index(rooms[code], uid);
      if (i >= 0 && rooms[code].status === 'open') rooms[code].players[i].car = car;
    });
    respond({ ok: true });
  }
  if (action === 'leave_room') {
    await lockedUpdate('rooms', rooms => remove_user_from_rooms(rooms, uid));
    respond({ ok: true });
  }
  if (action === 'start_race') {
    const code = clean_code(inp.code);
    const res = await lockedUpdate('rooms', async rooms => {
      if (!rooms[code]) return { err: 'Room not found.', status: 404 };
      const room = rooms[code];
      if (room.host !== uid) return { err: 'Only the host can start the race.', status: 403 };
      if (room.status !== 'open') return { err: 'A race is already running.', status: 409 };
      room.status = 'racing'; room.startAt = now_ms() + START_DELAY_MS;
      room.raceId = (room.raceId || 0) + 1; room.expiresAt = time() + ROOM_TTL;
      await dropLive(code);
      return { room };
    });
    if (res.err) respond({ ok: false, message: res.err }, res.status);
    respond({ ok: true, room: room_view(res.room) });
  }
  if (action === 'end_race') {
    const code = clean_code(inp.code);
    await lockedUpdate('rooms', async rooms => {
      if (!rooms[code] || rooms[code].host !== uid) return;
      rooms[code].status = 'open'; rooms[code].startAt = 0;
      for (const p of rooms[code].players) p.seen = time();
      await dropLive(code);
    });
    respond({ ok: true });
  }
  if (action === 'close_room') {
    const code = clean_code(inp.code);
    const ok = await lockedUpdate('rooms', async rooms => {
      if (!rooms[code] || rooms[code].host !== uid) return false;
      delete rooms[code]; await dropLive(code); return true;
    });
    if (!ok) respond({ ok: false, message: 'Only the room host can close this room.' }, 403);
    respond({ ok: true });
  }

  /* social */
  if (action === 'search_users') {
    const q = clean_username(inp.username);
    if (q.length < 2) respond({ ok: false, message: 'Type at least 2 characters.' }, 400);
    const results = [];
    for (const [id, u] of Object.entries(users)) {
      if (id !== uid && u.username.toLowerCase().includes(q.toLowerCase())) results.push(public_user(u));
      if (results.length >= 10) break;
    }
    respond({ ok: true, users: results });
  }
  if (action === 'friend_request') {
    const target = find_user_by_name(users, clean_username(inp.username));
    if (!target || target.uid === uid) respond({ ok: false, message: 'User not found.' }, 404);
    const ok = await lockedUpdate('requests', requests => {
      if (requests.some(r => r.from === uid && r.to === target.uid && r.status === 'pending')) return false;
      requests.push({ id: hex(8), from: uid, to: target.uid, status: 'pending', createdAt: time() });
      return true;
    });
    if (!ok) respond({ ok: false, message: 'Request already sent.' }, 409);
    respond({ ok: true });
  }
  if (action === 'get_requests') {
    const requests = await readStore('requests');
    respond({ ok: true, requests: requests.filter(r => r.to === uid && r.status === 'pending' && users[r.from]).map(r => ({ uid: r.from, username: users[r.from].username })) });
  }
  if (action === 'accept_request' || action === 'reject_request') {
    const from = String(inp.uid ?? ''), accept = action === 'accept_request';
    const found = await lockedUpdate('requests', requests => {
      for (const r of requests) if (r.from === from && r.to === uid && r.status === 'pending') { r.status = accept ? 'accepted' : 'rejected'; return true; }
      return false;
    });
    if (!found) respond({ ok: false, message: 'Request not found.' }, 404);
    if (accept) {
      await lockedUpdate('friends', friends => {
        friends[uid] = [...new Set([...(friends[uid] || []), from])];
        friends[from] = [...new Set([...(friends[from] || []), uid])];
      });
    }
    respond({ ok: true });
  }
  if (action === 'get_friends') {
    const friends = await readStore('friends');
    respond({ ok: true, friends: (friends[uid] || []).filter(id => users[id]).map(id => public_user(users[id])) });
  }
  if (action === 'get_friend_rooms') {
    const friends = await readStore('friends'), ids = friends[uid] || [], rooms = await readStore('rooms'), t = time();
    const out = [];
    for (const room of Object.values(rooms)) {
      if ((room.expiresAt | 0) <= t) continue;
      if (!(room.players || []).some(p => ids.includes(p.uid))) continue;
      out.push({ code: room.code, hostUsername: users[room.host]?.username || 'Unknown', status: room.status,
        playerCount: room.players.length, maxPlayers: room.maxPlayers | 0, isMember: player_index(room, uid) >= 0,
        players: room.players.map(p => p.username) });
    }
    out.sort((a, b) => a.status !== b.status ? (a.status === 'open' ? -1 : 1) : (a.hostUsername < b.hostUsername ? -1 : a.hostUsername > b.hostUsername ? 1 : 0));
    respond({ ok: true, rooms: out });
  }
  if (action === 'invite_friend') {
    const target = String(inp.uid ?? ''), code = clean_code(inp.code);
    const friends = await readStore('friends'), rooms = await readStore('rooms');
    if (!(friends[uid] || []).includes(target)) respond({ ok: false, message: 'You can invite friends only.' }, 403);
    const room = rooms[code];
    if (!room || room.expiresAt <= time() || player_index(room, uid) < 0 || room.status !== 'open') respond({ ok: false, message: 'Create or open a waiting room first.' }, 400);
    await lockedUpdate('invites', invites => {
      invites.push({ id: hex(8), from: uid, to: target, code, status: 'pending', createdAt: time() });
      if (invites.length > 300) invites.splice(0, invites.length - 300);
    });
    respond({ ok: true });
  }
  if (action === 'get_invites') {
    const invites = await readStore('invites'), rooms = await readStore('rooms');
    respond({ ok: true, invites: invites.filter(i => i.to === uid && i.status === 'pending' && users[i.from] && rooms[i.code])
      .map(i => ({ id: i.id, code: i.code, fromUsername: users[i.from].username })) });
  }

  /* progress */
  if (action === 'save_progress') {
    const p = (inp.progress && typeof inp.progress === 'object') ? inp.progress : {};
    await lockedUpdate('saves', saves => {
      saves[uid] = { selectedCar: clean_car(p.selectedCar ?? 1), wins: clamp(toInt(p.wins), 0, 999999),
        losses: clamp(toInt(p.losses), 0, 999999), coins: clamp(toInt(p.coins), 0, 99999999) };
    });
    respond({ ok: true });
  }
  if (action === 'load_progress') {
    const saves = await readStore('saves');
    respond({ ok: true, progress: saves[uid] || { selectedCar: 1, wins: 0, losses: 0, coins: 0 } });
  }
  respond({ ok: false, message: 'Unknown action.' }, 400);
}

module.exports = async function (req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  try {
    if (!REDIS_URL || !REDIS_TOKEN) {
      return res.status(500).json({ ok: false, message: 'Database is not connected yet. Add the Upstash Redis integration in Vercel and redeploy.' });
    }
    if (req.method !== 'POST') return res.status(405).json({ ok: false, message: 'POST only.' });
    const out = await handle(req, await readBody(req));
    if (out && out.cookie) res.setHeader('Set-Cookie', out.cookie);
    return res.status(200).json(out.body);
  } catch (e) {
    if (e instanceof Resp) {
      if (e.cookie) res.setHeader('Set-Cookie', e.cookie);
      return res.status(e.status).json(e.body);
    }
    console.error(e);
    return res.status(500).json({ ok: false, message: 'Server error. Please try again.' });
  }
};
