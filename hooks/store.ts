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
  snapReset,
  COMPACT_SAMPLES,
  WINDOW_MS,
  parseKey,
  resetAnchors,
  resetMinute,
  type RateLimitLike,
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
      await $.store.set(key, { kind: rl.kind, resets, s: next })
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
      first.s.length <= COMPACT_SAMPLES
    ) {
      continue
    }
    const s = downsample(mergeSamples(vals.map(v => v.s)), COMPACT_SAMPLES)
    await $.store.set(mergedKey, { kind: first.kind, resets: anchor, s })
    for (const k of ks) if (k !== mergedKey) await $.store.delete(k)
  }
}

export async function loadAll($: Dollar): Promise<StoredWindow[]> {
  const out: StoredWindow[] = []
  for (const k of await $.store.keys()) {
    if (!parseKey(k)) continue
    const v = await $.store.get(k)
    if (isStored(v)) out.push(v)
  }
  return out
}
