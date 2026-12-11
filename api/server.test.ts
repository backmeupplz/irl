// bun test: sign-in codes and the main event flow, against a throwaway database
import { expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'

process.env.DATA_DIR = mkdtempSync(`${tmpdir()}/irl-`)
const { handle, db } = await import('./server')

const sha = (s: string) => new Bun.CryptoHasher('sha256').update(s).digest('hex')
const call = async (method: string, path: string, body?: unknown, token?: string) => {
  const res = await handle(new Request(`http://x${path}`, {
    method, body: body && JSON.stringify(body),
    headers: { 'content-type': 'application/json', origin: 'https://irl.borodutch.com', ...(token && { authorization: `Bearer ${token}` }) },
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
  expect(ev.options.map((o: any) => [o.value, o.votes])).toEqual([['2030-01-10T19:00', ['host@x.co']], ['2030-01-11T19:00', ['guest@x.co']], ['Alibi Room', ['host@x.co']]])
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
  expect([r.status, r.cors]).toEqual([200, 'https://irl.borodutch.com'])
  expect(db.query('SELECT count(*) n FROM options').get()).toEqual({ n: 0 })
})
