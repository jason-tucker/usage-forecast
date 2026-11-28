// Pure logic: grouping samples into reset windows, pace and projection math.
// No `$` here, so it is tested directly.

export const HOUR = 3_600_000
export const DAY = 24 * HOUR

// Window lengths of the kinds the pane graphs.
export const WINDOW_MS: Readonly<Record<string, number>> = {
  five_hour: 5 * HOUR,
  seven_day: 7 * DAY,
}

// Windows kept per kind when pruning, the rest of the kinds get the default.
export const KEEP_WINDOWS: Readonly<Record<string, number>> = {
  five_hour: 100,
  seven_day: 52,
}
export const KEEP_DEFAULT = 4
// A sample is about 32 bytes of JSON. A live per-session key holds <= 300
// samples (~10 KB); an ended window is compacted into one key of <= 60 samples
// (~2 KB). Worst case: 100 five-hour + 52 seven-day compacted windows ~ 300 KB,
// plus 100 live per-session keys at 10 KB ~ 1 MB: ~1.3 MB, far under 4 MiB.
export const MAX_SAMPLES_PER_KEY = 300
// Samples kept for a window that has ended.
export const COMPACT_SAMPLES = 60
// X steps of the prediction cone, from now to the reset.
export const CONE_STEPS = 24
// Earlier windows needed before a cone is drawn; fewer fall back to the line.
export const MIN_CONE_WINDOWS = 2
// Previous windows drawn on the chart.
export const CHART_PREVIOUS = 4

export type Sample = { t: number; pct: number }

// What one session wrote under one store key.
export type StoredWindow = {
  kind: string
  // resetsAt, epoch ms rounded to the minute.
  resets: number
  s: Sample[]
}

export type Window = {
  kind: string
  resets: number
  samples: Sample[]
}

export type RateLimitLike = {
  kind: string
  percentUsed: number
  resetsAt?: string
}

// resetsAt can jitter by seconds between responses: a minute is one window.
export function resetMinute(resetsAt: string | undefined): number | undefined {
  if (!resetsAt) return undefined
  const ms = Date.parse(resetsAt)
  if (!Number.isFinite(ms)) return undefined
  return Math.round(ms / 60_000) * 60_000
}

// Reset times of one kind this close are one window (resetsAt jitters).
export const RESET_TOLERANCE_MS = 10 * 60_000

// The stored reset a new one belongs to: the nearest within the tolerance.
export function snapReset(resets: number, known: readonly number[]): number {
  let best = resets
  let bestD = Infinity
  for (const k of known) {
    const d = Math.abs(k - resets)
    if (d <= RESET_TOLERANCE_MS && d < bestD) {
      best = k
      bestD = d
    }
  }
  return best
}

// Groups reset times of one kind that chain within the tolerance into one
// window, named by the latest of them: reset -> window anchor.
export function resetAnchors(resets: readonly number[]): Map<number, number> {
  const distinct = [...new Set(resets)].sort((a, b) => a - b)
  const anchor = new Map<number, number>()
  let group: number[] = []
  const flush = () => {
    const top = group[group.length - 1]
    if (top !== undefined) for (const r of group) anchor.set(r, top)
    group = []
  }
  for (const r of distinct) {
    const prev = group[group.length - 1]
    if (prev !== undefined && r - prev > RESET_TOLERANCE_MS) flush()
    group.push(r)
  }
  flush()
  return anchor
}

export function keyFor(kind: string, resets: number, sid: string): string {
  return `w:${kind}:${resets}:${sid}`
}

export function parseKey(
  key: string,
): { kind: string; resets: number; sid: string } | undefined {
  const m = /^w:([^:]+):(\d+):(.+)$/.exec(key)
  if (!m) return undefined
  return { kind: m[1]!, resets: Number(m[2]), sid: m[3]! }
}

// Shrinks a time-sorted list to at most `max` samples while keeping the
// window's shape: the span from first to last sample is cut into buckets and
// each keeps its highest and its last sample; the first, the last and the
// overall peak always stay. Never drops the start of the window.
export function downsample(list: readonly Sample[], max: number): Sample[] {
  if (list.length <= max || max < 4) return [...list]
  const first = list[0]!
  const last = list[list.length - 1]!
  const span = Math.max(1, last.t - first.t)
  let peak = 0
  list.forEach((s, i) => {
    if (s.pct > list[peak]!.pct) peak = i
  })
  const pick = (buckets: number): number[] => {
    const keep = new Set<number>([0, list.length - 1, peak])
    const hi = new Map<number, number>()
    const tail = new Map<number, number>()
    list.forEach((s, i) => {
      const b = Math.min(buckets - 1, Math.floor(((s.t - first.t) / span) * buckets))
      const h = hi.get(b)
      if (h === undefined || s.pct > list[h]!.pct) hi.set(b, i)
      tail.set(b, i)
    })
    for (const i of hi.values()) keep.add(i)
    for (const i of tail.values()) keep.add(i)
    return [...keep].sort((x, y) => x - y)
  }
  // The most buckets that still fit: a steadily rising window has one sample
  // per bucket (its highest is its last), so it fills nearly all of `max`.
  for (let buckets = max - 3; buckets >= 1; buckets--) {
    const idx = pick(buckets)
    if (idx.length <= max) return idx.map(i => list[i]!)
  }
  return pick(1).slice(0, max).map(i => list[i]!)
}

// Appends a sample to a session's own list, dropping a repeat of the last pct.
// Past the cap the list is downsampled to 80% of it, so that is not redone on
// every append.
export function appendSample(list: Sample[], sample: Sample): Sample[] {
  const last = list[list.length - 1]
  if (last && last.pct === sample.pct) return list
  const next = [...list, sample]
  return next.length > MAX_SAMPLES_PER_KEY
    ? downsample(next, Math.floor(MAX_SAMPLES_PER_KEY * 0.8))
    : next
}

// Merges what several sessions wrote for one window: sorted by time, a pct
// equal to the one before it dropped, the newest sample always kept so the
// line reaches the last reading.
export function mergeSamples(lists: readonly (readonly Sample[])[]): Sample[] {
  const all = lists.flat().sort((a, b) => a.t - b.t)
  const out: Sample[] = []
  for (const s of all) {
    const prev = out[out.length - 1]
    if (prev && prev.pct === s.pct) continue
    out.push(s)
  }
  return out
}

// Groups stored values (one per key) into windows per kind, oldest first.
export function groupWindows(
  stored: readonly StoredWindow[],
  kind: string,
): Window[] {
  const mine = stored.filter(w => w.kind === kind)
  // Resets within the tolerance of one another are one window, named by the
  // latest of them, so keys written before a fix still merge.
  const anchor = resetAnchors(mine.map(w => w.resets))
  const by = new Map<number, Sample[][]>()
  for (const w of mine) {
    const a = anchor.get(w.resets) ?? w.resets
    const lists = by.get(a) ?? []
    lists.push(w.s)
    by.set(a, lists)
  }
  return [...by.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([resets, lists]) => ({
      kind,
      resets,
      samples: mergeSamples(lists),
    }))
}

// Keys to delete so only the newest `keep` used windows of each kind remain.
// A window whose peak is 0 does not count toward `keep`; once it has ended
// (resets <= now) its keys are deleted too. A live 0% window is kept.
export function keysToPrune(
  items: readonly { key: string; peak: number }[],
  now: number,
): string[] {
  const parsed = items.flatMap(it => {
    const p = parseKey(it.key)
    return p ? [{ key: it.key, peak: it.peak, ...p }] : []
  })
  const kinds = new Set(parsed.map(p => p.kind))
  const doomed: string[] = []
  for (const kind of kinds) {
    const mine = parsed.filter(p => p.kind === kind)
    // The same grouping as groupWindows: resets within the tolerance are one.
    const anchor = resetAnchors(mine.map(p => p.resets))
    const at = (p: { resets: number }) => anchor.get(p.resets) ?? p.resets
    const peaks = new Map<number, number>()
    for (const p of mine) {
      peaks.set(at(p), Math.max(peaks.get(at(p)) ?? 0, p.peak))
    }
    const used = [...peaks.entries()]
      .filter(([, peak]) => peak > 0)
      .map(([r]) => r)
      .sort((a, b) => b - a)
    const keep = new Set(used.slice(0, KEEP_WINDOWS[kind] ?? KEEP_DEFAULT))
    for (const [r, peak] of peaks) if (peak === 0 && r > now) keep.add(r)
    for (const p of mine) if (!keep.has(at(p))) doomed.push(p.key)
  }
  return doomed
}

export type Point = { x: number; pct: number }

// A window's samples as (elapsed ms since window start, pct).
export function pointsOf(w: Window): Point[] {
  const len = WINDOW_MS[w.kind]
  if (len === undefined) return []
  const start = w.resets - len
  return w.samples.map(s => ({
    x: Math.min(len, Math.max(0, s.t - start)),
    pct: s.pct,
  }))
}

// Usage at an elapsed time: the last sample at or before it (usage only
// moves when a sample says so). Undefined before the first sample.
export function valueAt(points: readonly Point[], x: number): number | undefined {
  let v: number | undefined
  for (const p of points) {
    if (p.x <= x) v = p.pct
    else break
  }
  return v
}

export type Analysis = {
  kind: string
  lenMs: number
  // The window that has not reset yet, the newest, or undefined.
  current: { w: Window; points: Point[]; elapsed: number; pct: number } | undefined
  // Earlier windows, newest first.
  previous: { w: Window; points: Point[]; final: number; peak: number }[]
  msToReset: number | undefined
  // Current minus the newest earlier window at the same elapsed time.
  paceDelta: number | undefined
  paceAgainst: Window | undefined
  // Linear projection of the current pct to the reset, undefined when too early.
  projected: number | undefined
  // Prediction from earlier windows, undefined when none qualifies or too early.
  cone: Cone | undefined
}

export type Cone = {
  // Earlier windows the cone is built from.
  n: number
  // Elapsed ms from now to the window end, and the centre and band there.
  xs: number[]
  mean: number[]
  lo: number[]
  hi: number[]
}

// Each earlier window that has a value at the current elapsed point predicts
// currentPct + (its value at x - its value now). Centre is their mean, the band
// is mean +/- one (population) standard deviation, both clamped to
// [currentPct, 100]. Undefined when too early or no window qualifies.
export function buildCone(
  pct: number,
  elapsed: number,
  lenMs: number,
  earlier: readonly { points: readonly Point[]; peak: number }[],
  steps: number = CONE_STEPS,
): Cone | undefined {
  if (elapsed < minProjectMs(lenMs)) return undefined
  const base: { points: readonly Point[]; now: number }[] = []
  for (const p of earlier) {
    if (p.peak <= 0) continue
    let v = valueAt(p.points, elapsed)
    // No sample yet at this point: usage starts at 0 after a reset, so the
    // window stood at 0, if its first sample is itself a near-zero reading
    // (a window first seen late says nothing about where it stood).
    if (v === undefined && (p.points[0]?.pct ?? 100) <= EARLY_ZERO_PCT) v = 0
    if (v !== undefined) base.push({ points: p.points, now: v })
  }
  if (base.length < MIN_CONE_WINDOWS) return undefined
  const clamp = (v: number) => Math.min(100, Math.max(pct, v))
  const xs: number[] = []
  const mean: number[] = []
  const lo: number[] = []
  const hi: number[] = []
  for (let i = 0; i <= steps; i++) {
    const x = elapsed + ((lenMs - elapsed) * i) / steps
    const preds = base.map(b => pct + ((valueAt(b.points, x) ?? b.now) - b.now))
    const m = preds.reduce((a, v) => a + v, 0) / preds.length
    const sd = Math.sqrt(preds.reduce((a, v) => a + (v - m) ** 2, 0) / preds.length)
    xs.push(x)
    mean.push(clamp(m))
    lo.push(clamp(m - sd))
    hi.push(clamp(m + sd))
  }
  return { n: base.length, xs, mean, lo, hi }
}

// Needs this much of the window behind it before a prediction is made: at
// least 10 minutes and 5% of the window (15 min of 5 hours, ~8.4 h of 7 days).
export const MIN_PROJECT_MS = 10 * 60_000
export const MIN_PROJECT_FRACTION = 0.05
export function minProjectMs(lenMs: number): number {
  return Math.max(MIN_PROJECT_MS, MIN_PROJECT_FRACTION * lenMs)
}
// A first sample at or below this stands for a window that began at 0.
export const EARLY_ZERO_PCT = 5
// A straight-line limit warning needs this share of the window behind it.
export const WARN_LINEAR_FRACTION = 0.25

// A linear figure, ">100%" past the limit.
export function fmtLinear(n: number): string {
  return n > 100 ? '>100%' : fmtPct(n)
}

export function projection(
  pct: number,
  elapsed: number,
  lenMs: number,
): number | undefined {
  if (elapsed < minProjectMs(lenMs)) return undefined
  return Math.round(((pct * lenMs) / elapsed) * 10) / 10
}

export function analyze(
  windows: readonly Window[],
  kind: string,
  now: number,
): Analysis | undefined {
  const lenMs = WINDOW_MS[kind]
  if (lenMs === undefined) return undefined
  const sorted = [...windows].filter(w => w.samples.length > 0)
  const live = sorted.filter(w => w.resets > now)
  const curW = live[live.length - 1]
  const earlier = sorted.filter(w => w !== curW).reverse()
  const previous = earlier.flatMap(w => {
    const points = pointsOf(w)
    const pcts = points.map(p => p.pct)
    const peak = pcts.reduce((a, b) => Math.max(a, b), 0)
    // An unused (0%) window is not an earlier window.
    if (peak <= 0) return []
    return [{ w, points, final: points[points.length - 1]?.pct ?? 0, peak }]
  })

  let current: Analysis['current']
  let paceDelta: number | undefined
  let paceAgainst: Window | undefined
  let projected: number | undefined
  let cone: Cone | undefined
  if (curW) {
    const points = pointsOf(curW)
    const elapsed = Math.min(lenMs, Math.max(0, now - (curW.resets - lenMs)))
    const pct = points[points.length - 1]?.pct ?? 0
    current = { w: curW, points, elapsed, pct }
    projected = projection(pct, elapsed, lenMs)
    cone = buildCone(pct, elapsed, lenMs, previous)
    for (const p of previous) {
      const v = valueAt(p.points, elapsed)
      if (v !== undefined) {
        paceDelta = Math.round((pct - v) * 10) / 10
        paceAgainst = p.w
        break
      }
    }
  }
  return {
    kind,
    lenMs,
    current,
    previous,
    msToReset: curW ? Math.max(0, curW.resets - now) : undefined,
    paceDelta,
    paceAgainst,
    projected,
    cone,
  }
}

export function fmtDuration(ms: number): string {
  const mins = Math.max(0, Math.round(ms / 60_000))
  const d = Math.floor(mins / 1440)
  const h = Math.floor((mins % 1440) / 60)
  const m = mins % 60
  if (d > 0) return `${d}d ${h}h`
  if (h > 0) return `${h}h ${m}m`
  return `${m}m`
}

export function fmtPct(n: number): string {
  return `${Math.round(n * 10) / 10}%`
}

export function fmtPts(n: number): string {
  const r = Math.round(n * 10) / 10
  return `${r > 0 ? '+' : ''}${r}`
}

// "Nov 14 09:00" in the machine's local time.
export function fmtDate(ms: number): string {
  const d = new Date(ms)
  const mon = [
    'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
    'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
  ][d.getMonth()]
  const p = (n: number) => String(n).padStart(2, '0')
  return `${mon} ${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`
}

// The stats shown under the chart, as plain lines.
export function statLines(a: Analysis): string[] {
  const out: string[] = []
  const label = a.kind === 'five_hour' ? '5-hour' : '7-day'
  if (!a.current) {
    out.push(`No ${label} window is active: no sample since the last reset.`)
  } else {
    out.push(
      `Current: ${fmtPct(a.current.pct)} used, ${fmtDuration(a.msToReset ?? 0)} until reset (${fmtDate(a.current.w.resets)}).`,
    )
    if (a.paceDelta !== undefined && a.paceAgainst) {
      const d = a.paceDelta
      const how = d === 0 ? 'level with' : `${fmtPts(d)} pts vs`
      out.push(
        `Pace: ${how} the window that reset ${fmtDate(a.paceAgainst.resets)} at this point.`,
      )
    } else {
      out.push('Pace: no earlier window recorded at this point of the window.')
    }
    const end = a.cone ? a.cone.mean.length - 1 : -1
    if (a.cone && end >= 0) {
      const c = a.cone
      const r = (n: number) => Math.round(n * 10) / 10
      const hit = c.mean[end]! >= 100 ? ', so the limit would be hit first' : ''
      out.push(
        `Prediction: ${fmtPct(c.mean[end]!)} at reset (range ${r(c.lo[end]!)}-${fmtPct(c.hi[end]!)}, from ${c.n} earlier window${c.n === 1 ? '' : 's'})${hit}.`,
      )
    }
    const lin = a.cone ? 'Linear projection' : 'Projection'
    if (a.projected === undefined) {
      if (!a.cone) out.push('Projection: too early in the window to tell.')
    } else if (
      a.projected >= 100 &&
      !a.cone &&
      a.current.elapsed >= WARN_LINEAR_FRACTION * a.lenMs
    ) {
      out.push(
        `Projection: ${fmtLinear(a.projected)} at reset at this rate, so the limit would be hit first.`,
      )
    } else {
      out.push(`${lin}: ${fmtLinear(a.projected)} at reset at this rate.`)
    }
  }
  if (a.previous.length === 0) {
    out.push('No earlier windows recorded yet.')
  } else {
    for (const p of a.previous.slice(0, CHART_PREVIOUS + 2)) {
      out.push(
        `Earlier, reset ${fmtDate(p.w.resets)}: last seen at ${fmtPct(p.final)}, peak ${fmtPct(p.peak)}.`,
      )
    }
  }
  return out
}

export const PANE_EARLIER = 5

export type PaneRow = {
  label: string
  value: string
  note?: string
  warn?: boolean
}

// What the pane shows, as short label/value pieces (no sentences).
export type PaneFacts = {
  label: string
  // Header: current usage and time to reset; absent with no live window.
  current?: { pct: string; toReset: string; resetAt: string }
  rows: PaneRow[]
  // Earlier used windows, newest first, at most PANE_EARLIER.
  earlier: { date: string; final: string; peak: string }[]
  // Said when there is nothing live to show.
  empty?: string
}

export function paneFacts(a: Analysis): PaneFacts {
  const label = a.kind === 'five_hour' ? '5-hour' : '7-day'
  const earlier = a.previous.slice(0, PANE_EARLIER).map(p => ({
    date: fmtDate(p.w.resets),
    final: fmtPct(p.final),
    peak: fmtPct(p.peak),
  }))
  if (!a.current) {
    return { label, rows: [], earlier, empty: `No ${label} window active` }
  }
  const rows: PaneRow[] = []
  if (a.paceDelta !== undefined && a.paceAgainst) {
    const d = a.paceDelta
    rows.push({
      label: 'Pace',
      value: d === 0 ? 'level' : `${fmtPts(d)} pts`,
      note: `vs ${fmtDate(a.paceAgainst.resets)}`,
    })
  } else {
    rows.push({
      label: 'Pace',
      value: 'n/a',
      note: a.previous.length > 0 ? 'no earlier window at this point' : 'no earlier window yet',
    })
  }
  const r = (n: number) => String(Math.round(n * 10) / 10)
  const c = a.cone
  const end = c ? c.mean.length - 1 : -1
  let hit = false
  if (c && end >= 0) {
    hit = c.mean[end]! >= 100
    rows.push({
      label: 'Prediction',
      value: `${fmtPct(c.mean[end]!)} at reset`,
      note: `range ${r(c.lo[end]!)}-${fmtPct(c.hi[end]!)}, ${c.n} windows`,
    })
    if (a.projected !== undefined) {
      rows.push({ label: 'Linear', value: `${fmtLinear(a.projected)} at reset` })
    }
  } else if (a.projected !== undefined) {
    hit = a.projected >= 100 && a.current.elapsed >= WARN_LINEAR_FRACTION * a.lenMs
    rows.push({
      label: 'Prediction',
      value: `${fmtLinear(a.projected)} at reset`,
      note: 'linear',
    })
  } else {
    rows.push({ label: 'Prediction', value: 'too early' })
  }
  if (hit) rows.push({ label: 'Warning', value: 'Limit hit before reset', warn: true })
  return {
    label,
    current: {
      pct: fmtPct(a.current.pct),
      toReset: fmtDuration(a.msToReset ?? 0),
      resetAt: fmtDate(a.current.w.resets),
    },
    rows,
    earlier,
  }
}
