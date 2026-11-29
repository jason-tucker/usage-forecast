// Reads and writes samples in `$.store`. Each session writes only keys of its
// own (`w:<kind>:<resets>:<sid>`), so sessions running at once never overwrite
// each other; the pane merges every key of a window when it draws.
import type { EngineInterface } from 'claude-code'
import {
  appendSample,
  downsample,
  keyFor,
  keysToPrune,
  mergeSamples,
  unionMarks,
  EARLY_ZERO_PCT,
  RESET_DROP_PTS,
  snapReset,
  COMPACT_SAMPLES,
  WINDOW_MS,
  parseKey,
  resetAnchors,
  resetMinute,
  type RateLimitLike,
  type Sample,
  type StoredWindow,
} from './model'

// Only the store noun of `$` is used here.
export type Dollar = Pick<EngineInterface, 'store'>

function isStored(v: unknown): v is StoredWindow {
  if (typeof v !== 'object' || v === null) return false
  const o = v as Partial<StoredWindow>
  return (
    typeof o.kind === 'string' &&
    typeof o.resets === 'number' &&
    Array.isArray(o.s) &&
    o.s.every(
      x => x && typeof x.t === 'number' && typeof x.pct === 'number',
    )
  )
}

// Reset markers are optional (data from before them has none). A malformed
// list counts as absent: the samples beside it stay usable.
function marksOf(v: StoredWindow): number[] | undefined {
  const r: unknown = v.r
  return Array.isArray(r) && r.every(t => typeof t === 'number') ? r : undefined
}

// One write at a time per module, so two events of this session never
// interleave a read and a write of the same key.
let chain: Promise<unknown> = Promise.resolve()

export function recordSamples(
  $: Dollar,
  limits: readonly RateLimitLike[],
  now: number,
  sid: string,
  // A reading the session had cached before it started (session.start): only
  // kept as the first reading of a window still running.
  opts: { cached?: boolean } = {},
): Promise<void> {
  const run = chain.then(async () => {
    let isNew = false
    const keys = await $.store.keys()
    const known = keys.flatMap(k => {
      const p = parseKey(k)
      return p ? [p] : []
    })
    for (const rl of limits) {
      if (WINDOW_MS[rl.kind] === undefined) continue
      if (typeof rl.percentUsed !== 'number') continue
      const own = known.filter(p => p.kind === rl.kind).map(p => p.resets)
      let resets = resetMinute(rl.resetsAt)
      if (resets === undefined) {
        // No resetsAt: the newest window of this kind still running, if any.
        const live = own.filter(r => r > now)
        if (live.length === 0) continue
        resets = Math.max(...live)
      } else {
        resets = snapReset(resets, own)
      }
      if (opts.cached && (resets <= now || own.includes(resets))) continue
      const key = keyFor(rl.kind, resets, sid)
      const held = await $.store.get(key)
      const prior = isStored(held) ? held.s : []
      if (!isStored(held)) {
        isNew = true
        known.push({ kind: rl.kind, resets, sid })
      }
      const next = appendSample(prior, { t: now, pct: rl.percentUsed })
      if (next === prior && isStored(held)) continue
      // A measured reading that falls to ~0 from a higher one of this same key
      // is a usage reset (readings of one key come in order, from one session).
      const lastPct = prior[prior.length - 1]?.pct
      const reset =
        !opts.cached &&
        lastPct !== undefined &&
        rl.percentUsed <= EARLY_ZERO_PCT &&
        lastPct >= rl.percentUsed + RESET_DROP_PTS
      const marks = isStored(held) ? marksOf(held) : undefined
      const r = reset ? unionMarks([marks, [now]]) : marks
      await $.store.set(
        key,
        r && r.length > 0
          ? { kind: rl.kind, resets, s: next, r }
          : { kind: rl.kind, resets, s: next },
      )
    }
    if (isNew) {
      const items: { key: string; peak: number }[] = []
      for (const k of await $.store.keys()) {
        if (!parseKey(k)) continue
        const v = await $.store.get(k)
        const peak = isStored(v) ? v.s.reduce((a, x) => Math.max(a, x.pct), 0) : 1
        items.push({ key: k, peak })
      }
      for (const k of keysToPrune(items, now)) await $.store.delete(k)
      await compactPast($, now)
    }
  })
  chain = run.catch(() => undefined)
  return run
}

// Windows that have reset take no more samples: fold each one's keys into a
// single `merged` key of at most COMPACT_SAMPLES samples, deleting the others
// once it is written. A window already compact is left alone.
export async function compactPast($: Dollar, now: number): Promise<void> {
  // Keys whose resets sit within the tolerance of one another are one window
  // (the same grouping as groupWindows), named by the latest reset.
  const parsed = (await $.store.keys()).flatMap(k => {
    const p = parseKey(k)
    return p ? [{ key: k, ...p }] : []
  })
  const anchors = new Map<string, Map<number, number>>()
  for (const kind of new Set(parsed.map(p => p.kind))) {
    anchors.set(
      kind,
      resetAnchors(parsed.filter(p => p.kind === kind).map(p => p.resets)),
    )
  }
  const groups = new Map<string, { anchor: number; keys: string[] }>()
  for (const p of parsed) {
    const anchor = anchors.get(p.kind)?.get(p.resets) ?? p.resets
    if (anchor > now) continue
    const id = `${p.kind}:${anchor}`
    const g = groups.get(id) ?? { anchor, keys: [] }
    g.keys.push(p.key)
    groups.set(id, g)
  }
  for (const [, { anchor, keys: ks }] of groups) {
    const vals: StoredWindow[] = []
    for (const k of ks) {
      const v = await $.store.get(k)
      if (isStored(v)) vals.push(v)
    }
    const first = vals[0]
    if (!first) continue
    const mergedKey = keyFor(first.kind, anchor, 'merged')
    if (
      ks.length === 1 &&
      ks[0] === mergedKey &&
      first.s.length <= COMPACT_SAMPLES + 2 * (marksOf(first)?.length ?? 0)
    ) {
      continue
    }
    const all = mergeSamples(vals.map(v => v.s))
    const r = unionMarks(vals.map(marksOf))
    // Downsampling may drop the readings a marker stands for (the low one at
    // it and the level just before): keep both, so the reset is still found.
    // Kept by identity: samples of different keys can share a time.
    const keep = new Set<Sample>(downsample(all, COMPACT_SAMPLES))
    for (const m of r) {
      const at = all.findIndex(x => x.t >= m)
      for (const i of [at - 1, at]) {
        const x = all[i]
        if (i >= 0 && x) keep.add(x)
      }
    }
    const s = all.filter(x => keep.has(x))
    await $.store.set(
      mergedKey,
      r.length > 0
        ? { kind: first.kind, resets: anchor, s, r }
        : { kind: first.kind, resets: anchor, s },
    )
    for (const k of ks) if (k !== mergedKey) await $.store.delete(k)
  }
}

export async function loadAll($: Dollar): Promise<StoredWindow[]> {
  const out: StoredWindow[] = []
  for (const k of await $.store.keys()) {
    if (!parseKey(k)) continue
    const v = await $.store.get(k)
    if (!isStored(v)) continue
    const r = marksOf(v)
    const { r: _drop, ...rest } = v
    out.push(r ? { ...rest, r } : rest)
  }
  return out
}
