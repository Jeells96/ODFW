// Hunt Planner push sender — a Cloudflare Worker on a daily cron.
//
// Phones subscribe from the app (Settings › Notifications) into the Firestore
// collection push_subs, with their choices (deadline / data / answers) and the
// hunts they've saved. Once a day this Worker works out what's due and sends:
//   deadline  May 1 (two weeks), May 12 (three days), May 15 (last day), and
//             around June 20 when draw results usually post
//   data      the monthly ODFW fetch loaded something new (meta/autoUpdate)
//   answers   AI research landed for a hunt that phone has saved
// meta/pushState remembers what has been sent; meta/push carries the status
// Owner tools shows.
//
// Why Cloudflare and not the nightly GitHub job: the private VAPID key has to
// live somewhere secret, and a Worker secret is that place. It also runs on
// time, and Cloudflare doesn't switch off idle schedules the way GitHub did.
//
// The web-push npm package needs Node internals Workers don't have, so the
// two pieces of Web Push are done here with WebCrypto:
//   - RFC 8291 payload encryption (aes128gcm)
//   - RFC 8292 VAPID authorization (an ES256 JWT)
//
// Secrets / vars:
//   VAPID_PRIVATE_JWK  secret: the private key as a JWK (kty, crv, d, x, y)
//   VAPID_PUBLIC_KEY   var: the matching public key, base64url (65 bytes)
//   RUN_TOKEN          secret: lets an owner trigger a run by hand (POST /run)

const PROJECT = 'oregon-hunting';
const API_KEY = 'AIzaSyCqbU875vWyWS0dQWr0hoqVRscH2AtU_v4'; // Firebase web key (public by design)
const SITE = 'https://jeells96.github.io/ODFW/';

export default {
  async scheduled(event, env, ctx) { ctx.waitUntil(run(env).catch(e => reportCrash(env, e))); },
  async fetch(req, env) {
    const u = new URL(req.url);
    if (u.pathname === '/run' && req.method === 'POST') {
      if (!env.RUN_TOKEN || req.headers.get('authorization') !== 'Bearer ' + env.RUN_TOKEN) return new Response('no', { status: 401 });
      try { return Response.json(await run(env)); }
      catch (e) { await reportCrash(env, e); return Response.json({ error: String(e.message || e) }, { status: 500 }); }
    }
    return Response.json({ service: 'hunt-planner-push', ok: true });
  }
};

// ── base64url / bytes ───────────────────────────────────────────────────────
const enc = new TextEncoder();
const b64u = buf => { let s = ''; const b = new Uint8Array(buf); for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
const unb64u = s => { s = String(s).replace(/-/g, '+').replace(/_/g, '/'); s += '='.repeat((4 - s.length % 4) % 4);
  return Uint8Array.from(atob(s), c => c.charCodeAt(0)); };
const cat = (...parts) => { const n = parts.reduce((a, p) => a + p.length, 0), out = new Uint8Array(n); let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; } return out; };

// ── RFC 8291: encrypt one payload for one subscription ──────────────────────
async function hkdf(salt, ikm, info, bytes) {
  const k = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, k, bytes * 8));
}
export async function encryptPayload(sub, plaintext) {
  const uaPublic = unb64u(sub.keys.p256dh), authSecret = unb64u(sub.keys.auth);
  const as = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', as.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, as.privateKey, 256));
  const ikm = await hkdf(authSecret, ecdh, cat(enc.encode('WebPush: info\0'), uaPublic, asPublic), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  // one record: the payload, then the 0x02 "last record" delimiter
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, cat(enc.encode(plaintext), new Uint8Array([2]))));
  const rs = new Uint8Array([0, 0, 16, 0]);            // record size 4096
  return cat(salt, rs, new Uint8Array([asPublic.length]), asPublic, ct);
}

// ── RFC 8292: VAPID header, one JWT per push-service origin per run ─────────
async function vapidSigner(env) {
  const jwk = JSON.parse(env.VAPID_PRIVATE_JWK);
  const key = await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', d: jwk.d, x: jwk.x, y: jwk.y, ext: true },
    { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const cache = new Map();
  return async endpoint => {
    const aud = new URL(endpoint).origin;
    if (!cache.has(aud)) {
      const head = b64u(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
      const body = b64u(enc.encode(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: SITE })));
      const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(head + '.' + body));
      cache.set(aud, `vapid t=${head}.${body}.${b64u(sig)}, k=${env.VAPID_PUBLIC_KEY}`);
    }
    return cache.get(aud);
  };
}
// The public half the phones subscribed with must be the one this key signs as.
async function publicFromJwk(jwkStr) {
  const j = JSON.parse(jwkStr);
  return b64u(cat(new Uint8Array([4]), unb64u(j.x), unb64u(j.y)));
}
async function sendPush(sub, payload, sign, opts) {
  const body = await encryptPayload(sub, payload);
  const res = await fetch(sub.endpoint, { method: 'POST', body, headers: {
    'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream',
    TTL: String(opts.ttl || 172800), Urgency: opts.urgency || 'normal', Authorization: await sign(sub.endpoint) } });
  if (!res.ok) { const e = new Error(`push ${res.status}`); e.statusCode = res.status; e.body = (await res.text()).slice(0, 200); throw e; }
}

// ── Firestore REST ──────────────────────────────────────────────────────────
let BASE = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents`;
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
      select: { fields: [{ fieldPath: 'huntKey' }, { fieldPath: 'at' }, { fieldPath: 'grounded' }, { fieldPath: 'src' }] },
      where: { fieldFilter: { field: { fieldPath: 'at' }, op: 'GREATER_THAN', value: { integerValue: String(Math.floor(ms)) } } }
    } }) });
  if (!res.ok) throw new Error(`answers query: ${res.status}`);
  // Only answers the app will show — ones citing web sources — are news.
  const sourced = a => { if (a.grounded !== true) return false; try { return JSON.parse(a.src || '[]').length > 0; } catch (_) { return false; } };
  return (await res.json()).filter(r => r.document).map(r => fieldsOf(r.document)).filter(sourced);
}

// ── what is due ─────────────────────────────────────────────────────────────
function pacific(d) {
  const [y, m, day] = d.toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' }).split('-').map(Number);
  return { y, m, d: day };
}
const WEEKDAY = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

// Calendar reminders. Only the most recent stage that has arrived is sent, so a
// night the job didn't run never produces a burst of stale reminders later.
function deadlineEvent(now, sent) {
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
function dataEvent(auto, state) {
  const at = auto.lastRun ? Date.parse(auto.lastRun) : 0;
  if (!at || !(at > (state.dataAt || 0)) || !/^loaded/.test(auto.summary || '')) return null;
  const good = String(auto.details || '').split(' | ').map(s => s.trim())
    .filter(s => s && s !== '—' && !/fail|unreachable|attention|error|need/i.test(s));
  const body = good.length ? good.slice(0, 2).join('; ') : 'New reports are in the app.';
  return { id: `data-${at}`, cat: 'data', title: 'New ODFW data', body: body.charAt(0).toUpperCase() + body.slice(1), url: './', tag: 'data', at };
}
// One notification per phone, covering whichever of its saved hunts got answers.
function answersPayload(sub, fresh) {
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


// ── the run ─────────────────────────────────────────────────────────────────
async function reportCrash(env, e) {
  if (env.FS_BASE) BASE = env.FS_BASE;
  await patch('meta/push', { senderAt: Date.now(), senderOk: false, senderNote: 'Last run crashed: ' + String(e.message || e).slice(0, 150) }).catch(() => {});
}
export async function run(env) {
  if (env.FS_BASE) BASE = env.FS_BASE;          // tests point this at a fake Firestore
  const NOW = env.NOW ? new Date(env.NOW) : new Date();
  const report = { senderAt: Date.now() };
  const cfg = await getDoc('meta/push');
  if (!env.VAPID_PRIVATE_JWK || !env.VAPID_PUBLIC_KEY) {
    await patch('meta/push', { ...report, senderOk: false, senderNote: 'The Worker has no key. Re-run the notification setup.' });
    return { ok: false, why: 'no-key' };
  }
  if (await publicFromJwk(env.VAPID_PRIVATE_JWK) !== env.VAPID_PUBLIC_KEY || cfg.publicKey !== env.VAPID_PUBLIC_KEY) {
    await patch('meta/push', { ...report, senderOk: false, senderNote: 'The Worker\'s key doesn\'t match the app\'s. Re-run the notification setup.' });
    return { ok: false, why: 'mismatch' };
  }
  const sign = await vapidSigner(env);

  const state = await getDoc('meta/pushState');
  const sent = state.sent ? JSON.parse(state.sent) : {};
  const nextState = {};
  const subs = (await listAll('push_subs')).filter(s => s.key === env.VAPID_PUBLIC_KEY && s.sub);

  // First run for each stream starts the clock at now: nobody gets a backlog
  // of every answer ever written the night notifications are switched on.
  const auto = await getDoc('meta/autoUpdate');
  if (state.dataAt == null) nextState.dataAt = auto.lastRun ? Date.parse(auto.lastRun) : Date.now();
  if (state.answersAt == null) nextState.answersAt = Date.now();

  const jobs = [];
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
  for (const [s, p, kind] of jobs) {
    if (s.cats && s.cats[kind] === false) continue;    // this phone switched that kind off
    const payload = JSON.stringify({ title: p.title, body: p.body, url: p.url, tag: p.tag });
    try {
      await sendPush(JSON.parse(s.sub), payload, sign, { urgency: kind === 'deadline' ? 'high' : 'normal' });
      ok++; what.add(p.title);
    } catch (e) {
      // 404/410: the phone uninstalled the app or revoked permission.
      if (e.statusCode === 404 || e.statusCode === 410) { gone++; await fs_('DELETE', `push_subs/${s.id}`).catch(() => {}); }
      else { failed++; console.log(`push failed ${s.id.slice(0, 6)}: ${e.statusCode || ''} ${e.body || e.message}`); }
    }
  }
  nextState.sent = JSON.stringify(Object.fromEntries(Object.entries(sent).filter(([, t]) => t > Date.now() - 400 * 86400000)));
  await patch('meta/pushState', nextState);
  await patch('meta/push', { ...report, senderOk: true, senderNote: '',
    ...(ok ? { lastSent: Date.now(), lastSentWhat: [...what].join(', ').slice(0, 200) } : {}) });
  return { ok: true, devices: subs.length, sent: ok, removed: gone, failed };
}
export { deadlineEvent, dataEvent, answersPayload };
