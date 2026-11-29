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
// Earlier windows needed before they are blended into the prediction.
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
  // Times (epoch ms) of readings that dropped to ~0 from a higher reading of
  // this same key: a usage reset. Absent in data written before markers.
  r?: number[]
}

export type Window = {
  kind: string
  resets: number
  samples: Sample[]
  // Reset marker times of every key of the window: earliest of each cluster.
  resetMarks?: number[]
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

// Most reset markers kept per key (the newest).
export const MAX_RESETS_PER_KEY = 20

// Sorted union of marker lists, at most MAX_RESETS_PER_KEY (the newest kept).
export function unionMarks(lists: readonly (readonly number[] | undefined)[]): number[] {
  const all = [...new Set(lists.flatMap(l => l ?? []))].sort((a, b) => a - b)
  return all.slice(-MAX_RESETS_PER_KEY)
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
  const by = new Map<number, { lists: Sample[][]; marks: number[][] }>()
  for (const w of mine) {
    const a = anchor.get(w.resets) ?? w.resets
    const g = by.get(a) ?? { lists: [], marks: [] }
    g.lists.push(w.s)
    if (w.r) g.marks.push(w.r)
    by.set(a, g)
  }
  const len = WINDOW_MS[kind]
  return [...by.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([resets, { lists, marks }]) => {
      const win: Window = { kind, resets, samples: mergeSamples(lists) }
      const rm = clusterMarks(unionMarks(marks), staleMs(len ?? 0))
      if (rm.length > 0) win.resetMarks = rm
      return win
    })
}

// One reset seen by several sessions leaves a marker in each: markers within
// `gap` of the earliest of a cluster are the same reset.
function clusterMarks(sorted: readonly number[], gap: number): number[] {
  const out: number[] = []
  for (const t of sorted) {
    const prev = out[out.length - 1]
    if (prev === undefined || t - prev > gap) out.push(t)
  }
  return out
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
  current:
    | {
        w: Window
        points: Point[]
        elapsed: number
        // The level: the usage the meter stands at.
        pct: number
        // Usage consumed since the window start, resets inside it included.
        used: number
        // Resets found inside the window.
        resets: Reset[]
        // The readings with stale cached ones left out and the level held: the
        // line the chart draws, ending at `pct`.
        clean: Point[]
      }
    | undefined
  // Earlier windows, newest first.
  previous: {
    w: Window
    points: Point[]
    // The same, cleaned: its line ends at `final`.
    clean: Point[]
    final: number
    peak: number
    marks: number[]
    // Epoch ms the window really ended, when that was before its reset time
    // (the next window opened early, after a usage reset); else undefined.
    endedAt?: number
  }[]
  // Epoch ms of the newest reading of the kind, or undefined with none.
  lastReading: number | undefined
  msToReset: number | undefined
  // Current minus the newest earlier window at the same elapsed time.
  paceDelta: number | undefined
  paceAgainst: Window | undefined
  // Linear projection of the current pct to the reset, undefined when too early.
  projected: number | undefined
  // Prediction from recent usage, blended with earlier windows when 2 or more
  // qualify; undefined when too early.
  cone: Cone | undefined
  // The earlier windows alone; undefined when fewer than 2 qualify or too early.
  history: HistoryCone | undefined
}

// One band over elapsed time: centre and edges per x.
type Band = { n: number; mean: number[]; lo: number[]; hi: number[] }

// What earlier windows alone predict (buildCone), without a rate or a hit.
export type HistoryCone = {
  // Earlier windows the cone is built from.
  n: number
  xs: number[]
  mean: number[]
  lo: number[]
  hi: number[]
}

// Pct points per ms.
export type Rates = { lo: number; mid: number; hi: number }

export type Cone = {
  // Earlier windows blended in; 0 means recent usage only.
  n: number
  rate: Rates
  // Elapsed ms from now to the window end, and the centre and band there,
  // clamped to [current pct, 100].
  xs: number[]
  mean: number[]
  lo: number[]
  hi: number[]
  // Elapsed ms at which centre / band edges reach 100, before the reset.
  hit: { mean?: number; lo?: number; hi?: number }
}

// A reset inside a window: a drop to EARLY_ZERO_PCT or lower, from at least
// this many points higher.
export const RESET_DROP_PTS = 10
// Readings looked at either side of one when judging a stale cached value.
export const STALE_AHEAD = 32
// Weight of the recent rate when earlier windows are blended in.
export const RECENT_WEIGHT = 0.5
// The band is never narrower than this share of the middle rate on each side.
export const MIN_BAND_FRACTION = 0.25
// Horizons of the recent rate: base/4, base and 3*base.
export const RATE_BASE_MS: Readonly<Record<string, number>> = {
  five_hour: HOUR,
  seven_day: DAY,
}

// A drop judged stale or a reset may wait this long for the reading that
// settles it (16.8 h of 7 days, 30 min of 5 hours); later than that, a reading
// back at the old level is usage after a reset.
export const RECOVER_FRACTION = 0.1

// Readings this close to one another may include a stale cached value.
function staleMs(lenMs: number): number {
  return lenMs > 0 ? Math.min(30 * 60_000, 0.05 * lenMs) : 30 * 60_000
}

// A window's reset markers as elapsed ms since its start, like pointsOf.
export function marksOf(w: Window): number[] {
  const len = WINDOW_MS[w.kind]
  if (len === undefined) return []
  const start = w.resets - len
  return (w.resetMarks ?? []).map(t => Math.min(len, Math.max(0, t - start)))
}

// What the readings after a drop at i settle at: the lowest reading above
// EARLY_ZERO_PCT within STALE_MS after it, or, with none there, the first
// later one above it, if it comes within RECOVER_FRACTION of the window.
// Near-zero readings are skipped: another stale low and real use just after a
// reset look the same.
function settleAfter(points: readonly Point[], i: number, W: number, R: number): number | undefined {
  const p = points[i]!
  let m: number | undefined
  for (let j = i + 1, k = 0; j < points.length; j++, k++) {
    const q = points[j]!
    const inside = k < STALE_AHEAD && q.x - p.x <= W
    if (!inside && (m !== undefined || q.x - p.x > R)) break
    if (q.pct > EARLY_ZERO_PCT) {
      m = Math.min(m ?? Infinity, q.pct)
      if (!inside) break
    }
  }
  return m
}

// A drop at i from level L: stale (a cached low) or a reset.
function staleDrop(points: readonly Point[], i: number, L: number, W: number, R: number): boolean {
  const p = points[i]!
  const after: number[] = []
  let past = false
  for (let j = i + 1, k = 0; j < points.length; j++, k++) {
    const q = points[j]!
    if (k >= STALE_AHEAD || q.x - p.x > W) {
      past = true
      break
    }
    after.push(q.pct)
  }
  // Usage above the old level just after the drop: there was no reset.
  if (after.some(v => v > L)) return true
  // Everything after it settles back at the old level.
  const settle = settleAfter(points, i, W, R)
  if (settle !== undefined && settle >= L) return true
  // Too soon to tell (nothing after it yet, or readings near the old level
  // still in its stale span): held as stale until a later reading decides.
  if (!past && (after.length === 0 || Math.max(...after) >= L - RESET_DROP_PTS)) return true
  return false
}

// A reset inside a window: when it was read (elapsed ms) and the level it gave back.
export type Reset = { x: number; before: number }

type Walk = { out: Point[]; level: number; resets: Reset[]; levels: Point[] }

// `marks` are the elapsed times (ms) a session recorded a reset at: the first
// low reading at or after one (within W) is a reset, whatever follows it.
function walk(points: readonly Point[], lenMs: number, marks: readonly number[] = []): Walk {
  const W = staleMs(lenMs)
  const R = RECOVER_FRACTION * lenMs
  const n = points.length
  const isReset: boolean[] = []
  const stale: boolean[] = []
  const marked = new Set<number>()
  for (const m of marks) {
    const i = points.findIndex(q => q.x >= m)
    const q = points[i]
    if (q && q.x - m <= W && q.pct <= EARLY_ZERO_PCT) marked.add(i)
  }
  let last: number | undefined // the latest reading that is not a stale low
  for (let i = 0; i < n; i++) {
    const p = points[i]!
    isReset.push(false)
    stale.push(false)
    if (marked.has(i) && last !== undefined) {
      isReset[i] = true
    } else if (p.pct <= EARLY_ZERO_PCT && last !== undefined) {
      // The readings just before it: within STALE_MS, or with none there,
      // those within STALE_MS up to the last one before it.
      let lo = Infinity
      let hi = -Infinity
      const span = (end: number, x: number) => {
        for (let j = end, k = 0; j >= 0 && k < STALE_AHEAD && x - points[j]!.x <= W; j--, k++) {
          if (!stale[j]) {
            lo = Math.min(lo, points[j]!.pct)
            hi = Math.max(hi, points[j]!.pct)
          }
        }
      }
      span(i - 1, p.x)
      if (lo === Infinity) span(last, points[last]!.x)
      if (lo >= p.pct + RESET_DROP_PTS) {
        if (staleDrop(points, i, hi, W, R)) stale[i] = true
        else isReset[i] = true
      }
    }
    if (!stale[i]) last = i
  }
  const out: Point[] = [{ x: 0, pct: 0 }]
  let top = 0
  let peak: number | undefined // the highest level before the latest reset
  let c = 0
  const resets: Reset[] = []
  const levels: Point[] = []
  for (let i = 0; i < n; i++) {
    const p = points[i]!
    if (stale[i]) {
      out.push({ x: p.x, pct: c })
      continue
    }
    // Only a reading after a reset, not above the level before it, can be a
    // cached copy from before the reset (a stale high): its level is the
    // lowest reading just after it within the same segment.
    let v = p.pct
    const copy = isReset[i] || (peak !== undefined && p.pct <= peak)
    let k = 0
    for (let j = i + 1; copy && j < n && !isReset[j] && k < STALE_AHEAD && points[j]!.x - p.x <= W; j++, k++) {
      if (!stale[j]) v = Math.min(v, points[j]!.pct)
    }
    if (isReset[i]) {
      peak = Math.max(peak ?? 0, top)
      resets.push({ x: p.x, before: top })
      top = v
      c += v
    } else {
      // A jump of RESET_DROP_PTS or more to such a level is checked against
      // the next reading too, however late.
      if (copy && v - top >= RESET_DROP_PTS) {
        let j = i + 1
        while (j < n && stale[j]) j++
        if (j < n && !isReset[j]) v = Math.min(v, points[j]!.pct)
      }
      if (v > top) {
        c += v - top
        top = v
      }
    }
    out.push({ x: p.x, pct: c })
    levels.push({ x: p.x, pct: top })
  }
  return { out, level: top, resets, levels }
}

// Cumulative usage consumed since the window start, as (elapsed, points).
// Handles resets inside a window (the pct falls back to ~0; usage counted
// before it stays) and stale cached readings (low or high readings among real
// ones). Starts at the (0, 0) anchor.
export function consumption(
  points: readonly Point[],
  lenMs: number,
  marks: readonly number[] = [],
): Point[] {
  return walk(points, lenMs, marks).out
}

// The current usage, stale readings left out: the level the readings stand at.
export function currentPct(
  points: readonly Point[],
  lenMs: number,
  marks: readonly number[] = [],
): number {
  return walk(points, lenMs, marks).level
}

// The resets inside a window's readings, oldest first.
export function resetsIn(
  points: readonly Point[],
  lenMs: number,
  marks: readonly number[] = [],
): Reset[] {
  return walk(points, lenMs, marks).resets
}

// The readings as the chart draws them: stale cached ones left out, the level
// held between readings, falling at a reset. Its last value is currentPct.
export function levelSeries(
  points: readonly Point[],
  lenMs: number,
  marks: readonly number[] = [],
): Point[] {
  return walk(points, lenMs, marks).levels
}

// Rates of consumption over the last base/4, base and 3*base (each clipped to
// the elapsed time): lowest, middle (median) and highest, in pct per ms.
// A window first seen late (first reading above EARLY_ZERO_PCT) has its first
// reading spread evenly over the time before it, so a short span reaching back
// past that reading is not credited with all of it.
export function recentRates(
  cons: readonly Point[],
  elapsed: number,
  kind: string,
): Rates | undefined {
  const base = RATE_BASE_MS[kind]
  if (base === undefined || !(elapsed > 0)) return undefined
  const now = valueAt(cons, elapsed)
  if (now === undefined) return undefined
  const fx = cons[1]?.x ?? 0
  const fp = cons[1]?.pct ?? 0
  const late = fx > 0 && fp > EARLY_ZERO_PCT
  const at = (x: number) => (late && x < fx ? (fp * x) / fx : (valueAt(cons, x) ?? 0))
  const hs = [...new Set([base / 4, base, 3 * base].map(h => Math.min(h, elapsed)))]
  const rs = hs
    .map(h => (now - at(elapsed - h)) / h)
    .sort((a, b) => a - b)
  const mid =
    rs.length % 2
      ? rs[(rs.length - 1) / 2]!
      : (rs[rs.length / 2 - 1]! + rs[rs.length / 2]!) / 2
  return {
    lo: Math.min(rs[0]!, (1 - MIN_BAND_FRACTION) * mid),
    mid,
    hi: Math.max(rs[rs.length - 1]!, (1 + MIN_BAND_FRACTION) * mid),
  }
}

function gridXs(elapsed: number, lenMs: number, steps: number): number[] {
  const xs: number[] = []
  for (let i = 0; i <= steps; i++) xs.push(elapsed + ((lenMs - elapsed) * i) / steps)
  return xs
}

// Earlier windows' prediction at each x, not clamped. Each earlier window that
// has a value at the current elapsed point predicts
// currentPct + (its value at x - its value now). Centre is their mean, the band
// is mean +/- one (population) standard deviation.
function historyBand(
  pct: number,
  elapsed: number,
  earlier: readonly { points: readonly Point[]; peak: number; marks?: readonly number[] }[],
  xs: readonly number[],
  lenMs: number,
): Band | undefined {
  const base: { points: readonly Point[]; now: number }[] = []
  for (const p of earlier) {
    if (p.peak <= 0) continue
    // No sample yet at this point: usage starts at 0 after a reset, so the
    // window stood at 0, if its first sample is itself a near-zero reading
    // (a window first seen late says nothing about where it stood).
    if (
      valueAt(p.points, elapsed) === undefined &&
      (p.points[0]?.pct ?? 100) > EARLY_ZERO_PCT
    ) {
      continue
    }
    // Usage consumed, so a reset inside that window does not predict a fall.
    const cons = consumption(p.points, lenMs, p.marks)
    base.push({ points: cons, now: valueAt(cons, elapsed) ?? 0 })
  }
  if (base.length < MIN_CONE_WINDOWS) return undefined
  const mean: number[] = []
  const lo: number[] = []
  const hi: number[] = []
  for (const x of xs) {
    const preds = base.map(b => pct + ((valueAt(b.points, x) ?? b.now) - b.now))
    const m = preds.reduce((a, v) => a + v, 0) / preds.length
    const sd = Math.sqrt(preds.reduce((a, v) => a + (v - m) ** 2, 0) / preds.length)
    mean.push(m)
    lo.push(m - sd)
    hi.push(m + sd)
  }
  return { n: base.length, mean, lo, hi }
}

// The earlier windows alone, clamped to [currentPct, 100]. Undefined when too
// early or when fewer than MIN_CONE_WINDOWS windows qualify.
export function buildCone(
  pct: number,
  elapsed: number,
  lenMs: number,
  earlier: readonly { points: readonly Point[]; peak: number; marks?: readonly number[] }[],
  steps: number = CONE_STEPS,
): HistoryCone | undefined {
  if (elapsed < minProjectMs(lenMs)) return undefined
  const xs = gridXs(elapsed, lenMs, steps)
  const b = historyBand(pct, elapsed, earlier, xs, lenMs)
  if (!b) return undefined
  const clamp = (v: number) => Math.min(100, Math.max(pct, v))
  return { n: b.n, xs, mean: b.mean.map(clamp), lo: b.lo.map(clamp), hi: b.hi.map(clamp) }
}

// First x where the (unclamped) values reach `level`, linear between steps,
// only before the end (undefined when the level is first met at the end).
export function hitX(
  xs: readonly number[],
  vs: readonly number[],
  level: number = 100,
): number | undefined {
  const lim = level - 1e-9
  if (vs.length === 0) return undefined
  if (vs[0]! >= lim) return xs[0]
  for (let i = 1; i < xs.length; i++) {
    if (vs[i]! >= lim) {
      const v0 = vs[i - 1]!
      const v1 = vs[i]!
      const f = Math.min(1, (level - v0) / (v1 - v0))
      const x = xs[i - 1]! + f * (xs[i]! - xs[i - 1]!)
      return x < xs[xs.length - 1]! ? x : undefined
    }
  }
  return undefined
}

// The prediction: the recent rate of consumption carried to the reset, blended
// 50/50 with the earlier windows when MIN_CONE_WINDOWS or more qualify.
// Undefined only when too early in the window.
export function forecast(
  pct: number,
  elapsed: number,
  lenMs: number,
  kind: string,
  points: readonly Point[],
  earlier: readonly { points: readonly Point[]; peak: number; marks?: readonly number[] }[],
  steps: number = CONE_STEPS,
  marks: readonly number[] = [],
): Cone | undefined {
  if (elapsed < minProjectMs(lenMs)) return undefined
  const rate = recentRates(consumption(points, lenMs, marks), elapsed, kind)
  if (!rate) return undefined
  const rem = lenMs - elapsed
  // The exact x of each 100% crossing of the recent lines, so the corner is exact.
  const set = new Set(gridXs(elapsed, lenMs, steps))
  for (const r of [rate.lo, rate.mid, rate.hi]) {
    if (r > 0 && pct < 100) {
      const dx = (100 - pct) / r
      if (dx > 0 && dx < rem) set.add(elapsed + dx)
    }
  }
  const xs = [...set].sort((a, b) => a - b)
  const hist = historyBand(pct, elapsed, earlier, xs, lenMs)
  const raw = (r: number, h: number[] | undefined) =>
    xs.map((x, i) => {
      const rec = pct + r * (x - elapsed)
      return h ? RECENT_WEIGHT * rec + (1 - RECENT_WEIGHT) * h[i]! : rec
    })
  const mean = raw(rate.mid, hist?.mean)
  const lo = raw(rate.lo, hist?.lo)
  const hi = raw(rate.hi, hist?.hi)
  const clamp = (v: number) => Math.min(100, Math.max(pct, v))
  const hit: Cone['hit'] = {}
  const hm = hitX(xs, mean)
  const hl = hitX(xs, lo)
  const hh = hitX(xs, hi)
  if (hm !== undefined) hit.mean = hm
  if (hl !== undefined) hit.lo = hl
  if (hh !== undefined) hit.hi = hh
  return {
    n: hist?.n ?? 0,
    rate,
    xs,
    mean: mean.map(clamp),
    lo: lo.map(clamp),
    hi: hi.map(clamp),
    hit,
  }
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

// A linear figure, ">100%" past the limit.
export function fmtLinear(n: number): string {
  return n > 100 ? '>100%' : fmtPct(n)
}

// The level now plus the usage rate so far carried over the time left. `used`
// is the usage consumed since the window start; it exceeds `pct` after a reset.
export function projection(
  pct: number,
  elapsed: number,
  lenMs: number,
  used: number = pct,
): number | undefined {
  if (elapsed < minProjectMs(lenMs)) return undefined
  return Math.round((pct + (used / elapsed) * (lenMs - elapsed)) * 10) / 10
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
    const marks = marksOf(w)
    const pcts = points.map(p => p.pct)
    const peak = pcts.reduce((a, b) => Math.max(a, b), 0)
    // An unused (0%) window is not an earlier window.
    if (peak <= 0) return []
    // Where it ended: the level, not a stale last reading.
    const wk = walk(points, lenMs, marks)
    // A window the next one opened inside of ended there (a usage reset gave
    // a new resetsAt), not at its reset time.
    const next = sorted[sorted.indexOf(w) + 1]?.samples[0]?.t
    const lastT = w.samples[w.samples.length - 1]!.t
    const early =
      next !== undefined && next >= lastT && next > w.resets - lenMs && next < w.resets - 60_000
    return [
      {
        w,
        points,
        clean: wk.levels,
        final: wk.level,
        peak,
        marks,
        ...(early ? { endedAt: next } : {}),
      },
    ]
  })

  let current: Analysis['current']
  let paceDelta: number | undefined
  let paceAgainst: Window | undefined
  let projected: number | undefined
  let cone: Cone | undefined
  let history: HistoryCone | undefined
  if (curW) {
    const points = pointsOf(curW)
    const marks = marksOf(curW)
    const elapsed = Math.min(lenMs, Math.max(0, now - (curW.resets - lenMs)))
    const { out, level: pct, resets, levels } = walk(points, lenMs, marks)
    const used = out[out.length - 1]?.pct ?? 0
    current = { w: curW, points, elapsed, pct, used, resets, clean: levels }
    projected = projection(pct, elapsed, lenMs, used)
    history = buildCone(pct, elapsed, lenMs, previous)
    cone = forecast(pct, elapsed, lenMs, kind, points, previous, CONE_STEPS, marks)
    for (const p of previous) {
      // Usage, not the meter: an earlier reset does not make a window look behind.
      if (valueAt(p.points, elapsed) !== undefined) {
        const v = valueAt(consumption(p.points, lenMs, p.marks), elapsed) ?? 0
        paceDelta = Math.round((used - v) * 10) / 10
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
    lastReading: sorted.reduce<number | undefined>(
      (m, w) => Math.max(m ?? 0, w.samples[w.samples.length - 1]!.t),
      undefined,
    ),
    msToReset: curW ? Math.max(0, curW.resets - now) : undefined,
    paceDelta,
    paceAgainst,
    projected,
    cone,
    history,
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

const r1 = (n: number) => String(Math.round(n * 10) / 10)

// "19h 16m-1d 20h": from the time the high edge reaches 100 to the low edge;
// undefined when the centre does not reach 100 before the reset.
function hitRange(c: Cone, elapsed: number): string | undefined {
  if (c.hit.mean === undefined || c.hit.hi === undefined) return undefined
  const lo = c.hit.lo === undefined ? 'not before reset' : fmtDuration(c.hit.lo - elapsed)
  return `${fmtDuration(c.hit.hi - elapsed)}-${lo}`
}

// Usage is at 100% already: the hit is now.
function reachedNow(c: Cone, elapsed: number): boolean {
  return c.hit.mean !== undefined && c.hit.mean <= elapsed
}

function sourceText(c: Cone): string {
  return c.n > 0
    ? `recent usage and ${c.n} earlier window${c.n === 1 ? '' : 's'}`
    : 'recent usage'
}

function predictionText(c: Cone, elapsed: number): string {
  const end = c.mean.length - 1
  if (reachedNow(c, elapsed)) return `the limit is already reached, from ${sourceText(c)}.`
  const range = hitRange(c, elapsed)
  if (c.hit.mean !== undefined && range !== undefined) {
    return `100% in about ${fmtDuration(c.hit.mean - elapsed)} (range ${range}), from ${sourceText(c)}, so the limit would be hit first.`
  }
  const hit =
    c.hit.mean !== undefined || c.mean[end]! >= 100 ? ', so the limit would be hit first' : ''
  return `${fmtPct(c.mean[end]!)} at reset (range ${r1(c.lo[end]!)}-${fmtPct(c.hi[end]!)}), from ${sourceText(c)}${hit}.`
}

function rateText(r: Rates, kind: string): string {
  const per = kind === 'five_hour' ? HOUR : DAY
  const unit = kind === 'five_hour' ? 'hour' : 'day'
  return `${r1(r.mid * per)} pts/${unit} (range ${r1(r.lo * per)}-${r1(r.hi * per)})`
}

// The resets inside the current window: the latest one's date, and what they
// gave back. Several: the count and the total.
export function resetSummary(
  a: Analysis,
): { count: number; back: number; date: string; value: string; note: string } | undefined {
  const cur = a.current
  const r = cur?.resets[cur.resets.length - 1]
  if (!cur || !r) return undefined
  const count = cur.resets.length
  const back = cur.resets.reduce((t, x) => t + x.before, 0)
  const date = fmtDate(cur.w.resets - a.lenMs + r.x)
  const used = `${r1(cur.used)} pts used this window`
  return count === 1
    ? { count, back, date, value: date, note: `gave back ${r1(back)} pts \u00b7 ${used}` }
    : {
        count,
        back,
        date,
        value: `${count} resets, ${r1(back)} pts back`,
        note: `latest ${date} \u00b7 ${used}`,
      }
}

// Said only when the limit is predicted before the window ends. The API does
// not say whether a usage reset is available, so it is conditional.
function resetHint(c: Cone, again: boolean): string {
  const last = c.mean.length - 1
  const hit = c.hit.mean !== undefined || c.mean[last]! >= 100
  if (!hit) return ''
  const per = c.rate.mid > 0 ? `: ~${fmtDuration(100 / c.rate.mid)} at this rate` : ''
  return `if you have ${again ? 'another' : 'a'} usage reset, using it at the limit refills 100 pts${per}`
}

// The stats shown under the chart, as plain lines.
export function statLines(a: Analysis): string[] {
  const out: string[] = []
  const label = a.kind === 'five_hour' ? '5-hour' : '7-day'
  if (!a.current) {
    out.push(
      a.lastReading === undefined
        ? `No ${label} window is active: no sample since the last reset.`
        : `No ${label} window is active: no reading since ${fmtDate(a.lastReading)}.`,
    )
  } else {
    out.push(
      `Current: ${fmtPct(a.current.pct)} used, ${fmtDuration(a.msToReset ?? 0)} until reset (${fmtDate(a.current.w.resets)}).`,
    )
    const rf = resetSummary(a)
    if (rf) out.push(`Reset: ${rf.value}, ${rf.note}.`)
    if (a.paceDelta !== undefined && a.paceAgainst) {
      const d = a.paceDelta
      const how = d === 0 ? 'level with' : `${fmtPts(d)} pts vs`
      out.push(
        `Pace: ${how} the window that reset ${fmtDate(a.paceAgainst.resets)} at this point.`,
      )
    } else {
      out.push('Pace: no earlier window recorded at this point of the window.')
    }
    const c = a.cone
    const end = c ? c.mean.length - 1 : -1
    if (c && end >= 0) {
      out.push(`Prediction: ${predictionText(c, a.current.elapsed)}`)
      const hint = resetHint(c, a.current.resets.length > 0)
      if (hint) out.push(`Warning: limit hit before reset; ${hint}.`)
      out.push(`Recent rate: ${rateText(c.rate, a.kind)}.`)
      if (a.projected !== undefined) {
        out.push(`Linear projection: ${fmtLinear(a.projected)} at reset at this rate.`)
      }
    } else {
      out.push('Projection: too early in the window to tell.')
    }
  }
  if (a.previous.length === 0) {
    out.push('No earlier windows recorded yet.')
  } else {
    for (const p of a.previous.slice(0, CHART_PREVIOUS + 2)) {
      const when =
        p.endedAt !== undefined ? `reset early ${fmtDate(p.endedAt)}` : `reset ${fmtDate(p.w.resets)}`
      out.push(`Earlier, ${when}: ended at ${fmtPct(p.final)}, peak ${fmtPct(p.peak)}.`)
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
  // `early`: the window ended before its reset time, at `date`.
  earlier: { date: string; final: string; peak: string; early?: boolean }[]
  // Said when there is nothing live to show.
  empty?: string
}

// `warnAt`: the percentage the Warning row is shown at (default 100).
export function paneFacts(a: Analysis, opts: { warnAt?: number } = {}): PaneFacts {
  const warnAt = opts.warnAt ?? 100
  const label = a.kind === 'five_hour' ? '5-hour' : '7-day'
  const earlier = a.previous.slice(0, PANE_EARLIER).map(p => ({
    date: fmtDate(p.endedAt ?? p.w.resets),
    final: fmtPct(p.final),
    peak: fmtPct(p.peak),
    ...(p.endedAt !== undefined ? { early: true } : {}),
  }))
  if (!a.current) {
    return {
      label,
      rows: [],
      earlier,
      empty:
        a.lastReading === undefined
          ? `No ${label} window active`
          : `No ${label} reading since ${fmtDate(a.lastReading)}`,
    }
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
  const c = a.cone
  const end = c ? c.mean.length - 1 : -1
  let hit = false
  if (c && end >= 0) {
    hit =
      warnAt >= 100
        ? c.hit.mean !== undefined || c.mean[end]! >= 100
        : c.mean[end]! >= warnAt - 1e-9
    const src = c.n > 0 ? `recent + ${c.n} windows` : 'recent usage'
    const hm = c.hit.mean
    rows.push(
      reachedNow(c, a.current.elapsed)
        ? { label: 'Prediction', value: 'limit reached', note: src }
        : {
            label: 'Prediction',
            value:
              hm !== undefined
                ? `100% in ${fmtDuration(hm - a.current.elapsed)}`
                : `${fmtPct(c.mean[end]!)} at reset`,
            note: `range ${hitRange(c, a.current.elapsed) ?? `${r1(c.lo[end]!)}-${fmtPct(c.hi[end]!)}`}, ${src}`,
          },
    )
    const unit = a.kind === 'five_hour' ? 'h' : 'day'
    const per = a.kind === 'five_hour' ? HOUR : DAY
    rows.push({
      label: 'Rate',
      value: `${r1(c.rate.mid * per)} pts/${unit}`,
      note: `range ${r1(c.rate.lo * per)}-${r1(c.rate.hi * per)}`,
    })
    if (a.projected !== undefined) {
      rows.push({ label: 'Linear', value: `${fmtLinear(a.projected)} at reset` })
    }
  } else {
    rows.push({ label: 'Prediction', value: 'too early' })
  }
  const rf = resetSummary(a)
  if (rf) rows.push({ label: 'Reset', value: rf.value, note: rf.note })
  if (hit) {
    // The limit itself is still said as such; the level only adds the earlier warning.
    if (warnAt >= 100 || !c || c.hit.mean !== undefined || c.mean[end]! >= 100) {
      rows.push({
        label: 'Warning',
        value: 'Limit hit before reset',
        note: c ? resetHint(c, a.current.resets.length > 0) : undefined,
        warn: true,
      })
    } else {
      const wx = hitX(c.xs, c.mean, warnAt)
      const lvl = `${r1(warnAt)}%`
      rows.push({
        label: 'Warning',
        value: `Over ${lvl} before reset`,
        note:
          wx === undefined
            ? `about ${lvl} at reset`
            : wx <= a.current.elapsed
              ? `${lvl} reached`
              : `about ${lvl} in ${fmtDuration(wx - a.current.elapsed)}`,
        warn: true,
      })
    }
  }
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
