// Supabase Edge Function "notify" · מערכת העבודות של א.ר דודי שמש
//
// Who calls it:
//   the database, after every saved change to a job      {op: 'job', id}
//   the database, every hour (pg_cron)                    {op: 'hourly'}
//   the admin screen                                      {op: 'key'}, {op: 'test', endpoint},
//                                                         {op: 'gcal', sub: 'ping' | 'resync' | 'catchup' | 'geo' | 'points'} (admins only)
//
// What it does:
//   • a phone alert (Web Push) for every new request from the site, once per request
//   • a phone alert for every job added in the system (Chromagen, a contractor, private), to the other admin's phones
//   • in the evening (Israel time), the list of tomorrow's jobs
//   • keeps a copy of every scheduled job in the Google Calendar "עבודות דודים", through a small
//     Google Apps Script that runs in Moshe's Google account (its address and password are kept in
//     settings.gcal, which only the admins can read); a copy that did not get through is made by the
//     hourly check, or when an admin opens the app (gcalCatchUp)
//   • asks the same script for the exact point of a job's address (Google's geocoder), and Google's newer geocoder
//     for the place to stop at by car for it (with the secret GOOGLE_MAPS_KEY), and keeps it on the job, so that the
//     Waze button drives to the point instead of searching for the text
//
// Deploy with "Verify JWT" turned off. Every request is limited here instead:
//   job     only reads the job from the database and acts on what is stored there, so a stray call changes nothing;
//           the new-job alert goes out once (notified_at), only while the job is fresh; an address is looked up once
//   hourly  acts only at the evening hour, once a day
//   test    only to a phone that is already registered, at most once every 20 seconds
//   gcal    only for a logged-in admin (checked with the caller's own login)
// The web-push key pair is created on first use and kept in public.server_kv, which only the server can read.

const ZONE = 'Asia/Jerusalem';
const SITE = 'https://ardudim.co.il/';
const ADMIN = SITE + 'admin/';
const CORS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

// ---------- bytes ----------
const te = new TextEncoder();
const enc = (s: string): Uint8Array => te.encode(s);
export function b64u(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export function unb64u(s: string): Uint8Array {
  const t = s.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(t + '==='.slice((t.length + 3) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
async function hmac(key: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, data));
}
async function sha(s: string): Promise<string> {
  return b64u(new Uint8Array(await crypto.subtle.digest('SHA-256', enc(s)))).slice(0, 32);
}

// ---------- web push (RFC 8291 payload encryption, RFC 8292 VAPID) ----------
export async function encryptPayload(
  p256dh: string, authSecret: string, plaintext: Uint8Array,
  salt: Uint8Array = crypto.getRandomValues(new Uint8Array(16)),
): Promise<Uint8Array> {
  const uaPublic = unb64u(p256dh);
  const auth = unb64u(authSecret);
  const local = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']) as CryptoKeyPair;
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', local.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, local.privateKey, 256));
  const prkKey = await hmac(auth, shared);
  const ikm = (await hmac(prkKey, concat(enc('WebPush: info\0'), uaPublic, asPublic, new Uint8Array([1])))).slice(0, 32);
  const prk = await hmac(salt, ikm);
  const cek = (await hmac(prk, concat(enc('Content-Encoding: aes128gcm\0'), new Uint8Array([1])))).slice(0, 16);
  const nonce = (await hmac(prk, concat(enc('Content-Encoding: nonce\0'), new Uint8Array([1])))).slice(0, 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, concat(plaintext, new Uint8Array([2]))));
  const header = new Uint8Array(21);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, 4096);
  header[20] = asPublic.length;
  return concat(header, asPublic, sealed);
}

type Vapid = { jwk: JsonWebKey; pub: string };
export async function vapidAuth(endpoint: string, v: Vapid, now = Date.now()): Promise<string> {
  const aud = new URL(endpoint).origin;
  const head = b64u(enc(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64u(enc(JSON.stringify({ aud, exp: Math.floor(now / 1000) + 12 * 3600, sub: SITE })));
  const key = await crypto.subtle.importKey('jwk', v.jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc(`${head}.${claims}`)));
  return `vapid t=${head}.${claims}.${b64u(sig)}, k=${v.pub}`;
}
export async function newVapid(): Promise<Vapid> {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
  return {
    jwk: await crypto.subtle.exportKey('jwk', kp.privateKey),
    pub: b64u(new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey))),
  };
}

// ---------- database (REST with the server key) ----------
// deno-lint-ignore no-explicit-any
const env = (k: string): string => ((globalThis as any).Deno?.env.get(k) ?? (globalThis as any).process?.env?.[k] ?? '') as string;
function serverKey(): string {
  try {
    const all = JSON.parse(env('SUPABASE_SECRET_KEYS') || '{}');
    const v = all.default || Object.values(all)[0];
    if (typeof v === 'string' && v) return v;
  } catch (_) { /* projects without the new keys */ }
  return env('SUPABASE_SERVICE_ROLE_KEY');
}
function publicKey(): string {
  try {
    const all = JSON.parse(env('SUPABASE_PUBLISHABLE_KEYS') || '{}');
    const v = all.default || Object.values(all)[0];
    if (typeof v === 'string' && v) return v;
  } catch (_) { /* projects without the new keys */ }
  return env('SUPABASE_ANON_KEY');
}
// deno-lint-ignore no-explicit-any
async function rest(path: string, opt: { method?: string; body?: unknown; prefer?: string } = {}): Promise<any> {
  const key = serverKey();
  const headers: Record<string, string> = { apikey: key, 'Content-Type': 'application/json' };
  if (!key.startsWith('sb_')) headers.Authorization = `Bearer ${key}`;
  if (opt.prefer) headers.Prefer = opt.prefer;
  const r = await fetch(`${env('SUPABASE_URL')}/rest/v1/${path}`, {
    method: opt.method || 'GET', headers, body: opt.body === undefined ? undefined : JSON.stringify(opt.body),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`db ${r.status} ${path.split('?')[0]}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}
async function kvGet(k: string) {
  const rows = await rest(`server_kv?select=v,updated_at&k=eq.${encodeURIComponent(k)}`);
  return rows.length ? rows[0] : null;
}
async function kvPut(k: string, v: unknown) {
  await rest('server_kv?on_conflict=k', { method: 'POST', body: { k, v, updated_at: new Date().toISOString() }, prefer: 'resolution=merge-duplicates,return=minimal' });
}
async function kvAdd(k: string, v: unknown): Promise<boolean> {
  const rows = await rest('server_kv?on_conflict=k', { method: 'POST', body: { k, v }, prefer: 'resolution=ignore-duplicates,return=representation' });
  return rows.length > 0;
}
const kvDel = (k: string) => rest(`server_kv?k=eq.${encodeURIComponent(k)}`, { method: 'DELETE' });
async function vapidKeys(): Promise<Vapid> {
  const have = await kvGet('vapid');
  if (have && have.v && have.v.jwk && have.v.pub) return have.v;
  const v = await newVapid();
  if (await kvAdd('vapid', v)) return v;
  return (await kvGet('vapid')).v; // a parallel request created them first
}
// deno-lint-ignore no-explicit-any
async function settings(): Promise<any> {
  const rows = await rest('settings?select=data&id=eq.main');
  return (rows[0] && rows[0].data) || {};
}
// deno-lint-ignore no-explicit-any
export function prefs(st: any) {
  const n = (st && st.notify) || {};
  const h = Number(n.eveningHour);
  return { site: n.site !== false, added: n.added !== false, eveningHour: n.eveningHour === undefined || n.eveningHour === null || !Number.isFinite(h) ? 20 : h };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const PUSH_GAP = 2 * 60e3;

// ---------- Israel time ----------
const fmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: ZONE, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short',
});
export function il(ms: number) {
  const o: Record<string, string> = {};
  for (const p of fmt.formatToParts(new Date(ms))) o[p.type] = p.value;
  return {
    y: +o.year, m: +o.month, d: +o.day, h: (+o.hour) % 24, mi: +o.minute,
    key: `${o.year}-${o.month}-${o.day}`, wd: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(o.weekday),
  };
}
const offsetAt = (ms: number) => { const p = il(ms); return Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi) - Math.floor(ms / 60000) * 60000; };
export function zoned(key: string, min: number): number {
  const [y, m, d] = key.split('-').map(Number);
  const g = Date.UTC(y, m - 1, d, 0, min);
  let t = g - offsetAt(g);
  t = g - offsetAt(t);
  return t;
}
export const addDays = (key: string, n: number) => {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
};
const pad = (n: number) => String(n).padStart(2, '0');
const hm = (ms: number) => { const p = il(ms); return `${pad(p.h)}:${pad(p.mi)}`; };
const WDS = ['א׳', 'ב׳', 'ג׳', 'ד׳', 'ה׳', 'ו׳', 'ש׳'];
const dayShort = (key: string) => {
  const [y, m, d] = key.split('-').map(Number);
  return `${WDS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]} ${d}.${m}`;
};
function showPhone(p: string): string {
  const d = String(p || '').replace(/\D/g, '');
  if (/^05\d{8}$/.test(d) || /^07\d{8}$/.test(d)) return `${d.slice(0, 3)}-${d.slice(3, 6)}-${d.slice(6)}`;
  if (/^0[2-9]\d{7}$/.test(d)) return `${d.slice(0, 2)}-${d.slice(2)}`;
  return p || '';
}

// ---------- sending alerts ----------
type Sub = { endpoint: string; p256dh: string; auth: string; fails: number; user_id: string | null };
async function broadcast(payload: Record<string, string>, only?: string, skipUser?: string) {
  const v = await vapidKeys();
  let subs: Sub[] = await rest('push_subs?select=endpoint,p256dh,auth,fails,user_id');
  if (only) subs = subs.filter((s) => s.endpoint === only);
  if (skipUser) subs = subs.filter((s) => s.user_id !== skipUser);
  const body = enc(JSON.stringify(payload));
  const results = await Promise.all(subs.map(async (s) => {
    try {
      const r = await fetch(s.endpoint, {
        method: 'POST',
        headers: {
          Authorization: await vapidAuth(s.endpoint, v),
          'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '86400', Urgency: 'high',
        },
        body: await encryptPayload(s.p256dh, s.auth, body),
        signal: AbortSignal.timeout(15000), // a push service that does not answer must not hold up the calendar copy
      });
      const detail = r.ok ? '' : (await r.text()).slice(0, 200);
      return { s, status: r.status, detail };
    } catch (e) {
      return { s, status: 0, detail: String(e) };
    }
  }));
  for (const { s, status, detail } of results) {
    const q = `push_subs?endpoint=eq.${encodeURIComponent(s.endpoint)}`;
    if (status === 404 || status === 410) await rest(q, { method: 'DELETE' }); // the phone turned alerts off
    else if (status >= 200 && status < 300) await rest(q, { method: 'PATCH', body: { last_ok_at: new Date().toISOString(), fails: 0 } });
    else { console.error('push failed', status, detail); await rest(q, { method: 'PATCH', body: { fails: (s.fails || 0) + 1 } }); }
  }
  return { ok: true, sent: results.filter((x) => x.status >= 200 && x.status < 300).length, of: results.length };
}

// ---------- the Google Calendar copy ----------
// deno-lint-ignore no-explicit-any
type Job = Record<string, any>;
const SOURCE: Record<string, string> = { site: 'מהאתר', chromagen: 'כרומגן', contractor: 'קבלן', private: 'פרטי' };
export function eventFor(j: Job) {
  const src = j.source === 'contractor' ? (j.source_name || 'קבלן')
    : j.source === 'chromagen' ? 'כרומגן' + (j.source_name ? ` ${j.source_name}` : '')
    : SOURCE[j.source] || '';
  const title = `${j.status === 'done' ? '✓ ' : ''}${j.title || 'עבודה'}${src ? ' - ' + src : ''}`;
  const lines: string[] = [];
  if (j.name) lines.push(`לקוח: ${j.name}`);
  const addr = [j.address, j.city].map((s) => String(s || '').trim()).filter(Boolean).join(', ');
  if (addr) lines.push(`כתובת: ${addr}`);
  if (j.nav_via && j.lat != null) lines.push(`🚗 וויז יגיע דרך רחוב ${j.nav_via}: לפי גוגל זו הגישה ברכב לבניין`);
  if (j.phone) lines.push(`טלפון: ${showPhone(j.phone)}`);
  if (j.sale_no) lines.push(`מספר מכירה: ${j.sale_no}`);
  if (j.case_no) lines.push(`מספר פניה: ${j.case_no}`);
  if (j.price !== null && j.price !== undefined) lines.push(`מחיר: ₪${Number(j.price).toLocaleString('en-US')}`);
  if (j.call_before) lines.push('', '⚠️ להתקשר ללקוח חצי שעה לפני ההגעה');
  if (j.notes) lines.push('', String(j.notes));
  const links: string[] = [];
  if (j.ext_link) links.push(`🔗 קישור לעדכון אחרי ביקור:\n${j.ext_link}`);
  if (j.quote_link) links.push(`📄 הצעת המחיר: ${j.quote_link}`);
  links.push(`✏️ במערכת העבודות (#${j.ref}): ${ADMIN}#job=${j.id}`);
  lines.push('', '———————————', ...links);
  return {
    title, location: addr, description: lines.join('\n').replace(/\n{3,}/g, '\n\n').trim(),
    start: j.starts_at, end: j.ends_at, color: j.status === 'done' ? 'done' : j.source,
  };
}
// deno-lint-ignore no-explicit-any
async function script(g: any, body: Record<string, unknown>): Promise<any> {
  try {
    const r = await fetch(g.url, {
      method: 'POST', redirect: 'follow',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ ...body, token: g.token }),
    });
    const text = await r.text();
    try { return JSON.parse(text); } catch (_) {
      return { ok: false, error: /<html|accounts\.google/i.test(text) ? 'הסקריפט לא פתוח לגישה (Anyone)' : `http ${r.status}` };
    }
  } catch (e) {
    return { ok: false, error: String(e).slice(0, 120) };
  }
}
const patchJob = (id: string, body: Record<string, unknown>) =>
  rest(`jobs?id=eq.${id}`, { method: 'PATCH', body, prefer: 'return=minimal' });
const readJob = async (id: string): Promise<Job | null> => (await rest(`jobs?id=eq.${id}&select=*`))[0] || null;

// one step: bring the calendar copy in line with the stored job. Returns true when something changed.
// deno-lint-ignore no-explicit-any
async function gcalStep(j: Job, g: any, force: boolean): Promise<boolean> {
  const now = new Date().toISOString();
  const want = (j.status === 'scheduled' || j.status === 'done') && j.starts_at && j.ends_at;
  if (want) {
    const ev = eventFor(j);
    const hash = await sha(JSON.stringify(ev));
    if (!force && j.gcal_id && j.gcal_hash === hash && j.gcal_state === 'ok') return false;
    const r = await script(g, { op: 'upsert', job: j.id, eventId: j.gcal_id || '', ...ev });
    if (r && r.ok && r.eventId) await patchJob(j.id, { gcal_id: r.eventId, gcal_hash: hash, gcal_state: 'ok', gcal_at: now });
    else await patchJob(j.id, { gcal_state: `error: ${(r && r.error) || 'unknown'}`.slice(0, 160), gcal_at: now });
    return !!(r && r.ok);
  }
  if (j.gcal_id || j.gcal_state === 'ok' || /^error/.test(j.gcal_state || '')) {
    const r = await script(g, { op: 'delete', job: j.id, eventId: j.gcal_id || '' });
    if (r && r.ok) await patchJob(j.id, { gcal_id: null, gcal_hash: null, gcal_state: '', gcal_at: now });
    else await patchJob(j.id, { gcal_state: `error: ${(r && r.error) || 'unknown'}`.slice(0, 160), gcal_at: now });
    return !!(r && r.ok);
  }
  return false;
}
// one job at a time (a short lock in server_kv), re-reading after each step so the last saved state wins
// deno-lint-ignore no-explicit-any
async function gcalSync(id: string, g: any, force = false): Promise<string> {
  const lock = 'gcal-lock:' + id;
  let got = false;
  for (let i = 0; i < 24 && !got; i++) {
    got = await kvAdd(lock, Date.now());
    if (!got) {
      const held = await kvGet(lock);
      if (held && Date.now() - Number(held.v) > 60000) { await kvDel(lock); continue; } // a run that died
      await sleep(500);
    }
  }
  if (!got) return 'busy';
  try {
    let result = 'same';
    for (let i = 0; i < 3; i++) {
      const j = await readJob(id);
      if (!j) return 'gone';
      const changed = await gcalStep(j, g, force && i === 0);
      if (!changed) break;
      result = 'synced';
    }
    return result;
  } finally {
    await kvDel(lock);
  }
}

// The copies that did not get through. A job's own run can be lost before it reaches the calendar: job #1038
// (30.11.2026) was never copied, no error was kept, and the app kept saying "being copied". So the coming jobs are
// compared with what the calendar should show, every hour and when an admin opens the app with a copy missing, and
// only the ones that differ go to Google: a copy that was never made or that failed, a change that did not reach it
// (the same hash as gcalStep's), and a copy of a job that was cancelled or lost its date. A job changed in the last two
// minutes is left to its own run. One check at a time, up to 40 seconds; the rest waits for the next one.
const copyHash = (j: Job) => sha(JSON.stringify(eventFor(j)));
// deno-lint-ignore no-explicit-any
async function gcalCatchUp(g: any): Promise<Record<string, unknown>> {
  const t0 = Date.now();
  if (!(await kvAdd('gcal-catchup', t0))) {
    const held = await kvGet('gcal-catchup');
    if (held && t0 - Number(held.v) < 120e3) return { ok: true, skipped: 'busy' };
    await kvPut('gcal-catchup', t0); // a check that died
  }
  try {
    const from = new Date(t0 - 24 * 3600e3).toISOString();
    const rows: Job[] = [
      ...await rest(`jobs?select=*&status=in.(scheduled,done)&starts_at=gte.${from}&order=starts_at&limit=200`),
      ...await rest('jobs?select=*&status=in.(new,cancelled)&gcal_state=neq.&limit=50'),
    ];
    const due: Job[] = [];
    for (const j of rows) {
      if (Math.max(Date.parse(j.created_at) || 0, Date.parse(j.updated_at) || 0) > t0 - 2 * 60e3) continue;
      const want = (j.status === 'scheduled' || j.status === 'done') && j.starts_at && j.ends_at;
      if (want ? !(j.gcal_id && j.gcal_state === 'ok' && j.gcal_hash === await copyHash(j))
        : (j.gcal_id || j.gcal_state === 'ok' || /^error/.test(j.gcal_state || ''))) due.push(j);
    }
    let fixed = 0;
    for (const j of due) {
      if (Date.now() - t0 > 40e3) return { ok: true, due: due.length, fixed, more: true };
      if ((await gcalSync(j.id, g)) === 'synced') fixed++;
    }
    if (due.length) console.log('gcal catch-up', JSON.stringify({ due: due.map((j) => j.ref), fixed }));
    return { ok: true, due: due.length, fixed };
  } finally {
    await kvDel('gcal-catchup');
  }
}

// ---------- the exact point of the address ----------
// The navigation button sends the address as text, and Waze drives to its first match for it. Its street names are
// not always the registry's: of 30 addresses picked from the street lists (13.11.2026), 4 went to another street or
// another town. So the address is looked up once in Google's geocoder, by the calendar script that already runs in
// Moshe's Google account. When the answer is the house itself, on the street and in the town of the job, its point
// is kept on the job (lat, lng) and the button drives to the point. Any other answer keeps no point, and Waze
// searches for the text as before: a wrong point is worse than a search.
// geo_q is the address the look-up was made for (the database drops the point when the address is another one),
// geo_at is when: a point is kept for 30 days at most, the time Google allows its geocoder's answers to be kept.
const geoKey = (j: Job) => `${String(j.address || '').replace(/^ +| +$/g, '')}|${String(j.city || '').replace(/^ +| +$/g, '')}`;
// street and number, the same cleaning as the Waze text (navAddress in admin/app.js)
const geoStreet = (j: Job) => String(j.address || '')
  .replace(/(^|[\s,(])(?:מספר\s+)?(?:דירה|דיר[׳']|קומה|כניסה)\s*[:.]?\s*[\dא-ת]{0,3}[׳']?(?=$|[\s,)])/g, '$1')
  .replace(/(\d+)\s*\/\s*\d+[א-ת]?/g, '$1')
  .replace(/^\s*(?:רחוב|רח[׳'])\s+/, '')
  .split(',').map((s) => s.replace(/[()]/g, ' ').replace(/\s+/g, ' ').trim()).filter(Boolean).join(', ');
// what the geocoder is asked. '' when there is no house number or no town: the house cannot be found then
export function geoText(j: Job): string {
  const street = geoStreet(j), city = String(j.city || '').trim();
  return /\d/.test(street) && city ? `${street}, ${city}, ישראל` : '';
}
// the house number that was asked for: "סוקולוב 12" → 12, "הרצל 12א" → 12, "הרצל 12-14" → 12
export function askedNumber(street: string): string {
  const first = street.split(',')[0];
  const m = /(\d+)(?:\s*[-–]\s*\d+)?\s*[א-ת]?[׳']?\s*$/.exec(first) || /(\d+)/.exec(first);
  return m ? m[1] : '';
}
// a name without what differs between one writing and another: קריית אונו = קרית אונו, ז'בוטינסקי = זבוטינסקי
const bare = (s: unknown) => String(s || '').replace(/["״'׳`.,()]/g, '').replace(/[-–—־]/g, ' ')
  .replace(/יי/g, 'י').replace(/וו/g, 'ו').replace(/\s+/g, ' ').trim();
// the words that say what kind of street it is, or who the person was: maps add or drop them freely
const NAME_EXTRAS = new Set(['רחוב', 'רח', 'שדרות', 'שדרה', 'שד', 'סמטת', 'סמטה', 'סמ', 'דרך', 'כיכר', 'ככר', 'מבוא', 'מעלה',
  'שביל', 'משעול', 'רחבת', 'נתיב', 'הרב', 'רבי', 'דר', 'דוקטור', 'פרופ', 'פרופסור']);
const nameWords = (s: unknown) => bare(String(s || '').replace(/\d+/g, ' ')).split(' ').filter((w) => w && !NAME_EXTRAS.has(w));
// One word in two spellings: the letters ו and י come and go (דוד = דויד, שמחי = שימחי, מולדובסקי = מולודובסקי:
// Google's own answers, 15.11.2026), and so does a ה at the start (העצמאות = עצמאות). A word that is left with
// fewer than two letters without them (לוי) is compared as written.
const lean = (w: string) => { const x = w.replace(/[וי]/g, ''); return x.length >= 2 ? x : w; };
const sameWord = (a: string, b: string) => { const x = lean(a), y = lean(b); return x === y || x === 'ה' + y || y === 'ה' + x; };
// the same street: every word of the shorter name is in the longer one ("זוננפלד" and "הרב זוננפלד",
// "רימלט" and "אלימלך רימלט"). "דוד רזיאל" and "דוד המלך" are two streets.
export function sameStreet(asked: unknown, got: unknown): boolean {
  const a = nameWords(asked), b = nameWords(got);
  if (!a.length || !b.length) return false;
  const [few, many] = a.length <= b.length ? [a, b] : [b, a];
  return few.every((w) => many.some((x) => sameWord(w, x)));
}
// the same town: the same words, or the first words of a longer name ("תל אביב" and "תל אביב-יפו",
// "מודיעין" and "מודיעין-מכבים-רעות"). "מודיעין" and "מודיעין עילית" are two towns.
export function sameTown(asked: unknown, got: unknown): boolean {
  const a = bare(asked).split(' ').filter(Boolean), b = bare(got).split(' ').filter(Boolean);
  if (!a.length || !b.length) return false;
  const [few, many] = a.length <= b.length ? [a, b] : [b, a];
  if (!few.every((w, i) => w === many[i])) return false;
  return !many.slice(few.length).some((w) => w === 'עילית' || w === 'עלית' || w === 'תחתית');
}
// A match is a point to drive to only when it is the house itself (not the street or the town), with the house
// number that was asked for, on that street, in the town of the job, inside Israel.
// deno-lint-ignore no-explicit-any
function housePoint(r: any, j: Job): { lat: number; lng: number } | null {
  if (!r) return null;
  const lat = Number(r.lat), lng = Number(r.lng);
  if (!(lat > 29.4 && lat < 33.4 && lng > 34.2 && lng < 35.95)) return null;
  if (r.kind !== 'ROOFTOP' && r.kind !== 'RANGE_INTERPOLATED') return null;
  const types: string[] = Array.isArray(r.types) ? r.types : [];
  if (!types.some((t) => t === 'street_address' || t === 'premise' || t === 'subpremise')) return null;
  const street = geoStreet(j).split(',')[0], asked = askedNumber(street);
  if (!asked || String(r.number || '').replace(/\D.*$/, '') !== asked) return null;
  if (!sameTown(j.city, r.town)) return null;
  // a street typed in English letters cannot be compared with Google's Hebrew name: Google's own word for it then
  if (/[א-ת]/.test(street) && nameWords(street).length ? !sameStreet(street, r.street) : !!r.partial) return null;
  return { lat: Math.round(lat * 1e6) / 1e6, lng: Math.round(lng * 1e6) / 1e6 };
}
// the point of the script's answer: Google's first match, or one of the next two (the script sends up to three)
// when the first is not the house
// deno-lint-ignore no-explicit-any
export function exactPoint(r: any, j: Job): { lat: number; lng: number } | null {
  if (!r || !r.ok || !r.found) return null;
  for (const x of Array.isArray(r.list) && r.list.length ? r.list.slice(0, 3) : [r]) {
    const p = housePoint(x, j);
    if (p) return p;
  }
  return null;
}
// ---------- where the car stops: Google's navigation point ----------
// The point of the house is the middle of the building, and Waze, sent to a point, drives to the road nearest to it.
// Job #1044 (3.12.2026), a house in כפר סבא, was reached from the road behind it, and that is where Google itself
// marks the place to stop for that house: 17 metres from it, while its own street is a footpath there (the house next
// door has only a point to walk to, and the street's points for cars are 150 metres further on). So the point kept is the one
// Google gives for arriving at the address by car (a navigation point of the Geocoding API v4, SearchDestinations:
// next to a road, on the side of the house), and when that road is not the address's own street the job says so
// (nav_via: "וויז יגיע דרך רחוב ..."): a driver who hears another street from Waze knows it is meant. Tried on
// 6.12.2026 on 20 addresses from the street lists with made-up house numbers: 17 got a point on their own street,
// one was not found, and one came back in another town (the house's own check above keeps that one out).
// The key is the function's secret GOOGLE_MAPS_KEY (Google Cloud project ardudim-maps in Moshe's account, limited to
// the Geocoding API, with daily limits that keep it inside Google's free monthly use). Without the key, when Google
// answers nothing, or with no point for cars near the house, the house's own point is kept, as before.
const GEO4 = 'https://geocode.googleapis.com/v4/geocode';
const mapsKey = () => env('GOOGLE_MAPS_KEY');
type LatLng = { lat: number; lng: number };
// metres between two points that are near each other
export function metres(a: LatLng, b: LatLng): number {
  const x = (b.lng - a.lng) * 111320 * Math.cos(a.lat * Math.PI / 180), y = (b.lat - a.lat) * 110540;
  return Math.sqrt(x * x + y * y);
}
// deno-lint-ignore no-explicit-any
const latLng = (l: any): LatLng | null => {
  const p = l ? { lat: Number(l.latitude ?? l.lat), lng: Number(l.longitude ?? l.lng) } : null;
  return p && isFinite(p.lat) && isFinite(p.lng) ? p : null;
};
const round6 = (n: number) => Math.round(n * 1e6) / 1e6;
// Google's points to stop at by car for the house: the destination whose place is the house that was found
// (within 60 metres of it), its navigation points for cars within 120 metres, the nearest first
// deno-lint-ignore no-explicit-any
export function drivePoints(d: any, house: LatLng): LatLng[] {
  for (const x of Array.isArray(d && d.destinations) ? d.destinations : []) {
    const p = latLng(x && x.primary && x.primary.location);
    if (!p || metres(house, p) > 60) continue;
    return (Array.isArray(x.navigationPoints) ? x.navigationPoints : [])
      // deno-lint-ignore no-explicit-any
      .filter((n: any) => !Array.isArray(n.travelModes) || !n.travelModes.length || n.travelModes.includes('DRIVE'))
      // deno-lint-ignore no-explicit-any
      .map((n: any) => latLng(n.location)).filter((n: LatLng | null): n is LatLng => !!n && metres(house, n) <= 120)
      .sort((a: LatLng, b: LatLng) => metres(house, a) - metres(house, b));
  }
  return [];
}
// the roads at a point: the routes Google's reverse geocoder names for it
// deno-lint-ignore no-explicit-any
export function roadNames(r: any): string[] {
  const out: string[] = [];
  for (const x of Array.isArray(r && r.results) ? r.results : []) {
    for (const c of Array.isArray(x.addressComponents) ? x.addressComponents : []) {
      const name = String(c.longText || c.shortText || '').trim();
      if (Array.isArray(c.types) && c.types.includes('route') && name && !out.includes(name)) out.push(name);
    }
  }
  return out;
}
// the street to name when the place to stop is on another one: '' when a road at the point is the address's street,
// when Google names no road there, or when the street was typed in English letters (it cannot be compared)
export function viaStreet(asked: string, roads: string[]): string {
  if (!roads.length || !/[א-ת]/.test(asked) || !nameWords(asked).length) return '';
  return roads.some((n) => sameStreet(asked, n)) ? '' : roads[0];
}
// deno-lint-ignore no-explicit-any
async function geo4(url: string, mask: string, body?: unknown): Promise<any> {
  const r = await fetch(url, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': mapsKey(), 'X-Goog-FieldMask': mask },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10e3),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`google ${r.status} ${(data && data.error && data.error.status) || ''}`.trim());
  return data;
}
// the point to drive to for a house that was found, and the street it is on when that is another one
// deno-lint-ignore no-explicit-any
export async function stopPoint(j: Job, house: LatLng, text: string, seen?: any): Promise<(LatLng & { via: string }) | null> {
  if (!mapsKey()) return null;
  const d = await geo4(`${GEO4}/destinations`, 'destinations.primary.location,destinations.navigationPoints',
    { addressQuery: { addressQuery: text }, languageCode: 'he', regionCode: 'IL' });
  const pts = drivePoints(d, house);
  if (seen) { seen.answer = d; seen.points = pts; }
  if (!pts.length) return null;
  const p = pts[0];
  const r = await geo4(`${GEO4}/location/${p.lat},${p.lng}?languageCode=he&types=route`, 'results.addressComponents');
  const roads = roadNames(r);
  if (seen) seen.roads = roads;
  return { lat: round6(p.lat), lng: round6(p.lng), via: viaStreet(geoStreet(j).split(',')[0], roads) };
}

// one look-up for an address; again only when the address is another one.
// 'point' (on the address's street) | 'point-via' (reached from another street) | 'no-point' | 'same' (looked up
// already) | 'none' (nothing to look up) | 'old-script' | 'error'
// deno-lint-ignore no-explicit-any
async function geoStep(j: Job, g: any): Promise<string> {
  const text = geoText(j), key = geoKey(j);
  // nothing to look up: no house number or no town, a job that is over, or a database from before the point was added
  if (!text || (j.status !== 'new' && j.status !== 'scheduled') || !('geo_q' in j)) return 'none';
  if (j.geo_q === key) return 'same';
  const r = await script(g, { op: 'geocode', address: text });
  // a script from before the look-up was added, or one that could not answer: nothing is kept, the next change asks again
  if (!r || !r.ok) return r && r.error === 'op' ? 'old-script' : 'error';
  const house = exactPoint(r, j);
  let stop: (LatLng & { via: string }) | null = null;
  if (house) {
    try { stop = await stopPoint(j, house, text); } catch (e) { console.error('stop', j.id, String(e).slice(0, 200)); }
  }
  const p = stop || house;
  const body: Record<string, unknown> = { lat: p ? p.lat : null, lng: p ? p.lng : null, geo_q: key, geo_at: new Date().toISOString() };
  // a database from before the street of arrival was added has no such column
  if ('nav_via' in j) body.nav_via = stop && stop.via ? stop.via : null;
  await patchJob(j.id, body);
  return !p ? 'no-point' : stop && stop.via && 'nav_via' in j ? 'point-via' : 'point';
}
// Once, when the key for Google's points to stop at is first there: the points kept before it are the middle of the
// house, so they are dropped and looked up again (by the hourly run below and by the app when it opens).
async function newPointsOnce() {
  if (!mapsKey()) return;
  if (!(await kvAdd('geo-stop-points', { at: new Date().toISOString() }))) return;
  await rest('jobs?geo_q=neq.&status=in.(new,scheduled)', { method: 'PATCH', body: { geo_q: '' }, prefer: 'return=minimal' });
}
// the points of the coming jobs that were not looked up yet: the jobs from before the look-up existed, the ones
// whose look-up did not get through, and those dropped above. For up to `ms` at a time; the rest another time.
// deno-lint-ignore no-explicit-any
async function lookUpMissing(g: any, ms: number) {
  const t0 = Date.now(), from = new Date(t0 - 24 * 3600e3).toISOString();
  const rows: Job[] = [
    ...await rest(`jobs?select=*&geo_q=eq.&address=neq.&status=eq.scheduled&starts_at=gte.${from}&order=starts_at&limit=25`),
    ...await rest('jobs?select=*&geo_q=eq.&address=neq.&status=eq.new&order=created_at.desc&limit=10'),
  ];
  let points = 0, asked = 0;
  for (const j of rows) {
    if (Date.now() - t0 > ms) return { ok: true, points, asked, more: true };
    const res = await geoStep(j, g);
    if (res === 'old-script' || res === 'error') return { ok: false, error: res, points, asked };
    if (res !== 'same' && res !== 'none') asked++;
    if (res === 'point' || res === 'point-via') points++;
  }
  return { ok: true, points, asked };
}
// after 30 days the point goes (the database drops it together with the address it was looked up for)
async function dropOldPoints() {
  const before = new Date(Date.now() - 30 * 24 * 3600e3 + 2 * 3600e3).toISOString();
  await rest(`jobs?geo_at=lt.${before}`, { method: 'PATCH', body: { geo_q: '' }, prefer: 'return=minimal' });
}

// the alert for a job added in the system: what, from where, when, where, and who added it
const PUSH_SOURCE: Record<string, string> = { chromagen: 'כרומגן', contractor: 'קבלן', private: 'פרטי', site: 'מהאתר' };
export function addedPush(j: Job, by: string) {
  const src = (PUSH_SOURCE[j.source] || 'עבודה') + (j.source_name ? ` · ${j.source_name}` : '');
  const when = j.starts_at && j.ends_at
    ? `${dayShort(il(Date.parse(j.starts_at)).key)} · ${hm(Date.parse(j.starts_at))}–${hm(Date.parse(j.ends_at))}`
    : 'עוד בלי מועד';
  const lines = [
    `${j.title || 'עבודה'}${j.price ? ` · ₪${Number(j.price).toLocaleString('en-US')}` : ''}`,
    [when, j.city].filter(Boolean).join(' · '),
    by ? `נוספה ע״י ${by}` : '',
  ].filter(Boolean);
  return { title: `עבודה חדשה · ${src} · #${j.ref}`, body: lines.join('\n'), tag: 'job-' + j.id, url: ADMIN + '#job=' + j.id };
}
async function adminName(id: string): Promise<string> {
  if (!/^[0-9a-f-]{36}$/i.test(String(id || ''))) return '';
  const rows = await rest(`admins?select=name&user_id=eq.${id}`);
  return (rows[0] && rows[0].name) || '';
}

// ---------- operations ----------
async function onJob(id: string) {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return { ok: false, error: 'id' };
  const j = await readJob(id);
  if (!j) return { ok: true, skipped: 'gone' };
  const st = await settings();
  const out: Record<string, unknown> = { ok: true };
  // each step on its own: one that fails (a push service, the database, Google) does not stop the ones after it
  const step = async (name: string, run: () => Promise<unknown>) => {
    try { await run(); } catch (e) {
      out[name] = { ok: false, error: String(e).slice(0, 200) };
      console.error(name, id, String(e).slice(0, 300));
    }
  };
  await step('push', () => jobAlert(j, st, out));
  const g = st.gcal || {};
  if (g.enabled && g.url && g.token) await step('gcal', async () => { out.gcal = await gcalSync(id, g); });
  // the point of the address: after the calendar, which is what the admins wait for
  if (g.url && g.token) await step('geo', async () => { out.geo = await geoStep(j, g); });
  // reached from another street: the calendar's copy says so too (eventFor), so it is made again with it
  if (out.geo === 'point-via' && g.enabled && g.token) await step('gcal', async () => { out.gcal = await gcalSync(id, g); });
  return out;
}

// the alert for a new job, once (out.push)
// deno-lint-ignore no-explicit-any
async function jobAlert(j: Job, st: any, out: Record<string, unknown>) {
  const id = j.id;
  const fresh = !j.notified_at && Date.parse(j.created_at) > Date.now() - 30 * 60e3;
  // a job added in the system (Chromagen, a contractor, private): one alert to the phones of the other admin
  if (fresh && j.created_by) {
    const marked = await rest(`jobs?id=eq.${id}&notified_at=is.null&select=id`,
      { method: 'PATCH', body: { notified_at: new Date().toISOString() }, prefer: 'return=representation' });
    if (marked.length && prefs(st).added) out.push = await broadcast(addedPush(j, await adminName(j.created_by)), undefined, j.created_by);
  }
  // a new request from the site: one alert, only while it is fresh
  else if (fresh && j.source === 'site' && j.status === 'new') {
    const marked = await rest(`jobs?id=eq.${id}&notified_at=is.null&select=id`,
      { method: 'PATCH', body: { notified_at: new Date().toISOString() }, prefer: 'return=representation' });
    if (marked.length && prefs(st).site) {
      // at most one alert every 2 minutes: a burst of requests waits for the next alert (or the hourly check)
      const gate = await kvGet('site-push');
      const last = gate && gate.v ? Number(gate.v.at) || 0 : 0, held = gate && gate.v ? Number(gate.v.held) || 0 : 0;
      if (Date.now() - last < PUSH_GAP) {
        await kvPut('site-push', { at: last, held: held + 1 });
        out.push = { ok: true, held: held + 1 };
      } else {
        await kvPut('site-push', { at: Date.now(), held: 0 });
        const days = (j.pref_days || []).map(dayShort).join(' / ');
        const win = ({ morning: 'בוקר', noon: 'צהריים' } as Record<string, string>)[j.pref_window] || '';
        out.push = await broadcast({
          title: `בקשה חדשה מהאתר · #${j.ref}`,
          body: `${j.title || 'בקשה'}${j.price ? ` · ₪${Number(j.price).toLocaleString('en-US')}` : ''}\n${j.city || ''}${days ? ' · ' + days : ''}${win ? ' · ' + win : ''}` +
            (held ? `\nועוד ${held === 1 ? 'בקשה אחת' : held + ' בקשות'} מהדקות האחרונות` : ''),
          tag: 'job-' + j.id,
          url: ADMIN + '#job=' + j.id,
        });
      }
    }
  }
}

async function onHourly() {
  try { await newPointsOnce(); } catch (e) { console.error('points', String(e).slice(0, 200)); }
  try { await dropOldPoints(); } catch (e) { console.error('points', String(e).slice(0, 200)); }
  const st = await settings();
  let out: Record<string, unknown>;
  try { out = await hourlyAlerts(prefs(st)); } catch (e) {
    out = { ok: false, error: String(e).slice(0, 200) };
    console.error('hourly', String(e).slice(0, 300));
  }
  // the calendar copies that did not get through (gcalCatchUp)
  const g = st.gcal || {};
  if (g.enabled && g.url && g.token) {
    try { out.gcal = await gcalCatchUp(g); } catch (e) {
      out.gcal = { ok: false, error: String(e).slice(0, 200) };
      console.error('gcal catch-up', String(e).slice(0, 300));
    }
  }
  // the points of the coming jobs that have none yet, without waiting for the app to open
  if (g.url && g.token) {
    try { out.points = await lookUpMissing(g, 25e3); } catch (e) {
      out.points = { ok: false, error: String(e).slice(0, 200) };
      console.error('points', String(e).slice(0, 300));
    }
  }
  return out;
}
// the alerts of the hour: requests held back during a burst, and in the evening the list for tomorrow
async function hourlyAlerts(pref: ReturnType<typeof prefs>): Promise<Record<string, unknown>> {
  // requests that arrived during a burst and were not announced yet
  const gate = await kvGet('site-push');
  if (gate && gate.v && Number(gate.v.held) > 0 && Date.now() - (Number(gate.v.at) || 0) >= PUSH_GAP) {
    const held = Number(gate.v.held);
    await kvPut('site-push', { at: Date.now(), held: 0 });
    if (pref.site) {
      await broadcast({ title: held === 1 ? 'עוד בקשה חדשה מהאתר' : `עוד ${held} בקשות חדשות מהאתר`, body: 'לחיצה כאן לרשימת הבקשות', tag: 'held', url: ADMIN + '#requests' });
    }
  }
  if (pref.eveningHour < 0) return { ok: true, skipped: 'off' };
  const now = il(Date.now());
  if (now.h !== pref.eveningHour) return { ok: true, skipped: 'hour' };
  if (!(await kvAdd('evening:' + now.key, true))) return { ok: true, skipped: 'sent' };
  await rest(`server_kv?k=like.evening:*&k=lt.evening:${addDays(now.key, -7)}`, { method: 'DELETE' });
  const tk = addDays(now.key, 1);
  const from = new Date(zoned(tk, 0)).toISOString(), to = new Date(zoned(addDays(tk, 1), 0)).toISOString();
  const list = await rest(`jobs?select=title,city,starts_at&status=eq.scheduled&starts_at=gte.${from}&starts_at=lt.${to}&order=starts_at`);
  const waiting = await rest('jobs?select=id&status=eq.new&source=eq.site');
  if (!list.length && !waiting.length) return { ok: true, skipped: 'empty' };
  // deno-lint-ignore no-explicit-any
  const lines = list.map((j: any) => `${hm(Date.parse(j.starts_at))} ${j.city || j.title || ''}`.trim());
  const body = [lines.join(' · '), waiting.length ? `${waiting.length === 1 ? 'בקשה אחת' : waiting.length + ' בקשות'} מהאתר מחכות למועד` : '',
                list.length ? 'לחיצה כאן לשליחת תזכורות בוואטסאפ' : ''].filter(Boolean).join('\n');
  return broadcast({
    title: list.length ? `מחר ${list.length === 1 ? 'עבודה אחת' : list.length + ' עבודות'}` : 'אין עבודות מחר',
    body, tag: 'evening', url: ADMIN + (list.length ? '#tomorrow' : '#requests'),
  });
}

async function onTest(endpoint: string) {
  if (!endpoint) return { ok: false, error: 'endpoint' };
  const rows = await rest(`push_subs?select=endpoint&endpoint=eq.${encodeURIComponent(endpoint)}`);
  if (!rows.length) return { ok: false, error: 'unknown' };
  const last = await kvGet('test_last');
  if (last && Date.now() - Number(last.v) < 20000) return { ok: false, error: 'wait' };
  await kvPut('test_last', Date.now());
  return broadcast({ title: 'ההתראות פועלות', body: 'כך תופיע כאן כל בקשה חדשה מהאתר.', tag: 'test', url: ADMIN }, endpoint);
}

// the caller must be logged in as one of the admins (checked with the caller's own login)
async function isAdmin(req: Request): Promise<boolean> {
  const auth = req.headers.get('authorization') || '';
  if (!/^Bearer\s+\S+/i.test(auth)) return false;
  const apikey = req.headers.get('apikey') || publicKey();
  try {
    const r = await fetch(`${env('SUPABASE_URL')}/rest/v1/rpc/is_admin`, {
      method: 'POST', headers: { apikey, Authorization: auth, 'Content-Type': 'application/json' }, body: '{}',
    });
    return r.ok && (await r.json()) === true;
  } catch (_) {
    return false;
  }
}
// deno-lint-ignore no-explicit-any
async function onGcal(input: any, req: Request) {
  if (!(await isAdmin(req))) return { ok: false, error: 'login' };
  const g = (await settings()).gcal || {};
  if (!g.url || !g.token) return { ok: false, error: 'not-set' };
  if (input.sub === 'ping') return await script(g, { op: 'ping' });
  if (input.sub === 'resync') {
    if (!g.enabled) return { ok: false, error: 'off' };
    const from = new Date(Date.now() - 24 * 3600e3).toISOString();
    const rows = await rest(`jobs?select=id&status=in.(scheduled,done)&starts_at=gte.${from}&order=starts_at&limit=60`);
    let done = 0;
    for (const r of rows) { if ((await gcalSync(r.id, g, true)) === 'synced') done++; }
    return { ok: true, done, of: rows.length };
  }
  // the copies that did not get through, asked by the app when it opens with one missing (the hourly check, now)
  if (input.sub === 'catchup') {
    if (!g.enabled) return { ok: false, error: 'off' };
    return await gcalCatchUp(g);
  }
  // does the script look addresses up? (a script from before 15.11.2026 answers "op"). With an address and a town
  // it also says what Google answered for them and whether that is a point to drive to: for checking the rules above
  if (input.sub === 'geo') {
    const j: Job = { address: String(input.address || 'דיזנגוף 50').slice(0, 120), city: String(input.city || 'תל אביב-יפו').slice(0, 60) };
    const text = geoText(j) || `${j.address}, ${j.city}, ישראל`;
    const r = await script(g, { op: 'geocode', address: text });
    if (!r || !r.ok) return { ok: false, error: (r && r.error) || 'unknown' };
    const point = exactPoint(r, j);
    // and with an address, Google's point to stop at for it, and the road there ('nokey' without the key)
    // deno-lint-ignore no-explicit-any
    let stop: any = mapsKey() ? null : 'nokey';
    // deno-lint-ignore no-explicit-any
    const seen: any = {};
    if (input.address && point && mapsKey()) {
      try { stop = await stopPoint(j, point, text, seen); } catch (e) { stop = { error: String(e).slice(0, 160) }; }
    }
    return { ok: true, found: !!r.found, point, stop, answer: input.address ? r : undefined, google: input.address ? seen : undefined };
  }
  // the points of the coming jobs that were not looked up yet: the jobs from before the look-up existed, and the
  // ones whose look-up did not get through. Up to 40 seconds at a time; the admin screen asks again another time.
  if (input.sub === 'points') return await lookUpMissing(g, 40e3);
  return { ok: false, error: 'sub' };
}

// deno-lint-ignore no-explicit-any
export async function handle(input: any, req: Request) {
  switch (input && input.op) {
    case 'key': return { ok: true, publicKey: (await vapidKeys()).pub };
    case 'job': return await onJob(String(input.id || ''));
    case 'hourly': return await onHourly();
    case 'test': return await onTest(String(input.endpoint || ''));
    case 'gcal': return await onGcal(input, req);
    default: return { ok: false, error: 'op' };
  }
}

// The database's own calls ('job' after a saved change, 'hourly' from pg_cron) do not read the answer, and pg_net
// gives up on a call after 8 seconds. So their work runs in the background (EdgeRuntime.waitUntil) after a quick
// answer: a slow Google cannot cut a run in the middle, before it reached the calendar. What each run did goes to
// the function's log.
const BACKGROUND = new Set(['job', 'hourly']);
// deno-lint-ignore no-explicit-any
export async function serve(req: Request, rt: any = (globalThis as any).EdgeRuntime): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  // deno-lint-ignore no-explicit-any
  let input: any = {};
  try { input = await req.json(); } catch (_) { /* no body */ }
  if (input && BACKGROUND.has(input.op) && rt && typeof rt.waitUntil === 'function') {
    const tag = input.op + (input.op === 'job' ? ' ' + String(input.id || '').slice(0, 36) : '');
    rt.waitUntil(handle(input, req).then(
      (out) => console.log(tag, JSON.stringify(out).slice(0, 600)),
      (e) => console.error(tag, String(e).slice(0, 600)),
    ));
    return Response.json({ ok: true, background: true }, { headers: CORS });
  }
  try {
    return Response.json(await handle(input, req), { headers: CORS });
  } catch (e) {
    console.error(e);
    return Response.json({ ok: false, error: 'server' }, { status: 500, headers: CORS });
  }
}

// deno-lint-ignore no-explicit-any
const D = (globalThis as any).Deno;
if (D && typeof D.serve === 'function') D.serve((req: Request) => serve(req));
