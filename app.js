'use strict';
/* House Viewing: standalone app. Data lives in a Google Sheet; edits wait in an outbox on the phone until they sync. */
const LS = 'hv-pages-v1';
const SCOPES = 'https://www.googleapis.com/auth/spreadsheets https://www.googleapis.com/auth/drive.file openid email profile';
const ZONES = [['NW','N','NE'],['W','C','E'],['SW','S','SE']], DIRS = ['N','NE','E','SE','S','SW','W','NW'];
const ZNAME = {N:'North',NE:'Northeast',E:'East',SE:'Southeast',S:'South',SW:'Southwest',W:'West',NW:'Northwest',C:'Centre',PLAN:'Floor plan',PLANROT:'Plan rotation'};
const ROOMS = ['Main door','Kitchen','Living','Master bedroom','Bedroom','Study','Shrine','Toilet / bath','Stairs','Boiler','Storage','Garage','Open / garden'];
const FLOORS = ['Ground','Upper','Basement'];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

/* ---------- local state ---------- */
let S = {};
try { S = JSON.parse(localStorage.getItem(LS)) || {}; } catch (e) { S = {}; }
S.cache = S.cache || {houses:{}, rooms:[], log:[], at:0};
S.outbox = S.outbox || []; S.cfg = S.cfg || {}; S.planQueue = S.planQueue || [];
if (!S.devId) S.devId = Math.random().toString(36).slice(2, 10);
if (!S.device) S.device = 'Phone ' + S.devId.slice(0, 4).toUpperCase();
let storageOk = true;
function save() { try { localStorage.setItem(LS, JSON.stringify(S)); } catch (e) { storageOk = false; } }
save();
try { navigator.storage && navigator.storage.persist && navigator.storage.persist(); } catch (e) {}

const V = {screen:'houses', house:null, tab:'overview', cat:'Vastu', floor:'Ground', zone:null, sheet:null, picked:null, sugg:null, todo:false, info:new Set(), note:new Set()};
let syncing = false, status = {k:'wait', t:'Starting…'}, heading = null, tok = null, tokExp = 0, tokenClient = null;

/* ---------- plan photos kept on the phone (IndexedDB) ---------- */
const idb = (() => {
  let p;
  const open = () => p || (p = new Promise((res, rej) => { const r = indexedDB.open('hv', 1); r.onupgradeneeded = () => r.result.createObjectStore('plans'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }));
  const op = async (mode, fn) => { const db = await open(); return new Promise((res, rej) => { const tx = db.transaction('plans', mode); const rq = fn(tx.objectStore('plans')); tx.oncomplete = () => res(rq && rq.result); tx.onerror = () => rej(tx.error); }); };
  return {get: k => op('readonly', s => s.get(k)), set: (k, v) => op('readwrite', s => s.put(v, k)), del: k => op('readwrite', s => s.delete(k))};
})();
const planURL = {};

/* ---------- values ---------- */
const nv = v => v == null ? '' : v;
function same(a, b) { a = nv(a); b = nv(b); if (a !== '' && b !== '' && !isNaN(+a) && !isNaN(+b)) return Math.abs(+a - +b) < 1e-9; return String(a).trim() === String(b).trim(); }
function cellOut(v) { if (v === '' || v == null) return ''; if (typeof v === 'number') return v; const s = String(v); return /^[=+\-@']/.test(s) ? "'" + s : s; }
function stamp(t) { const d = new Date(t), p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth()+1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`; }
function when(t) {
  if (!t) return ''; let d = typeof t === 'number' ? new Date(t) : null;
  if (!d) { const m = String(t).match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})[ T](\d{1,2}):(\d{2})/) || null;
    d = m ? new Date(+m[3], +m[2]-1, +m[1], +m[4], +m[5]) : new Date(String(t).replace(' ', 'T')); }
  if (isNaN(d)) return String(t).slice(0, 16);
  const today = new Date().toDateString() === d.toDateString();
  return (today ? '' : d.toLocaleDateString(undefined, {day:'numeric', month:'short'}) + ' ') + d.toLocaleTimeString(undefined, {hour:'2-digit', minute:'2-digit'});
}
const whoText = w => !w ? 'Unknown' : typeof w === 'object' ? (w.name || 'Someone') + (w.email ? ` <${w.email}>` : '') : String(w);
function whoName(w) {
  if (!w) return 'Someone';
  if (typeof w === 'object') return S.me && w.email === S.me.email ? 'You' : (w.name || 'Someone');
  const s = String(w); if (S.me && S.me.email && s.includes(S.me.email)) return 'You';
  return s.replace(/\s*<[^>]*>\s*$/, '') || 'Someone';
}

/* ---------- parse a house tab (raw values + formatted values) ---------- */
function parseHouse(name, rows, frows, people = []) {
  const h = {name, meta:{}, must:[], crit:[]}; let mode = null;
  const F = (r, c) => String(((frows[r] || [])[c]) ?? '');
  for (const r of Object.keys(rows).map(Number).sort((a, b) => a - b)) {
    const row = rows[r] || [], a = String(nv(row[0])).trim(), e = String(nv(row[4])).trim();
    if (a === 'Address') h.meta.address = {row:r, v:nv(row[2])};
    if (a === 'Asking price (€)') h.meta.price = {row:r, v:nv(row[2]), shown:F(r, 2)};
    if (a.startsWith('Score %')) h.meta.raw = F(r, 2);
    if (a === 'Verdict') h.meta.verdict = F(r, 2);
    if (e === 'Monthly payment (20 yr)') h.meta.monthly = F(r, 5);
    if (e === 'One-third of net income') h.meta.third = F(r, 5);
    if (e === 'Payment fits?') h.meta.fits = F(r, 5);
    if (e === 'All-in cost (€)') h.meta.allin = F(r, 5);
    if (a === 'Must-have') { mode = 'm'; continue; }
    if (a === 'Criterion') { mode = 'c'; continue; }
    if (mode === 'm') { if (String(nv(row[1])).startsWith('Must')) h.must.push({row:r, name:a, how:nv(row[3]), cat:nv(row[4]), val:nv(row[2]), notes:nv(row[5])}); else mode = null; }
    else if (mode === 'c') { const w = nv(row[1]); if (a && w !== '' && !isNaN(+w)) { const ps = {}; people.forEach(p => ps[p.col] = nv(row[p.col.charCodeAt(0) - 65])); h.crit.push({row:r, name:a, w:+w, how:nv(row[3]), cat:nv(row[4]), val:nv(row[2]), notes:nv(row[5]), ps}); } else mode = null; }
  }
  return h;
}

/* ---------- Google sign-in ---------- */
const haveTok = () => tok && Date.now() < tokExp;
const gsiReady = () => window.google && google.accounts && google.accounts.oauth2;
function initAuth() {
  if (tokenClient || !gsiReady() || !S.cfg.clientId) return;
  tokenClient = google.accounts.oauth2.initTokenClient({
    client_id: S.cfg.clientId, scope: SCOPES,
    callback: async r => {
      if (r.error) { status = {k:'bad', t:'Sign-in failed', err:r.error}; render(); return; }
      tok = r.access_token; tokExp = Date.now() + ((+r.expires_in || 3600) - 60) * 1000;
      try { const me = await api('https://www.googleapis.com/oauth2/v3/userinfo'); S.me = {user:me.sub, name:me.name || me.email, email:me.email}; save(); } catch (e) {}
      sync();
    },
    error_callback: () => { status = {k:'wait', t:'Sign-in closed', auth:true}; render(); }
  });
}
function signIn() {
  initAuth();
  if (!tokenClient) { status = {k:'bad', t:navigator.onLine ? 'Sign-in not ready' : 'Offline', err:navigator.onLine ? 'Google sign-in has not loaded. Check the Client ID in Settings.' : ''}; render(); return; }
  tokenClient.requestAccessToken({prompt: S.me ? '' : 'consent', login_hint: S.me ? S.me.email : undefined});
}

/* ---------- Google Sheets / Drive ---------- */
async function api(url, opt = {}) {
  if (!haveTok()) throw {code:'auth'};
  let r;
  try { r = await fetch(url, {...opt, headers:{Authorization:'Bearer ' + tok, ...(opt.headers || {})}}); }
  catch (e) { throw {code:'offline', message:String(e)}; }
  if (r.status === 401) { tok = null; throw {code:'auth'}; }
  if (!r.ok) throw {code:'http', status:r.status, message:(await r.text()).slice(0, 300)};
  return r.status === 204 ? null : r.json();
}
const SAPI = () => 'https://sheets.googleapis.com/v4/spreadsheets/' + encodeURIComponent(S.cfg.sheetId);
const qn = n => "'" + n.replace(/'/g, "''") + "'";
const JSONH = {'Content-Type':'application/json'};
const writeCells = data => api(SAPI() + '/values:batchUpdate', {method:'POST', headers:JSONH, body:JSON.stringify({valueInputOption:'USER_ENTERED', data})});
const appendRows = (sheet, values) => api(SAPI() + '/values/' + encodeURIComponent(qn(sheet) + '!A1') + ':append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS', {method:'POST', headers:JSONH, body:JSON.stringify({values})});
const readCell = async range => { const r = await api(SAPI() + '/values/' + encodeURIComponent(range)); return String((r.values && r.values[0] && r.values[0][0]) || ''); };

async function ensureTabs(names) {
  const add = [], head = [];
  if (!names.includes('Sync log')) { add.push({addSheet:{properties:{title:'Sync log', gridProperties:{frozenRowCount:1}}}}); head.push({range:qn('Sync log') + '!A1:I1', values:[['When','Who','House','Item','Field','Before','After','Status','Device']]}); }
  if (!names.includes('App rooms')) { add.push({addSheet:{properties:{title:'App rooms', gridProperties:{frozenRowCount:1}}}}); head.push({range:qn('App rooms') + '!A1:F1', values:[['House','Floor','Zone','Rooms','Updated','Who']]}); }
  if (!add.length) return;
  await api(SAPI() + ':batchUpdate', {method:'POST', headers:JSONH, body:JSON.stringify({requests:add})});
  await writeCells(head);
}
async function fetchAll() {
  const meta = await api(SAPI() + '?fields=properties.title,sheets.properties.title');
  let names = meta.sheets.map(s => s.properties.title);
  await ensureTabs(names);
  const hn = names.filter(n => /^House \d+/.test(n));
  const ranges = [...hn.map(n => qn(n) + '!A1:I120'), qn('Sync log') + '!A1:I3000', qn('App rooms') + '!A1:F2000', qn('Weights') + '!A1:C120'];
  const qs = ranges.map(r => 'ranges=' + encodeURIComponent(r)).join('&');
  const [raw, fmt] = await Promise.all([
    api(SAPI() + '/values:batchGet?' + qs + '&valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=FORMATTED_STRING'),
    api(SAPI() + '/values:batchGet?' + qs + '&valueRenderOption=FORMATTED_VALUE')]);
  const rowsOf = vr => { const o = {}; (vr.values || []).forEach((row, i) => o[i + 1] = row); return o; };
  const wr = rowsOf(raw.valueRanges[hn.length + 2]), people = [];
  let inP = false;
  for (const r of Object.keys(wr).map(Number).sort((a, b) => a - b)) { const v = wr[r] || [];
    if (String(v[0]) === 'Name' && String(v[1] || '').startsWith('Google email')) { inP = true; continue; }
    if (inP) { if (!v[0]) break; const col = String(v[2] || '').trim().toUpperCase(); if (/^[D-Z]$/.test(col)) people.push({row:r, name:String(v[0]), email:String(v[1] || '').trim(), col}); } }
  const houses = {};
  hn.forEach((n, i) => houses[n] = parseHouse(n, rowsOf(raw.valueRanges[i]), rowsOf(fmt.valueRanges[i]), people));
  const lg = rowsOf(fmt.valueRanges[hn.length]), rm = rowsOf(raw.valueRanges[hn.length + 1]);
  const log = Object.entries(lg).filter(([r]) => +r > 1).map(([r, v]) => ({row:+r, at:v[0], who:v[1], house:v[2] || '', item:v[3] || '', field:v[4] || '', before:v[5] ?? '', after:v[6] ?? '', st:v[7] || '', dev:v[8] || ''})).filter(x => x.house);
  const rooms = Object.entries(rm).filter(([r]) => +r > 1).map(([r, v]) => ({row:+r, house:nv(v[0]), floor:nv(v[1]), zone:nv(v[2]), rooms:nv(v[3]), at:v[4], who:v[5]})).filter(x => x.house);
  return {title:meta.properties.title, houses, log, rooms, people};
}
function adopt(f) { S.cache = {title:f.title, houses:f.houses, rooms:f.rooms, people:f.people || [], log:f.log.slice(-500), at:Date.now()}; save(); }
const people = () => S.cache.people || [];
const meP = (ps = people()) => S.me && S.me.email ? ps.find(p => p.email && p.email.toLowerCase() === S.me.email.toLowerCase()) : null;
const myCol = () => { const p = meP(); return p ? p.col : null; };
const myScore = (h, n) => { const c = myCol(); return c ? value(h, n, 'pscore', {col:c}) : ''; };
function scoresOf(h, c) { return people().map(p => ({p, v:value(h, c.name, 'pscore', {col:p.col})})); }
function avgOf(h, c) { if (!people().length) { const v = value(h, c.name, 'val'); return v === '' ? null : +v; }
  const xs = scoresOf(h, c).map(x => x.v).filter(v => v !== '' && !isNaN(+v)).map(Number); return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null; }
function gapOf(h, c) { const xs = scoresOf(h, c).map(x => x.v).filter(v => v !== '' && !isNaN(+v)).map(Number); return xs.length > 1 ? Math.max(...xs) - Math.min(...xs) : null; }

/* lock so two phones never write at the same moment */
const LOCK = () => qn('Sync log') + '!K1';
async function lock() {
  const cur = await readCell(LOCK()), [dev, ts] = cur.split('|');
  if (dev && dev !== S.devId && Date.now() - (+ts) < 30000) return false;
  const mine = S.devId + '|' + Date.now();
  await writeCells([{range:LOCK(), values:[["'" + mine]]}]);
  await new Promise(r => setTimeout(r, 500));
  return (await readCell(LOCK())) === mine;
}
const unlock = () => writeCells([{range:LOCK(), values:[['']]}]);

/* ---------- outbox ---------- */
function cacheVal(o, c = S.cache) {
  if (o.field === 'rooms') { const r = c.rooms.find(x => x.house === o.house && x.floor === o.floor && x.zone === o.zone); return {ok:true, v:r ? r.rooms : '', row:r ? r.row : null}; }
  const h = c.houses[o.house]; if (!h) return {ok:false};
  if (o.field === 'address' || o.field === 'price') { const m = h.meta[o.field]; return m ? {ok:true, v:m.v, row:m.row} : {ok:false}; }
  const it = [...h.must, ...h.crit].find(x => x.name === o.item); if (!it) return {ok:false};
  if (o.field === 'pscore') return it.ps && o.col in it.ps ? {ok:true, v:it.ps[o.col], row:it.row} : {ok:false};
  return {ok:true, v:o.field === 'notes' ? it.notes : it.val, row:it.row};
}
const pendingFor = (house, item, field, x = {}) => S.outbox.find(o => o.house === house && o.item === item && o.field === field && (field !== 'rooms' || (o.floor === x.floor && o.zone === x.zone)) && (field !== 'pscore' || o.col === x.col));
function value(house, item, field, x) { const p = pendingFor(house, item, field, x); if (p) return p.after; return cacheVal({house, item, field, ...x}).v ?? ''; }
function edit(house, item, field, after, fname, x = {}) {
  let o = pendingFor(house, item, field, x);
  if (o) { o.after = after; o.at = Date.now(); o.who = S.me || o.who; if (o.status === 'pending' && !o.force && same(o.before, after)) S.outbox = S.outbox.filter(y => y !== o); }
  else { const b = cacheVal({house, item, field, ...x}).v ?? ''; if (same(b, after)) return;
    S.outbox.push({id:Date.now() + Math.random(), house, item, field, fname, ...x, before:b, after, at:Date.now(), who:S.me || null, device:S.device, status:'pending'}); }
  save(); render(); soon();
}
const itemLabel = o => o.field === 'rooms' ? `${o.floor} floor · ${ZNAME[o.zone] || o.zone}` : (o.item || o.fname);
function lastBy(o, log) {
  const item = itemLabel(o);
  for (let i = log.length - 1; i >= 0; i--) { const l = log[i]; if (l.house === o.house && l.item === item && l.field === o.fname && /Written|kept mine/.test(l.st)) return l; }
  return null;
}
const logRow = (o, st) => [stamp(Date.now()), whoText(o.who), o.house, itemLabel(o), o.fname, cellOut(o.before), cellOut(o.after), st, o.device];

/* ---------- plan photos to Drive ---------- */
async function uploadPlans() {
  for (const key of [...S.planQueue]) {
    const p = await idb.get(key); if (!p || p.fileId) { S.planQueue = S.planQueue.filter(k => k !== key); continue; }
    const i = key.lastIndexOf('|'), house = key.slice(0, i), floor = key.slice(i + 1);
    const metaPart = JSON.stringify({name:`${house} ${floor} floor plan.${(p.blob.type.split('/')[1] || 'jpg')}`, mimeType:p.blob.type || 'image/jpeg'});
    const body = new FormData(); body.append('metadata', new Blob([metaPart], {type:'application/json'})); body.append('file', p.blob);
    const f = await api('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id', {method:'POST', body});
    await api(`https://www.googleapis.com/drive/v3/files/${f.id}/permissions`, {method:'POST', headers:JSONH, body:JSON.stringify({role:'reader', type:'anyone'})});
    await idb.set(key, {blob:p.blob, fileId:f.id});
    S.planQueue = S.planQueue.filter(k => k !== key); save();
    edit(house, '', 'rooms', f.id, 'Plan', {floor, zone:'PLAN'});
  }
}

/* ---------- sync ---------- */
let timer = null;
const soon = () => { clearTimeout(timer); timer = setTimeout(sync, 1500); };
function setStatus() {
  const c = S.outbox.filter(o => o.status === 'conflict').length, p = S.outbox.length - c;
  status = c ? {k:'bad', t:c + ' conflict' + (c > 1 ? 's' : '')} : p ? {k:'wait', t:p + ' waiting'} : {k:'ok', t:'Synced ' + when(Date.now())};
}
async function sync() {
  if (syncing) return;
  const n = S.outbox.length;
  if (!S.cfg.sheetId || !S.cfg.clientId) { status = {k:'bad', t:'Set up needed'}; render(); return; }
  if (navigator.onLine === false) { status = {k:n ? 'wait' : 'ok', t:n ? n + ' waiting · offline' : 'Offline'}; render(); return; }
  if (!haveTok()) { status = {k:'wait', t:n ? n + ' waiting · sign in' : 'Sign in to sync', auth:true}; render(); return; }
  syncing = true; status = {k:'wait', t:'Syncing…'}; paintBar();
  let locked = false;
  try {
    if (S.planQueue.length) await uploadPlans();
    if (S.outbox.some(o => o.status === 'pending')) {
      locked = await lock();
      if (!locked) { status = {k:'wait', t:'Other phone syncing…'}; setTimeout(sync, 6000); return; }
    }
    let f = await fetchAll(); adopt(f);
    if (S.me && S.me.email && !meP(f.people)) {
      const free = f.people.filter(p => !p.email), pick = free.length === 1 ? free[0] : free.find(p => p.name === S.claim);
      if (pick) { await writeCells([{range:qn('Weights') + '!B' + pick.row, values:[[S.me.email]]}]); S.claim = null; f = await fetchAll(); adopt(f); }
    }
    const pend = S.outbox.filter(o => o.status === 'pending');
    const cells = [], roomsNew = [], logs = [], done = [];
    for (const o of pend) {
      const cur = cacheVal(o, f);
      if (!cur.ok) { o.status = 'conflict'; o.missing = true; o.sheetV = ''; continue; }
      if (o.keepSheet) { logs.push(logRow({...o, before:o.after, after:cur.v}, 'Conflict: kept Sheet')); done.push(o); continue; }
      if (same(cur.v, o.after)) { done.push(o); continue; }
      if (o.force ? same(cur.v, o.sheetV) : same(cur.v, o.before)) {
        if (o.field === 'rooms') {
          if (cur.row) cells.push({range:qn('App rooms') + `!D${cur.row}:F${cur.row}`, values:[[cellOut(o.after), stamp(o.at), whoText(o.who)]]});
          else roomsNew.push([o.house, o.floor, o.zone, cellOut(o.after), stamp(o.at), whoText(o.who)]);
        } else {
          const col = o.field === 'notes' ? 'F' : o.field === 'pscore' ? o.col : 'C';
          cells.push({range:qn(o.house) + '!' + col + cur.row, values:[[cellOut(o.after)]]});
        }
        logs.push(logRow({...o, before:cur.v}, o.force ? 'Conflict: kept mine' : 'Written')); done.push(o); continue;
      }
      let by = lastBy(o, f.log); if (by && !same(by.after, cur.v)) by = null;
      o.status = 'conflict'; o.force = false; o.sheetV = cur.v; o.sheetWho = by ? by.who : null; o.sheetAt = by ? by.at : null;
    }
    if (cells.length) await writeCells(cells);
    if (roomsNew.length) await appendRows('App rooms', roomsNew);
    if (logs.length) await appendRows('Sync log', logs);
    S.outbox = S.outbox.filter(o => !done.includes(o)); save();
    if (cells.length || roomsNew.length) adopt(await fetchAll());
    setStatus();
  } catch (e) {
    const n2 = S.outbox.length;
    if (e && e.code === 'auth') status = {k:'wait', t:n2 ? n2 + ' waiting · sign in' : 'Sign in to sync', auth:true};
    else if (e && e.code === 'offline') status = {k:n2 ? 'wait' : 'ok', t:n2 ? n2 + ' waiting · offline' : 'Offline'};
    else status = {k:'bad', t:n2 ? n2 + ' waiting · error' : 'Sync error', err:(e && (e.message || e.code)) ? String(e.message || e.code).slice(0, 200) : String(e)};
  } finally {
    if (locked) { try { await unlock(); } catch (e) {} }
    syncing = false; render();
  }
}
window.addEventListener('online', () => sync());
window.addEventListener('offline', () => { setStatus(); if (S.outbox.length) status.t += ' · offline'; else status = {k:'ok', t:'Offline'}; render(); });
setInterval(() => { if (!syncing && haveTok() && (S.outbox.some(o => o.status === 'pending') || Date.now() - S.cache.at > 120000)) sync(); }, 45000);

/* ---------- scoring like the Sheet ---------- */
function calc(h) {
  let sw = 0, s5 = 0; const cats = {};
  for (const c of h.crit) { const v = avgOf(h.name, c); const k = cats[c.cat] || (cats[c.cat] = {g:0, m:0});
    if (v != null) { sw += c.w * v; s5 += c.w * 5; k.g += c.w * v; k.m += c.w * 5; } }
  const ans = h.must.map(m => value(h.name, m.name, 'val'));
  const no = ans.filter(a => a === 'No').length, may = ans.filter(a => a === 'Maybe').length, filled = ans.filter(a => a !== '').length;
  const raw = s5 ? sw / s5 : null, adj = raw == null ? null : Math.max(0, raw - .15 * no - .075 * may);
  let verdict = raw == null ? 'Not scored' : no ? 'Reject: fails a must-have' : filled < h.must.length ? 'Check must-haves' : adj >= .8 ? 'Strong candidate' : adj >= .65 ? 'Consider' : 'Weak';
  if (!no && raw != null && filled === h.must.length && may) verdict += ' (with compromise)';
  return {raw, adj, verdict, yes:ans.filter(a => a === 'Yes').length, cats, scored:h.crit.filter(c => avgOf(h.name, c) != null).length, gaps:h.crit.filter(c => (gapOf(h.name, c) || 0) >= 2)};
}
const vcls = v => /^Reject/.test(v) ? 't-no' : /^Strong/.test(v) ? 't-yes' : /^Consider|^Weak/.test(v) ? 't-may' : 't-none';
const vcol = v => /^Reject/.test(v) ? '#B3261E' : /^Strong/.test(v) ? '#2E7D4F' : /^Consider|^Weak/.test(v) ? '#E0A030' : '#8A9794';
const pct = x => x == null ? '–' : Math.round(x * 100) + '%';
const pendCount = h => S.outbox.filter(o => o.house === h).length;
function whoLine(house, item, field, x = {}) {
  const p = pendingFor(house, item, field, x);
  if (p) return `<div class="who"><span class="pend">● ${p.status === 'conflict' ? 'Conflict, needs you' : 'Not synced yet'}</span><span>${esc(whoName(p.who))} · ${esc(when(p.at))}</span></div>`;
  const l = lastBy({house, item, field, ...x}, S.cache.log);
  return l ? `<div class="who">Last set by ${esc(whoName(l.who))} · ${esc(when(l.at))}</div>` : '';
}

/* ---------- screens ---------- */
function bar(title, back) {
  const c = S.outbox.filter(o => o.status === 'conflict').length;
  const cls = status.k === 'bad' || c ? 'st-bad' : status.k === 'wait' ? 'st-wait' : 'st-ok';
  return `<div class="bar">${back ? '<button class="back" data-a="home" aria-label="Back to houses">‹</button>' : ''}<h1>${esc(title)}</h1><button class="chip ${cls}" data-a="syncsheet" id="stchip"><span class="dot"></span><span>${esc(c ? c + ' conflict' + (c > 1 ? 's' : '') : status.t)}</span></button></div>
  ${c ? `<div class="banner"><span>${c} edit${c > 1 ? 's' : ''} clash with the Sheet</span><button class="btn" data-a="conflicts">Resolve</button></div>` : ''}
  ${status.auth && navigator.onLine !== false ? `<div class="banner info"><span>${S.outbox.length ? 'Sign in to send your edits to the Sheet' : 'Sign in to load the latest from the Sheet'}</span><button class="btn pri" data-a="signin">Sign in</button></div>` : ''}
  ${!storageOk ? '<div class="banner">This phone refused to save offline. Stay online until edits sync.</div>' : ''}`;
}
function setup() {
  const here = location.origin + location.pathname.replace(/index\.html$/, '');
  return bar('Set up House Viewing') + `<main><div class="card"><b>Connect your Google Sheet</b>
  <ol class="steps"><li>In Google Cloud, create an OAuth Client ID of type <b>Web application</b>, with this address as an authorised JavaScript origin: <code>${esc(location.origin)}</code></li>
  <li>Paste the Client ID below.</li><li>Paste the link of your House Viewing Google Sheet.</li></ol>
  <label class="sm" for="cid"><b>OAuth Client ID</b></label><input id="cid" type="text" data-f="cfg-client" value="${esc(S.cfg.clientId || '')}" placeholder="1234…apps.googleusercontent.com" autocomplete="off">
  <label class="sm" for="sid"><b>Google Sheet link</b></label><input id="sid" type="url" data-f="cfg-sheet" value="${esc(S.cfg.sheetId ? 'https://docs.google.com/spreadsheets/d/' + S.cfg.sheetId : '')}" placeholder="https://docs.google.com/spreadsheets/d/…">
  <label class="sm" for="dev0"><b>Name for this phone</b></label><input id="dev0" type="text" data-f="device" value="${esc(S.device)}">
  <button class="btn pri" data-a="savecfg">Save and sign in</button><span class="sm mut">App address: ${esc(here)}</span></div></main>`;
}
function houses() {
  const hs = Object.values(S.cache.houses);
  const cards = hs.map(h => { const k = calc(h), addr = value(h.name, '', 'address') || '', price = h.meta.price && h.meta.price.shown || '', p = pendCount(h.name);
    return `<button class="card house" data-a="open" data-h="${esc(h.name)}"><div class="row"><div class="ring" style="--p:${k.adj == null ? 0 : Math.round(k.adj * 100)};--c:${vcol(k.verdict)}"><span>${pct(k.adj)}</span></div>
    <div style="flex:1;display:flex;flex-direction:column;gap:3px"><b>${esc(addr || h.name)}</b><span class="sm mut">${esc(addr ? h.name + (price ? ' · ' + price : '') : 'No address yet · tap to start')}</span>
    <span class="row" style="justify-content:flex-start;flex-wrap:wrap"><span class="tag ${vcls(k.verdict)}">${esc(k.verdict.replace(': fails a must-have', ''))}</span><span class="sm mut">${k.yes} of ${h.must.length} must-haves</span>${p ? `<span class="sm pend">● ${p} unsynced</span>` : ''}</span></div></div></button>`; }).join('');
  return bar('House Viewing') + `<main>${cards || '<div class="card mut">No houses loaded yet. Sign in while online to load your Sheet.</div>'}
  <div class="sm mut" style="padding:4px 2px">A new house needs a tab in the Sheet first: duplicate the Template tab and name it “House 4”, “House 5”… It appears here after the next sync.</div></main>`;
}
function house() {
  const h = S.cache.houses[V.house]; if (!h) { V.screen = 'houses'; return houses(); }
  const k = calc(h), addr = value(h.name, '', 'address');
  const tabs = ['overview','must','crit','rooms'].map((t, i) => `<button role="tab" aria-selected="${V.tab === t}" data-a="tab" data-t="${t}">${['Overview','Must-haves','Criteria','Viewing'][i]}</button>`).join('');
  return bar(addr || h.name, true) + `<div class="tabs" role="tablist">${tabs}</div><main>${({overview, must, crit, rooms})[V.tab](h, k)}</main>`;
}
function overview(h, k) {
  const pend = pendCount(h.name), pricePend = pendingFor(h.name, '', 'price');
  const cats = Object.entries(k.cats).filter(([, v]) => v.m).map(([c, v]) => `<div class="r"><span>${esc(c)}</span><div class="t"><div class="f" style="width:${Math.round(v.g / v.m * 100)}%"></div></div><span style="text-align:right">${Math.round(v.g / v.m * 100)}%</span></div>`).join('');
  return `<div class="card"><div class="row"><div class="ring" style="--p:${k.adj == null ? 0 : Math.round(k.adj * 100)};--c:${vcol(k.verdict)}"><span>${pct(k.adj)}</span></div>
   <div style="flex:1;display:flex;flex-direction:column;gap:4px"><span class="tag ${vcls(k.verdict)}" style="align-self:flex-start">${esc(k.verdict)}</span><span class="sm mut">Raw ${pct(k.raw)} · ${k.scored} of ${h.crit.length} criteria scored${pend ? ' · includes unsynced edits' : ''}</span></div></div></div>
  <div class="card"><label class="sm" for="f-addr"><b>Address</b></label><input id="f-addr" type="text" data-f="address" value="${esc(value(h.name, '', 'address'))}" placeholder="Street, number, postcode, town">${whoLine(h.name, '', 'address', {fname:'Address'})}
   <label class="sm" for="f-price"><b>Asking price (€)</b></label><input id="f-price" type="number" inputmode="numeric" data-f="price" value="${esc(value(h.name, '', 'price'))}">${whoLine(h.name, '', 'price', {fname:'Price'})}</div>
  <div class="card"><b class="sm mut">MONEY ${pricePend ? '· recalculates after sync' : ''}</b><div class="money">
   <div><span class="sm mut">All-in cost</span><b>${esc(h.meta.allin || '–')}</b></div><div><span class="sm mut">Monthly (20 yr)</span><b>${esc(h.meta.monthly || '–')}</b></div>
   <div><span class="sm mut">⅓ of income</span><b>${esc(h.meta.third || '–')}</b></div><div><span class="sm mut">Payment fits?</span><b>${esc(h.meta.fits || '–')}</b></div></div></div>
  ${k.gaps.length ? `<div class="card gapcard"><b class="sm">WHERE YOU DIFFER (2+ POINTS)</b>${k.gaps.map(c => `<div class="row sm"><span>${esc(c.name)}</span><span class="nowrap">${scoresOf(h.name, c).map(x => esc(x.p.name) + ' ' + esc(x.v === '' ? '–' : x.v)).join(' · ')}</span></div>`).join('')}</div>` : ''}
  ${cats ? `<div class="card bars"><b class="sm mut">SCORE BY CATEGORY</b>${cats}</div>` : ''}`;
}
function must(h) {
  return h.must.map(m => { const v = value(h.name, m.name, 'val'), n = value(h.name, m.name, 'notes');
    const b = (x, c) => `<button class="${c}" aria-pressed="${v === x}" data-a="set" data-i="${esc(m.name)}" data-v="${x}" data-fn="Answer">${x}</button>`;
    return `<div class="card"><b>${esc(m.name)}</b><span class="sm mut">${esc(m.how)}</span><div class="yn">${b('Yes', '')}${b('Maybe', 'may')}${b('No', 'no')}</div>
    ${whoLine(h.name, m.name, 'val', {fname:'Answer'})}<textarea data-n="${esc(m.name)}" aria-label="Notes for ${esc(m.name)}" placeholder="Notes">${esc(n)}</textarea>${whoLine(h.name, m.name, 'notes', {fname:'Notes'})}</div>`; }).join('');
}
const VGROUPS = [
  {key:'out', title:'Outside, before going in', hint:'Score these standing at the street.', pre:['Regular plot','Plot higher','No T-junction','Street aligned','More open space','Rainwater tank']},
  {key:'grid', title:'From the room grid', hint:'Tag rooms in Viewing and these fill themselves in. Just confirm them here.', pre:['Main door in','Kitchen in the southeast','Toilets in','Staircase in','Living room in','Boiler or heat pump','Children','Study or office']},
  {key:'in', title:'Inside, while walking round', hint:'Score these room by room.', pre:null}];
const vgroup = name => (VGROUPS.find(g => g.pre && g.pre.some(p => name.startsWith(p))) || VGROUPS[2]).key;
function critRow(h, c) {
  const col = myCol(), v = col ? myScore(h.name, c.name) : value(h.name, c.name, 'val'), n = value(h.name, c.name, 'notes'), k = h.name + '|' + c.name;
  const fn = col ? 'Score (' + meP().name + ')' : 'Score';
  const pads = [0,1,2,3,4,5].map(x => `<button aria-pressed="${v !== '' && +v === x}" data-a="set" data-i="${esc(c.name)}" data-v="${x}" data-fn="Score" ${people().length && !col ? 'disabled' : ''} aria-label="${esc(c.name)}: ${x}">${x}</button>`).join('');
  const info = V.info.has(k), note = V.note.has(k) || n !== '', gap = gapOf(h.name, c), avg = avgOf(h.name, c);
  const others = people().filter(p => p.col !== col).map(p => { const ov = value(h.name, c.name, 'pscore', {col:p.col}); return `${esc(p.name)} ${ov === '' ? '–' : esc(ov)}`; }).join(' · ');
  return `<div class="crow${v === '' ? '' : ' done'}${gap != null && gap >= 2 ? ' gap' : ''}"><div class="ctop"><span class="cname">${esc(c.name)}</span><span class="cw">×${c.w}</span>
    <button class="ibtn" data-a="info" data-k="${esc(k)}" aria-expanded="${info}" aria-label="How to score ${esc(c.name)}">ⓘ</button>
    ${note ? '' : `<button class="ibtn" data-a="note" data-k="${esc(k)}" aria-label="Add a note to ${esc(c.name)}">＋ note</button>`}</div>
    ${info ? `<div class="sm mut">${esc(c.how)}</div>` : ''}
    <div class="pads">${pads}</div>
    ${people().length ? `<div class="who">${col ? 'You' : 'Not linked'}${others ? ' · ' + others : ''}${avg != null ? ' · average ' + (Math.round(avg * 10) / 10) : ''}${gap != null && gap >= 2 ? ' · <b class="gapt">2+ apart</b>' : ''}</div>` : ''}
    ${v !== '' ? `<button class="clr" data-a="set" data-i="${esc(c.name)}" data-v="" data-fn="Score">Clear my score</button>` : ''}
    ${note ? `<textarea data-n="${esc(c.name)}" aria-label="Notes for ${esc(c.name)}" placeholder="Note (shared)">${esc(n)}</textarea>` : ''}
    ${whoLine(h.name, c.name, col ? 'pscore' : 'val', col ? {col, fname:fn} : {fname:'Score'})}</div>`;
}
function crit(h) {
  const cs = [...new Set(h.crit.map(c => c.cat))]; if (!cs.includes(V.cat)) V.cat = cs[0];
  const done = c => (myCol() ? myScore(h.name, c.name) : value(h.name, c.name, 'val')) !== '';
  const chips = `<div class="cats">${cs.map(c => { const all = h.crit.filter(x => x.cat === c); return `<button aria-pressed="${V.cat === c}" data-a="cat" data-c="${esc(c)}">${esc(c)} ${all.filter(done).length}/${all.length}</button>`; }).join('')}</div>
   <div class="row"><label class="todo"><input type="checkbox" data-f="todo" ${V.todo ? 'checked' : ''}> To do only</label><button class="btn pri" data-a="quick">Quick score</button></div>`;
  const list = h.crit.filter(c => c.cat === V.cat && (!V.todo || !done(c)));
  const warn = people().length && !myCol() ? `<div class="banner">Your Google account (${esc(S.me ? S.me.email : 'not signed in')}) isn't in the People list on the Weights tab, so you can't score. Open Sync to pick who you are.</div>` : '';
  if (!list.length) return warn + chips + `<div class="card mut">${V.todo ? 'All scored here. Untick “To do only” to review them.' : 'Nothing in this category.'}</div>`;
  if (V.cat !== 'Vastu') return warn + chips + `<div class="card clist">${list.map(c => critRow(h, c)).join('')}</div>`;
  return warn + chips + VGROUPS.map(g => { const items = list.filter(c => vgroup(c.name) === g.key); if (!items.length) return '';
    const all = h.crit.filter(c => c.cat === 'Vastu' && vgroup(c.name) === g.key);
    return `<div class="card clist"><div class="row"><b>${esc(g.title)}</b><span class="sm mut">${all.filter(done).length}/${all.length}</span></div><span class="sm mut">${esc(g.hint)}</span>
      ${g.key === 'grid' ? '<button class="btn" data-a="tab" data-t="rooms" style="align-self:flex-start">Open the room grid</button>' : ''}
      ${items.map(c => critRow(h, c)).join('')}</div>`; }).join('');
}

/* ---------- viewing: compass, grid, floor plan ---------- */
const zoneOf = h => DIRS[Math.round(h / 45) % 8];
function roomsOf(house, floor, zone) { const v = value(house, '', 'rooms', {floor, zone}); return v ? String(v).split(',').map(s => s.trim()).filter(Boolean) : []; }
const BADNE = ['Toilet / bath','Kitchen','Stairs','Garage','Storage','Boiler'], BADC = ['Toilet / bath','Stairs','Boiler','Kitchen'];
function zoneState(rs, z) {
  if (!rs.length) return '';
  if (z === 'NE' && rs.some(r => BADNE.includes(r)) || z === 'C' && rs.some(r => BADC.includes(r)) || z === 'SW' && rs.some(r => ['Kitchen','Main door','Toilet / bath'].includes(r)) || ['S','SW'].includes(z) && rs.includes('Main door')) return 'badz';
  if (z === 'NE' && rs.some(r => ['Main door','Shrine','Open / garden','Study','Living'].includes(r)) || z === 'SW' && rs.includes('Master bedroom') || z === 'SE' && rs.includes('Kitchen') || z === 'NW' && rs.some(r => ['Toilet / bath','Living'].includes(r))) return 'good';
  return 'has';
}
let compassMsg = 'Turn on the compass, or tap the squares.', compassOn = false;
let smooth = null, rafOn = false;
function onOri(e) {
  let h = null;
  if (e.webkitCompassHeading != null) h = e.webkitCompassHeading;
  else if (e.absolute && e.alpha != null) h = (360 - e.alpha + ((screen.orientation && screen.orientation.angle) || 0)) % 360;
  if (h == null) return;
  const first = heading == null; heading = h;
  if (first) { smooth = h; render(); }
  if (!rafOn) { rafOn = true; requestAnimationFrame(tick); }
}
function tick() {
  rafOn = false; if (heading == null) return;
  const d = ((heading - smooth + 540) % 360) - 180;          // shortest way round
  if (Math.abs(d) > 0.3) { smooth = (smooth + d * 0.25 + 360) % 360; rafOn = true; requestAnimationFrame(tick); }
  const nd = document.getElementById('needle'), tx = document.getElementById('hdg');
  if (nd) nd.style.transform = `rotate(${smooth}deg)`;
  if (tx) tx.textContent = `${zoneOf(smooth)} ${Math.round(smooth)}°`;
  const z = zoneOf(smooth);
  if (z !== lastZone && V.tab === 'rooms' && V.screen === 'house' && !V.sheet && !(document.activeElement && document.activeElement.tagName === 'TEXTAREA')) {
    lastZone = z; const y = scrollY; render(); scrollTo(0, y);
  }
}
let lastZone = null;
async function startCompass() {
  if (compassOn) return; compassOn = true; compassMsg = 'Waiting for the compass…'; render();
  try { if (window.DeviceOrientationEvent && typeof DeviceOrientationEvent.requestPermission === 'function') await DeviceOrientationEvent.requestPermission(); } catch (e) {}
  if ('ondeviceorientationabsolute' in window) addEventListener('deviceorientationabsolute', onOri); else addEventListener('deviceorientation', onOri);
  setTimeout(() => { if (heading == null) { compassOn = false; compassMsg = 'No compass reading. Tap the squares, or add a floor plan.'; render(); } }, 3000);
}
async function ensurePlan(key, fileId) {
  if (planURL[key] && planURL[key].id === fileId) return;
  planURL[key] = {id:fileId, url:null};
  try { const p = await idb.get(key); if (p && p.blob && (!fileId || p.fileId === fileId || !p.fileId)) { planURL[key].url = URL.createObjectURL(p.blob); render(); return; } } catch (e) {}
  if (fileId && /^[\w-]+$/.test(fileId)) { planURL[key].url = `https://drive.google.com/thumbnail?id=${fileId}&sz=w1600`; render(); }
}
function rooms(h) {
  const tagged = ZONES.flat().filter(z => roomsOf(h.name, V.floor, z).length).length;
  const hd = smooth != null ? smooth : heading, pz = hd != null ? zoneOf(hd) : null;
  const cells = ZONES.flat().map(z => { const rs = roomsOf(h.name, V.floor, z), st = zoneState(rs, z);
    return `<button class="z ${st} ${pz === z ? 'point' : ''}" data-a="zone" data-z="${z}" aria-label="${ZNAME[z]} zone${rs.length ? ': ' + esc(rs.join(', ')) : ', empty'}"><small>${z === 'C' ? 'CENTRE' : z}${pz === z ? ' · POINTING' : ''}</small><span>${rs.length ? esc(rs.join(', ')) : '+'}</span></button>`; }).join('');
  const key = h.name + '|' + V.floor, fileId = String(value(h.name, '', 'rooms', {floor:V.floor, zone:'PLAN'}) || '');
  const queued = S.planQueue.includes(key);
  if (fileId || queued) ensurePlan(key, fileId); else if (planURL[key]) delete planURL[key];
  const plan = planURL[key] && planURL[key].url;
  const rot = +value(h.name, '', 'rooms', {floor:V.floor, zone:'PLANROT'}) || 0;
  const gridHtml = plan ? `<div class="plan"><img src="${esc(plan)}" alt="${esc(V.floor)} floor plan" style="transform:rotate(${rot}deg)"><div class="grid over">${cells}</div></div>` : `<div class="grid">${cells}</div>`;
  const planCtl = (fileId || queued) ? `<div class="row" style="flex-wrap:wrap;justify-content:flex-start;gap:6px"><span class="sm mut" style="width:100%">Turn the plan until its north arrow points up, then tap the rooms on it.${queued ? ' Uploads at the next sync.' : ''}</span>
    <button class="btn" data-a="rot" data-d="-90" aria-label="Rotate left 90 degrees">⟲ 90°</button><button class="btn" data-a="rot" data-d="-15" aria-label="Rotate left 15 degrees">⟲ 15°</button><button class="btn" data-a="rot" data-d="15" aria-label="Rotate right 15 degrees">⟳ 15°</button><button class="btn" data-a="rot" data-d="90" aria-label="Rotate right 90 degrees">⟳ 90°</button><button class="btn" data-a="rmplan">Remove plan</button></div>`
    : `<label class="btn filebtn">Add floor-plan photo<input type="file" accept="image/*" data-f="plan" aria-label="Add a floor-plan photo"></label>`;
  const comp = heading != null ? `<div class="compass"><div class="dial"><em>N</em><i id="needle" style="transform:rotate(${hd}deg)"></i></div><div><div class="sm mut">Phone points</div><div class="num" id="hdg" style="font-size:34px">${pz} ${Math.round(hd)}°</div><button class="btn dark" data-a="zonept">Tag this zone</button></div></div>`
    : `<div class="row"><span class="sm mut">${esc(compassMsg)}</span><button class="btn" data-a="compass">Turn on compass</button></div>`;
  return `<div class="card"><b>Where each room sits</b><span class="sm mut">The ${esc(V.floor.toLowerCase())} floor in 9 zones, each named by its direction from the centre of the house. North is at the top. Stand near the centre and point the phone at a room, or tap its square.</span>
   <div class="cats">${FLOORS.map(f => `<button aria-pressed="${V.floor === f}" data-a="floor" data-f="${f}">${f}</button>`).join('')}</div>${comp}${planCtl}${gridHtml}
   <div class="sm mut">${tagged} of 9 zones tagged · <span style="color:var(--ok)">green</span> fits Vastu · <span style="color:var(--bad)">red</span> breaks a rule</div></div>`;
}
const RULES = {Kitchen:{crit:'Kitchen in the southeast', m:{SE:5,NW:4,S:4,E:4,N:1,W:1,SW:1,NE:0,C:1}, must:['Kitchen not in the northeast', z => ['NE','SW'].includes(z) ? 'No' : 'Yes']},
  'Toilet / bath':{crit:'Toilets in the northwest', m:{NW:5,S:4,W:4,SE:4,N:2,E:1,SW:1,NE:0,C:0}},
  Stairs:{crit:'Staircase in the southwest', m:{SW:5,S:4,W:4,NW:4,SE:4,N:1,E:1,NE:0,C:0}},
  Boiler:{crit:'Boiler or heat pump', m:{SE:5,S:4,E:4,N:1,W:1,NW:1,SW:1,NE:0,C:0}},
  Living:{crit:'Living room in', m:{NW:5,N:4,E:4,W:4,NE:4,SE:4,S:1,SW:1}},
  'Main door':{crit:'Main door in', m:{N:5,NE:5,E:5,W:4,NW:2,S:0,SW:0}, must:['Main door not in', z => ['S','SW'].includes(z) ? 'No' : 'Yes']},
  'Master bedroom':{must:['Master bedroom possible', z => z === 'SW' ? 'Yes' : z === 'W' ? 'Maybe' : 'No']},
  Bedroom:{crit:"Children's rooms", m:{NW:5,W:5,N:5,S:4,E:4,SW:4,NE:1,SE:1}},
  Study:{crit:'Study or office', m:{N:5,NE:5,W:5}}};
function suggest(h, z, rs) {
  const out = [], find = p => [...h.must, ...h.crit].find(x => x.name.startsWith(p));
  const add = (p, v, why) => { const it = find(p); if (!it) return; const cur = h.must.includes(it) ? value(h.name, it.name, 'val') : (myCol() ? myScore(h.name, it.name) : value(h.name, it.name, 'val')); if (cur !== '' && String(cur) === String(v)) return; if (out.some(o => o.item === it.name)) return;
    out.push({item:it.name, v, cur, why, fn:h.must.includes(it) ? 'Answer' : 'Score'}); };
  for (const r of rs) { const R = RULES[r]; if (!R) continue; if (R.crit && R.m[z] != null) add(R.crit, R.m[z], `${r} in ${ZNAME[z]}`); if (R.must) add(R.must[0], R.must[1](z), `${r} in ${ZNAME[z]}`); }
  if (z === 'NE' && rs.some(r => BADNE.includes(r))) add('Shrine possible', 'No', `${rs.filter(r => BADNE.includes(r)).join(', ')} in the Northeast`);
  if (z === 'C' && rs.some(r => BADC.includes(r))) add('Centre of the house clear', 'No', `${rs.filter(r => BADC.includes(r)).join(', ')} in the centre`);
  return out;
}

function setMyScore(h, name, v) {
  const col = myCol();
  if (col) edit(h.name, name, 'pscore', v, 'Score (' + meP().name + ')', {col});
  else if (!people().length) edit(h.name, name, 'val', v, 'Score');
}
/* ---------- quick score: one criterion per screen ---------- */
function quickQueue(h, cat) {
  let list = h.crit.filter(c => c.cat === cat);
  if (cat === 'Vastu') list = VGROUPS.flatMap(g => list.filter(c => vgroup(c.name) === g.key));
  return list.map(c => c.name);
}
function openQuick(h) {
  const q = quickQueue(h, V.cat), todo = q.filter(n => (myCol() ? myScore(h.name, n) : value(h.name, n, 'val')) === '');
  V.quick = {cat:V.cat, q:todo.length ? todo : q, i:0, done:0}; V.sheet = 'quick';
}
function quickSheet() {
  const h = S.cache.houses[V.house], Q = V.quick; if (!h || !Q) { V.sheet = null; return ''; }
  const cats = [...new Set(h.crit.map(c => c.cat))], nextCat = cats[cats.indexOf(Q.cat) + 1];
  if (Q.i >= Q.q.length) {
    const left = quickQueue(h, Q.cat).filter(n => (myCol() ? myScore(h.name, n) : value(h.name, n, 'val')) === '').length;
    return `<h2>${esc(Q.cat)} done</h2><span>${Q.done} scored in this round.${left ? ` ${left} still open (skipped).` : ' Everything here is scored.'}</span>
      <div class="two">${left ? '<button class="btn" data-a="qagain">Go through skipped</button>' : '<button class="btn" data-a="close">Close</button>'}
      ${nextCat ? `<button class="btn pri" data-a="qnext" data-c="${esc(nextCat)}">Next: ${esc(nextCat)}</button>` : '<button class="btn pri" data-a="close">Finish</button>'}</div>`;
  }
  const c = h.crit.find(x => x.name === Q.q[Q.i]); if (!c) { Q.i++; return quickSheet(); }
  const v = myCol() ? myScore(h.name, c.name) : value(h.name, c.name, 'val'), n = value(h.name, c.name, 'notes');
  const others = people().filter(p => p.col !== myCol()).map(p => { const ov = value(h.name, c.name, 'pscore', {col:p.col}); return esc(p.name) + ' ' + (ov === '' ? '–' : esc(ov)); }).join(' · ');
  const grp = Q.cat === 'Vastu' ? VGROUPS.find(g => g.key === vgroup(c.name)) : null;
  const pads = [0,1,2,3,4,5].map(x => `<button aria-pressed="${v !== '' && +v === x}" data-a="qset" data-v="${x}">${x}</button>`).join('');
  return `<div class="row"><span class="sm mut">${esc(Q.cat)}${grp ? ' · ' + esc(grp.title) : ''}</span><span class="sm mut">${Q.i + 1} of ${Q.q.length}</span></div>
    <div class="qbar"><div style="width:${Math.round(Q.i / Q.q.length * 100)}%"></div></div>
    <h2>${esc(c.name)}</h2><div class="row" style="justify-content:flex-start"><span class="tag t-none">weight ×${c.w}</span>${grp && grp.key === 'grid' ? '<span class="sm mut">Tip: tagging rooms fills this in</span>' : ''}</div>
    <div class="qhow">${esc(c.how)}</div>
    <div class="pads qpads">${pads}</div>${others ? `<div class="who">${others}</div>` : ''}
    <textarea data-n="${esc(c.name)}" aria-label="Note for ${esc(c.name)}" placeholder="Note (optional)">${esc(n)}</textarea>
    ${myCol() ? whoLine(h.name, c.name, 'pscore', {col:myCol(), fname:'Score (' + meP().name + ')'}) : whoLine(h.name, c.name, 'val', {fname:'Score'})}
    <div class="qnav"><button class="btn" data-a="qback" ${Q.i ? '' : 'disabled'}>‹ Back</button><button class="btn" data-a="qskip">Skip</button><button class="btn" data-a="close">Stop</button></div>`;
}

/* ---------- dialogs ---------- */
function zoneSheet() {
  const h = S.cache.houses[V.house], z = V.zone; const sel = V.picked || roomsOf(h.name, V.floor, z); V.picked = sel;
  return `<h2>What's in the ${esc(ZNAME[z])} zone?</h2><span class="sm mut">${esc(V.floor)} floor · pick everything here</span>
  <div class="rooms">${ROOMS.map(r => `<button aria-pressed="${sel.includes(r)}" data-a="pick" data-r="${esc(r)}">${esc(r)}</button>`).join('')}</div>
  ${whoLine(h.name, '', 'rooms', {floor:V.floor, zone:z, fname:'Rooms'})}
  <div class="row"><button class="btn" data-a="close">Cancel</button><button class="btn pri" data-a="savezone" style="flex:1">Save zone</button></div>`;
}
function suggSheet() {
  return `<h2>Update the scorecard?</h2><span class="sm mut">From what you tagged. Untick anything that's wrong.</span>
  <div class="sugg">${V.sugg.map((x, i) => `<label><input type="checkbox" checked data-si="${i}"><span><b>${esc(x.item)}</b> → ${esc(x.v)}<br><span class="sm mut">${esc(x.why)}${x.cur !== '' ? ' · now ' + esc(x.cur) : ''}</span></span></label>`).join('')}</div>
  <div class="row"><button class="btn" data-a="close">Skip</button><button class="btn pri" data-a="applysugg" style="flex:1">Apply ticked</button></div>`;
}
function conflictSheet() {
  const cs = S.outbox.filter(o => o.status === 'conflict'); if (!cs.length) { V.sheet = null; return ''; }
  const show = v => v === '' || v == null ? '(empty)' : v;
  return `<h2>Resolve conflicts</h2><span class="sm mut">These changed in the Sheet after you edited them. Nothing is written until you choose.</span>` + cs.map(o => {
    if (o.missing) return `<div class="cf"><b>${esc(o.house)} · ${esc(itemLabel(o))}</b><span class="sm">This item is no longer in the Sheet (renamed or removed). Your value: <b>${esc(show(o.after))}</b></span><button class="btn" data-a="keepsheet" data-id="${o.id}">Discard my edit</button></div>`;
    return `<div class="cf"><b>${esc(o.house)} · ${esc(itemLabel(o))}</b><span class="sm mut">${esc(o.fname)}</span><div class="two">
      <div class="v"><span class="sm mut">Yours · ${esc(whoName(o.who))}, ${esc(when(o.at))}</span><br><b>${esc(show(o.after))}</b></div>
      <div class="v"><span class="sm mut">Sheet · ${esc(o.sheetWho ? whoName(o.sheetWho) : 'edited in the Sheet')}${o.sheetAt ? ', ' + esc(when(o.sheetAt)) : ''}</span><br><b>${esc(show(o.sheetV))}</b></div></div>
      <span class="sm mut">You both started from: ${esc(show(o.before))}</span>
      <div class="two"><button class="btn dark" data-a="keepmine" data-id="${o.id}">Keep mine</button><button class="btn" data-a="keepsheet" data-id="${o.id}">Keep Sheet</button></div></div>`; }).join('') + '<button class="btn" data-a="close">Later</button>';
}
function syncSheet() {
  const ob = S.outbox, log = S.cache.log.slice(-25).reverse();
  return `<h2>Sync</h2><div class="sm">${esc(status.t)}${S.cache.at ? ' · Sheet read ' + esc(when(S.cache.at)) : ''}</div>${status.err ? `<div class="sm" style="color:var(--bad)">${esc(status.err)}</div>` : ''}
  <div class="sm">${S.me ? `Signed in as <b>${esc(S.me.name)}</b> (${esc(S.me.email)}). Every edit is stamped with your name, the time and this phone.` : 'Not signed in yet.'}</div>
  ${S.cache.title ? `<div class="sm mut">Sheet: ${esc(S.cache.title)}</div>` : ''}
  ${people().length ? (meP() ? `<div class="sm">You score in the <b>${esc(meP().name)}</b> column.</div>` : `<div class="cf"><b>Which person are you?</b><span class="sm mut">Your Google email isn't in the People list on the Weights tab yet.</span><div class="two">${people().filter(p => !p.email).map(p => `<button class="btn" data-a="claim" data-n="${esc(p.name)}">I'm ${esc(p.name)}</button>`).join('') || '<span class="sm">No free slot: add your email to the People list in the Sheet.</span>'}</div></div>`) : ''}
  <label class="sm" for="dev"><b>This phone</b></label><input id="dev" type="text" data-f="device" value="${esc(S.device)}">
  <div class="two"><button class="btn pri" data-a="syncnow">Sync now</button><button class="btn" data-a="settings">Settings</button></div>
  <b class="sm mut">WAITING ON THIS PHONE (${ob.length})</b>${ob.length ? `<table class="log">${ob.map(o => `<tr><td>${esc(o.house)}</td><td>${esc(itemLabel(o))}</td><td>${esc(o.after)}</td><td>${o.status === 'conflict' ? 'conflict' : 'pending'}</td></tr>`).join('')}</table>` : '<span class="sm mut">Nothing waiting.</span>'}
  <b class="sm mut">RECENT CHANGES (SYNC LOG)</b><table class="log">${log.map(l => `<tr><td>${esc(when(l.at))}</td><td>${esc(whoName(l.who))}</td><td>${esc(l.house)} · ${esc(l.item)}</td><td>${esc(l.before)} → ${esc(l.after)}</td><td>${esc(l.st)}</td></tr>`).join('')}</table>
  <button class="btn" data-a="close">Close</button>`;
}

/* ---------- render + events ---------- */
const app = document.getElementById('app');
function render() {
  const ae = document.activeElement, keep = ae && ae.dataset && (ae.dataset.n || ae.dataset.f) && {n:ae.dataset.n, f:ae.dataset.f, s:ae.selectionStart};
  let html = (!S.cfg.sheetId || !S.cfg.clientId || V.screen === 'setup') ? setup() : V.screen === 'house' ? house() : houses();
  if (V.sheet) { const inner = ({zone:zoneSheet, sugg:suggSheet, conflicts:conflictSheet, sync:syncSheet, quick:quickSheet})[V.sheet](); if (inner) html += `<div class="sheet" data-a="bg"><div role="dialog" aria-modal="true">${inner}</div></div>`; }
  app.innerHTML = html;
  if (keep) { const el = app.querySelector(keep.n ? `[data-n="${CSS.escape(keep.n)}"]` : `[data-f="${CSS.escape(keep.f)}"]`); if (el) { el.focus(); try { el.setSelectionRange(keep.s, keep.s); } catch (e) {} } }
}
function paintBar() { const c = document.getElementById('stchip'); if (c && c.lastElementChild) c.lastElementChild.textContent = status.t; }

app.addEventListener('click', e => {
  const b = e.target.closest('[data-a]'); if (!b) return;
  const a = b.dataset.a, h = V.house && S.cache.houses[V.house];
  if (a === 'bg' && e.target !== b) return;
  if (a === 'home') V.screen = 'houses';
  else if (a === 'open') { V.screen = 'house'; V.house = b.dataset.h; V.tab = 'overview'; scrollTo(0, 0); }
  else if (a === 'tab') { V.tab = b.dataset.t; if (V.tab === 'rooms') startCompass(); }
  else if (a === 'cat') V.cat = b.dataset.c;
  else if (a === 'info' || a === 'note') { const set = a === 'info' ? V.info : V.note, k = b.dataset.k; set.has(k) ? set.delete(k) : set.add(k);
    if (a === 'note') { render(); const el = app.querySelector(`[data-n="${CSS.escape(k.slice(k.indexOf('|') + 1))}"]`); if (el) el.focus(); return; } }
  else if (a === 'floor') V.floor = b.dataset.f;
  else if (a === 'set') { const v = b.dataset.v, fn = b.dataset.fn;
    if (fn === 'Score') { setMyScore(h, b.dataset.i, v === '' ? '' : +v); return; }
    edit(h.name, b.dataset.i, 'val', value(h.name, b.dataset.i, 'val') === v ? '' : v, fn); return; }
  else if (a === 'zonept') { V.zone = zoneOf(smooth != null ? smooth : heading); V.picked = null; V.sheet = 'zone'; }
  else if (a === 'zone') { V.zone = b.dataset.z; V.picked = null; V.sheet = 'zone'; }
  else if (a === 'pick') { const r = b.dataset.r; V.picked = V.picked.includes(r) ? V.picked.filter(x => x !== r) : [...V.picked, r]; }
  else if (a === 'savezone') { const rs = ROOMS.filter(r => V.picked.includes(r)); edit(h.name, '', 'rooms', rs.join(', '), 'Rooms', {floor:V.floor, zone:V.zone});
    const s = suggest(h, V.zone, rs); V.sugg = s; V.sheet = s.length ? 'sugg' : null; }
  else if (a === 'applysugg') { [...app.querySelectorAll('[data-si]')].forEach(x => { if (x.checked) { const s = V.sugg[+x.dataset.si]; if (s.fn === 'Score') setMyScore(h, s.item, s.v); else edit(h.name, s.item, 'val', s.v, s.fn); } }); V.sheet = null; }
  else if (a === 'rot') { const cur = +value(h.name, '', 'rooms', {floor:V.floor, zone:'PLANROT'}) || 0; edit(h.name, '', 'rooms', String(((cur + +b.dataset.d) % 360 + 360) % 360), 'Plan rotation', {floor:V.floor, zone:'PLANROT'}); return; }
  else if (a === 'rmplan') { const key = h.name + '|' + V.floor; S.planQueue = S.planQueue.filter(k => k !== key); idb.del(key).catch(() => {}); delete planURL[key]; edit(h.name, '', 'rooms', '', 'Plan', {floor:V.floor, zone:'PLAN'}); return; }
  else if (a === 'compass') { compassOn = false; startCompass(); return; }
  else if (a === 'quick') openQuick(h);
  else if (a === 'qset') { const Q = V.quick, name = Q.q[Q.i]; const was = myCol() ? myScore(h.name, name) : value(h.name, name, 'val'); setMyScore(h, name, +b.dataset.v); if (was === '') Q.done++; Q.i++; render(); return; }
  else if (a === 'qskip') V.quick.i++;
  else if (a === 'qback') V.quick.i = Math.max(0, V.quick.i - 1);
  else if (a === 'qagain') { const todo = quickQueue(h, V.quick.cat).filter(n => (myCol() ? myScore(h.name, n) : value(h.name, n, 'val')) === ''); V.quick = {cat:V.quick.cat, q:todo, i:0, done:0}; }
  else if (a === 'qnext') { V.cat = b.dataset.c; openQuick(h); }
  else if (a === 'conflicts') V.sheet = 'conflicts';
  else if (a === 'syncsheet') V.sheet = 'sync';
  else if (a === 'syncnow') { if (!haveTok()) signIn(); else sync(); return; }
  else if (a === 'signin') { signIn(); return; }
  else if (a === 'claim') { S.claim = b.dataset.n; save(); sync(); return; }
  else if (a === 'settings') { V.sheet = null; V.screen = 'setup'; }
  else if (a === 'savecfg') { const cid = (app.querySelector('[data-f="cfg-client"]') || {}).value || '', sl = (app.querySelector('[data-f="cfg-sheet"]') || {}).value || '';
    const m = sl.match(/\/d\/([\w-]{20,})/) || sl.match(/^([\w-]{20,})$/);
    if (!cid.trim() || !m) { status = {k:'bad', t:'Check both fields'}; render(); return; }
    if (S.cfg.clientId !== cid.trim()) tokenClient = null;
    S.cfg = {clientId:cid.trim(), sheetId:m[1]}; save(); V.screen = 'houses'; render(); signIn(); return; }
  else if (a === 'keepmine' || a === 'keepsheet') { const o = S.outbox.find(x => String(x.id) === b.dataset.id); if (o) { o.status = 'pending'; if (a === 'keepmine') { o.force = true; o.who = S.me || o.who; } else o.keepSheet = true; save(); sync(); } }
  else if (a === 'close' || a === 'bg') V.sheet = null;
  render();
});
app.addEventListener('change', async e => {
  const t = e.target, h = V.house && S.cache.houses[V.house];
  if (t.dataset.n !== undefined && h) edit(h.name, t.dataset.n, 'notes', t.value, 'Notes');
  else if (t.dataset.f === 'address' && h) edit(h.name, '', 'address', t.value.trim(), 'Address');
  else if (t.dataset.f === 'price' && h) edit(h.name, '', 'price', t.value === '' ? '' : +t.value, 'Price');
  else if (t.dataset.f === 'plan' && t.files && t.files[0] && h) {
    const key = h.name + '|' + V.floor, f = t.files[0];
    try { await idb.set(key, {blob:f}); } catch (err) { status = {k:'bad', t:'Could not keep the plan', err:String(err)}; }
    if (!S.planQueue.includes(key)) S.planQueue.push(key); save(); delete planURL[key]; render(); soon();
  }
  else if (t.dataset.f === 'todo') { V.todo = t.checked; render(); }
  else if (t.dataset.f === 'device') { S.device = t.value.trim() || S.device; save(); }
});

/* ---------- start ---------- */
render();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
(function waitGsi(n) { if (gsiReady()) { initAuth(); if (S.cfg.clientId) { status = {k:'wait', t:S.outbox.length ? S.outbox.length + ' waiting · sign in' : 'Sign in to sync', auth:true}; render(); } } else if (n < 40) setTimeout(() => waitGsi(n + 1), 250); else { status = {k:S.outbox.length ? 'wait' : 'ok', t:navigator.onLine === false ? (S.outbox.length ? S.outbox.length + ' waiting · offline' : 'Offline') : 'Sign-in unavailable'}; render(); } })(0);
