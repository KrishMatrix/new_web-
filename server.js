'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { Room, GameError } = require('./game');

const PORT = Number(process.env.PORT) || 3000;
const MAX_ROOMS = Number(process.env.MAX_ROOMS) || 500;
const EMPTY_ROOM_TTL = 30 * 60e3;
const LETTERS = 'BCDFGHJKLMNPQRSTVWXZ'; // no vowels, so codes never spell words

// ---- static files: loaded once, only these are ever served ----
const TYPES = { html: 'text/html; charset=utf-8', css: 'text/css; charset=utf-8', js: 'text/javascript; charset=utf-8', woff2: 'font/woff2', svg: 'image/svg+xml' };
const files = new Map();
for (const f of fs.readdirSync(path.join(__dirname, 'public'))) {
  const type = TYPES[f.split('.').pop()];
  if (type) files.set('/' + f, { type, body: fs.readFileSync(path.join(__dirname, 'public', f)) });
}
files.set('/', files.get('/index.html'));

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (url === '/healthz') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('ok'); }
  const f = files.get(url);
  if (!f || !['GET', 'HEAD'].includes(req.method)) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
  res.writeHead(200, {
    'Content-Type': f.type,
    'Content-Length': f.body.length,
    'Cache-Control': url.endsWith('.woff2') ? 'public, max-age=604800' : 'no-cache',
    'Content-Security-Policy': "default-src 'self'; connect-src 'self' ws: wss:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  res.end(req.method === 'HEAD' ? undefined : f.body);
});

// ---- rooms and sockets ----
const rooms = new Map();
const sockets = new Map(); // player -> ws

function newRoom() {
  if (rooms.size >= MAX_ROOMS) throw new GameError('The server is full. Try again later.');
  let code;
  do code = Array.from({ length: 4 }, () => LETTERS[crypto.randomInt(LETTERS.length)]).join(''); while (rooms.has(code));
  const room = new Room(code);
  rooms.set(code, room);
  return room;
}
function findRoom(code) {
  const room = typeof code === 'string' ? rooms.get(code.trim().toUpperCase()) : null;
  if (!room) throw new GameError('No room has that code. Check it with the host.');
  return room;
}
const send = (ws, msg) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg)); };

function flush(room) {
  if (!room.dirty) return;
  room.dirty = false;
  const now = Date.now();
  for (const p of room.list) {
    const ws = sockets.get(p);
    if (ws) send(ws, { t: 'state', state: room.view(p, now) });
  }
}
function attach(ws, room, p) {
  const old = sockets.get(p);
  if (old && old !== ws) { old.seat = null; old.close(4001, 'opened elsewhere'); }
  ws.seat = { room, p };
  sockets.set(p, ws);
  room.setOnline(p, true);
  send(ws, { t: 'joined', code: room.code, token: p.token });
}
function detach(ws) {
  const seat = ws.seat;
  ws.seat = null;
  if (seat && sockets.get(seat.p) === ws) sockets.delete(seat.p);
  return seat;
}

function handle(ws, m) {
  if (m.t === 'ping') return send(ws, { t: 'pong' });
  if (!ws.seat) {
    if (m.t === 'create') {
      const room = newRoom();
      try { attach(ws, room, room.join(m.name)); } catch (e) { rooms.delete(room.code); throw e; }
    } else if (m.t === 'join') {
      const room = findRoom(m.code);
      attach(ws, room, room.join(m.name));
    } else if (m.t === 'resume') {
      const room = rooms.get(m.code);
      const p = room?.byToken(m.token);
      if (!p) return send(ws, { t: 'gone' });
      attach(ws, room, p);
    }
    return;
  }
  const { room, p } = ws.seat;
  switch (m.t) {
    case 'settings': return room.setSettings(p, m.settings);
    case 'start': return room.start(p);
    case 'act': return room.act(p, m.target);
    case 'vote': return room.vote(p, m.target);
    case 'ready': return room.setReady(p);
    case 'chat': return room.chat(p, m.text);
    case 'again': return room.again(p);
    case 'kick': {
      const gone = room.kick(p, m.id);
      const other = gone && sockets.get(gone);
      if (other) { detach(other); send(other, { t: 'gone', why: 'The host removed you from the room.' }); }
      return;
    }
    case 'leave': detach(ws); room.leave(p); return send(ws, { t: 'gone', left: true });
  }
}

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 4096 });
wss.on('connection', (ws) => {
  ws.seat = null;
  ws.awake = true;
  let budget = 20, last = Date.now();
  ws.on('pong', () => { ws.awake = true; });
  ws.on('error', () => {});
  ws.on('message', (data) => {
    const now = Date.now();
    budget = Math.min(20, budget + (now - last) / 200); // 5 messages a second, bursts of 20
    last = now;
    if (budget < 1) return send(ws, { t: 'err', msg: 'Slow down a little.' });
    budget--;
    let m;
    try { m = JSON.parse(data); } catch { return; }
    if (!m || typeof m !== 'object') return;
    const before = ws.seat?.room;
    try { handle(ws, m); } catch (e) {
      if (!(e instanceof GameError)) console.error(e);
      send(ws, { t: 'err', msg: e instanceof GameError ? e.message : 'Something went wrong. Try that again.' });
    }
    const room = ws.seat?.room || before;
    if (room) flush(room);
  });
  ws.on('close', () => {
    const seat = detach(ws);
    if (seat) { seat.room.setOnline(seat.p, false); flush(seat.room); }
  });
});

setInterval(() => {
  const now = Date.now();
  for (const room of rooms.values()) {
    try { room.tick(now); flush(room); } catch (e) { console.error(e); }
    if (!room.people.size || (room.emptySince && now - room.emptySince > EMPTY_ROOM_TTL)) rooms.delete(room.code);
  }
}, 500);
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.awake) { ws.terminate(); continue; }
    ws.awake = false;
    ws.ping();
  }
}, 30e3);

server.listen(PORT, '0.0.0.0', () => console.log(`Mafia is running on http://localhost:${PORT}`));
process.on('SIGTERM', () => { for (const ws of wss.clients) ws.close(1012); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 3000).unref(); });
