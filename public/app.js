'use strict';
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

const ROLES = {
  mafia: ['Mafia', 'Kill at night. Lie by day.'],
  doctor: ['Doctor', 'Protect one person each night.'],
  detective: ['Detective', 'Check one person each night.'],
  villager: ['Villager', 'Work out who is lying.'],
};
const WALLS = ['#e3b45c', '#d98b84', '#9dbf95', '#8fb0d4', '#efe3c4', '#c79ac0', '#e39a5f', '#84bdb6'];
const ROOFS = ['#a63d32', '#5b3a55', '#2f5d62'];

// ---- storage: this tab first, then this browser (for "rejoin" after closing the tab) ----
const store = {
  get(s, k) { try { return JSON.parse(s().getItem(k)); } catch { return null; } },
  set(s, k, v) { try { v === null ? s().removeItem(k) : s().setItem(k, JSON.stringify(v)); } catch { /* private mode */ } },
};
const tab = () => sessionStorage, disk = () => localStorage;
let seat = store.get(tab, 'seat');

// ---- connection ----
let ws, retry = 0, stopped = false, queue = null, retryTimer;
let S = null, endsAt = null, picked = null, pickKey = '', hidden = false, copied;

function connect() {
  clearTimeout(retryTimer);
  const sock = ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  sock.onopen = () => {
    retry = 0;
    $('offline').hidden = true;
    if (seat) send({ t: 'resume', ...seat });
    if (queue) { send(queue); queue = null; }
  };
  sock.onmessage = (e) => receive(JSON.parse(e.data));
  sock.onclose = (e) => {
    if (ws !== sock) return;
    if (e.code === 4001) { stopped = true; seat = null; store.set(tab, 'seat', null); S = null; render(); return toast('This player is now open in another tab.'); }
    if (S || queue) $('offline').hidden = false;
    retryTimer = setTimeout(connect, Math.min(8000, 500 * 2 ** retry++));
  };
}
function send(m) {
  if (ws && ws.readyState === 1) return ws.send(JSON.stringify(m));
  if (['create', 'join'].includes(m.t)) { queue = m; $('offline').hidden = false; if (stopped) { stopped = false; connect(); } }
  else toast('Not connected yet. Try again in a moment.');
}
setInterval(() => { if (ws?.readyState === 1 && S) ws.send('{"t":"ping"}'); }, 25000);
// Phones freeze sockets in the background, so check as soon as the page is visible again.
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && !stopped && (!ws || ws.readyState > 1)) { retry = 0; connect(); }
});

function receive(m) {
  if (m.t === 'joined') {
    seat = { code: m.code, token: m.token };
    store.set(tab, 'seat', seat); store.set(disk, 'seat', seat);
    history.replaceState(null, '', '/?room=' + m.code);
  } else if (m.t === 'state') {
    const prev = S;
    S = m.state;
    endsAt = S.left === null ? null : Date.now() + S.left;
    if (prev && prev.phase !== S.phase) {
      if (navigator.vibrate) try { navigator.vibrate(80); } catch { /* blocked */ }
      window.scrollTo(0, 0);
    }
    render();
  } else if (m.t === 'gone') {
    seat = null; S = null;
    store.set(tab, 'seat', null); store.set(disk, 'seat', null);
    if (m.left) history.replaceState(null, '', '/');
    render();
    if (m.why) toast(m.why);
  } else if (m.t === 'err') toast(m.msg);
}
let toastTimer;
function toast(text, ok) {
  $('toast').textContent = text; $('toast').className = ok ? 'ok' : ''; $('toast').hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { $('toast').hidden = true; }, 3500);
}

// ---- drawing ----
// Every player is a house. Lit windows: alive. Boarded windows: out.
function house(look, { out, night }) {
  const wall = WALLS[look % 8], roof = ROOFS[look % 3], shape = look % 4;
  const tops = [
    `<path d="M6 48 50 14 94 48z" fill="${roof}"/>`,
    `<path d="M8 48 22 24h56l14 24z" fill="${roof}"/><path d="M64 12h10v16H64z" fill="${roof}"/>`,
    `<path d="M14 48V26h8v8h10v-8h10v8h16v-8h10v8h10v-8h8v22z" fill="${wall}"/><path d="M10 44h80v5H10z" fill="${roof}"/>`,
    `<path d="M10 48 90 22v26z" fill="${roof}"/>`,
  ];
  const win = out ? '#4a4a55' : night ? '#ffe28a' : '#2d3a63';
  const w = (x) => `<rect x="${x}" y="58" width="18" height="20" rx="${shape === 2 ? 9 : 1}" fill="${win}"/>` +
    (out ? `<path d="M${x - 3} 61l24 12M${x - 3} 75l24-12" stroke="#a88a68" stroke-width="5"/>` : `<path d="M${x + 9} 58v20" stroke="${wall}" stroke-width="2"/>`);
  return `<svg viewBox="0 0 100 100" aria-hidden="true">${tops[shape]}<path d="M14 47h72v53H14z" fill="${out ? '#8b8b93' : wall}"/>${w(22)}${w(60)}<path d="M43 100V78a7 7 0 0 1 14 0v22z" fill="${roof}"/></svg>`;
}
const setHTML = (el, html) => { // only touch the page when something changed, and keep keyboard focus
  if (el._html === html) return;
  const a = document.activeElement, key = el.contains(a) ? a.dataset.k || a.id : null;
  el._html = html; el.innerHTML = html;
  if (key) (el.querySelector(`[data-k="${key}"]`) || document.getElementById(key))?.focus({ preventScroll: true });
};
const byId = (id) => S.players.find((p) => p.id === id);
const isNight = () => ['reveal', 'night'].includes(S.phase);

function render() {
  const inRoom = !!S;
  $('home').hidden = inRoom; $('room').hidden = !inRoom;
  document.body.classList.toggle('night', !inRoom || isNight());
  if (!inRoom) {
    const old = store.get(disk, 'seat');
    $('rejoin').hidden = !old;
    if (old) $('rejoinBtn').textContent = `Rejoin room ${old.code}`;
    return;
  }
  const { you, phase } = S;
  const key = `${phase}${S.day}`;
  if (pickKey !== key) { pickKey = key; picked = null; }
  if (picked !== null && picked !== 'skip' && !you.targets.includes(picked)) picked = null;

  $('roomcode').textContent = S.code;
  const [title, hint] = words();
  if ($('title').textContent !== title) $('title').textContent = title;
  if ($('hint').textContent !== hint) $('hint').textContent = hint;
  setHTML($('mine'), mine());
  setHTML($('village'), village());
  setHTML($('lobby'), phase === 'lobby' ? lobby() : '');
  const act = action();
  $('action').classList.toggle('solid', !!act);
  setHTML($('action'), act);
  chat();
  clock();
}

function words() {
  const { you, phase, day } = S;
  const seen = S.players.filter((p) => !p.left);
  const watching = !you.role;
  switch (phase) {
    case 'lobby': {
      const need = S.minPlayers - seen.filter((p) => p.online).length;
      return ['Waiting in the village', need > 0 ? `${plural(need, 'more player')} needed to start.` : you.id === S.host ? 'Start when everyone is in.' : 'The host starts the game.'];
    }
    case 'reveal': return ['Learn your role', watching ? 'The game is about to start. You are watching this round.' : 'Keep your screen to yourself.'];
    case 'night': {
      const t = `Night ${day}`;
      if (watching) return [t, 'You are watching this round.'];
      if (!you.alive) return [t, 'You are out. You can see every role, so stay quiet.'];
      return [t, { mafia: 'Choose who to kill. The mafia must agree.', doctor: 'Choose who to protect.', detective: 'Choose who to check.', villager: 'Who do you suspect? Only you see this.' }[you.role]];
    }
    case 'dawn': return [`Morning ${day}`, S.news.text];
    case 'day': return [`Day ${day}`, `${S.news ? S.news.text + ' ' : ''}Talk it over.`];
    case 'vote': return ['Vote', you.alive ? 'Who should leave the village?' : 'The village is voting.'];
    case 'verdict': return ['The verdict', S.news.text];
    case 'over': return [S.winner === 'town' ? 'The village wins' : 'The mafia wins', S.news ? S.news.text : ''];
  }
}

function mine() {
  const { you, phase } = S;
  if (phase === 'lobby') return invite();
  if (!you.role || phase === 'over') return '';
  if (hidden) return '<div class="role"><strong>Your role is hidden</strong><button type="button" data-do="peek" data-k="peek">Show</button></div>';
  const [name, what] = ROLES[you.role];
  const notes = you.findings.map((f) => `<li>Night ${f.day}: ${esc(f.name)} is ${f.mafia ? '<strong>mafia</strong>' : 'not mafia'}.</li>`).join('');
  return `<div class="role"><div><strong>${you.alive ? 'You are ' + (you.role === 'mafia' ? 'mafia' : 'the ' + name.toLowerCase()).replace('the villager', 'a villager') : `You were ${you.role === 'mafia' ? 'mafia' : you.role === 'villager' ? 'a villager' : 'the ' + you.role}`}</strong><p>${you.alive ? what : 'You are out of the game.'}</p></div><button type="button" data-do="peek" data-k="peek">Hide</button>${notes ? `<ul>${notes}</ul>` : ''}</div>`;
}

function village() {
  const { you, phase } = S;
  const votes = new Map();
  for (const [from, to] of S.votes) votes.set(to, [...(votes.get(to) || []), byId(from)?.name]);
  const choice = picked ?? you.choice;
  // On a hidden screen, don't give the role away through labels or limited targets either.
  return S.players.filter((p) => !p.left || p.playing).map((p) => {
    const out = p.playing && !p.alive;
    const can = you.targets.includes(p.id);
    const notes = [];
    if (p.id === you.id) notes.push('You');
    if (p.id === S.host && phase === 'lobby') notes.push('Host');
    if (p.role && p.id !== you.id && !hidden) notes.push(ROLES[p.role][0]);
    if (phase === 'over' && p.id === you.id && p.role) notes.push(ROLES[p.role][0]);
    if (phase !== 'lobby' && !p.playing) notes.push('Watching');
    if (p.left) notes.push('Left'); else if (!p.online) notes.push('Offline');
    const v = hidden && phase === 'night' ? [] : votes.get(p.id) || [];
    const cls = ['house', out && 'out', !p.online && 'off', can && 'can', can && choice === p.id && 'sel'].filter(Boolean).join(' ');
    const kick = phase === 'lobby' && you.id === S.host && p.id !== you.id;
    const body = `${house(p.look, { out, night: isNight() })}${v.length ? `<span class="votes" aria-label="${plural(v.length, 'vote')}">${v.length}</span>` : ''}<span class="who">${esc(p.name)}</span><small>${notes.join(', ')}${v.length ? `${notes.length ? '. ' : ''}From ${v.map(esc).join(', ')}` : ''}</small>`;
    return can
      ? `<button type="button" class="${cls}" data-pick="${p.id}" data-k="p${p.id}" aria-pressed="${choice === p.id}">${body}</button>`
      : `<div class="${cls}">${body}${kick ? `<button type="button" class="link kick" data-kick="${p.id}" data-k="k${p.id}" aria-label="Remove ${esc(p.name)}">Remove</button>` : ''}</div>`;
  }).join('');
}

const invite = () => `<div class="invite"><div>Room code<br><b>${S.code}</b></div><button type="button" data-do="share" data-k="share">Invite friends</button></div>`;

function lobby() {
  const s = S.settings, host = S.you.id === S.host;
  const mins = (n) => plural(n / 60, 'minute');
  if (!host) {
    const extras = [s.doctor && 'a doctor', s.detective && 'a detective'].filter(Boolean).join(' and ') || 'no special roles';
    return `<p>This game has ${s.mafia || S.autoMafia} mafia and ${extras}. Each discussion lasts ${mins(s.discuss)}.</p>`;
  }
  const opt = (v, cur, label) => `<option value="${v}"${v === cur ? ' selected' : ''}>${label}</option>`;
  const check = (k, label) => `<div><label for="s-${k}">${label}</label><input type="checkbox" id="s-${k}" data-set="${k}"${s[k] ? ' checked' : ''}></div>`;
  return `<fieldset aria-label="Game settings">
    <div><label for="s-mafia">Mafia</label><select id="s-mafia" data-set="mafia">${opt(0, s.mafia, `Automatic (${S.autoMafia})`)}${[1, 2, 3, 4, 5].map((n) => opt(n, s.mafia, n)).join('')}</select></div>
    <div><label for="s-discuss">Discussion</label><select id="s-discuss" data-set="discuss">${[60, 120, 180, 300].map((n) => opt(n, s.discuss, mins(n))).join('')}</select></div>
    ${check('doctor', 'Doctor')}${check('detective', 'Detective')}${check('reveal', 'Show a player’s role when they are out')}
  </fieldset>`;
}

function action() {
  const { you, phase, progress: [done, of] } = S;
  const btn = (act, label, off, cls = 'primary') => `<button type="button" class="${cls}" data-do="${act}" data-k="${act}"${off ? ' disabled' : ''}>${label}</button>`;
  const wrap = (html, note) => `${note ? `<p>${note}</p>` : ''}<div class="btns">${html}</div>`;
  if (phase === 'lobby') {
    if (you.id !== S.host) return '';
    return wrap(btn('start', 'Start game', S.players.filter((p) => p.online).length < S.minPlayers));
  }
  if (phase === 'over') return you.id === S.host ? wrap(btn('again', 'Back to the lobby')) : '<p>The host can start another round.</p>';
  if (!you.alive) return '';
  if (phase === 'reveal') return wrap(btn('ready', you.ready ? 'Waiting for the others' : 'Got it', you.ready), `${done} of ${of} ready`);
  if (phase === 'day') return wrap(btn('ready', you.ready ? 'Ready to vote' : 'Skip to the vote', you.ready), `${done} of ${of} needed to skip ahead`);
  if (phase !== 'night' && phase !== 'vote') return '';
  const vote = phase === 'vote';
  const note = `${done} of ${of} have chosen`;
  const pending = picked !== null && picked !== you.choice;
  const skip = vote ? btn('skip', 'Vote for nobody', you.choice === 'skip', '') : '';
  if (!pending) {
    if (you.choice === null) return wrap(btn('confirm', 'Tap a house', true) + skip, note);
    const n = you.choice === 'skip' ? 'nobody' : esc(byId(you.choice)?.name ?? '');
    return wrap(btn('confirm', `You chose ${n}`, true) + (you.choice === 'skip' ? '' : skip), `${note}. Tap another house to change.`);
  }
  const verb = vote ? 'Vote for' : hidden ? 'Choose' : { mafia: 'Kill', doctor: 'Protect', detective: 'Check', villager: 'Suspect' }[you.role];
  return wrap(btn('confirm', `${verb} ${esc(byId(picked).name)}`) + skip, note);
}

let lastMsg = 0;
function chat() {
  const ch = S.you.chat, log = $('log');
  const night = S.phase === 'night';
  $('chatTitle').textContent = hidden && ch === 'mafia' ? 'Chat' : { mafia: 'Mafia chat', dead: 'Chat for players who are out' }[ch] || 'Chat';
  $('msg').disabled = $('say').lastElementChild.disabled = !ch;
  $('msg').placeholder = ch ? 'Write a message' : night ? 'The village is asleep' : 'You can’t chat right now';
  const list = S.messages.filter((m) => !(hidden && m.ch === 'mafia'));
  const atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  setHTML(log, list.map((m) => m.sys ? `<li class="sys">${esc(m.text)}</li>`
    : `<li><strong>${esc(m.name)}:</strong>${m.ch === 'town' ? '' : ` <span class="ch">(${m.ch === 'mafia' ? 'mafia only' : 'out'})</span>`} ${esc(m.text)}</li>`).join(''));
  const last = list.at(-1);
  if (last && last.id !== lastMsg && (atEnd || last.from === S.you.id || !lastMsg)) log.scrollTop = log.scrollHeight;
  lastMsg = last?.id ?? 0;
}

function clock() {
  const el = $('clock');
  if (!S || endsAt === null) { el.textContent = ''; return; }
  const s = Math.max(0, Math.ceil((endsAt - Date.now()) / 1000));
  el.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  el.classList.toggle('low', s <= 10);
}
setInterval(clock, 250);

// ---- input ----
async function share() {
  const url = `${location.origin}/?room=${S.code}`;
  if (navigator.share && matchMedia('(pointer: coarse)').matches) {
    try { await navigator.share({ title: 'Mafia', text: `Join my Mafia game. Room code ${S.code}.`, url }); return; }
    catch (e) { if (e.name === 'AbortError') return; }
  }
  try { await navigator.clipboard.writeText(url); toast('Invite link copied.', true); }
  catch { toast(`Send friends this link: ${url}`, true); }
}
$('stage').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b || !S) return;
  if (b.dataset.pick) { picked = Number(b.dataset.pick); return render(); }
  if (b.dataset.kick) return send({ t: 'kick', id: Number(b.dataset.kick) });
  switch (b.dataset.do) {
    case 'peek': hidden = !hidden; return render();
    case 'share': return share();
    case 'skip': picked = null; return send({ t: 'vote', target: 'skip' });
    case 'confirm': return picked !== null && send({ t: S.phase === 'vote' ? 'vote' : 'act', target: picked });
    case 'start': case 'again': case 'ready': return send({ t: b.dataset.do });
  }
});
$('stage').addEventListener('change', (e) => {
  const k = e.target.dataset.set;
  if (k) send({ t: 'settings', settings: { [k]: e.target.type === 'checkbox' ? e.target.checked : Number(e.target.value) } });
});
$('say').addEventListener('submit', (e) => {
  e.preventDefault();
  const text = $('msg').value.trim();
  if (text && ws?.readyState === 1) { send({ t: 'chat', text }); $('msg').value = ''; }
});
function enter(t) {
  const name = $('name').value.trim(), code = $('code').value.trim().toUpperCase();
  if (!name) { $('name').focus(); return toast('Enter a name first.'); }
  if (t === 'join' && code.length !== 4) { $('code').focus(); return toast('Enter the 4-letter room code.'); }
  store.set(disk, 'name', name);
  send({ t, name, code });
}
$('create').onclick = () => enter('create');
$('enter').addEventListener('submit', (e) => { e.preventDefault(); enter('join'); });
$('rejoinBtn').onclick = () => { seat = store.get(disk, 'seat'); if (ws?.readyState === 1) send({ t: 'resume', ...seat }); else if (stopped) { stopped = false; connect(); } };
$('leave').onclick = () => { $('confirmLeave').returnValue = ''; $('confirmLeave').showModal(); };
$('confirmLeave').onclose = () => { if ($('confirmLeave').returnValue === 'yes') send({ t: 'leave' }); };
document.querySelectorAll('[data-open]').forEach((b) => { b.onclick = () => $(b.dataset.open).showModal(); });

// ---- start ----
$('skyline').innerHTML = [0, 1, 6, 3, 4].map((l) => house(l, { night: true })).join('');
$('name').value = store.get(disk, 'name') || '';
const invited = new URLSearchParams(location.search).get('room');
if (invited) {
  $('code').value = invited.slice(0, 4).toUpperCase();
  $('join').className = 'primary'; $('create').className = '';
}
if (!seat) render();
else setTimeout(() => { if (!S) render(); }, 1500);
connect();
