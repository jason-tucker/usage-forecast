// The chart as SVG markup. Mid-tone colours only, so it reads on light and dark.
import {
  CHART_PREVIOUS,
  DAY,
  HOUR,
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

// Undefined when the markup would pass the engine's limit.
export function chartSvg(a: Analysis): string | undefined {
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

  // Previous windows, oldest drawn first so the newest sits above, fading with age.
  const prev = a.previous.slice(0, CHART_PREVIOUS)
  for (let i = prev.length - 1; i >= 0; i--) {
    const p = prev[i]!
    const opacity = 0.7 - i * 0.14
    parts.push(
      `<path d="${stepPath(p.points, lenMs, lenMs, px, py)}" fill="none" stroke="${PREV}" stroke-opacity="${num(opacity)}" stroke-width="1.5" stroke-linejoin="round"/>`,
    )
  }
  const newest = prev[0]
  if (newest && newest.points.length > 0) {
    const y = py(newest.final)
    parts.push(
      `<circle cx="${num(px(lenMs))}" cy="${num(y)}" r="3" fill="${PREV}"/>`,
      `<text x="${num(px(lenMs) - 6)}" y="${num(y - 6)}" text-anchor="end" fill="${GRID}">last window last seen ${fmtPct(newest.final)}</text>`,
    )
  }
  const cur = a.current
  // Prediction: faint band and dashed centre from now to the reset.
  if (cur && cur.points.length > 0) {
    const c = a.cone
    if (c && c.xs.length > 1) {
      const top = c.xs.map((x, i) => `${num(px(x))} ${num(py(c.hi[i]!))}`)
      const bottom = c.xs.map((x, i) => `${num(px(x))} ${num(py(c.lo[i]!))}`).reverse()
      const centre = c.xs.map((x, i) => `${num(px(x))} ${num(py(c.mean[i]!))}`)
      parts.push(
        `<path d="M${top.join('L')}L${bottom.join('L')}Z" fill="${CURRENT}" fill-opacity="0.13" stroke="none"/>`,
        `<path d="M${centre.join('L')}" fill="none" stroke="${CURRENT}" stroke-opacity="0.55" stroke-width="1.5" stroke-dasharray="5 4"/>`,
      )
    } else if (a.projected !== undefined) {
      parts.push(
        `<path d="M${num(px(cur.elapsed))} ${num(py(cur.pct))}L${num(px(lenMs))} ${num(py(a.projected))}" fill="none" stroke="${CURRENT}" stroke-opacity="0.55" stroke-width="1.5" stroke-dasharray="5 4"/>`,
      )
    }
  }
  if (cur && cur.points.length > 0) {
    parts.push(
      `<path d="${stepPath(cur.points, lenMs, cur.elapsed, px, py)}" fill="none" stroke="${CURRENT}" stroke-width="3" stroke-linejoin="round"/>`,
    )
    const lastPoint = cur.points[cur.points.length - 1]!
    parts.push(
      `<circle cx="${num(px(Math.max(lastPoint.x, cur.elapsed)))}" cy="${num(py(lastPoint.pct))}" r="4" fill="${CURRENT}"/>`,
    )
  }
  // Legend.
  const predicted =
    !!cur && cur.points.length > 0 && (!!a.cone || a.projected !== undefined)
  parts.push(
    `<line x1="${L}" x2="${L + 18}" y1="10" y2="10" stroke="${CURRENT}" stroke-width="3"/>`,
    `<text x="${L + 24}" y="14" fill="${GRID}">current</text>`,
    `<line x1="${L + 82}" x2="${L + 100}" y1="10" y2="10" stroke="${PREV}" stroke-width="1.5"/>`,
    `<text x="${L + 106}" y="14" fill="${GRID}">previous windows</text>`,
  )
  if (predicted) {
    parts.push(
      `<line x1="${L + 206}" x2="${L + 224}" y1="10" y2="10" stroke="${CURRENT}" stroke-opacity="0.55" stroke-width="1.5" stroke-dasharray="5 4"/>`,
      `<text x="${L + 230}" y="14" fill="${GRID}">prediction</text>`,
    )
  }
  parts.push('</svg>')
  const source = parts.join('')
  return source.length > MAX_SOURCE ? undefined : source
}
