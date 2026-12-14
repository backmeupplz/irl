// IRL API (meetups anywhere in Canada): email-code sign-in, optional names, meetups with an availability grid and
// mapped places to vote on, RSVPs, threaded comments with mentions, email notifications and calendar invites,
// and public share pages + images so links unfurl on X and elsewhere.
import { Database } from 'bun:sqlite'
import { ogImage, sharePage } from './og'

const env = process.env
const ORIGINS = (env.ORIGINS ?? 'https://irl.webly.site,http://localhost:8000').split(',')
export const APP_URL = env.APP_URL ?? 'https://irl.webly.site'
export const PUBLIC_URL = env.PUBLIC_URL ?? 'https://irl-api.borodutch.com'
const SECRET = env.SECRET ?? 'dev-secret' // signs one-click mute links in emails
const DAY = 86_400_000

export const db = new Database(`${env.DATA_DIR ?? '.'}/irl.db`, { create: true, strict: true })
db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL; -- safe with WAL, and writes no longer wait on a disk flush
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS codes (email TEXT PRIMARY KEY, hash TEXT NOT NULL, expires INTEGER NOT NULL, tries INTEGER NOT NULL DEFAULT 0, sent INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, email TEXT NOT NULL, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS users (email TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY, title TEXT NOT NULL, details TEXT NOT NULL DEFAULT '', email TEXT NOT NULL, created INTEGER NOT NULL,
  city TEXT NOT NULL, lat REAL NOT NULL, lon REAL NOT NULL, tz TEXT NOT NULL, time_id INTEGER, place_id INTEGER);
CREATE TABLE IF NOT EXISTS options (id INTEGER PRIMARY KEY, event_id INTEGER NOT NULL REFERENCES events ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('time', 'place')), value TEXT NOT NULL, email TEXT NOT NULL, created INTEGER NOT NULL, UNIQUE (event_id, kind, value));
CREATE TABLE IF NOT EXISTS votes (option_id INTEGER NOT NULL REFERENCES options ON DELETE CASCADE, email TEXT NOT NULL, PRIMARY KEY (option_id, email));
CREATE TABLE IF NOT EXISTS rsvps (event_id INTEGER NOT NULL REFERENCES events ON DELETE CASCADE, email TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('yes', 'maybe', 'no')), PRIMARY KEY (event_id, email));
CREATE TABLE IF NOT EXISTS comments (id INTEGER PRIMARY KEY, event_id INTEGER NOT NULL REFERENCES events ON DELETE CASCADE,
  email TEXT NOT NULL, body TEXT NOT NULL, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS mutes (event_id INTEGER NOT NULL REFERENCES events ON DELETE CASCADE, email TEXT NOT NULL, PRIMARY KEY (event_id, email));
`)
// Added after launch, so existing databases get them too.
const addColumn = (table: string, column: string, type: string) => {
  if (!db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`)
}
addColumn('events', 'days', "TEXT NOT NULL DEFAULT '[]'") // the availability grid: dates (YYYY-MM-DD)…
addColumn('events', 'slots', "TEXT NOT NULL DEFAULT '[]'") // …and times of day (HH:MM)
addColumn('events', 'slug', 'TEXT') // random, for public links and share images
addColumn('options', 'lat', 'REAL')
addColumn('options', 'lon', 'REAL')
addColumn('comments', 'parent_id', 'INTEGER')
addColumn('comments', 'mentions', "TEXT NOT NULL DEFAULT '[]'")
addColumn('users', 'x', "TEXT NOT NULL DEFAULT ''") // X (Twitter) handle, without the @
const newSlug = () => Buffer.from(crypto.getRandomValues(new Uint8Array(8))).toString('base64url').replace(/[-_]/g, '').slice(0, 10).toLowerCase() || newSlug()
for (const { id } of db.query<{ id: number }, []>('SELECT id FROM events WHERE slug IS NULL').all()) db.run('UPDATE events SET slug = ? WHERE id = ?', [newSlug(), id])
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS events_slug ON events (slug)')
// Meetups from before the grid: lay their suggested times out as one, so they show up (and keep their votes) in it.
for (const { id } of db.query<{ id: number }, []>("SELECT id FROM events WHERE days = '[]' AND slots = '[]'").all()) {
  const times = db.query<{ value: string }, [number]>("SELECT value FROM options WHERE event_id = ? AND kind = 'time'").all(id).map((o) => o.value)
  if (times.length) db.run('UPDATE events SET days = ?, slots = ? WHERE id = ?', [JSON.stringify([...new Set(times.map((t) => t.slice(0, 10)))].sort().slice(0, 31)), JSON.stringify([...new Set(times.map((t) => t.slice(11)))].sort().slice(0, 24)), id])
}

const sha = (s: string) => new Bun.CryptoHasher('sha256').update(s).digest('hex')
const sign = (s: string) => new Bun.CryptoHasher('sha256', SECRET).update(s).digest('base64url').slice(0, 22)
const json = (data: unknown, status = 200) => Response.json(data, { status })
const fail = (status: number, error: string) => json({ error }, status)
const text = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '')
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/ // wall time in the event's city, as <input type="datetime-local"> gives it
const DATE = /^\d{4}-\d{2}-\d{2}$/, SLOT = /^([01]\d|2[0-3]):[0-5]\d$/
const MAX_DAYS = 31, MAX_SLOTS = 24, MAX_OPTIONS = 400

// ponytail: in-memory send limits, reset on restart; fine for one replica
const sends = new Map<string, number[]>()
function overLimit(key: string, max: number, windowMs: number) {
  const now = Date.now()
  const hits = (sends.get(key) ?? []).filter((t) => now - t < windowMs)
  hits.push(now)
  sends.set(key, hits)
  return hits.length > max
}

/** Sent mails, kept when Mailgun is not configured (dev and tests). */
export const outbox: { to: string; subject: string; text: string; ics?: string }[] = []
async function mail(to: string, subject: string, body: string, opts: { ics?: string; method?: string; unsubscribe?: string } = {}) {
  if (!env.MAILGUN_API_KEY) {
    outbox.push({ to, subject, text: body, ics: opts.ics })
    if (env.NODE_ENV !== 'test') console.log(`[mail] ${to}: ${subject}`)
    return
  }
  const form = new FormData()
  form.set('from', env.MAIL_FROM ?? 'IRL <irl@mail.borodutch.com>')
  form.set('to', to)
  form.set('subject', subject.replace(/[\r\n]+/g, ' '))
  form.set('text', body)
  if (opts.unsubscribe) {
    form.set('h:List-Unsubscribe', `<${opts.unsubscribe}>`)
    form.set('h:List-Unsubscribe-Post', 'List-Unsubscribe=One-Click')
  }
  if (opts.ics) form.append('attachment', new Blob([opts.ics], { type: `text/calendar; method=${opts.method}; charset=UTF-8` }), 'invite.ics')
  const res = await fetch(`https://api.mailgun.net/v3/${env.MAILGUN_DOMAIN ?? 'mail.borodutch.com'}/messages`, {
    method: 'POST', body: form, headers: { Authorization: `Basic ${btoa(`api:${env.MAILGUN_API_KEY}`)}` },
  })
  if (!res.ok) throw new Error(`mailgun ${res.status} ${await res.text()}`)
}
// Notification mail never blocks or fails a request.
const later = (p: Promise<unknown>) => p.catch((e) => console.error('[mail]', e))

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
  db.run('INSERT OR IGNORE INTO users (email) VALUES (?)', [email])
  const token = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')
  db.run('INSERT INTO sessions (hash, email, created) VALUES (?, ?, ?)', [sha(token), email, Date.now()])
  return json({ token, email, me: uid(email), name: nameOf(email), x: handleOf(email) })
}

const signedIn = (req: Request) => {
  const token = req.headers.get('authorization')?.replace(/^Bearer /, '') ?? ''
  return db.query<{ email: string }, [string, number]>('SELECT email FROM sessions WHERE hash = ? AND created > ?').get(sha(token), Date.now() - 365 * DAY)?.email
}
const nameOf = (email: string) => db.query<{ name: string }, [string]>('SELECT name FROM users WHERE email = ?').get(email)?.name ?? ''
// Other people never see an email: responses key people by uid and label them with their name or a masked address.
export const uid = (email: string) => sign(`user|${email}`).slice(0, 12)
export const mask = (email: string) => email.replace(/^(.).*@/, '$1…@')
const who = (email: string) => nameOf(email) || mask(email)
const handleOf = (email: string) => db.query<{ x: string }, [string]>('SELECT x FROM users WHERE email = ?').get(email)?.x ?? ''
/** Labels (name or masked email) and X handles by uid, for every person a response mentions. */
function names(emails: Iterable<string>) {
  const names: Record<string, string> = {}, handles: Record<string, string> = {}
  for (const e of new Set(emails)) {
    const x = handleOf(e)
    names[uid(e)] = who(e)
    if (x) handles[uid(e)] = x
  }
  return { names, handles }
}
// "@nikita", "x.com/nikita" or "https://twitter.com/nikita" all mean nikita; anything else is dropped
const xHandle = (v: unknown) => {
  const m = text(v, 100).replace(/^https?:\/\/(www\.)?(x|twitter)\.com\//i, '').replace(/^(x|twitter)\.com\//i, '').replace(/^@/, '').replace(/[/?#].*$/, '')
  return /^[A-Za-z0-9_]{1,15}$/.test(m) ? m : ''
}

export type Ev = { id: number; slug: string; title: string; details: string; email: string; created: number; city: string; lat: number; lon: number; tz: string
  time_id: number | null; place_id: number | null; days: string; slots: string }
export type Opt = { id: number; kind: 'time' | 'place'; value: string; email: string; lat: number | null; lon: number | null; votes: string[] }
const byId = (id: number) => db.query<Ev, [number]>('SELECT * FROM events WHERE id = ?').get(id)
export const bySlug = (slug: string) => db.query<Ev, [string]>('SELECT * FROM events WHERE slug = ?').get(slug)
export const optionsOf = (e: Ev) => {
  const options = db.query<Opt, [number]>('SELECT id, kind, value, email, lat, lon FROM options WHERE event_id = ? ORDER BY value').all(e.id)
  for (const o of options) o.votes = db.query<{ email: string }, [number]>('SELECT email FROM votes WHERE option_id = ? ORDER BY rowid').all(o.id).map((v) => v.email)
  return options
}
export const rsvpsOf = (e: Ev) => db.query<{ email: string; status: string }, [number]>('SELECT email, status FROM rsvps WHERE event_id = ? ORDER BY status DESC, rowid').all(e.id)
/** The host's final pick, else the option with the most votes (earliest on a tie). */
export function pick(e: Ev, options: Opt[], kind: 'time' | 'place') {
  const opts = options.filter((o) => o.kind === kind)
  const final = opts.find((o) => o.id === (kind === 'time' ? e.time_id : e.place_id))
  if (final) return { ...final, final: true }
  const best = opts.reduce<Opt | null>((b, o) => (o.votes.length > (b?.votes.length ?? 0) ? o : b), null)
  return best ? { ...best, final: false } : null
}

// ponytail: a few queries per event, fine for a friend group; one joined query if this ever lists hundreds
function full(e: Ev, me: string, withComments: boolean) {
  const options = optionsOf(e), rsvps = rsvpsOf(e)
  const comments = withComments ? db.query<any, [number]>('SELECT id, email, body, created, parent_id, mentions FROM comments WHERE event_id = ? ORDER BY id').all(e.id).map((c) => {
    const mentions: string[] = JSON.parse(c.mentions) // older bodies spell a nameless mention as @their@email
    return { ...c, email: uid(c.email), mentions: mentions.map(uid), body: mentions.reduce((b: string, m) => b.replaceAll(`@${m}`, `@${who(m)}`), c.body) }
  }) : undefined
  return {
    ...e, email: uid(e.email), days: JSON.parse(e.days), slots: JSON.parse(e.slots), comments,
    options: options.map((o) => ({ ...o, email: uid(o.email), votes: o.votes.map(uid) })), rsvps: rsvps.map((r) => ({ ...r, email: uid(r.email) })),
    muted: !!db.query('SELECT 1 FROM mutes WHERE event_id = ? AND email = ?').get(e.id, me),
  }
}
/** Everyone taking part: host, RSVPs, voters, commenters. Mentions and notifications stay inside this set. */
function people(e: Ev) {
  const set = new Set([e.email])
  for (const r of rsvpsOf(e)) set.add(r.email)
  for (const r of db.query<{ email: string }, [number, number]>('SELECT email FROM comments WHERE event_id = ? UNION SELECT v.email FROM votes v JOIN options o ON o.id = v.option_id WHERE o.event_id = ?').all(e.id, e.id)) set.add(r.email)
  return set
}

// A time is one cell of the availability grid; a place is a label with optional map coordinates.
// Suggesting (or ticking an empty grid cell) counts as your vote.
function addOption(eventId: number, kind: unknown, raw: unknown, email: string, coords?: { lat?: unknown; lon?: unknown }) {
  const value = text(raw, 200)
  if ((kind !== 'time' && kind !== 'place') || !value || (kind === 'time' && !TIME.test(value))) return 'That isn’t a valid suggestion'
  const lat = Number(coords?.lat), lon = Number(coords?.lon)
  const pin = kind === 'place' && coords?.lat != null && coords?.lon != null && Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? [lat, lon] : [null, null]
  const count = db.query<{ n: number }, [number]>('SELECT count(*) n FROM options WHERE event_id = ?').get(eventId)!.n
  if (count >= MAX_OPTIONS) return 'This meetup has too many options already'
  db.run('INSERT OR IGNORE INTO options (event_id, kind, value, email, created, lat, lon) VALUES (?, ?, ?, ?, ?, ?, ?)', [eventId, kind, value, email, Date.now(), ...pin])
  const id = db.query<{ id: number }, [number, string, string]>('SELECT id FROM options WHERE event_id = ? AND kind = ? AND value = ?').get(eventId, kind, value)!.id
  db.run('INSERT OR IGNORE INTO votes (option_id, email) VALUES (?, ?)', [id, email])
}
// The grid's axes: sorted, unique, capped.
const axis = (list: unknown, re: RegExp, max: number) => [...new Set([list ?? []].flat().filter((v): v is string => typeof v === 'string' && re.test(v)))].sort().slice(0, max)

// ---- email: notifications, invites, one-click mute ----
export const eventUrl = (e: Ev) => `${APP_URL}/e/${e.slug}`
const muteUrl = (e: Ev, email: string) => `${PUBLIC_URL}/mute?e=${e.slug}&u=${encodeURIComponent(email)}&t=${sign(`${e.slug}|${email}`)}`
const muted = (e: Ev, email: string) => !!db.query('SELECT 1 FROM mutes WHERE event_id = ? AND email = ?').get(e.id, email)
const footer = (e: Ev, email: string) => `\n\n${eventUrl(e)}\n\nStop emails about this meetup: ${muteUrl(e, email)}`
/** Sends unless the person muted the meetup, and caps how much one meetup can send in an hour. */
function notify(e: Ev, to: string, subject: string, body: string, ics?: { text: string; method: string }) {
  if (muted(e, to) || overLimit(`event:${e.id}`, 150, 3_600_000)) return
  later(mail(to, subject, body + footer(e, to), { ics: ics?.text, method: ics?.method, unsubscribe: muteUrl(e, to) }))
}

export const fmtTime = (v: string, opts: Intl.DateTimeFormatOptions = { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) =>
  new Date(`${v}:00Z`).toLocaleString('en-CA', { ...opts, timeZone: 'UTC' }) // wall time stays wall time

// iCalendar text: escape, fold at 75 octets (RFC 5545).
const icsText = (s: string) => s.replace(/\\/g, '\\\\').replace(/[;,]/g, (c) => `\\${c}`).replace(/\r?\n/g, '\\n')
const fold = (line: string) => {
  const bytes = new TextEncoder().encode(line)
  if (bytes.length <= 75) return line
  const parts: string[] = []
  let cur = ''
  for (const ch of line) {
    if (new TextEncoder().encode(cur + ch).length > (parts.length ? 74 : 75)) { parts.push(cur); cur = '' }
    cur += ch
  }
  return [...parts, cur].join('\r\n ')
}
/**
 * A calendar invite (METHOD:REQUEST) or cancellation for one attendee. Times are written as wall time in the city's
 * IANA zone so each calendar resolves the offset with its own, current tz data (the server's can be older).
 * ponytail: no VTIMEZONE block and a fixed 2-hour length; add both if a calendar app mis-reads it
 */
export function ics(e: Ev, time: string, place: Opt | null, email: string, status: string | null, cancel: boolean) {
  const stamp = (d: Date) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '')
  const wall = (v: string) => v.replace(/[-:]/g, '') + '00'
  const end = new Date(new Date(`${time}:00Z`).getTime() + 2 * 3_600_000).toISOString().slice(0, 16)
  const lines = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//IRL//irl.webly.site//EN', `METHOD:${cancel ? 'CANCEL' : 'REQUEST'}`, 'CALSCALE:GREGORIAN',
    'BEGIN:VEVENT', `UID:irl-${e.slug}@irl.webly.site`, `SEQUENCE:${Math.floor(Date.now() / 1000)}`, `DTSTAMP:${stamp(new Date())}`,
    `DTSTART;TZID=${e.tz}:${wall(time)}`, `DTEND;TZID=${e.tz}:${wall(end)}`,
    `SUMMARY:${icsText(e.title)}`, `LOCATION:${icsText(place ? `${place.value}, ${e.city}` : e.city)}`,
    ...(place?.lat != null ? [`GEO:${place.lat};${place.lon}`] : []),
    `DESCRIPTION:${icsText(`${e.details}\n\n${eventUrl(e)}`.trim())}`, `URL:${eventUrl(e)}`,
    'ORGANIZER;CN=IRL:mailto:irl@mail.borodutch.com',
    `ATTENDEE;CN="${(nameOf(email) || email).replace(/["\r\n]/g, '')}";ROLE=REQ-PARTICIPANT;PARTSTAT=${status === 'maybe' ? 'TENTATIVE' : 'ACCEPTED'};RSVP=FALSE:mailto:${email}`,
    `STATUS:${cancel ? 'CANCELLED' : 'CONFIRMED'}`, 'END:VEVENT', 'END:VCALENDAR',
  ]
  return lines.map(fold).join('\r\n') + '\r\n'
}
/** Puts the final time in (or takes it out of) the calendars of the given people, or everyone who is going or maybe. */
function sendInvites(e: Ev, only?: string[], cancel = false) {
  const options = optionsOf(e)
  const time = options.find((o) => o.id === e.time_id)
  if (!time) return
  const place = options.find((o) => o.id === e.place_id) ?? null
  const status = new Map(rsvpsOf(e).map((r) => [r.email, r.status]))
  for (const email of only ?? [...status.keys()].filter((k) => status.get(k) !== 'no')) {
    const st = status.get(email) ?? null, off = cancel || st !== 'yes' && st !== 'maybe'
    const when = fmtTime(time.value), where = place ? `${place.value}, ${e.city}` : e.city
    notify(e, email, off ? `Cancelled: ${e.title}` : `Invitation: ${e.title}, ${when}`,
      off ? `${e.title} on ${when} is off your calendar.` : `${e.title} is on ${when} at ${where}. The invite is attached, so it lands in your calendar.`,
      { text: ics(e, time.value, place, email, st, off), method: off ? 'CANCEL' : 'REQUEST' })
  }
}

function mute(e: Ev, email: string, on: boolean) {
  if (on) db.run('INSERT OR IGNORE INTO mutes (event_id, email) VALUES (?, ?)', [e.id, email])
  else db.run('DELETE FROM mutes WHERE event_id = ? AND email = ?', [e.id, email])
}

async function route(req: Request): Promise<Response> {
  const url = new URL(req.url)
  const { pathname } = url
  const m = req.method
  if (pathname === '/health') return new Response('ok')
  if (pathname === '/robots.txt') return new Response('User-agent: *\nAllow: /\n', { headers: { 'content-type': 'text/plain' } })
  // public: share pages and images (no emails, only what a link preview shows)
  const share = pathname.match(/^\/e\/([a-z0-9]+)$/)
  if (m === 'GET' && share) return sharePage(share[1])
  const og = pathname.match(/^\/og\/([a-z0-9]+)\.png$/)
  if (m === 'GET' && og) return ogImage(og[1])
  if (pathname === '/mute' && (m === 'GET' || m === 'POST')) {
    // GET only asks, so mail scanners that open every link don't mute anyone; the button (and List-Unsubscribe-Post) POSTs
    const e = bySlug(url.searchParams.get('e') ?? ''), u = url.searchParams.get('u') ?? ''
    const page = (body: string, status = 200) => new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Emails about a meetup</title><body style="font:18px/1.5 system-ui;max-width:32em;margin:15vh auto;padding:0 20px">${body}`, { status, headers: { 'content-type': 'text/html; charset=utf-8' } })
    if (!e || sign(`${e.slug}|${u}`) !== url.searchParams.get('t')) return page('<p>This link doesn’t work any more.</p>', 400)
    const title = e.title.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
    if (m === 'GET') return page(`<p>Stop emails about <b>${title}</b>?</p><form method="post"><button style="font:inherit;padding:10px 18px;cursor:pointer">Stop emails</button></form><p><a href="${eventUrl(e)}">Open the meetup</a></p>`)
    mute(e, u, true)
    return page(`<p>You won’t get emails about <b>${title}</b> any more. You can turn them back on from the meetup page.</p><p><a href="${eventUrl(e)}">Open the meetup</a></p>`)
  }

  const body: any = m === 'POST' || m === 'PATCH' ? await req.json().catch(() => ({})) : {}
  if (m === 'POST' && pathname === '/auth/code') return sendCode(req, body)
  if (m === 'POST' && pathname === '/auth/verify') return verifyCode(body)

  const me = signedIn(req)
  if (!me) return fail(401, 'Sign in first')
  if (m === 'POST' && pathname === '/auth/logout') {
    db.run('DELETE FROM sessions WHERE hash = ?', [sha(req.headers.get('authorization')!.replace(/^Bearer /, ''))])
    return json({ ok: true })
  }
  if (pathname === '/me') {
    if (m === 'PATCH') {
      if (text(body.x, 100) && !xHandle(body.x)) return fail(400, 'That doesn’t look like an X handle')
      db.run('INSERT OR IGNORE INTO users (email) VALUES (?)', [me])
      if ('name' in body) db.run('UPDATE users SET name = ? WHERE email = ?', [text(body.name, 60), me])
      if ('x' in body) db.run('UPDATE users SET x = ? WHERE email = ?', [xHandle(body.x), me])
    }
    return json({ email: me, name: nameOf(me), x: handleOf(me) })
  }
  if (m === 'GET' && pathname === '/events') {
    const rows = db.query<Ev, []>('SELECT * FROM events ORDER BY id DESC').all()
    return json({ me: uid(me), email: me, name: nameOf(me), events: rows.map((e) => full(e, me, false)), ...names(rows.flatMap((e) => [e.email, ...people(e)])) })
  }
  if (m === 'POST' && pathname === '/events') {
    const title = text(body.title, 120)
    if (!title) return fail(400, 'Give it a name')
    const city = text(body.city, 120), lat = Number(body.lat), lon = Number(body.lon), tz = text(body.tz, 64)
    // the city comes from Open-Meteo's geocoder in the browser; only its weather and timezone depend on it
    if (!city || !(lat > 41 && lat < 84 && lon > -142 && lon < -52) || !/^America\/[A-Za-z_/]+$/.test(tz)) return fail(400, 'Pick a city in Canada')
    const days = JSON.stringify(axis(body.days, DATE, MAX_DAYS)), slots = JSON.stringify(axis(body.slots, SLOT, MAX_SLOTS))
    const slug = newSlug()
    const id = Number(db.run('INSERT INTO events (title, details, email, created, city, lat, lon, tz, days, slots, slug) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [title, text(body.details, 2000), me, Date.now(), city, lat, lon, tz, days, slots, slug]).lastInsertRowid)
    for (const t of [body.times ?? []].flat().slice(0, 20)) addOption(id, 'time', t, me)
    for (const p of [body.places ?? []].flat().slice(0, 20)) addOption(id, 'place', typeof p === 'object' ? p?.value : p, me, typeof p === 'object' ? p : undefined)
    db.run('INSERT INTO rsvps (event_id, email, status) VALUES (?, ?, ?)', [id, me, 'yes'])
    // one day at one time: nothing to vote on, so that's the time (and the host's calendar gets it)
    const d: string[] = JSON.parse(days), sl: string[] = JSON.parse(slots)
    if (d.length === 1 && sl.length === 1) {
      addOption(id, 'time', `${d[0]}T${sl[0]}`, me)
      db.run("UPDATE events SET time_id = (SELECT id FROM options WHERE event_id = ? AND kind = 'time' AND value = ?) WHERE id = ?", [id, `${d[0]}T${sl[0]}`, id])
      sendInvites(byId(id)!)
    }
    return json({ id, slug })
  }

  const [, kind, key, action] = pathname.split('/')
  const id = Number(key)
  if (kind === 'events') {
    const e = /^\d+$/.test(key) ? byId(id) : bySlug(key) // old links use ids, new ones slugs
    if (!e) return fail(404, 'No such meetup')
    if (m === 'GET' && !action) {
      const event = full(e, me, true)
      const mentioned = db.query<{ mentions: string }, [number]>('SELECT mentions FROM comments WHERE event_id = ?').all(e.id).flatMap((c) => JSON.parse(c.mentions))
      return json({ me: uid(me), email: me, name: nameOf(me), event, ...names([...people(e), me, ...mentioned]) })
    }
    if (m === 'DELETE' && !action) {
      if (e.email !== me) return fail(403, 'Only the host can delete this')
      sendInvites(e, undefined, true)
      db.run('DELETE FROM events WHERE id = ?', [e.id])
      return json({ ok: true })
    }
    if (m === 'PATCH' && !action) { // host picks the final time and place (null undoes it)
      if (e.email !== me) return fail(403, 'Only the host can pick the final time and place')
      const own = (v: unknown, k: string) => (v == null ? null : db.query<{ id: number }, [number, number, string]>('SELECT id FROM options WHERE id = ? AND event_id = ? AND kind = ?').get(Number(v), e.id, k)?.id ?? null)
      if (e.time_id && 'time_id' in body && body.time_id == null) sendInvites(e, undefined, true) // back to voting: take it off calendars
      if ('time_id' in body) db.run('UPDATE events SET time_id = ? WHERE id = ?', [own(body.time_id, 'time'), e.id])
      if ('place_id' in body) db.run('UPDATE events SET place_id = ? WHERE id = ?', [own(body.place_id, 'place'), e.id])
      const next = byId(e.id)!
      if (next.time_id && (next.time_id !== e.time_id || next.place_id !== e.place_id)) sendInvites(next) // new or moved: (re)send
      return json({ ok: true })
    }
    if (m === 'POST' && action === 'options') {
      const error = addOption(e.id, body.kind, body.value, me, body)
      if (error) return fail(400, error)
      return json({ ok: true, id: db.query<{ id: number }, [number, string, string]>('SELECT id FROM options WHERE event_id = ? AND kind = ? AND value = ?').get(e.id, body.kind, text(body.value, 200))!.id })
    }
    if (m === 'POST' && action === 'axes') { // anyone can add a day or a time of day to the grid; the host can take one out
      const days: string[] = JSON.parse(e.days), slots: string[] = JSON.parse(e.slots)
      const remove = body.remove === true
      if (remove && e.email !== me) return fail(403, 'Only the host can remove a day or time')
      const edit = (list: string[], v: unknown, re: RegExp, max: number) => (remove ? list.filter((x) => x !== v) : axis([...list, v], re, max))
      const nextDays = body.day == null ? days : edit(days, body.day, DATE, MAX_DAYS)
      const nextSlots = body.slot == null ? slots : edit(slots, body.slot, SLOT, MAX_SLOTS)
      if (!remove && nextDays.length === days.length && nextSlots.length === slots.length) return fail(400, days.length >= MAX_DAYS || slots.length >= MAX_SLOTS ? 'The grid is full' : 'Already there, or not a valid day or time')
      db.run('UPDATE events SET days = ?, slots = ? WHERE id = ?', [JSON.stringify(nextDays), JSON.stringify(nextSlots), e.id])
      return json({ ok: true })
    }
    if (m === 'POST' && action === 'rsvp') {
      const before = db.query<{ status: string }, [number, string]>('SELECT status FROM rsvps WHERE event_id = ? AND email = ?').get(e.id, me)?.status
      const status = ['yes', 'maybe', 'no'].includes(body.status) ? body.status : null
      if (!status) db.run('DELETE FROM rsvps WHERE event_id = ? AND email = ?', [e.id, me])
      else db.run('INSERT OR REPLACE INTO rsvps (event_id, email, status) VALUES (?, ?, ?)', [e.id, me, status])
      const was = before === 'yes' || before === 'maybe', is = status === 'yes' || status === 'maybe'
      if (is && before !== status) sendInvites(e, [me]) // joined (or yes ↔ maybe): send the invite
      else if (was && !is) sendInvites(e, [me], true) // left: take it off their calendar
      return json({ ok: true })
    }
    if (m === 'POST' && action === 'mute') {
      mute(e, me, body.muted !== false)
      return json({ ok: true })
    }
    if (m === 'POST' && action === 'comments') {
      const c = text(body.body, 2000)
      if (!c) return fail(400, 'Write something first')
      const parent = body.parent_id == null ? null : db.query<{ id: number; email: string; parent_id: number | null }, [number, number]>('SELECT id, email, parent_id FROM comments WHERE id = ? AND event_id = ?').get(Number(body.parent_id), e.id)
      if (body.parent_id != null && !parent) return fail(400, 'That comment is gone')
      const inside = new Map([...people(e)].map((p) => [uid(p), p])) // mentions come in as uids
      const mentions = [...new Set([body.mentions ?? []].flat().map((x) => inside.get(x)))].filter((x): x is string => !!x && x !== me).slice(0, 20)
      const threadRoot = parent ? (parent.parent_id ?? parent.id) : null // replies stay one level deep
      db.run('INSERT INTO comments (event_id, email, body, created, parent_id, mentions) VALUES (?, ?, ?, ?, ?, ?)', [e.id, me, c, Date.now(), threadRoot, JSON.stringify(mentions)])
      // email: everyone going or maybe, the host, the people mentioned and whoever was replied to
      const to = new Set([e.email, ...mentions, ...(parent ? [parent.email] : [])])
      for (const r of rsvpsOf(e)) if (r.status !== 'no') to.add(r.email)
      to.delete(me)
      for (const email of [...to].slice(0, 60)) {
        const why = mentions.includes(email) ? `${who(me)} mentioned you` : parent?.email === email ? `${who(me)} replied to you` : `${who(me)} commented`
        notify(e, email, `${why} on ${e.title}`, `${why} on ${e.title}:\n\n${c}`)
      }
      return json({ ok: true })
    }
  }
  if (kind === 'options' && m === 'POST' && action === 'vote') {
    if (!db.query('SELECT 1 FROM options WHERE id = ?').get(id)) return fail(404, 'No such option')
    // `on` sets it (so quick repeated taps can't flip it the wrong way); without it the vote toggles
    const had = db.run('DELETE FROM votes WHERE option_id = ? AND email = ?', [id, me]).changes
    if (body.on === true || (body.on == null && !had)) db.run('INSERT INTO votes (option_id, email) VALUES (?, ?)', [id, me])
    return json({ ok: true })
  }
  if (kind === 'options' && m === 'DELETE' && !action) { // only places you suggested, and never the final pick (times are grid cells: untick instead)
    const o = db.query<{ email: string; kind: string; event_id: number }, [number]>('SELECT email, kind, event_id FROM options WHERE id = ?').get(id)
    if (!o || o.email !== me || o.kind !== 'place') return fail(403, 'You can only remove places you suggested')
    if (byId(o.event_id)?.place_id === id) return fail(400, 'This is the final place; the host has to undo that first')
    db.run('DELETE FROM options WHERE id = ?', [id])
    return json({ ok: true })
  }
  if (kind === 'comments' && m === 'DELETE' && !action) {
    const gone = db.run('DELETE FROM comments WHERE id = ? AND email = ?', [id, me]).changes
    if (gone) db.run('UPDATE comments SET parent_id = NULL WHERE parent_id = ?', [id]) // its replies stay, as top-level comments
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
  if (!res.headers.has('cache-control')) res.headers.set('cache-control', 'no-store')
  return res
}

if (import.meta.main) {
  Bun.serve({ port: Number(env.PORT ?? 8080), fetch: handle })
  console.log(`irl api on :${env.PORT ?? 8080}`)
}
