// bun test: sign-in codes and the main event flow, against a throwaway database
import { expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'

process.env.DATA_DIR = mkdtempSync(`${tmpdir()}/irl-`)
const { handle, db, uid } = await import('./server')

const sha = (s: string) => new Bun.CryptoHasher('sha256').update(s).digest('hex')
const call = async (method: string, path: string, body?: unknown, token?: string) => {
  const res = await handle(new Request(`http://x${path}`, {
    method, body: body && JSON.stringify(body),
    headers: { 'content-type': 'application/json', origin: 'https://irl.webly.site', 'cf-connecting-ip': `10.0.0.${Math.floor(Math.random() * 250)}`, ...(token && { authorization: `Bearer ${token}` }) },
  }))
  return { status: res.status, data: await res.json().catch(() => null), cors: res.headers.get('access-control-allow-origin') }
}
const signIn = async (email: string) => {
  expect((await call('POST', '/auth/code', { email })).status).toBe(200)
  db.run('UPDATE codes SET hash = ? WHERE email = ?', [sha('123456'), email.toLowerCase()]) // stand in for the mailed code
  return (await call('POST', '/auth/verify', { email, code: '123456' })).data.token as string
}

test('codes: wrong guesses lock out, right one signs in once', async () => {
  expect((await call('POST', '/auth/code', { email: 'nope' })).status).toBe(400)
  await call('POST', '/auth/code', { email: 'A@b.co' })
  expect((await call('POST', '/auth/code', { email: 'a@b.co' })).status).toBe(429) // resend throttle
  db.run('UPDATE codes SET hash = ? WHERE email = ?', [sha('123456'), 'a@b.co'])
  for (let i = 0; i < 5; i++) expect((await call('POST', '/auth/verify', { email: 'a@b.co', code: '000000' })).data.error).toBe('Wrong code')
  expect((await call('POST', '/auth/verify', { email: 'a@b.co', code: '123456' })).data.error).toMatch(/expired/)
  const t = await signIn('c@d.co')
  expect((await call('GET', '/events', undefined, t)).status).toBe(200)
  expect((await call('POST', '/auth/verify', { email: 'c@d.co', code: '123456' })).status).toBe(400) // single use
  expect((await call('GET', '/events')).status).toBe(401)
  expect((await call('GET', '/events', undefined, 'garbage')).status).toBe(401)
})

test('events: suggest, vote, rsvp, lock in, comment, host-only delete', async () => {
  const host = await signIn('host@x.co')
  const guest = await signIn('guest@x.co')
  expect((await call('POST', '/events', { title: 'Paris', city: 'Paris', lat: 48.8, lon: 2.3, tz: 'Europe/Paris' }, host)).status).toBe(400)
  const { data } = await call('POST', '/events', { title: 'Drinks', city: 'Vancouver, British Columbia', lat: 49.25, lon: -123.12, tz: 'America/Vancouver', times: ['2030-01-10T19:00', 'bad'], places: ['Alibi Room'] }, host)
  await call('POST', `/events/${data.id}/options`, { kind: 'time', value: '2030-01-11T19:00' }, guest)
  let ev = (await call('GET', `/events/${data.id}`, undefined, guest)).data.event
  expect(ev.options.map((o: any) => [o.value, o.votes])).toEqual([['2030-01-10T19:00', [uid('host@x.co')]], ['2030-01-11T19:00', [uid('guest@x.co')]], ['Alibi Room', [uid('host@x.co')]]])
  await call('POST', `/options/${ev.options[0].id}/vote`, {}, guest)
  await call('POST', `/events/${data.id}/rsvp`, { status: 'maybe' }, guest)
  await call('POST', `/events/${data.id}/comments`, { body: 'see you there' }, guest)
  expect((await call('PATCH', `/events/${data.id}`, { time_id: ev.options[0].id }, guest)).status).toBe(403)
  await call('PATCH', `/events/${data.id}`, { time_id: ev.options[0].id, place_id: ev.options[0].id }, host) // place_id of a time option is ignored
  ev = (await call('GET', `/events/${data.id}`, undefined, host)).data.event
  expect([ev.time_id, ev.place_id, ev.options[0].votes.length, ev.rsvps.length, ev.comments[0].body]).toEqual([ev.options[0].id, null, 2, 2, 'see you there'])
  expect((await call('DELETE', `/comments/${ev.comments[0].id}`, undefined, host)).status).toBe(403)
  expect((await call('DELETE', `/events/${data.id}`, undefined, guest)).status).toBe(403)
  const r = await call('DELETE', `/events/${data.id}`, undefined, host)
  expect([r.status, r.cors]).toEqual([200, 'https://irl.webly.site'])
  expect(db.query('SELECT count(*) n FROM options').get()).toEqual({ n: 0 })
})

test('old events (from before the grid) keep their votes and still work', async () => {
  const host = await signIn('old@x.co')
  // the shape the first version wrote: no days/slots/slug columns filled, plain time options
  const id = Number(db.run("INSERT INTO events (title, email, created, city, lat, lon, tz) VALUES ('Old', 'old@x.co', 0, 'Vancouver', 49.25, -123.12, 'America/Vancouver')").lastInsertRowid)
  db.run("INSERT INTO options (event_id, kind, value, email, created) VALUES (?, 'time', '2030-02-01T18:00', 'old@x.co', 0)", [id])
  db.run("INSERT INTO votes (option_id, email) SELECT id, 'old@x.co' FROM options WHERE event_id = ?", [id])
  db.run("INSERT INTO options (event_id, kind, value, email, created) VALUES (?, 'time', '2030-02-03T19:30', 'old@x.co', 0)", [id])
  const fresh = await import(`./server?again`) // a restart runs the migration
  const ev = fresh.db.query<any, [number]>('SELECT days, slots FROM events WHERE id = ?').get(id)
  expect([JSON.parse(ev.days), JSON.parse(ev.slots)]).toEqual([['2030-02-01', '2030-02-03'], ['18:00', '19:30']])
  const got = (await call('GET', `/events/${id}`, undefined, host)).data.event
  expect(got.options.find((o: any) => o.value === '2030-02-01T18:00').votes).toEqual([uid('old@x.co')])
})

test('names, slugs, the grid, places on the map, final pick rules', async () => {
  const host = await signIn('h2@x.co'), guest = await signIn('g2@x.co')
  expect((await call('PATCH', '/me', { name: '  Nikita  ' }, host)).data).toEqual({ email: 'h2@x.co', name: 'Nikita', x: '' })
  expect((await call('PATCH', '/me', { x: 'https://x.com/borodutch?s=21' }, host)).data.x).toBe('borodutch')
  expect((await call('PATCH', '/me', { x: 'not a handle!' }, host)).status).toBe(400)
  expect((await call('GET', '/me', undefined, host)).data).toEqual({ email: 'h2@x.co', name: 'Nikita', x: 'borodutch' })
  const { data } = await call('POST', '/events', { title: 'Hike', city: 'Squamish', lat: 49.7, lon: -123.15, tz: 'America/Vancouver',
    days: ['2030-03-02', '2030-03-01', 'nope', '2030-03-01'], slots: ['10:00', '25:00'], places: [{ value: 'Stawamus Chief', lat: 49.68, lon: -123.15 }, 'Trailhead'] }, host)
  expect(data.slug).toMatch(/^[a-z0-9]{6,10}$/)
  let r = await call('GET', `/events/${data.slug}`, undefined, guest)
  expect([r.data.event.days, r.data.event.slots, r.data.names[uid('h2@x.co')], r.data.handles[uid('h2@x.co')]]).toEqual([['2030-03-01', '2030-03-02'], ['10:00'], 'Nikita', 'borodutch'])
  const chief = r.data.event.options.find((o: any) => o.value === 'Stawamus Chief')
  expect([chief.lat, chief.lon]).toEqual([49.68, -123.15])
  expect((await call('POST', `/events/${data.id}/axes`, { slot: '18:30' }, guest)).status).toBe(200)
  expect((await call('POST', `/events/${data.id}/axes`, { slot: '18:30', remove: true }, guest)).status).toBe(403)
  const cell = await call('POST', `/events/${data.id}/options`, { kind: 'time', value: '2030-03-01T18:30' }, guest) // ticking a cell
  expect(cell.data.id).toBeNumber()
  await call('POST', `/options/${cell.data.id}/vote`, { on: true }, guest) // setting it twice keeps it set
  expect(db.query('SELECT count(*) n FROM votes WHERE option_id = ?').get(cell.data.id)).toEqual({ n: 1 })
  await call('POST', `/options/${cell.data.id}/vote`, { on: false }, guest)
  await call('POST', `/options/${cell.data.id}/vote`, { on: false }, guest)
  expect(db.query('SELECT count(*) n FROM votes WHERE option_id = ?').get(cell.data.id)).toEqual({ n: 0 })
  await call('POST', `/options/${cell.data.id}/vote`, { on: true }, guest)
  r = await call('GET', `/events/${data.id}`, undefined, guest)
  expect(r.data.event.slots).toEqual(['10:00', '18:30'])
  await call('PATCH', `/events/${data.id}`, { place_id: chief.id }, host)
  expect((await call('DELETE', `/options/${chief.id}`, undefined, host)).status).toBe(400) // the final place stays
  const time = r.data.event.options.find((o: any) => o.kind === 'time')
  expect((await call('DELETE', `/options/${time.id}`, undefined, guest)).status).toBe(403) // times are unticked, not deleted
})

test('invites, comment emails, replies, mentions, mute', async () => {
  const { outbox } = await import('./server')
  const host = await signIn('h3@x.co'), guest = await signIn('g3@x.co'), other = await signIn('o3@x.co')
  const { data } = await call('POST', '/events', { title: 'Dinner; with friends', city: 'Toronto', lat: 43.65, lon: -79.38, tz: 'America/Toronto', times: ['2030-04-05T19:00'] }, host)
  await call('POST', `/events/${data.id}/rsvp`, { status: 'yes' }, guest)
  const ev = (await call('GET', `/events/${data.id}`, undefined, host)).data.event
  outbox.length = 0
  await call('PATCH', `/events/${data.id}`, { time_id: ev.options[0].id }, host) // final time: everyone going gets an invite
  expect(outbox.map((m) => m.to).sort()).toEqual(['g3@x.co', 'h3@x.co'])
  const invite = outbox[0].ics!
  expect(invite).toContain('METHOD:REQUEST')
  expect(invite).toContain('DTSTART;TZID=America/Toronto:20300405T190000')
  expect(invite).toContain('DTEND;TZID=America/Toronto:20300405T210000')
  expect(invite).toContain('SUMMARY:Dinner\\; with friends')
  outbox.length = 0
  await call('POST', `/events/${data.id}/rsvp`, { status: 'maybe' }, other) // joining after the pick
  expect([outbox.length, outbox[0]?.to, outbox[0]?.ics?.includes('PARTSTAT=TENTATIVE')]).toEqual([1, 'o3@x.co', true])
  outbox.length = 0
  await call('POST', `/events/${data.id}/rsvp`, { status: 'no' }, other) // leaving: cancel
  expect([outbox.length, outbox[0]?.ics?.includes('METHOD:CANCEL')]).toEqual([1, true])

  outbox.length = 0
  await call('POST', `/events/${data.id}/comments`, { body: 'what time do we meet?' }, guest)
  expect(outbox.map((m) => m.to)).toEqual(['h3@x.co']) // host (going) yes; guest wrote it; other said no
  const first = (await call('GET', `/events/${data.id}`, undefined, host)).data.event.comments[0]
  outbox.length = 0
  expect((await call('POST', `/events/${data.id}/mute`, { muted: true }, host)).status).toBe(200)
  await call('POST', `/events/${data.id}/comments`, { body: '@o3@x.co you coming?', parent_id: first.id, mentions: [uid('o3@x.co'), uid('stranger@x.co')] }, guest)
  expect(outbox.map((m) => m.to)).toEqual(['o3@x.co']) // muted host gets nothing, the mention does
  expect(outbox[0].subject).toContain('mentioned you')
  const mute = outbox[0].text.match(/https:\/\/\S+\/mute\?\S+/)![0].replace(/^https:\/\/[^/]+/, '')
  let res = await handle(new Request(`http://x${mute}`)) // opening the link only asks
  expect([res.status, db.query('SELECT count(*) n FROM mutes WHERE email = ?').get('o3@x.co')]).toEqual([200, { n: 0 }])
  res = await handle(new Request(`http://x${mute}`, { method: 'POST' }))
  expect(res.status).toBe(200)
  res = await handle(new Request(`http://x${mute.replace(/t=[^&]+/, 't=forged')}`, { method: 'POST' }))
  expect(res.status).toBe(400)
  const reply = (await call('GET', `/events/${data.id}`, undefined, other)).data.event
  expect([reply.muted, reply.comments[1].parent_id, reply.comments[1].mentions, reply.comments[1].body]).toEqual([true, first.id, [uid('o3@x.co')], '@o…@x.co you coming?'])

  outbox.length = 0
  await call('POST', `/events/${data.id}/mute`, { muted: false }, host)
  await call('DELETE', `/events/${data.id}`, undefined, host) // gone: off everyone's calendar
  expect(outbox.map((m) => m.to).sort()).toEqual(['g3@x.co', 'h3@x.co'])
  expect(outbox.every((m) => m.ics?.includes('STATUS:CANCELLED'))).toBe(true)
})

test('nobody sees anyone else’s email', async () => {
  const { outbox } = await import('./server')
  const host = await signIn('secret.host@x.co'), guest = await signIn('peek@x.co')
  const { data } = await call('POST', '/events', { title: 'Brunch', city: 'Montreal', lat: 45.5, lon: -73.57, tz: 'America/Toronto', times: ['2030-06-01T11:00'] }, host)
  await call('POST', `/events/${data.id}/rsvp`, { status: 'yes' }, guest)
  outbox.length = 0
  await call('POST', `/events/${data.id}/comments`, { body: 'hi' }, host)
  const seen = JSON.stringify([(await call('GET', '/events', undefined, guest)).data, (await call('GET', `/events/${data.id}`, undefined, guest)).data, outbox.map((m) => m.subject + m.text)])
  expect(seen).not.toContain('secret.host@x.co')
  expect(seen).toContain('s…@x.co')
})

test('public share page and card show no emails', async () => {
  const host = await signIn('h4@x.co')
  const { data } = await call('POST', '/events', { title: 'Climbing', details: 'door code 1234', city: 'Calgary', lat: 51.05, lon: -114.07, tz: 'America/Edmonton' }, host)
  const page = await handle(new Request(`http://x/e/${data.slug}`))
  const html = await page.text()
  expect(page.status).toBe(200)
  expect(html).toContain('<meta name="twitter:card" content="summary_large_image">')
  expect(html).toContain(`/og/${data.slug}.png?v=`)
  expect(html).not.toContain('h4@x.co')
  expect(html).not.toContain('door code')
  const png = await handle(new Request(`http://x/og/${data.slug}.png`))
  expect([png.status, png.headers.get('content-type')]).toEqual([200, 'image/png'])
  expect((await handle(new Request('http://x/e/nosuch'))).status).toBe(404)
  // one day at one time is simply the time: final, and on the host's calendar
  const { outbox } = await import('./server')
  outbox.length = 0
  const one = (await call('POST', '/events', { title: 'Coffee', city: 'Calgary', lat: 51.05, lon: -114.07, tz: 'America/Edmonton', days: ['2030-05-01'], slots: ['09:00'] }, host)).data
  const ev = (await call('GET', `/events/${one.id}`, undefined, host)).data.event
  expect([ev.time_id, ev.options[0].value, outbox.map((m) => m.to)]).toEqual([ev.options[0].id, '2030-05-01T09:00', ['h4@x.co']])
})
