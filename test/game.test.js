'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { Room } = require('../game');

function setup(n, settings = {}) {
  const r = new Room('TEST');
  const ps = Array.from({ length: n }, (_, i) => r.join('P' + i));
  r.setSettings(ps[0], settings);
  r.start(ps[0], 0);
  return { r, ps, by: (role) => ps.filter((p) => p.role === role) };
}
const toNight = (r, ps) => { ps.forEach((p) => r.setReady(p, 0)); assert.equal(r.phase, 'night'); };

test('needs four players and rejects too many mafia', () => {
  const r = new Room('TEST');
  const [a] = [1, 2, 3].map((i) => r.join('n' + i));
  assert.throws(() => r.start(a), /at least 4/);
  r.join('n4'); r.setSettings(a, { mafia: 2 });
  assert.throws(() => r.start(a), /too many/);
});

test('living town players never receive hidden information', () => {
  const { r, ps, by } = setup(8);
  toNight(r, ps);
  const [m1, m2] = by('mafia');
  r.chat(m1, 'secret plan'); r.act(m1, by('villager')[0].id, 0);
  for (const p of ps.filter((x) => x.role !== 'mafia')) {
    const v = r.view(p);
    assert.ok(!JSON.stringify(v).includes('secret plan'));
    assert.deepEqual(v.votes, []);
    for (const q of v.players) if (q.id !== p.id) assert.equal(q.role, null);
    assert.ok(!JSON.stringify(v).includes(p.token));
  }
  assert.ok(JSON.stringify(r.view(m2)).includes('secret plan'));
  r.join('Snoop');
  const snoop = r.view(r.list.at(-1));
  assert.ok(snoop.players.every((q) => q.role === null) && !JSON.stringify(snoop).includes('secret plan'));
});

test('doctor saves, and cannot save the same person twice in a row', () => {
  const { r, ps, by } = setup(6);
  toNight(r, ps);
  const v = by('villager')[0];
  const [m] = by('mafia'), [d] = by('doctor'), [c] = by('detective');
  r.act(m, v.id, 0); r.act(d, v.id, 0); r.act(c, m.id, 0);
  by('villager').forEach((x) => r.act(x, m.id, 0));
  assert.equal(r.phase, 'dawn'); assert.ok(v.alive);
  assert.equal(c.findings[0].mafia, true);
  r.advance(0); r.advance(0); r.advance(0); r.advance(0);
  assert.equal(r.phase, 'night');
  assert.throws(() => r.act(d, v.id, 0), /someone else/);
});

test('tied vote removes nobody; voting out the mafia wins', () => {
  const { r, ps, by } = setup(4);
  toNight(r, ps); r.advance(0); r.advance(0); r.advance(0);
  assert.equal(r.phase, 'vote');
  r.vote(ps[0], ps[1].id, 0); r.vote(ps[1], ps[0].id, 0); r.vote(ps[2], ps[1].id, 0); r.vote(ps[3], ps[0].id, 0);
  assert.equal(r.phase, 'verdict'); assert.equal(r.alive.length, 4);
  r.advance(0); r.advance(0); r.advance(0); r.advance(0);
  const m = by('mafia')[0];
  ps.forEach((p) => r.vote(p, m.id, 0)); r.advance(0);
  assert.equal(r.phase, 'over'); assert.equal(r.winner, 'town');
});

test('night waits for the mafia to agree; offline players do not block', () => {
  const { r, ps, by } = setup(7, { doctor: false, detective: false });
  toNight(r, ps);
  const [m1, m2] = by('mafia'), vs = by('villager');
  r.act(m1, vs[0].id, 0); r.act(m2, vs[1].id, 0);
  vs.slice(1).forEach((v) => r.act(v, m1.id, 0));
  r.setOnline(vs[0], false, 0);
  assert.equal(r.phase, 'night');
  r.act(m2, vs[0].id, 0);
  assert.equal(r.phase, 'dawn'); assert.ok(!vs[0].alive);
});

test('last mafia leaving ends the game; host passes on', () => {
  const { r, ps, by } = setup(5);
  r.leave(by('mafia')[0]);
  assert.equal(r.phase, 'over'); assert.equal(r.winner, 'town');
  const host = r.people.get(r.hostId);
  assert.ok(host.online); r.again(host);
  assert.equal(r.phase, 'lobby'); assert.equal(r.people.size, 4);
});

test('2000 random games, with people dropping and leaving, always finish', () => {
  const wins = { town: 0, mafia: 0 };
  const pick = (a) => a[Math.floor(Math.random() * a.length)];
  for (let g = 0; g < 2000; g++) {
    const { r, ps } = setup(4 + (g % 13));
    let now = 0, steps = 0;
    while (r.phase !== 'over') {
      assert.ok(++steps < 5000);
      const p = pick(ps), x = Math.random();
      if (x < 0.005 && !p.left) r.leave(p, now);
      else if (x < 0.03 && !p.left) r.setOnline(p, !p.online, now);
      else if (r.phase === 'night' && p.alive) r.act(p, pick(r.targetsFor(p)), now);
      else if (r.phase === 'vote' && p.alive) r.vote(p, pick([...r.targetsFor(p), 'skip']), now);
      else if (x < 0.5) r.setReady(p, now);
      now += 1000; r.tick(now);
      ps.forEach((q) => r.view(q, now));
    }
    wins[r.winner]++;
  }
  assert.ok(wins.town && wins.mafia);
  console.log('random-play wins', wins);
});
