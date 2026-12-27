// Push notification sender — runs at the end of the nightly AI job.
//
//   node scripts/notify.mjs          send whatever is due
//   node scripts/notify.mjs --dry    work out what would be sent, send nothing
//
// Phones subscribe from the app (Settings › Notifications) and land in the
// push_subs collection with their choices: deadline / data / answers, plus the
// hunts they've saved. Three kinds of notification:
//   deadline  May 1 (two weeks), May 12 (three days), May 15 (last day), and
//             around June 20 when draw results usually post
//   data      the monthly ODFW fetch loaded something new (meta/autoUpdate)
//   answers   AI research landed for a hunt that phone has saved
// meta/pushState remembers what has been sent so nothing goes out twice, and
// meta/push carries the owner-facing status shown in Owner tools.
//
// Keys: the owner creates the pair in Owner tools on their own phone. The
// public half is meta/push.publicKey; the private half is the repo secret
// VAPID_PRIVATE_KEY and is checked against the public half before anything is
// signed, so a mismatched secret reports itself instead of failing silently.
import webpush from 'web-push';
import { createECDH } from 'node:crypto';

const PROJECT = 'oregon-hunting';
const API_KEY = 'AIzaSyCqbU875vWyWS0dQWr0hoqVRscH2AtU_v4'; // Firebase web key (public by design)
const BASE = process.env.FS_BASE ||
  `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents`;
const SITE = 'https://jeells96.github.io/ODFW/';
const PRIV = (process.env.VAPID_PRIVATE_KEY || '').trim();
const DRY = process.argv.includes('--dry');
const NOW = process.env.NOTIFY_NOW ? new Date(process.env.NOTIFY_NOW) : new Date(); // tests pin the clock

// ── Firestore REST ──────────────────────────────────────────────────────────
async function fs_(method, path, body) {
  const url = `${BASE}/${path}${path.includes('?') ? '&' : '?'}key=${API_KEY}`;
  const res = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Firestore ${method} ${path}: ${res.status} ${(await res.text()).slice(0, 200)}`);
  return res.json();
}
const gv = f => f == null ? null
  : 'stringValue' in f ? f.stringValue
  : 'integerValue' in f ? Number(f.integerValue)
  : 'doubleValue' in f ? Number(f.doubleValue)
  : 'booleanValue' in f ? f.booleanValue
  : 'timestampValue' in f ? f.timestampValue
  : 'nullValue' in f ? null
  : 'arrayValue' in f ? (f.arrayValue.values || []).map(gv)
  : 'mapValue' in f ? fieldsOf(f.mapValue) : null;
const fieldsOf = d => Object.fromEntries(Object.entries((d && d.fields) || {}).map(([k, v]) => [k, gv(v)]));
const tv = v => typeof v === 'boolean' ? { booleanValue: v }
  : typeof v === 'number' ? (Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v })
  : { stringValue: String(v ?? '') };
const mask = fields => fields.map(f => 'updateMask.fieldPaths=' + f).join('&');
async function getDoc(path) { return fieldsOf(await fs_('GET', path)); }
async function patch(path, obj) {
  if (DRY) { console.log(`[dry] would write ${path}`, obj); return; }
  const keys = Object.keys(obj); if (!keys.length) return;
  await fs_('PATCH', `${path}?${mask(keys)}`, { fields: Object.fromEntries(keys.map(k => [k, tv(obj[k])])) });
}
async function listAll(coll) {
  const out = []; let tok = '';
  for (let page = 0; page < 20; page++) {
    const r = await fs_('GET', `${coll}?pageSize=300${tok ? '&pageToken=' + tok : ''}`);
    if (!r || !r.documents) break;
    out.push(...r.documents.map(d => ({ id: d.name.split('/').pop(), ...fieldsOf(d) })));
    if (!r.nextPageToken) break; tok = r.nextPageToken;
  }
  return out;
}
async function answersSince(ms) {
  const res = await fetch(`${BASE}:runQuery?key=${API_KEY}`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ structuredQuery: {
      from: [{ collectionId: 'ai_answers' }],
      select: { fields: [{ fieldPath: 'huntKey' }, { fieldPath: 'at' }] },
      where: { fieldFilter: { field: { fieldPath: 'at' }, op: 'GREATER_THAN', value: { integerValue: String(Math.floor(ms)) } } }
    } }) });
  if (!res.ok) throw new Error(`answers query: ${res.status}`);
  return (await res.json()).filter(r => r.document).map(r => fieldsOf(r.document));
}

// ── what is due ─────────────────────────────────────────────────────────────
function pacific(d) {
  const [y, m, day] = d.toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' }).split('-').map(Number);
  return { y, m, d: day };
}
const WEEKDAY = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

// Calendar reminders. Only the most recent stage that has arrived is sent, so a
// night the job didn't run never produces a burst of stale reminders later.
export function deadlineEvent(now, sent) {
  const p = pacific(now);
  const closeDay = WEEKDAY[new Date(Date.UTC(p.y, 4, 15)).getUTCDay()];
  const stages = [
    { key: '14', m: 5, d: 1, title: 'Two weeks to apply', body: `Oregon controlled hunt applications close ${closeDay}, May 15.` },
    { key: '3', m: 5, d: 12, title: '3 days left to apply', body: `Controlled hunt applications close ${closeDay}, May 15.` },
    { key: '0', m: 5, d: 15, title: 'Last day to apply', body: 'Controlled hunt applications close tonight at 11:59 p.m.' }
  ];
  if (p.m === 5 && p.d <= 15) {
    const due = stages.filter(s => p.d >= s.d).pop();
    if (due) { const id = `deadline-${p.y}-${due.key}`; if (!sent[id]) return { id, cat: 'deadline', title: due.title, body: due.body, url: './', tag: 'deadline' }; }
  }
  if (p.m === 6 && p.d >= 20 && p.d <= 26) {
    const id = `results-${p.y}`;
    if (!sent[id]) return { id, cat: 'deadline', title: 'Draw results are due', body: 'ODFW usually posts controlled hunt results around now. Check your MyODFW account.', url: './', tag: 'results' };
  }
  return null;
}
// The monthly fetch's own summary says whether it loaded anything.
export function dataEvent(auto, state) {
  const at = auto.lastRun ? Date.parse(auto.lastRun) : 0;
  if (!at || !(at > (state.dataAt || 0)) || !/^loaded/.test(auto.summary || '')) return null;
  const good = String(auto.details || '').split(' | ').map(s => s.trim())
    .filter(s => s && s !== '—' && !/fail|unreachable|attention|error|need/i.test(s));
  const body = good.length ? good.slice(0, 2).join('; ') : 'New reports are in the app.';
  return { id: `data-${at}`, cat: 'data', title: 'New ODFW data', body: body.charAt(0).toUpperCase() + body.slice(1), url: './', tag: 'data', at };
}
// One notification per phone, covering whichever of its saved hunts got answers.
export function answersPayload(sub, fresh) {
  const hits = (sub.favs || []).filter(k => fresh.has(k));
  if (!hits.length) return null;
  let names = {}; try { names = JSON.parse(sub.names || '{}'); } catch (_) {}
  const label = k => { const [num] = k.split('_'); return (num + ' ' + (names[k] || '')).trim(); };
  if (hits.length === 1) {
    const n = fresh.get(hits[0]);
    return { title: 'New research', body: `${label(hits[0])}: ${n} new answer${n === 1 ? '' : 's'}`, url: `./#hunt=${hits[0]}`, tag: 'answers' };
  }
  const shown = hits.slice(0, 3).map(label).join(', ');
  return { title: 'New research for your saved hunts', body: shown + (hits.length > 3 ? ` and ${hits.length - 3} more` : ''), url: './', tag: 'answers' };
}

// ── main ────────────────────────────────────────────────────────────────────
async function main() {
  const cfg = await getDoc('meta/push');
  const report = { senderAt: Date.now() };
  if (!cfg.publicKey) {
    console.log('[push] no keys yet — create them in Owner tools');
    return patch('meta/push', { ...report, senderOk: false, senderNote: 'No keys yet. Tap Create notification keys.' });
  }
  if (!PRIV) {
    console.log('[push] VAPID_PRIVATE_KEY secret is not set');
    return patch('meta/push', { ...report, senderOk: false, senderNote: 'Waiting for the VAPID_PRIVATE_KEY secret in GitHub.' });
  }
  let derived = '';
  try { const e = createECDH('prime256v1'); e.setPrivateKey(Buffer.from(PRIV, 'base64url')); derived = e.getPublicKey().toString('base64url'); } catch (_) {}
  if (derived !== cfg.publicKey) {
    console.log('[push] the secret does not match meta/push.publicKey');
    return patch('meta/push', { ...report, senderOk: false,
      senderNote: 'The GitHub secret doesn\'t match the app\'s keys. Make new keys and replace the secret.' });
  }
  webpush.setVapidDetails(SITE, cfg.publicKey, PRIV);

  const state = await getDoc('meta/pushState');
  const sent = state.sent ? JSON.parse(state.sent) : {};
  const nextState = {};
  const subs = (await listAll('push_subs')).filter(s => s.key === cfg.publicKey && s.sub);
  console.log(`[push] ${subs.length} subscribed device(s)`);

  // First run for each stream starts the clock at now: nobody gets a backlog
  // of every answer ever written the night notifications are switched on.
  const auto = await getDoc('meta/autoUpdate');
  if (state.dataAt == null) nextState.dataAt = auto.lastRun ? Date.parse(auto.lastRun) : Date.now();
  if (state.answersAt == null) nextState.answersAt = Date.now();

  const jobs = [];   // [sub, payload, cat]
  const dl = deadlineEvent(NOW, sent);
  if (dl) { subs.forEach(s => jobs.push([s, dl, 'deadline'])); sent[dl.id] = Date.now(); }
  if (state.dataAt != null) {
    const de = dataEvent(auto, state);
    if (de) { subs.forEach(s => jobs.push([s, de, 'data'])); nextState.dataAt = de.at; }
  }
  if (state.answersAt != null) {
    const rows = await answersSince(state.answersAt);
    if (rows.length) {
      const fresh = new Map();
      rows.forEach(r => fresh.set(r.huntKey, (fresh.get(r.huntKey) || 0) + 1));
      subs.forEach(s => { const p = answersPayload(s, fresh); if (p) jobs.push([s, p, 'answers']); });
      nextState.answersAt = Math.max(...rows.map(r => Number(r.at) || 0), state.answersAt);
    }
  }

  let ok = 0, gone = 0, failed = 0;
  const what = new Set();
  for (const [s, p, cat] of jobs) {
    if (s.cats && s.cats[cat] === false) continue;   // this phone switched that kind off
    const payload = JSON.stringify({ title: p.title, body: p.body, url: p.url, tag: p.tag });
    if (DRY) { console.log(`[dry] → ${s.device || '?'} ${s.id.slice(0, 6)}: ${p.title} — ${p.body}`); ok++; what.add(p.title); continue; }
    try {
      await webpush.sendNotification(JSON.parse(s.sub), payload, { TTL: 2 * 86400, urgency: cat === 'deadline' ? 'high' : 'normal' });
      ok++; what.add(p.title);
    } catch (e) {
      // 404/410: the phone uninstalled the app or revoked permission.
      if (e.statusCode === 404 || e.statusCode === 410) { gone++; await fs_('DELETE', `push_subs/${s.id}`).catch(() => {}); }
      else { failed++; console.log(`[push] ✗ ${s.id.slice(0, 6)}: ${e.statusCode || ''} ${e.body || e.message}`); }
    }
  }
  console.log(`[push] sent ${ok}, removed ${gone} expired, ${failed} failed`);

  nextState.sent = JSON.stringify(Object.fromEntries(Object.entries(sent).filter(([, t]) => t > Date.now() - 400 * 86400000)));
  await patch('meta/pushState', nextState);
  await patch('meta/push', { ...report, senderOk: true, senderNote: '',
    ...(ok ? { lastSent: Date.now(), lastSentWhat: [...what].join(', ').slice(0, 200) } : {}) });
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) {
  main().catch(async e => {
    console.error('[push] fatal:', e.message);
    await patch('meta/push', { senderAt: Date.now(), senderOk: false, senderNote: 'Last run crashed: ' + String(e.message).slice(0, 150) }).catch(() => {});
    process.exit(1);
  });
}
