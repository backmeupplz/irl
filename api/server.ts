// IRL API (meetups anywhere in Canada): email-code sign-in, events, suggested times/places with votes, RSVPs, comments.
import { Database } from 'bun:sqlite'

const env = process.env
const ORIGINS = (env.ORIGINS ?? 'https://irl.borodutch.com,http://localhost:8000').split(',')
const DAY = 86_400_000

export const db = new Database(`${env.DATA_DIR ?? '.'}/irl.db`, { create: true, strict: true })
db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS codes (email TEXT PRIMARY KEY, hash TEXT NOT NULL, expires INTEGER NOT NULL, tries INTEGER NOT NULL DEFAULT 0, sent INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, email TEXT NOT NULL, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY, title TEXT NOT NULL, details TEXT NOT NULL DEFAULT '', email TEXT NOT NULL, created INTEGER NOT NULL,
  city TEXT NOT NULL, lat REAL NOT NULL, lon REAL NOT NULL, tz TEXT NOT NULL, time_id INTEGER, place_id INTEGER);
CREATE TABLE IF NOT EXISTS options (id INTEGER PRIMARY KEY, event_id INTEGER NOT NULL REFERENCES events ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('time', 'place')), value TEXT NOT NULL, email TEXT NOT NULL, created INTEGER NOT NULL, UNIQUE (event_id, kind, value));
CREATE TABLE IF NOT EXISTS votes (option_id INTEGER NOT NULL REFERENCES options ON DELETE CASCADE, email TEXT NOT NULL, PRIMARY KEY (option_id, email));
CREATE TABLE IF NOT EXISTS rsvps (event_id INTEGER NOT NULL REFERENCES events ON DELETE CASCADE, email TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('yes', 'maybe', 'no')), PRIMARY KEY (event_id, email));
CREATE TABLE IF NOT EXISTS comments (id INTEGER PRIMARY KEY, event_id INTEGER NOT NULL REFERENCES events ON DELETE CASCADE,
  email TEXT NOT NULL, body TEXT NOT NULL, created INTEGER NOT NULL);
`)

const sha = (s: string) => new Bun.CryptoHasher('sha256').update(s).digest('hex')
const json = (data: unknown, status = 200) => Response.json(data, { status })
const fail = (status: number, error: string) => json({ error }, status)
const text = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '')
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/ // wall time in the event's city, as <input type="datetime-local"> gives it

async function mail(to: string, subject: string, body: string) {
  if (!env.MAILGUN_API_KEY) return console.log(`[mail] ${to}: ${subject}`)
  const form = new FormData()
  form.set('from', env.MAIL_FROM ?? 'IRL <irl@mail.borodutch.com>')
  form.set('to', to)
  form.set('subject', subject)
  form.set('text', body)
  const res = await fetch(`https://api.mailgun.net/v3/${env.MAILGUN_DOMAIN ?? 'mail.borodutch.com'}/messages`, {
    method: 'POST', body: form, headers: { Authorization: `Basic ${btoa(`api:${env.MAILGUN_API_KEY}`)}` },
  })
  if (!res.ok) throw new Error(`mailgun ${res.status} ${await res.text()}`)
}

// ponytail: in-memory per-IP and global send limits, reset on restart; fine for one replica
const sends = new Map<string, number[]>()
function overLimit(key: string, max: number, windowMs: number) {
  const now = Date.now()
  const hits = (sends.get(key) ?? []).filter((t) => now - t < windowMs)
  hits.push(now)
  sends.set(key, hits)
  return hits.length > max
}

async function sendCode(req: Request, body: any) {
  const email = text(body.email, 254).toLowerCase()
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail(400, 'That doesn’t look like an email')
  const last = db.query<{ sent: number }, [string]>('SELECT sent FROM codes WHERE email = ?').get(email)
  if (last && Date.now() - last.sent < 30_000) return fail(429, 'A code was just sent, check your inbox')
  const ip = req.headers.get('cf-connecting-ip') ?? 'unknown'
  if (overLimit(`ip:${ip}`, 10, 3_600_000) || overLimit('all', 300, 3_600_000)) return fail(429, 'Too many codes, try again later')
  const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000).padStart(6, '0')
  db.run('INSERT OR REPLACE INTO codes (email, hash, expires, tries, sent) VALUES (?, ?, ?, 0, ?)', [email, sha(code), Date.now() + 600_000, Date.now()])
  await mail(email, `${code} is your IRL code`, `Your sign-in code is ${code}\n\nIt works for 10 minutes. If you didn't ask for it, ignore this email.`)
  return json({ ok: true })
}

function verifyCode(body: any) {
  const email = text(body.email, 254).toLowerCase()
  const row = db.query<{ hash: string; expires: number; tries: number }, [string]>('SELECT hash, expires, tries FROM codes WHERE email = ?').get(email)
  if (!row || row.expires < Date.now() || row.tries >= 5) return fail(400, 'Code expired, ask for a new one')
  if (sha(text(body.code, 6)) !== row.hash) {
    db.run('UPDATE codes SET tries = tries + 1 WHERE email = ?', [email])
    return fail(400, 'Wrong code')
  }
  db.run('DELETE FROM codes WHERE email = ?', [email])
  const token = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')
  db.run('INSERT INTO sessions (hash, email, created) VALUES (?, ?, ?)', [sha(token), email, Date.now()])
  return json({ token, email })
}

const signedIn = (req: Request) => {
  const token = req.headers.get('authorization')?.replace(/^Bearer /, '') ?? ''
  return db.query<{ email: string }, [string, number]>('SELECT email FROM sessions WHERE hash = ? AND created > ?').get(sha(token), Date.now() - 365 * DAY)?.email
}

type Ev = { id: number; title: string; details: string; email: string; created: number; city: string; lat: number; lon: number; tz: string; time_id: number | null; place_id: number | null }
const getEvent = (id: number) => db.query<Ev, [number]>('SELECT * FROM events WHERE id = ?').get(id)

// ponytail: a few queries per event, fine for a friend group; one joined query if this ever lists hundreds
function full(e: Ev, withComments: boolean) {
  const options = db.query<any, [number]>('SELECT id, kind, value, email FROM options WHERE event_id = ? ORDER BY value').all(e.id)
  for (const o of options) o.votes = db.query<{ email: string }, [number]>('SELECT email FROM votes WHERE option_id = ?').all(o.id).map((v) => v.email)
  return {
    ...e, options,
    rsvps: db.query<any, [number]>('SELECT email, status FROM rsvps WHERE event_id = ? ORDER BY status DESC, email').all(e.id),
    comments: withComments ? db.query<any, [number]>('SELECT id, email, body, created FROM comments WHERE event_id = ? ORDER BY id').all(e.id) : undefined,
  }
}

function addOption(eventId: number, kind: unknown, raw: unknown, email: string) {
  const value = text(raw, 200)
  if ((kind !== 'time' && kind !== 'place') || !value || (kind === 'time' && !TIME.test(value))) return
  db.run('INSERT OR IGNORE INTO options (event_id, kind, value, email, created) VALUES (?, ?, ?, ?, ?)', [eventId, kind, value, email, Date.now()])
  const id = db.query<{ id: number }, [number, string, string]>('SELECT id FROM options WHERE event_id = ? AND kind = ? AND value = ?').get(eventId, kind, value)!.id
  db.run('INSERT OR IGNORE INTO votes (option_id, email) VALUES (?, ?)', [id, email]) // suggesting counts as your vote
}

async function route(req: Request): Promise<Response> {
  const { pathname } = new URL(req.url)
  const m = req.method
  if (pathname === '/health') return new Response('ok')
  const body: any = m === 'POST' || m === 'PATCH' ? await req.json().catch(() => ({})) : {}
  if (m === 'POST' && pathname === '/auth/code') return sendCode(req, body)
  if (m === 'POST' && pathname === '/auth/verify') return verifyCode(body)

  const me = signedIn(req)
  if (!me) return fail(401, 'Sign in first')
  if (m === 'POST' && pathname === '/auth/logout') {
    db.run('DELETE FROM sessions WHERE hash = ?', [sha(req.headers.get('authorization')!.replace(/^Bearer /, ''))])
    return json({ ok: true })
  }
  if (m === 'GET' && pathname === '/events') {
    return json({ me, events: db.query<Ev, []>('SELECT * FROM events ORDER BY id DESC').all().map((e) => full(e, false)) })
  }
  if (m === 'POST' && pathname === '/events') {
    const title = text(body.title, 120)
    if (!title) return fail(400, 'Give it a name')
    const city = text(body.city, 120), lat = Number(body.lat), lon = Number(body.lon), tz = text(body.tz, 64)
    // the city comes from Open-Meteo's geocoder in the browser; only its weather and timezone depend on it
    if (!city || !(lat > 41 && lat < 84 && lon > -142 && lon < -52) || !/^America\/[A-Za-z_/]+$/.test(tz)) return fail(400, 'Pick a city in Canada')
    const id = Number(db.run('INSERT INTO events (title, details, email, created, city, lat, lon, tz) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [title, text(body.details, 2000), me, Date.now(), city, lat, lon, tz]).lastInsertRowid)
    for (const t of [body.times ?? []].flat().slice(0, 20)) addOption(id, 'time', t, me)
    for (const p of [body.places ?? []].flat().slice(0, 20)) addOption(id, 'place', p, me)
    db.run('INSERT INTO rsvps (event_id, email, status) VALUES (?, ?, ?)', [id, me, 'yes'])
    return json({ id })
  }

  const [, kind, rawId, action] = pathname.split('/')
  const id = Number(rawId)
  if (kind === 'events') {
    const e = getEvent(id)
    if (!e) return fail(404, 'No such event')
    if (m === 'GET' && !action) return json({ me, event: full(e, true) })
    if (m === 'DELETE' && !action) {
      if (e.email !== me) return fail(403, 'Only the host can delete this')
      db.run('DELETE FROM events WHERE id = ?', [id])
      return json({ ok: true })
    }
    if (m === 'PATCH' && !action) { // host locks in the time and place (null unlocks)
      if (e.email !== me) return fail(403, 'Only the host can lock this in')
      const own = (v: unknown, k: string) => (v == null ? null : db.query<{ id: number }, [number, number, string]>('SELECT id FROM options WHERE id = ? AND event_id = ? AND kind = ?').get(Number(v), id, k)?.id ?? null)
      if ('time_id' in body) db.run('UPDATE events SET time_id = ? WHERE id = ?', [own(body.time_id, 'time'), id])
      if ('place_id' in body) db.run('UPDATE events SET place_id = ? WHERE id = ?', [own(body.place_id, 'place'), id])
      return json({ ok: true })
    }
    if (m === 'POST' && action === 'options') {
      addOption(id, body.kind, body.value, me)
      return json({ ok: true })
    }
    if (m === 'POST' && action === 'rsvp') {
      if (!['yes', 'maybe', 'no'].includes(body.status)) db.run('DELETE FROM rsvps WHERE event_id = ? AND email = ?', [id, me])
      else db.run('INSERT OR REPLACE INTO rsvps (event_id, email, status) VALUES (?, ?, ?)', [id, me, body.status])
      return json({ ok: true })
    }
    if (m === 'POST' && action === 'comments') {
      const c = text(body.body, 2000)
      if (!c) return fail(400, 'Write something first')
      db.run('INSERT INTO comments (event_id, email, body, created) VALUES (?, ?, ?, ?)', [id, me, c, Date.now()])
      return json({ ok: true })
    }
  }
  if (kind === 'options' && m === 'POST' && action === 'vote') {
    if (!db.query('SELECT 1 FROM options WHERE id = ?').get(id)) return fail(404, 'No such option')
    const had = db.run('DELETE FROM votes WHERE option_id = ? AND email = ?', [id, me]).changes
    if (!had) db.run('INSERT INTO votes (option_id, email) VALUES (?, ?)', [id, me])
    return json({ ok: true })
  }
  if ((kind === 'options' || kind === 'comments') && m === 'DELETE' && !action) {
    const gone = db.run(`DELETE FROM ${kind} WHERE id = ? AND email = ?`, [id, me]).changes
    return gone ? json({ ok: true }) : fail(403, 'You can only delete your own')
  }
  return fail(404, 'Not found')
}

export async function handle(req: Request) {
  const origin = req.headers.get('origin') ?? ''
  const cors: Record<string, string> = ORIGINS.includes(origin)
    ? { 'access-control-allow-origin': origin, 'access-control-allow-headers': 'authorization, content-type', 'access-control-allow-methods': 'GET, POST, PATCH, DELETE', 'access-control-max-age': '86400', vary: 'origin' }
    : {}
  let res: Response
  try {
    res = req.method === 'OPTIONS' ? new Response(null, { status: 204 }) : await route(req)
  } catch (e) {
    console.error(e)
    res = fail(500, 'Something broke, try again')
  }
  for (const [k, v] of Object.entries(cors)) res.headers.set(k, v)
  res.headers.set('cache-control', 'no-store')
  return res
}

if (import.meta.main) {
  Bun.serve({ port: Number(env.PORT ?? 8080), fetch: handle })
  console.log(`irl api on :${env.PORT ?? 8080}`)
}
