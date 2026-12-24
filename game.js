'use strict';
// All game rules live here. The server is the only place that knows every role;
// view(player) returns just what that player is allowed to see.
const crypto = require('crypto');

const MIN_PLAYERS = 4;
const MAX_PLAYERS = 16;
const MAX_PEOPLE = 24; // players + spectators
const DISCUSS_OPTIONS = [60, 120, 180, 300];
const DUR = { reveal: 15, night: 45, dawn: 7, vote: 45, verdict: 7 }; // seconds
const HOST_GRACE = 60e3;          // offline host keeps the room this long
const LOBBY_GRACE = 10 * 60e3;    // offline people stay in the lobby this long
const IN_GAME = new Set(['reveal', 'night', 'dawn', 'day', 'vote', 'verdict']);
const ROLE_NAMES = { mafia: 'mafia', doctor: 'the doctor', detective: 'the detective', villager: 'a villager' };

class GameError extends Error {}
const fail = (m) => { throw new GameError(m); };

function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
const autoMafia = (n) => (n < 7 ? 1 : n < 11 ? 2 : n < 15 ? 3 : 4);
const clean = (s, max) => (typeof s === 'string' ? s : '')
  .normalize('NFC').replace(/[\p{Cc}\p{Zl}\p{Zp}\u200B\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu, ' ')
  .replace(/\s+/g, ' ').trim().slice(0, max).trim();

class Room {
  constructor(code, now = Date.now()) {
    this.code = code;
    this.people = new Map();
    this.hostId = null;
    this.settings = { mafia: 0, doctor: true, detective: true, reveal: true, discuss: 120 };
    this.messages = [];
    this.nextId = 1;
    this.nextMsg = 1;
    this.emptySince = now;
    this.dirty = true;
    this.resetGame();
  }

  resetGame() {
    this.phase = 'lobby';
    this.day = 0;
    this.endsAt = null;
    this.winner = null;
    this.news = null;
    this.lastSaved = null;
    this.actions = new Map();
    this.votes = new Map();
    this.ready = new Set();
    for (const p of this.people.values()) Object.assign(p, { role: null, alive: false, findings: [] });
  }

  // ---- people ----
  get list() { return [...this.people.values()]; }
  get alive() { return this.list.filter((p) => p.alive); }
  get aliveOnline() { return this.alive.filter((p) => p.online); }

  join(rawName, now = Date.now()) {
    const name = clean(rawName, 14);
    if (!name) fail('Enter a name first.');
    if (this.people.size >= MAX_PEOPLE || (this.phase === 'lobby' && this.people.size >= MAX_PLAYERS)) fail('This room is full.');
    if (this.list.some((p) => !p.left && p.name.toLowerCase() === name.toLowerCase())) fail('Someone here already uses that name. Pick another.');
    const used = new Set(this.list.map((p) => p.look));
    let look = 0;
    while (used.has(look)) look++;
    const p = {
      id: this.nextId++, token: crypto.randomBytes(18).toString('base64url'), name, look,
      online: true, offSince: null, left: false, role: null, alive: false, findings: [],
    };
    this.people.set(p.id, p);
    if (this.hostId === null) this.hostId = p.id;
    this.emptySince = null;
    this.say(IN_GAME.has(this.phase) ? `${name} is watching this round.` : `${name} moved in.`);
    this.dirty = true;
    return p;
  }

  byToken(token) {
    return typeof token === 'string' ? this.list.find((p) => !p.left && p.token === token) : undefined;
  }

  setOnline(p, online, now = Date.now()) {
    p.online = online;
    p.offSince = online ? null : now;
    this.emptySince = this.list.some((x) => x.online) ? null : (this.emptySince ?? now);
    this.dirty = true;
    if (!online) this.checkProgress(now);
  }

  leave(p, now = Date.now()) {
    const wasAlive = p.alive;
    this.say(`${p.name} left.`);
    if (IN_GAME.has(this.phase) && p.role) {
      Object.assign(p, { left: true, alive: false });
      for (const m of [this.actions, this.votes]) {
        m.delete(p.id);
        for (const [k, v] of m) if (v === p.id) m.delete(k);
      }
      this.ready.delete(p.id);
    } else this.people.delete(p.id);
    this.setOnline(p, false, now);
    if (p.id === this.hostId) this.passHost();
    if (wasAlive && this.findWinner()) this.finish();
  }

  passHost() {
    const next = this.list.find((p) => p.online && !p.left);
    if (next) {
      this.hostId = next.id;
      this.say(`${next.name} is now the host.`);
    } else if (!this.people.has(this.hostId) || this.people.get(this.hostId).left) {
      this.hostId = this.list.find((p) => !p.left)?.id ?? null;
    }
    this.dirty = true;
  }

  // ---- host controls ----
  mustHost(p) { if (p.id !== this.hostId) fail('Only the host can do that.'); }

  setSettings(p, s) {
    this.mustHost(p);
    if (this.phase !== 'lobby') fail('Settings can only change in the lobby.');
    if (!s || typeof s !== 'object') return;
    const c = this.settings;
    if (Number.isInteger(s.mafia) && s.mafia >= 0 && s.mafia <= 5) c.mafia = s.mafia;
    for (const k of ['doctor', 'detective', 'reveal']) if (typeof s[k] === 'boolean') c[k] = s[k];
    if (DISCUSS_OPTIONS.includes(s.discuss)) c.discuss = s.discuss;
    this.dirty = true;
  }

  kick(p, id) {
    this.mustHost(p);
    if (this.phase !== 'lobby') fail('You can only remove people in the lobby.');
    const target = this.people.get(id);
    if (!target || target === p) return null;
    this.leave(target);
    return target;
  }

  start(p, now = Date.now()) {
    this.mustHost(p);
    if (this.phase !== 'lobby') fail('The game has already started.');
    const players = this.list.filter((x) => x.online).slice(0, MAX_PLAYERS);
    const n = players.length;
    if (n < MIN_PLAYERS) fail(`You need at least ${MIN_PLAYERS} connected players.`);
    const mafia = this.settings.mafia || autoMafia(n);
    if (mafia * 2 >= n) fail(`${mafia} mafia is too many for ${n} players.`);
    const roles = Array(mafia).fill('mafia');
    if (this.settings.doctor) roles.push('doctor');
    if (this.settings.detective) roles.push('detective');
    if (roles.length > n) fail('There are more roles than players. Turn one off.');
    while (roles.length < n) roles.push('villager');
    this.resetGame();
    this.messages = [];
    shuffle(roles);
    players.forEach((x, i) => { x.role = roles[i]; x.alive = true; });
    this.enter('reveal', now);
  }

  again(p) {
    this.mustHost(p);
    if (this.phase !== 'over') fail('Finish this game first.');
    for (const x of this.list) if (x.left) this.people.delete(x.id);
    this.messages = this.messages.filter((m) => m.ch === 'town');
    this.resetGame();
    this.dirty = true;
  }

  // ---- phases ----
  enter(phase, now) {
    this.phase = phase;
    this.ready.clear();
    this.endsAt = now + 1000 * (phase === 'day' ? this.settings.discuss : DUR[phase]);
    if (phase === 'night') { this.day++; this.actions.clear(); this.votes.clear(); this.news = null; }
    if (phase === 'vote') this.votes.clear();
    this.dirty = true;
  }

  finish() {
    this.winner = this.findWinner();
    this.phase = 'over';
    this.endsAt = null;
    this.say(this.winner === 'town' ? 'The village wins.' : 'The mafia wins.');
    this.dirty = true;
  }

  findWinner() {
    const bad = this.alive.filter((p) => p.role === 'mafia').length;
    if (!bad) return 'town';
    return bad >= this.alive.length - bad ? 'mafia' : null;
  }

  advance(now) {
    switch (this.phase) {
      case 'reveal': return this.enter('night', now);
      case 'night': this.resolveNight(); return this.enter('dawn', now);
      case 'dawn': return this.findWinner() ? this.finish() : this.enter('day', now);
      case 'day': return this.enter('vote', now);
      case 'vote': this.resolveVote(); return this.enter('verdict', now);
      case 'verdict': return this.findWinner() ? this.finish() : this.enter('night', now);
    }
  }

  tally(values) {
    const count = new Map();
    for (const v of values) count.set(v, (count.get(v) || 0) + 1);
    const top = Math.max(0, ...count.values());
    return [...count].filter(([, c]) => c === top).map(([v]) => v);
  }

  resolveNight() {
    const picks = [];
    let saved = null;
    for (const [id, target] of this.actions) {
      const p = this.people.get(id);
      const t = this.people.get(target);
      if (!p?.alive || !t?.alive) continue;
      if (p.role === 'mafia') picks.push(target);
      if (p.role === 'doctor') saved = target;
      if (p.role === 'detective') p.findings.push({ day: this.day, name: t.name, mafia: t.role === 'mafia' });
    }
    this.lastSaved = saved;
    const top = this.tally(picks); // split mafia vote: one of the tied targets at random
    const victim = top.length ? top[crypto.randomInt(top.length)] : null;
    if (victim !== null && victim !== saved) this.kill(this.people.get(victim), 'was killed in the night');
    else this.announce(null, 'Everyone survived the night.');
  }

  resolveVote() {
    const top = this.tally(this.votes.values());
    if (top.length === 1 && top[0] !== 'skip') this.kill(this.people.get(top[0]), 'was voted out');
    else this.announce(null, top.length > 1 ? 'The vote was tied. Nobody leaves.' : 'The village voted out nobody.');
  }

  kill(p, how) {
    p.alive = false;
    this.announce(p, `${p.name} ${how}.${this.settings.reveal ? ` They were ${ROLE_NAMES[p.role]}.` : ''}`);
  }
  announce(p, text) { this.news = { id: p?.id ?? null, text }; this.say(text); }

  // ---- player moves ----
  targetsFor(p) {
    if (!p.alive) return [];
    if (this.phase === 'vote') return this.alive.map((x) => x.id);
    if (this.phase !== 'night') return [];
    return this.alive.filter((x) => {
      if (p.role === 'mafia') return x.role !== 'mafia';
      if (p.role === 'doctor') return x.id !== this.lastSaved;
      return x !== p;
    }).map((x) => x.id);
  }

  act(p, target, now = Date.now()) {
    if (this.phase !== 'night' || !p.alive) fail('You can’t do that right now.');
    if (!this.targetsFor(p).includes(target)) fail('Pick someone else.');
    this.actions.set(p.id, target);
    this.dirty = true;
    this.checkProgress(now);
  }

  vote(p, target, now = Date.now()) {
    if (this.phase !== 'vote' || !p.alive) fail('You can’t vote right now.');
    if (target !== 'skip' && !this.targetsFor(p).includes(target)) fail('Pick someone else.');
    this.votes.set(p.id, target);
    this.dirty = true;
    this.checkProgress(now);
  }

  setReady(p, now = Date.now()) {
    if (!['reveal', 'day'].includes(this.phase) || !p.alive) return;
    this.ready.add(p.id);
    this.dirty = true;
    this.checkProgress(now);
  }

  readyNeeded() {
    const n = this.aliveOnline.length;
    return this.phase === 'reveal' ? n : Math.floor(n / 2) + 1;
  }

  // End a phase early once everyone who is connected has moved.
  checkProgress(now) {
    const here = this.aliveOnline;
    if (!here.length) return;
    if (this.phase === 'reveal' || this.phase === 'day') {
      if (here.filter((p) => this.ready.has(p.id)).length >= this.readyNeeded()) this.advance(now);
    } else if (this.phase === 'night') {
      const picks = new Set(this.alive.filter((p) => p.role === 'mafia' && this.actions.has(p.id)).map((p) => this.actions.get(p.id)));
      if (here.every((p) => this.actions.has(p.id)) && picks.size <= 1) this.advance(now);
    } else if (this.phase === 'vote') {
      if (here.every((p) => this.votes.has(p.id))) this.advance(now);
    }
  }

  tick(now = Date.now()) {
    if (this.endsAt !== null && now >= this.endsAt) this.advance(now);
    const host = this.people.get(this.hostId);
    if (host && !host.online && now - host.offSince > HOST_GRACE && this.list.some((p) => p.online && !p.left)) this.passHost();
    if (!IN_GAME.has(this.phase)) {
      for (const p of this.list) if (!p.online && !p.left && now - p.offSince > LOBBY_GRACE) this.leave(p, p.offSince);
    }
  }

  // ---- chat ----
  isGhost(p) { return !!p.role && !p.alive; }

  channelFor(p) {
    if (!IN_GAME.has(this.phase)) return 'town';
    if (this.isGhost(p)) return 'dead';
    if (!p.alive) return null;
    if (this.phase === 'night') return p.role === 'mafia' ? 'mafia' : null;
    return this.phase === 'reveal' ? null : 'town';
  }

  chat(p, raw) {
    const text = clean(raw, 240);
    if (!text) return;
    const ch = this.channelFor(p);
    if (!ch) fail('You can’t chat right now.');
    this.push({ ch, from: p.id, name: p.name, look: p.look, text });
  }
  say(text) { this.push({ ch: 'town', sys: true, text }); }
  push(m) {
    this.messages.push({ id: this.nextMsg++, ...m });
    if (this.messages.length > 120) this.messages.shift();
    this.dirty = true;
  }

  // ---- what one player may see ----
  view(me, now = Date.now()) {
    const over = this.phase === 'over';
    const ghost = this.isGhost(me);
    const evil = me.role === 'mafia';
    const roleOf = (p) => {
      if (!p.role) return null;
      if (p === me || over || ghost) return p.role;
      if (evil && p.role === 'mafia') return 'mafia';
      return !p.alive && this.settings.reveal ? p.role : null;
    };
    const showVotes = this.phase === 'vote' || this.phase === 'verdict';
    const picks = this.phase === 'night' && evil && me.alive
      ? [...this.actions].filter(([id]) => this.people.get(id).role === 'mafia') : [];
    const online = this.aliveOnline;
    const n = this.list.filter((p) => p.online).length;
    return {
      code: this.code, phase: this.phase, day: this.day, winner: this.winner, news: this.news,
      left: this.endsAt === null ? null : Math.max(0, this.endsAt - now),
      host: this.hostId, settings: this.settings, autoMafia: autoMafia(n), minPlayers: MIN_PLAYERS,
      players: this.list.map((p) => ({
        id: p.id, name: p.name, look: p.look, online: p.online, left: p.left,
        playing: !!p.role, alive: p.alive, role: roleOf(p),
      })),
      you: {
        id: me.id, role: me.role, alive: me.alive, ghost, findings: me.findings,
        targets: this.targetsFor(me), choice: (this.phase === 'vote' ? this.votes : this.actions).get(me.id) ?? null,
        ready: this.ready.has(me.id), chat: this.channelFor(me),
      },
      votes: showVotes ? [...this.votes] : picks,
      progress: this.phase === 'night' || this.phase === 'vote'
        ? [online.filter((p) => (this.phase === 'vote' ? this.votes : this.actions).has(p.id)).length, online.length]
        : [online.filter((p) => this.ready.has(p.id)).length, this.readyNeeded()],
      messages: this.messages.filter((m) => m.ch === 'town' || ghost || (evil && m.ch === 'mafia') || (over && me.role)),
    };
  }
}

module.exports = { Room, GameError, autoMafia, MIN_PLAYERS, MAX_PLAYERS };
