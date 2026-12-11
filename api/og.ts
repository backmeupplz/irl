// Public share page and share image for one meetup, so a link pasted into X, Telegram or iMessage unfurls into a card.
// They show only what an invite would: title, city, when, how many are going. Never emails.
// The image is SVG drawn to PNG with resvg; Archivo (OFL, fonts/) is bundled because the container has no fonts.
import { join } from 'node:path'
import { APP_URL, PUBLIC_URL, bySlug, eventUrl, fmtTime, optionsOf, pick, rsvpsOf, type Ev } from './server'

const FONTS = ['Archivo-CondensedHeavy', 'Archivo-Bold', 'Archivo-Regular'].map((f) => join(import.meta.dir, 'fonts', `${f}.ttf`))
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

function facts(e: Ev) {
  const options = optionsOf(e)
  const time = pick(e, options, 'time'), place = pick(e, options, 'place')
  const going = rsvpsOf(e).filter((r) => r.status === 'yes').length
  const days: string[] = JSON.parse(e.days)
  const day = (d: string) => fmtTime(`${d}T00:00`, { month: 'short', day: 'numeric' })
  const when = time?.final ? fmtTime(time.value)
    : days.length ? `Picking a time, ${day(days[0])}${days.length > 1 ? ` – ${day(days.at(-1)!)}` : ''}`
    : time ? `Picking a time, maybe ${fmtTime(time.value)}` : 'Picking a time'
  const where = place?.final ? `${place.value}, ${e.city.split(',')[0]}` : e.city
  return { when, where, going, final: !!time?.final }
}

// Greedy wrap on an average glyph width; the title shrinks until it fits in three lines.
function wrap(text: string, size: number, width: number, em: number) {
  const max = Math.floor(width / (size * em))
  const lines: string[] = []
  for (const word of text.split(/\s+/)) {
    const last = lines.at(-1)
    if (last != null && (last + ' ' + word).length <= max) lines[lines.length - 1] = `${last} ${word}`
    else lines.push(word.length > max ? word.slice(0, max - 1) + '…' : word)
  }
  return lines
}

function svg(e: Ev) {
  const f = facts(e)
  // the title band runs from y=140 to y=450: shrink until every line's cap height fits in it
  let size = 190, lines = wrap(e.title.toUpperCase(), size, 1080, 0.42)
  for (let fit; size > 64 && size > (fit = Math.floor(310 / ((lines.length - 1) * 0.92 + 0.72))); ) lines = wrap(e.title.toUpperCase(), (size = Math.max(64, fit)), 1080, 0.42)
  if (lines.length > 4) lines = [...lines.slice(0, 3), lines[3] + '…']
  const lead = size * 0.92, top = 140 + (310 - ((lines.length - 1) * lead + size * 0.72)) / 2 + size * 0.72
  const line2 = wrap(f.where, 34, 760, 0.55)[0]
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
<rect width="1200" height="630" fill="#f4f3ee"/>
<rect x="60" y="60" width="1080" height="2" fill="#16160f"/>
<text x="60" y="112" font-family="Archivo ExtraCondensed" font-weight="800" font-size="40" letter-spacing="1" fill="#16160f">IRL</text>
<text x="1140" y="112" text-anchor="end" font-family="Archivo" font-size="26" fill="#55554c">Meetups in real life, anywhere in Canada</text>
${lines.map((l, i) => `<text x="56" y="${Math.round(top + i * lead)}" font-family="Archivo ExtraCondensed" font-weight="800" font-size="${size}" fill="#16160f">${esc(l)}</text>`).join('\n')}
<rect x="60" y="476" width="1080" height="2" fill="#16160f"/>
<rect x="60" y="476" width="${f.final ? 180 : 90}" height="8" fill="#e64500"/>
<text x="60" y="532" font-family="Archivo" font-weight="700" font-size="36" fill="#16160f">${esc(f.when)}</text>
<text x="60" y="576" font-family="Archivo" font-size="32" fill="#55554c">${esc(line2)}</text>
<text x="1140" y="560" text-anchor="end" font-family="Archivo ExtraCondensed" font-weight="800" font-size="76" fill="#16160f">${f.going}</text>
<text x="1140" y="590" text-anchor="end" font-family="Archivo" font-size="22" fill="#55554c">going</text>
</svg>`
}
/** Changes whenever the card would, so X and others fetch the new image instead of their cached one. */
const version = (e: Ev) => new Bun.CryptoHasher('sha256').update(svg(e)).digest('hex').slice(0, 10)

export async function ogImage(slug: string) {
  const e = bySlug(slug)
  if (!e) return new Response('Not found', { status: 404 })
  const { Resvg } = await import('@resvg/resvg-js') // native module, loaded on the first card only
  const png = new Resvg(svg(e), { font: { fontFiles: FONTS, loadSystemFonts: false, defaultFontFamily: 'Archivo' } }).render().asPng()
  return new Response(png, { headers: { 'content-type': 'image/png', 'cache-control': 'public, max-age=600' } })
}

export function sharePage(slug: string) {
  const e = bySlug(slug)
  const app = e ? `${APP_URL}/?e=${e.slug}` : APP_URL
  if (!e) return new Response(`<!doctype html><meta http-equiv="refresh" content="0;url=${APP_URL}">`, { status: 404, headers: { 'content-type': 'text/html; charset=utf-8' } })
  const f = facts(e)
  const title = `${e.title} · IRL`
  const desc = `${f.when} · ${f.where} · ${f.going} going${e.details ? ` · ${e.details.replace(/\s+/g, ' ').slice(0, 140)}` : ''}`
  const img = `${PUBLIC_URL}/og/${e.slug}.png?v=${version(e)}`
  const meta = [
    ['property', 'og:type', 'website'], ['property', 'og:site_name', 'IRL'], ['property', 'og:title', title], ['property', 'og:description', desc],
    ['property', 'og:url', eventUrl(e)], ['property', 'og:image', img], ['property', 'og:image:width', '1200'], ['property', 'og:image:height', '630'],
    ['property', 'og:image:alt', `${e.title}: ${f.when}, ${f.where}`],
    ['name', 'twitter:card', 'summary_large_image'], ['name', 'twitter:title', title], ['name', 'twitter:description', desc], ['name', 'twitter:image', img],
    ['name', 'twitter:image:alt', `${e.title}: ${f.when}, ${f.where}`], ['name', 'description', desc],
  ].map(([k, n, v]) => `<meta ${k}="${n}" content="${esc(v)}">`).join('\n')
  // People land in the app; crawlers read the tags above.
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>${esc(title)}</title>
${meta}
<link rel="canonical" href="${esc(eventUrl(e))}">
<meta http-equiv="refresh" content="0;url=${esc(app)}">
<script>location.replace(${JSON.stringify(app)})</script>
</head><body><p><a href="${esc(app)}">${esc(e.title)}</a></p></body></html>`, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=60' } })
}
