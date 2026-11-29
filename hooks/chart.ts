// The chart as SVG markup. Mid-tone colours only, so it reads on light and dark.
import {
  CHART_PREVIOUS,
  DAY,
  HOUR,
  fmtDuration,
  fmtPct,
  type Analysis,
  type Point,
} from './model'

export const W = 560
export const H = 280
const L = 38
const R = 14
const T = 22
const B = 34

const GRID = '#8a8f98'
const CURRENT = '#2f81f7'
const PREV = '#9aa0a8'

const num = (n: number) => String(Math.round(n * 10) / 10)

export const MAX_SOURCE = 120_000
const COLUMNS = 560

// One point per pixel column (the last in it), so a path stays small however
// many samples a window holds.
export function thin(points: readonly Point[], lenMs: number): Point[] {
  const out: Point[] = []
  let lastCol = -1
  for (const p of points) {
    const col = Math.floor((p.x / lenMs) * COLUMNS)
    if (col === lastCol) out[out.length - 1] = p
    else out.push(p)
    lastCol = col
  }
  return out
}

// Step path: usage holds its value until the next sample.
function stepPath(
  points: readonly Point[],
  lenMs: number,
  endX: number | undefined,
  px: (x: number) => number,
  py: (p: number) => number,
): string {
  if (points.length === 0) return ''
  points = thin(points, lenMs)
  let d = ''
  let last = points[0]!
  d += `M${num(px(last.x))} ${num(py(last.pct))}`
  for (const p of points.slice(1)) {
    d += `H${num(px(p.x))}V${num(py(p.pct))}`
    last = p
  }
  if (endX !== undefined && endX > last.x) {
    d += `H${num(px(Math.min(endX, lenMs)))}`
  }
  return d
}

// Label placement: rough boxes for 11 px sans-serif text, enough to keep
// labels off the band and off each other.
export const CHAR_W = 6.2
const ASCENT = 9
const DESCENT = 3
export type Box = { x0: number; x1: number; y0: number; y1: number }
export type Label = { x: number; y: number; anchor: 'start' | 'end'; text: string }

export function labelBox(l: Label): Box {
  const w = l.text.length * CHAR_W
  const x0 = l.anchor === 'start' ? l.x : l.x - w
  return { x0, x1: x0 + w, y0: l.y - ASCENT, y1: l.y + DESCENT }
}

const overlaps = (a: Box, b: Box) => a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1

// The band's y-range (pixels) over [x0, x1], as a box; undefined when the
// band is not there. Edges are straight between vertices, so the extremes
// are at the span's ends or at a vertex inside it.
function bandBox(xs: number[], top: number[], bottom: number[], x0: number, x1: number): Box | undefined {
  if (xs.length < 2) return undefined
  const a = Math.max(x0, xs[0]!)
  const b = Math.min(x1, xs[xs.length - 1]!)
  if (a > b) return undefined
  const at = (v: number[], x: number) => {
    let i = 1
    while (i < xs.length - 1 && xs[i]! < x) i++
    const xa = xs[i - 1]!
    const xb = xs[i]!
    const t = xb > xa ? (x - xa) / (xb - xa) : 0
    return v[i - 1]! + t * (v[i]! - v[i - 1]!)
  }
  const cols = [a, b, ...xs.filter(x => x > a && x < b)]
  return {
    x0: a,
    x1: b,
    y0: Math.min(...cols.map(x => at(top, x))),
    y1: Math.max(...cols.map(x => at(bottom, x))),
  }
}

// The first label that is inside its area and clear of every obstacle; then
// the first clear of the hard obstacles only; then the first candidate.
type Clash = (b: Box) => boolean
function pick(cands: { l: Label; area: Box }[], hard: Clash, soft: Clash): Label {
  const inside = (b: Box, r: Box) => b.x0 >= r.x0 && b.x1 <= r.x1 && b.y0 >= r.y0 && b.y1 <= r.y1
  const fits = (c: { l: Label; area: Box }) => inside(labelBox(c.l), c.area) && !hard(labelBox(c.l))
  return (cands.find(c => fits(c) && !soft(labelBox(c.l))) ?? cands.find(fits) ?? cands[0]!).l
}

const textOf = (l: Label) =>
  `<text x="${num(l.x)}" y="${num(l.y)}" text-anchor="${l.anchor}" fill="${GRID}">${l.text}</text>`

// Undefined when the markup would pass the engine's limit.
// `cone: false` leaves out the prediction; `earlier: false` the earlier windows.
export function chartSvg(
  a: Analysis,
  opts: { cone?: boolean; earlier?: boolean } = {},
): string | undefined {
  const showCone = opts.cone !== false
  const showEarlier = opts.earlier !== false
  const lenMs = a.lenMs
  const px = (x: number) => L + (x / lenMs) * (W - L - R)
  const py = (p: number) => T + (1 - Math.min(100, Math.max(0, p)) / 100) * (H - T - B)
  const parts: string[] = []
  parts.push(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" font-family="sans-serif" font-size="11">`,
  )
  for (const g of [0, 25, 50, 75, 100]) {
    parts.push(
      `<line x1="${L}" x2="${W - R}" y1="${num(py(g))}" y2="${num(py(g))}" stroke="${GRID}" stroke-opacity="0.35"/>`,
      `<text x="${L - 6}" y="${num(py(g) + 4)}" text-anchor="end" fill="${GRID}">${g}%</text>`,
    )
  }
  const stepMs = a.kind === 'five_hour' ? HOUR : DAY
  const unit = a.kind === 'five_hour' ? 'h' : 'd'
  for (let t = 0; t <= lenMs; t += stepMs) {
    parts.push(
      `<line x1="${num(px(t))}" x2="${num(px(t))}" y1="${T}" y2="${H - B}" stroke="${GRID}" stroke-opacity="0.18"/>`,
      `<text x="${num(px(t))}" y="${H - B + 14}" text-anchor="middle" fill="${GRID}">${t / stepMs}${unit}</text>`,
    )
  }
  parts.push(
    `<text x="${(L + W - R) / 2}" y="${H - 6}" text-anchor="middle" fill="${GRID}">time since window start</text>`,
  )

  // Elapsed ms a previous window ended at: its end, or the window's length.
  const endOf = (p: Analysis['previous'][number]) =>
    p.endedAt === undefined ? lenMs : Math.min(lenMs, Math.max(0, p.endedAt - (p.w.resets - lenMs)))
  // Previous windows, oldest drawn first so the newest sits above, fading with age.
  const prev = showEarlier ? a.previous.slice(0, CHART_PREVIOUS) : []
  for (let i = prev.length - 1; i >= 0; i--) {
    const p = prev[i]!
    const opacity = 0.7 - i * 0.14
    // From the cleaned readings, held to where the window really ended, so the
    // line meets the dot at `final`.
    if (p.clean.length > 0) {
      parts.push(
        `<path d="${stepPath(p.clean, lenMs, endOf(p), px, py)}" fill="none" stroke="${PREV}" stroke-opacity="${num(opacity)}" stroke-width="1.5" stroke-linejoin="round"/>`,
      )
    }
  }
  const newest = prev[0]
  if (newest && newest.points.length > 0) {
    parts.push(`<circle cx="${num(px(endOf(newest)))}" cy="${num(py(newest.final))}" r="3" fill="${PREV}"/>`)
  }
  const plot: Box = { x0: L, x1: W - R, y0: T, y1: H - B }
  const labels: Label[] = []
  let bandOver: (x0: number, x1: number) => Box | undefined = () => undefined
  const bandClash: Clash = b => {
    const r = bandOver(b.x0, b.x1)
    return r !== undefined && overlaps(b, r)
  }
  const cur = a.current
  // Prediction: shaded band, thin edges and a dashed centre from now to the
  // reset. A cone with a single x (nothing left to predict) draws nothing.
  const c = cur && cur.points.length > 0 && showCone && a.cone && a.cone.xs.length > 1 ? a.cone : undefined
  if (c) {
    const line = (v: number[]) => c.xs.map((x, i) => `${num(px(x))} ${num(py(v[i]!))}`)
    const top = line(c.hi)
    const bottom = line(c.lo)
    const centre = line(c.mean)
    parts.push(
      `<path d="M${top.join('L')}L${[...bottom].reverse().join('L')}Z" fill="${CURRENT}" fill-opacity="0.13" stroke="none"/>`,
      `<path d="M${top.join('L')}" fill="none" stroke="${CURRENT}" stroke-opacity="0.3" stroke-width="1"/>`,
      `<path d="M${bottom.join('L')}" fill="none" stroke="${CURRENT}" stroke-opacity="0.3" stroke-width="1"/>`,
      `<path d="M${centre.join('L')}" fill="none" stroke="${CURRENT}" stroke-opacity="0.55" stroke-width="1.5" stroke-dasharray="5 4"/>`,
    )
    const bxs = c.xs.map(px)
    const btop = c.hi.map(py)
    const bbottom = c.lo.map(py)
    bandOver = (x0, x1) => bandBox(bxs, btop, bbottom, x0, x1)
    const hit = c.hit.mean
    if (hit !== undefined && cur) {
      const hx = px(hit)
      const y100 = py(100)
      const text = hit <= cur.elapsed ? 'limit reached' : `100% in ~${fmtDuration(hit - cur.elapsed)}`
      parts.push(
        `<line x1="${num(hx)}" x2="${num(hx)}" y1="${num(y100)}" y2="${H - B}" stroke="${CURRENT}" stroke-opacity="0.4" stroke-dasharray="1 3"/>`,
        `<circle cx="${num(hx)}" cy="${num(y100)}" r="3" fill="${CURRENT}"/>`,
      )
      // Beside the marker, just under the 100% line, on whichever side fits;
      // just over the line (clear of the legend) when the band is under it
      // on both sides.
      const top: Box = { x0: L, x1: W - R, y0: 0, y1: T }
      const legend: Box = { x0: L, x1: L + 292, y0: 0, y1: 16 }
      const at = (dx: number, y: number, area: Box) => ({
        l: { x: hx + dx, y, anchor: dx > 0 ? 'start' : 'end', text } as Label,
        area,
      })
      const below = y100 + 14
      const above = y100 - 5
      labels.push(
        pick(
          [at(6, below, plot), at(-6, below, plot), at(6, above, top), at(-6, above, top)],
          b => overlaps(b, legend),
          bandClash,
        ),
      )
    }
  }
  // Usage resets in this window: a dashed vertical marker and a short label,
  // clear of the other labels (hard) and the band (if it can be).
  if (cur) {
    const taken = () => labels.map(labelBox).map(o => ({ x0: o.x0 - 2, x1: o.x1 + 2, y0: o.y0 - 2, y1: o.y1 + 2 }))
    for (const r of cur.resets) {
      const rx = px(Math.min(lenMs, Math.max(0, r.x)))
      parts.push(
        `<line x1="${num(rx)}" x2="${num(rx)}" y1="${T}" y2="${H - B}" stroke="${CURRENT}" stroke-opacity="0.5" stroke-dasharray="4 3"/>`,
      )
      const others = taken()
      const ys = [T + 11, H - B - 6, T + 36, H - B - 30, T + 70, (T + H - B) / 2]
      const cands = ys.flatMap(y => [
        { l: { x: rx + 4, y, anchor: 'start', text: 'reset' } as Label, area: plot },
        { l: { x: rx - 4, y, anchor: 'end', text: 'reset' } as Label, area: plot },
      ])
      labels.push(pick(cands, b => others.some(o => overlaps(b, o)), bandClash))
    }
  }
  // Last window's final value: above or below its dot, else just past the
  // nearest obstacle (band or hit label), the nearest clear spot first.
  if (newest && newest.points.length > 0) {
    const y = py(newest.final)
    const x = px(endOf(newest)) - 6
    const text = `last window ended at ${fmtPct(newest.final)}`
    // other labels, with a 2 px gap kept around them
    const others = labels.map(labelBox).map(o => ({ x0: o.x0 - 2, x1: o.x1 + 2, y0: o.y0 - 2, y1: o.y1 + 2 }))
    const span = labelBox({ x, y, anchor: 'end', text })
    const band = bandOver(span.x0, span.x1)
    const edges = [...others, ...(band ? [band] : [])]
      .flatMap(o => [o.y0 - DESCENT - 1, o.y1 + ASCENT + 1])
      .concat(T + ASCENT, H - B - DESCENT)
      .sort((p, q) => Math.abs(p - 3 - y) - Math.abs(q - 3 - y))
    const ys = [y - 6, y + 14, ...edges]
    labels.push(
      pick(
        ys.map(ly => ({ l: { x, y: ly, anchor: 'end', text } as Label, area: plot })),
        b => others.some(o => overlaps(b, o)),
        bandClash,
      ),
    )
  }
  if (cur && cur.points.length > 0) {
    // Stale cached readings left out: the line ends at the level (cur.pct).
    if (cur.clean.length > 0) {
      parts.push(
        `<path d="${stepPath(cur.clean, lenMs, cur.elapsed, px, py)}" fill="none" stroke="${CURRENT}" stroke-width="3" stroke-linejoin="round"/>`,
      )
    }
    const lastPoint = cur.points[cur.points.length - 1]!
    parts.push(
      `<circle cx="${num(px(Math.max(lastPoint.x, cur.elapsed)))}" cy="${num(py(cur.pct))}" r="4" fill="${CURRENT}"/>`,
    )
  }
  parts.push(...labels.map(textOf))
  // Legend.
  parts.push(
    `<line x1="${L}" x2="${L + 18}" y1="10" y2="10" stroke="${CURRENT}" stroke-width="3"/>`,
    `<text x="${L + 24}" y="14" fill="${GRID}">current</text>`,
  )
  if (showEarlier) {
    parts.push(
      `<line x1="${L + 82}" x2="${L + 100}" y1="10" y2="10" stroke="${PREV}" stroke-width="1.5"/>`,
      `<text x="${L + 106}" y="14" fill="${GRID}">previous windows</text>`,
    )
  }
  if (c) {
    parts.push(
      `<rect x="${L + 206}" y="5" width="18" height="10" fill="${CURRENT}" fill-opacity="0.13"/>`,
      `<line x1="${L + 206}" x2="${L + 224}" y1="10" y2="10" stroke="${CURRENT}" stroke-opacity="0.55" stroke-width="1.5" stroke-dasharray="5 4"/>`,
      `<text x="${L + 230}" y="14" fill="${GRID}">prediction</text>`,
    )
  }
  parts.push('</svg>')
  const source = parts.join('')
  return source.length > MAX_SOURCE ? undefined : source
}
