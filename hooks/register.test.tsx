import { expect, mock, test } from 'claude-code/testing'

import { H, MAX_SOURCE, W, chartSvg, labelBox, thin, type Box } from './chart'
import {
  DAY,
  HOUR,
  analyze,
  buildCone,
  fmtDate,
  consumption,
  currentPct,
  resetsIn,
  forecast,
  recentRates,
  downsample,
  appendSample,
  MAX_SAMPLES_PER_KEY,
  COMPACT_SAMPLES,
  pointsOf,
  type Sample,
  groupWindows,
  keysToPrune,
  projection,
  statLines,
  paneFacts,
  hitX,
  valueAt,
  type StoredWindow,
} from './model'
import { compactPast, loadAll, recordSamples, type Dollar } from './store'
import { readSettings } from './settings'

const RESET_A = Date.parse('2026-11-14T12:00:00.000Z')
const RESET_B = RESET_A + 5 * HOUR
const iso = (ms: number) => new Date(ms).toISOString()

const PANE = {
  plugin: 'usage-forecast',
  component: 'Pane',
  requestId: 'usage-forecast',
  props: {
    title: 'Usage',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 30 },
    view: {},
  },
} as const

// The engine's `$` in a test is the raw event calls, so the store layer is
// exercised over an in-memory store of its own shape.
function fake(): Dollar {
  const m = new Map<string, unknown>()
  return {
    store: {
      get: async k => structuredClone(m.get(k)),
      set: async (k, v) => void m.set(k, structuredClone(v)),
      delete: async k => void m.delete(k),
      keys: async () => [...m.keys()],
    },
  }
}

const stored = (
  kind: string,
  resets: number,
  s: [number, number][],
): StoredWindow => ({
  kind,
  resets,
  s: s.map(([t, pct]) => ({ t, pct })),
})

test('samples group by reset: a new resetsAt starts a new window', () => {
  const a = RESET_A - 5 * HOUR
  const w = groupWindows(
    [
      stored('five_hour', RESET_A, [[a + HOUR, 10]]),
      stored('five_hour', RESET_B, [[RESET_A + HOUR, 3]]),
      stored('seven_day', RESET_B, [[RESET_A, 50]]),
    ],
    'five_hour',
  )
  expect(w.length).toBe(2)
  expect(w[0]?.resets).toBe(RESET_A)
  expect(w[1]?.samples[0]?.pct).toBe(3)
})

test('per-session keys merge into one window, repeats dropped', async () => {
  const $ = fake()
  const t0 = RESET_A - 5 * HOUR
  const limit = (pct: number, resetsAt = iso(RESET_A)) => [
    { kind: 'five_hour', percentUsed: pct, resetsAt },
  ]
  await recordSamples($, limit(5), t0 + 1000, 'sa')
  await recordSamples($, limit(5), t0 + 2000, 'sa') // repeat: not stored
  await recordSamples($, limit(9), t0 + 4000, 'sb')
  // a jittered resetsAt (seconds off) is still the same window
  await recordSamples($, limit(7, iso(RESET_A + 20_000)), t0 + 3000, 'sa')

  const keys = await $.store.keys()
  expect(keys.filter(k => k.startsWith('w:five_hour:')).length).toBe(2)

  const windows = groupWindows(await loadAll($), 'five_hour')
  expect(windows.length).toBe(1)
  expect(windows[0]?.samples.map(s => s.pct)).toEqual([5, 7, 9])
})

test('a repeat of the same pct writes nothing', async () => {
  const $ = fake()
  const rl = [{ kind: 'five_hour', percentUsed: 4, resetsAt: iso(RESET_A) }]
  await recordSamples($, rl, 1000, 's1')
  await recordSamples($, rl, 2000, 's1')
  const key = (await $.store.keys()).find(k => k.startsWith('w:'))!
  const v = (await $.store.get(key)) as StoredWindow
  expect(v.s.length).toBe(1)
})

test('a limit with no resetsAt is not recorded', async () => {
  const $ = fake()
  await recordSamples($, [{ kind: 'spend_limit', percentUsed: 10 }], 1000, 's1')
  expect((await $.store.keys()).length).toBe(0)
})

test('pace against the previous window and projection', () => {
  const len = 5 * HOUR
  const prevStart = RESET_A - len
  const curStart = RESET_B - len
  const now = curStart + 2 * HOUR
  const a = analyze(
    groupWindows(
      [
        stored('five_hour', RESET_A, [
          [prevStart + 0.5 * HOUR, 5],
          [prevStart + 1.5 * HOUR, 20],
          [prevStart + 2.5 * HOUR, 40],
          [prevStart + 4.5 * HOUR, 60],
        ]),
        stored('five_hour', RESET_B, [
          [curStart + 0.5 * HOUR, 10],
          [curStart + 1.8 * HOUR, 32],
        ]),
      ],
      'five_hour',
    ),
    'five_hour',
    now,
  )!
  expect(a.current?.pct).toBe(32)
  // previous window at 2h elapsed stood at 20
  expect(a.paceDelta).toBe(12)
  // 32% in 2h of 5h -> 80% at reset
  expect(a.projected).toBe(80)
  expect(a.msToReset).toBe(3 * HOUR)
  expect(a.previous[0]?.final).toBe(60)
  expect(a.previous[0]?.peak).toBe(60)
  const text = statLines(a).join('\n')
  expect(text).toMatch(/\+12 pts vs/)
  expect(text).toMatch(/80% at reset/)
  expect(text).toMatch(/3h 0m until reset/)
  expect(chartSvg(a)).toMatch(/^<svg/)
})

test('projection and valueAt edges', () => {
  expect(projection(10, 5 * 60_000, 5 * HOUR)).toBe(undefined)
  expect(projection(50, 5 * HOUR, 5 * HOUR)).toBe(50)
  expect(projection(30, 1 * DAY, 7 * DAY)).toBe(210)
  const pts = [
    { x: 100, pct: 5 },
    { x: 300, pct: 9 },
  ]
  expect(valueAt(pts, 50)).toBe(undefined)
  expect(valueAt(pts, 100)).toBe(5)
  expect(valueAt(pts, 299)).toBe(5)
  expect(valueAt(pts, 9999)).toBe(9)
})

test('a window already reset is previous, not current', () => {
  const a = analyze(
    groupWindows([stored('five_hour', RESET_A, [[RESET_A - HOUR, 40]])], 'five_hour'),
    'five_hour',
    RESET_A + HOUR,
  )!
  expect(a.current).toBe(undefined)
  expect(a.previous.length).toBe(1)
  expect(statLines(a)[0]).toMatch(/No 5-hour window is active/)
})

test('pruning keeps the newest 100 used windows of each kind', async () => {
  const $ = fake()
  const items: { key: string; peak: number }[] = []
  for (let i = 0; i < 103; i++) {
    items.push({ key: `w:five_hour:${RESET_A + i * 5 * HOUR}:s1`, peak: 5 })
  }
  for (let i = 0; i < 55; i++) {
    items.push({ key: `w:seven_day:${RESET_A + i * 7 * DAY}:s1`, peak: 5 })
  }
  items.push({ key: 'other-key', peak: 5 })
  const doomed = keysToPrune(items, 0)
  expect(doomed.length).toBe(3 + 3)
  expect(doomed).toContain(`w:five_hour:${RESET_A}:s1`)
  expect(doomed).not.toContain('other-key')

  // and through the store: the 101st new window drops the oldest
  for (let i = 0; i < 101; i++) {
    await recordSamples(
      $,
      [{ kind: 'five_hour', percentUsed: 1, resetsAt: iso(RESET_A + i * 5 * HOUR) }],
      1000 + i,
      's1',
    )
  }
  const left = (await $.store.keys()).filter(k => k.startsWith('w:five_hour'))
  expect(left.length).toBe(100)
  expect(left).not.toContain(`w:five_hour:${RESET_A}:s1`)
})

test('0% windows do not count toward 100, and ended ones are pruned', () => {
  const now = RESET_A + 1000 * HOUR
  const items: { key: string; peak: number }[] = []
  for (let i = 0; i < 100; i++) {
    items.push({ key: `w:five_hour:${RESET_A + i * 5 * HOUR}:s1`, peak: 3 })
  }
  // 20 unused windows newer than all used ones
  for (let i = 100; i < 120; i++) {
    items.push({ key: `w:five_hour:${RESET_A + i * 5 * HOUR}:s1`, peak: 0 })
  }
  const doomed = keysToPrune(items, now)
  expect(doomed.length).toBe(20)
  expect(doomed.every(k => !k.includes(`:${RESET_A}:`))).toBe(true)
  // a live 0% window is kept
  const live = keysToPrune([{ key: `w:five_hour:${now + HOUR}:s1`, peak: 0 }], now)
  expect(live.length).toBe(0)
})

test('0% windows are left out of the chart, pace and prediction', () => {
  const len = 5 * HOUR
  const curStart = RESET_B - len
  const a = analyze(
    groupWindows(
      [
        stored('five_hour', RESET_A, [[RESET_A - len + HOUR, 0]]),
        stored('five_hour', RESET_B, [[curStart + HOUR, 10]]),
      ],
      'five_hour',
    ),
    'five_hour',
    curStart + 2 * HOUR,
  )!
  expect(a.previous.length).toBe(0)
  expect(a.paceDelta).toBe(undefined)
  expect(a.history).toBe(undefined)
  expect(a.cone?.n).toBe(0) // recent usage only
})

// Earlier windows all stand at 10 after 0.5h; at 3h they stand at `finals`.
function coneFixture(finals: number[], pct = 10, elapsedH = 1) {
  const len = 5 * HOUR
  const curStart = RESET_B - len
  const sw: StoredWindow[] = finals.map((f, i) => {
    const r = RESET_A - (finals.length - i) * 5 * HOUR
    return stored('five_hour', r, [
      [r - len + 0.5 * HOUR, 10],
      [r - len + 3 * HOUR, f],
    ])
  })
  sw.push(stored('five_hour', RESET_B, [[curStart + 0.5 * HOUR, pct]]))
  return analyze(groupWindows(sw, 'five_hour'), 'five_hour', curStart + elapsedH * HOUR)!
}

test('cone: mean and standard deviation of the earlier windows', () => {
  const a = coneFixture([20, 30, 40])
  // the earlier windows alone
  const h = a.history!
  expect(h.n).toBe(3)
  expect(h.xs.length).toBe(25)
  expect(h.mean[0]).toBe(10)
  expect(h.lo[0]).toBe(10)
  expect(h.hi[0]).toBe(10)
  const hend = h.mean.length - 1
  // predictions 10+10, 10+20, 10+30 -> mean 30, population sd sqrt(200/3)
  expect(Math.abs(h.mean[hend]! - 30) < 1e-9).toBe(true)
  const sd = Math.sqrt(200 / 3)
  expect(Math.abs(h.hi[hend]! - (30 + sd)) < 1e-9).toBe(true)
  expect(Math.abs(h.lo[hend]! - (30 - sd)) < 1e-9).toBe(true)
  // recent usage alone: 10 at 0.5h, read at 1h: rates 0 and 10 per hour, so
  // mid 5, band [0, 10]/h; 4h left: 30 [10, 50]. Blended 50/50 with the above.
  const c = a.cone!
  expect(c.n).toBe(3)
  expect(c.xs.length).toBe(25)
  expect(c.mean[0]).toBe(10)
  const end = c.mean.length - 1
  expect(Math.abs(c.mean[end]! - 30) < 1e-9).toBe(true)
  expect(Math.abs(c.lo[end]! - (10 + 30 - sd) / 2) < 1e-9).toBe(true)
  expect(Math.abs(c.hi[end]! - (50 + 30 + sd) / 2) < 1e-9).toBe(true)
  expect(Math.abs(c.lo[end]! - 15.918) < 1e-3).toBe(true)
  expect(Math.abs(c.hi[end]! - 44.082) < 1e-3).toBe(true)
  expect(c.hit).toEqual({})
  const text = statLines(a).join('\n')
  expect(text).toMatch(/Prediction: 30% at reset \(range 15\.9-44\.1%\), from recent usage and 3 earlier windows\./)
  expect(text).toMatch(/Linear projection: 50% at reset/)
  const svg = chartSvg(a)!
  expect(svg).toMatch(/stroke-dasharray/)
  expect(svg).toMatch(/fill-opacity="0.13"/)
})

test('cone: clamped to [current, 100], limit wording at 100', () => {
  const a = coneFixture([100, 100, 100], 90)
  const c = a.cone!
  const end = c.mean.length - 1
  expect(c.mean[end]).toBe(100)
  expect(c.hi[end]).toBe(100)
  expect(c.lo[end]).toBe(100)
  expect(Math.min(...c.lo) >= 90).toBe(true)
  expect(statLines(a).join('\n')).toMatch(/limit would be hit first/)
  // a spread that dips low never takes the band below the current pct
  const b = coneFixture([10, 40], 50)
  expect(Math.min(...b.cone!.lo) >= 50).toBe(true)
  expect(Math.min(...b.history!.lo) >= 50).toBe(true)
})

test('cone: without earlier windows it is built from recent usage alone', () => {
  const a = coneFixture([])
  expect(a.history).toBe(undefined)
  expect(a.cone?.n).toBe(0)
  expect(a.projected).toBe(50)
  const text = statLines(a).join('\n')
  expect(text).toMatch(/Prediction: 30% at reset \(range 10-50%\), from recent usage\./)
  expect(text).toMatch(/^Linear projection: 50% at reset/m)
  expect(text).toMatch(/^Recent rate: 5 pts\/hour \(range 0-10\)\./m)
  const svg = chartSvg(a)!
  expect(svg).toMatch(/<path[^>]*stroke-dasharray="5 4"/)
  expect(svg).toMatch(/<path[^>]*fill-opacity="0.13"/)
})

test('cone: nothing predicted before MIN_PROJECT_MS', () => {
  const len = 5 * HOUR
  const curStart = RESET_B - len
  const a = analyze(
    groupWindows(
      [
        stored('five_hour', RESET_A, [[RESET_A - len + 60_000, 10], [RESET_A - HOUR, 40]]),
        stored('five_hour', RESET_B, [[curStart + 60_000, 10]]),
      ],
      'five_hour',
    ),
    'five_hour',
    curStart + 5 * 60_000,
  )!
  expect(a.cone).toBe(undefined)
  expect(a.history).toBe(undefined)
  expect(a.projected).toBe(undefined)
  expect(chartSvg(a)).not.toMatch(/<path[^>]*stroke-dasharray/)
})

test('100 compacted windows stay far under the store limit', async () => {
  const $ = fake()
  const len = 5 * HOUR
  const now = RESET_A + 200 * 5 * HOUR
  // 99 ended windows plus the new live one make 100
  for (let i = 0; i < 99; i++) {
    const r = RESET_A + i * 5 * HOUR
    for (const sid of ['a', 'b']) {
      await $.store.set(`w:five_hour:${r}:${sid}`, {
        kind: 'five_hour',
        resets: r,
        s: ramp(300, r - len, len),
      })
    }
  }
  await recordSamples(
    $,
    [{ kind: 'five_hour', percentUsed: 1, resetsAt: iso(now + HOUR) }],
    now,
    'z',
  )
  const keys = (await $.store.keys()).filter(k => k.endsWith(':merged'))
  expect(keys.length).toBe(99)
  let bytes = 0
  for (const k of await $.store.keys()) {
    bytes += k.length + JSON.stringify(await $.store.get(k)).length
  }
  expect(bytes < 400_000).toBe(true)
  for (const k of keys) {
    expect(((await $.store.get(k)) as StoredWindow).s.length <= COMPACT_SAMPLES).toBe(true)
  }
})

test('data stored by 0.1.1 still loads, prunes and compacts', async () => {
  const $ = fake()
  const len = 5 * HOUR
  // 0.1.1 shape: per-session keys, a merged key, an unused window
  await $.store.set(
    `w:five_hour:${RESET_A}:abc`,
    stored('five_hour', RESET_A, [[RESET_A - len + HOUR, 20], [RESET_A - HOUR, 55]]),
  )
  await $.store.set(
    `w:five_hour:${RESET_A}:def`,
    stored('five_hour', RESET_A, [[RESET_A - 2 * HOUR, 60]]),
  )
  await $.store.set(
    `w:five_hour:${RESET_A + len}:merged`,
    stored('five_hour', RESET_A + len, [[RESET_A + HOUR, 0]]),
  )
  await $.store.set(
    `w:seven_day:${RESET_A + 3 * DAY}:abc`,
    stored('seven_day', RESET_A + 3 * DAY, [[RESET_A, 30]]),
  )
  expect(groupWindows(await loadAll($), 'five_hour').length).toBe(2)
  const now = RESET_A + 3 * len
  await recordSamples(
    $,
    [{ kind: 'five_hour', percentUsed: 2, resetsAt: iso(now + HOUR) }],
    now,
    'new',
  )
  const keys = await $.store.keys()
  expect(keys).not.toContain(`w:five_hour:${RESET_A + len}:merged`)
  expect(keys).toContain(`w:five_hour:${RESET_A}:merged`)
  const w = groupWindows(await loadAll($), 'five_hour')
  expect(w.length).toBe(2)
  expect(Math.max(...w[0]!.samples.map(s => s.pct))).toBe(60)
  expect(keys.filter(k => k.startsWith('w:seven_day')).length).toBe(1)
})

test('session.start records a sample; the pane draws it', async ($, on) => {
  mock.store(on)
  mock.clock(on, { now: RESET_A - 2 * HOUR })
  on('command.register', () => ({ value: { command: 'usage-forecast' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.usage', () => ({
    value: {
      startedAt: 0,
      context: { window: 200000 },
      rateLimits: [{ kind: 'five_hour', percentUsed: 12, resetsAt: iso(RESET_A) }],
    },
  }))
  on('session.measure', (_, e) => ({ changed: e.changed }))

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  for (const surface of ['desktop', 'terminal'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await ui.find({ type: 'Text', text: /^12%$/ })).toBeDefined()
    if (surface === 'desktop') {
      expect(await ui.find({ type: 'Svg' })).toBeDefined()
    } else {
      expect(await ui.find({ type: 'Text', text: /needs the desktop app/ })).toBeDefined()
    }
    await ui.unmount()
  }
})

test('no data: the pane says why', async ($, on) => {
  mock.store(on)
  mock.clock(on, { now: RESET_A })
  for (const surface of ['desktop', 'terminal'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    const msg = await ui.find({ type: 'Text', text: /No rate-limit usage recorded yet/ })
    expect(msg?.text).toMatch(/subscription/)
    await ui.unmount()
  }
})

test('session.measure records the moved window', async ($, on) => {
  mock.store(on)
  mock.clock(on, { now: RESET_A - HOUR })
  on('session.measure', (_, e) => ({ changed: e.changed }))
  await $.session.measure({
    context: { window: 200000 },
    rateLimits: [{ kind: 'five_hour', percentUsed: 41, resetsAt: iso(RESET_A) }],
    changed: ['rateLimits'],
  })
  // a measure where only the cost moved records nothing more
  await $.session.measure({
    context: { window: 200000 },
    rateLimits: [{ kind: 'five_hour', percentUsed: 77, resetsAt: iso(RESET_A) }],
    changed: ['cost'],
  })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: "Text", text: /^41%$/ })).toBeDefined()
  expect((await ui.find({ type: "Text", text: /to reset/ }))?.text).toMatch(
    /1h 0m to reset/,
  )
  await ui.unmount()
})

test('a resetsAt jittering across :30 stays one window', async () => {
  const $ = fake()
  const at = (sec: number) => [
    { kind: 'five_hour', percentUsed: sec, resetsAt: iso(RESET_A + sec * 1000) },
  ]
  await recordSamples($, at(29), 1000, 's1')
  await recordSamples($, at(31), 2000, 's1')
  await recordSamples($, at(31), 3000, 's2')
  const w = groupWindows(await loadAll($), 'five_hour')
  expect(w.length).toBe(1)
  expect((await $.store.keys()).length).toBe(2)
})

test('keys already split by jitter heal at grouping', () => {
  const start = RESET_A - 5 * HOUR
  const a = analyze(
    groupWindows(
      [
        stored('five_hour', RESET_A, [[start + HOUR, 10]]),
        stored('five_hour', RESET_A + 60_000, [[start + 2 * HOUR, 20]]),
      ],
      'five_hour',
    ),
    'five_hour',
    start + 3 * HOUR,
  )!
  expect(a.current?.pct).toBe(20)
  expect(a.previous.length).toBe(0)
  expect(a.paceDelta).toBe(undefined)
})

test('a missing resetsAt falls back to the live window of that kind', async () => {
  const $ = fake()
  const t = RESET_A - 2 * HOUR
  await recordSamples($, [{ kind: 'five_hour', percentUsed: 3, resetsAt: iso(RESET_A) }], t, 's1')
  await recordSamples($, [{ kind: 'five_hour', percentUsed: 8 }], t + 1000, 's1')
  await recordSamples($, [{ kind: 'seven_day', percentUsed: 8 }], t + 1000, 's1')
  const w = groupWindows(await loadAll($), 'five_hour')
  expect(w[0]?.samples.map(s => s.pct)).toEqual([3, 8])
  expect((await $.store.keys()).length).toBe(1)
})

test('a huge sample set keeps the chart under the markup limit', () => {
  const len = 5 * HOUR
  const start = RESET_B - len
  const many = (n: number) =>
    Array.from({ length: n }, (_, i) => [start + (i * len) / n, i % 100] as [number, number])
  const wins = groupWindows(
    [
      stored('five_hour', RESET_A, many(20000)),
      stored('five_hour', RESET_B, many(20000)),
    ],
    'five_hour',
  )
  const a = analyze(wins, 'five_hour', start + 4 * HOUR)!
  const svg = chartSvg(a)
  expect(svg === undefined || svg.length <= MAX_SOURCE).toBe(true)
  expect(svg).toBeDefined()
  // the forecast stays defined over 20000 readings per window
  expect(a.cone).toBeDefined()
  expect(a.cone!.xs.length >= 25).toBe(true)
  const pts = a.current!.points
  expect(thin(pts, len).length <= 561).toBe(true)
})

test('windows that have reset compact into one merged key', async () => {
  const $ = fake()
  const old = RESET_A
  const t = old - 2 * HOUR
  await recordSamples($, [{ kind: 'five_hour', percentUsed: 5, resetsAt: iso(old) }], t, 'a')
  await recordSamples($, [{ kind: 'five_hour', percentUsed: 9, resetsAt: iso(old) }], t + 1000, 'b')
  await recordSamples($, [{ kind: 'five_hour', percentUsed: 14, resetsAt: iso(old) }], t + 2000, 'c')
  expect((await $.store.keys()).length).toBe(3)
  // a new window opens after the old one reset: that triggers the compaction
  await recordSamples(
    $,
    [{ kind: 'five_hour', percentUsed: 1, resetsAt: iso(RESET_B) }],
    old + HOUR,
    'a',
  )
  const keys = await $.store.keys()
  expect(keys.filter(k => k.endsWith(':merged')).length).toBe(1)
  expect(keys.length).toBe(2)
  const w = groupWindows(await loadAll($), 'five_hour')
  expect(w[0]?.samples.map(s => s.pct)).toEqual([5, 9, 14])
  await compactPast($, old + HOUR) // idempotent
  expect((await $.store.keys()).length).toBe(2)
})

const ramp = (n: number, t0: number, len: number): Sample[] =>
  Array.from({ length: n }, (_, i) => ({
    t: t0 + Math.round((i * len) / (n - 1)),
    pct: Math.round((i / (n - 1)) * 1000) / 10,
  }))

test('downsampling keeps first, last, peak and early pace', () => {
  const len = 5 * HOUR
  const t0 = RESET_A - len
  const full = ramp(1001, t0, len)
  const small = downsample(full, MAX_SAMPLES_PER_KEY)
  expect(small.length <= MAX_SAMPLES_PER_KEY).toBe(true)
  expect(small[0]).toEqual(full[0])
  expect(small[small.length - 1]).toEqual(full[1000])
  expect(Math.max(...small.map(x => x.pct))).toBe(100)
  const w = (samples: Sample[]) => ({ kind: 'five_hour', resets: RESET_A, samples })
  for (const at of [0.2 * HOUR, 1 * HOUR, 2.5 * HOUR]) {
    const a = valueAt(pointsOf(w(full)), at)!
    const b = valueAt(pointsOf(w(small)), at)!
    expect(Math.abs(a - b) <= 1).toBe(true)
  }
})

test('appending past the cap keeps the start of the window', () => {
  const len = 5 * HOUR
  const t0 = RESET_A - len
  let list: Sample[] = []
  for (const s of ramp(900, t0, len)) list = appendSample(list, s)
  expect(list.length <= MAX_SAMPLES_PER_KEY).toBe(true)
  expect(list[0]?.t).toBe(t0)
  expect(list[list.length - 1]?.pct).toBe(100)
})

test('compacting many large per-session keys keeps the window start', async () => {
  const $ = fake()
  const len = 5 * HOUR
  const t0 = RESET_A - len
  for (const sid of ['a', 'b', 'c']) {
    await $.store.set(`w:five_hour:${RESET_A}:${sid}`, {
      kind: 'five_hour',
      resets: RESET_A,
      s: ramp(300, t0 + (sid.charCodeAt(0) - 97) * 1000, len),
    })
  }
  await compactPast($, RESET_A + HOUR)
  const keys = await $.store.keys()
  expect(keys.length).toBe(1)
  const v = (await $.store.get(keys[0]!)) as StoredWindow
  expect(v.s.length <= COMPACT_SAMPLES).toBe(true)
  expect(v.s[0]?.t).toBe(t0)
  expect(v.s[0]?.pct).toBe(0)
})

// Seven-day fixtures: `finals` earlier windows, each at 10 after 1 day and at
// `f` after 4 days; the current window has 10 at 1 day and is read at 2 days.
function sevenFixture(finals: number[], zeroes = 0) {
  const len = 7 * DAY
  const cur = RESET_B + 100 * DAY
  const sw: StoredWindow[] = finals.map((f, i) => {
    const r = cur - (finals.length + zeroes - i) * len
    return stored('seven_day', r, [
      [r - len + DAY, 10],
      [r - len + 4 * DAY, f],
    ])
  })
  for (let i = 0; i < zeroes; i++) {
    const r = cur - (zeroes - i) * len
    sw.push(stored('seven_day', r, [[r - len + DAY, 0]]))
  }
  sw.push(stored('seven_day', cur, [[cur - len + DAY, 10]]))
  return analyze(groupWindows(sw, 'seven_day'), 'seven_day', cur - len + 2 * DAY)!
}

test('7-day: cone drawn from 2+ earlier windows, 0% windows ignored', () => {
  const a = sevenFixture([30, 50], 3)
  expect(a.previous.length).toBe(2)
  expect(a.history?.n).toBe(2)
  const hend = a.history!.mean.length - 1
  expect(Math.abs(a.history!.mean[hend]! - 40) < 1e-9).toBe(true) // 10 + mean(20, 40)
  expect(Math.abs(a.history!.lo[hend]! - 30) < 1e-9).toBe(true)
  expect(Math.abs(a.history!.hi[hend]! - 50) < 1e-9).toBe(true)
  // recent usage ends at 10 [10, 35]: the blend is the average of the two
  expect(a.cone?.n).toBe(2)
  const end = a.cone!.mean.length - 1
  expect(Math.abs(a.cone!.mean[end]! - 25) < 1e-9).toBe(true)
  expect(Math.abs(a.cone!.lo[end]! - 20) < 1e-9).toBe(true)
  expect(Math.abs(a.cone!.hi[end]! - 42.5) < 1e-9).toBe(true)
  const svg = chartSvg(a)!
  expect(svg).toMatch(/<path[^>]*fill-opacity="0.13"/)
  expect(svg).toMatch(/>prediction</)
  expect(paneFacts(a).rows.find(r => r.label === 'Prediction')?.note).toMatch(
    /range 20-42\.5%, recent \+ 2 windows/,
  )
})

test('7-day: fewer than 2 earlier windows still draws a cone from recent usage', () => {
  for (const n of [0, 1]) {
    const a = sevenFixture(n === 0 ? [] : [40])
    expect(a.history).toBe(undefined)
    expect(a.cone?.n).toBe(0)
    expect(a.projected).toBe(35) // 10% after 2 of 7 days
    // rates per day 0, 0 and 5: ends 10 [10, 35]
    const end = a.cone!.mean.length - 1
    expect(a.cone!.mean[end]).toBe(10)
    expect(a.cone!.lo[end]).toBe(10)
    expect(Math.abs(a.cone!.hi[end]! - 35) < 1e-9).toBe(true)
    const svg = chartSvg(a)!
    expect(svg).toMatch(/<path[^>]*stroke-dasharray="5 4"/)
    expect(svg).toMatch(/<path[^>]*fill-opacity="0.13"/)
    expect(paneFacts(a).rows.find(r => r.label === 'Prediction')?.note).toBe(
      'range 10-35%, recent usage',
    )
  }
})

test('prediction legend is only drawn when something is predicted', () => {
  const none = analyze([], 'five_hour', RESET_A)!
  expect(chartSvg(none)).not.toMatch(/>prediction</)
  const early = analyze(
    groupWindows([stored('five_hour', RESET_B, [[RESET_B - 5 * HOUR + 60_000, 3]])], 'five_hour'),
    'five_hour',
    RESET_B - 5 * HOUR + 120_000,
  )!
  expect(early.projected).toBe(undefined)
  expect(chartSvg(early)).not.toMatch(/>prediction</)
})

test('7-day keeps 52 used windows; 0% ones do not count', () => {
  const items: { key: string; peak: number }[] = []
  for (let i = 0; i < 55; i++) {
    items.push({ key: `w:seven_day:${RESET_A + i * 7 * DAY}:s1`, peak: 4 })
  }
  for (let i = 55; i < 60; i++) {
    items.push({ key: `w:seven_day:${RESET_A + i * 7 * DAY}:s1`, peak: 0 })
  }
  const now = RESET_A + 1000 * DAY
  const doomed = keysToPrune(items, now)
  expect(doomed.length).toBe(3 + 5)
  expect(doomed).toContain(`w:seven_day:${RESET_A}:s1`)
})

test('compaction keeps nearly every slot of a rising window', () => {
  const len = 5 * HOUR
  const small = downsample(ramp(1001, RESET_A - len, len), COMPACT_SAMPLES)
  expect(small.length <= COMPACT_SAMPLES).toBe(true)
  expect(small.length >= COMPACT_SAMPLES - 3).toBe(true)
  expect(small[0]?.pct).toBe(0)
  expect(small[small.length - 1]?.pct).toBe(100)
})

test('pruning and compaction group resets the way groupWindows does', async () => {
  // two keys 1 minute apart are one window: they count once toward the cap
  const items = [
    { key: `w:five_hour:${RESET_A}:a`, peak: 5 },
    { key: `w:five_hour:${RESET_A + 60_000}:b`, peak: 5 },
  ]
  expect(keysToPrune(items, RESET_A + HOUR)).toEqual([])
  const many: { key: string; peak: number }[] = []
  for (let i = 0; i < 100; i++) {
    many.push({ key: `w:five_hour:${RESET_A + 1000 * 5 * HOUR + i * 5 * HOUR}:a`, peak: 5 })
  }
  expect(keysToPrune([...many, ...items], RESET_A + 5000 * HOUR).sort()).toEqual(
    items.map(i => i.key).sort(),
  )
  const $ = fake()
  await $.store.set(`w:five_hour:${RESET_A}:a`, stored('five_hour', RESET_A, [[RESET_A - HOUR, 5]]))
  await $.store.set(
    `w:five_hour:${RESET_A + 60_000}:b`,
    stored('five_hour', RESET_A + 60_000, [[RESET_A - 2 * HOUR, 9]]),
  )
  await compactPast($, RESET_A + HOUR)
  expect(await $.store.keys()).toEqual([`w:five_hour:${RESET_A + 60_000}:merged`])
})

test('pane facts: header, rows and at most 5 earlier windows', () => {
  const len = 5 * HOUR
  const sw: StoredWindow[] = []
  for (let i = 0; i < 8; i++) {
    const r = RESET_A - (8 - i) * len
    sw.push(stored('five_hour', r, [[r - len + 0.5 * HOUR, 10], [r - len + 3 * HOUR, 90]]))
  }
  sw.push(stored('five_hour', RESET_B, [[RESET_B - len + 0.5 * HOUR, 80]]))
  const a = analyze(groupWindows(sw, 'five_hour'), 'five_hour', RESET_B - len + HOUR)!
  const f = paneFacts(a)
  expect(f.current?.pct).toBe('80%')
  expect(f.current?.toReset).toBe('4h 0m')
  expect(f.earlier.length).toBe(5)
  expect(f.rows.map(r => r.label)).toEqual(['Pace', 'Prediction', 'Rate', 'Linear', 'Warning'])
  const row = (label: string) => f.rows.find(r => r.label === label)
  expect(row('Warning')?.warn).toBe(true)
  expect(row('Prediction')?.value).toMatch(/^100% in /)
  expect(row('Rate')?.value).toMatch(/ pts\/h$/)
  expect(f.rows.every(r => !r.value.endsWith('.'))).toBe(true)
})

test('the pane lays out header, rows and the earlier list', async ($, on) => {
  mock.store(on)
  mock.clock(on, { now: RESET_A - 2 * HOUR })
  on('command.register', () => ({ value: { command: 'usage-forecast' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.usage', () => ({
    value: {
      startedAt: 0,
      context: { window: 200000 },
      rateLimits: [{ kind: 'five_hour', percentUsed: 20, resetsAt: iso(RESET_A) }],
    },
  }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  for (const surface of ['desktop', 'terminal'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    if (surface === 'desktop') {
      const svg = (await ui.find({ type: 'Svg' })) as { props?: { alt?: string } } | undefined
      expect(svg?.props?.alt).toMatch(/recent usage/)
      expect(svg?.props?.alt).toMatch(/previous windows, with a shaded/)
      expect(svg?.props?.alt).not.toMatch(/ {2}|, \./)
    }
    expect(await ui.find({ type: 'Text', text: /^20%$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^Prediction$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^Pace$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^Earlier windows$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /None recorded yet/ })).toBeDefined()
    await ui.unmount()
  }
})

test('early in a window: no prediction, no warning, no absurd linear figure', () => {
  const len = 7 * DAY
  const start = RESET_B - len
  const at = (ms: number, pct: number) =>
    analyze(groupWindows([stored('seven_day', RESET_B, [[start + 1000, pct]])], 'seven_day'), 'seven_day', start + ms)!
  // 2% at 1h of 7 days used to read "336% at reset" with a warning
  const early = at(HOUR, 2)
  expect(early.projected).toBe(undefined)
  expect(early.cone).toBe(undefined)
  const f = paneFacts(early)
  expect(f.rows.find(r => r.label === 'Prediction')?.value).toBe('too early')
  expect(f.rows.some(r => r.warn)).toBe(false)
  expect(chartSvg(early)).not.toMatch(/<path[^>]*stroke-dasharray/)
  // the floor is 5% of the window: 15 min for 5 hours, 8.4 h for 7 days
  expect(projection(5, 8 * HOUR, len)).toBe(undefined)
  expect(projection(5, 9 * HOUR, len) !== undefined).toBe(true)
  expect(projection(5, 14 * 60_000, 5 * HOUR)).toBe(undefined)
  expect(projection(5, 16 * 60_000, 5 * HOUR) !== undefined).toBe(true)
})

test('linear above 100 reads ">100%"; the warning follows the prediction cone', () => {
  const len = 7 * DAY
  const start = RESET_B - len
  const at = (ms: number) =>
    analyze(groupWindows([stored('seven_day', RESET_B, [[start + 1000, 40]])], 'seven_day'), 'seven_day', start + ms)!
  // 40% at 1s, read at 1.5 and 2 days: no use in the last day, so the centre
  // stays at 40% and there is no warning; only the straight line passes 100.
  for (const d of [1.5, 2]) {
    const f = paneFacts(at(d * DAY))
    expect(f.rows.find(r => r.label === 'Linear')?.value).toBe('>100% at reset')
    expect(f.rows.find(r => r.label === 'Prediction')?.value).toBe('40% at reset')
    expect(f.rows.some(r => r.warn)).toBe(false)
    const text = statLines(at(d * DAY)).join('\n')
    expect(text).toMatch(/Linear projection: >100% at reset at this rate\./)
    expect(text).not.toMatch(/limit would be hit/)
  }
})

test('an earlier window first seen near 0 after now counts as 0 at this point', () => {
  const len = 5 * HOUR
  const curStart = RESET_B - len
  const mk = (i: number, first: number, firstAt: number, final: number) => {
    const r = RESET_A - i * len
    return stored('five_hour', r, [[r - len + firstAt, first], [r - len + 4 * HOUR, final]])
  }
  const sw = [
    mk(1, 2, 2 * HOUR, 42), // first sample 2% at 2h: stood at 0 at 1h -> +42
    mk(2, 3, 3 * HOUR, 22), // +22
    mk(3, 60, 2 * HOUR, 90), // first seen late at 60%: says nothing, left out
    stored('five_hour', RESET_B, [[curStart + 0.5 * HOUR, 10]]),
  ]
  const a = analyze(groupWindows(sw, 'five_hour'), 'five_hour', curStart + HOUR)!
  expect(a.history?.n).toBe(2)
  const end = a.history!.mean.length - 1
  expect(Math.abs(a.history!.mean[end]! - 42) < 1e-9).toBe(true) // 10 + mean(42, 22)
  expect(a.cone?.n).toBe(2)
})

test('pace says why it is missing', () => {
  const len = 5 * HOUR
  const curStart = RESET_B - len
  const none = analyze(groupWindows([stored('five_hour', RESET_B, [[curStart + HOUR, 5]])], 'five_hour'), 'five_hour', curStart + 2 * HOUR)!
  expect(paneFacts(none).rows[0]?.note).toBe('no earlier window yet')
  // an earlier window that only started after this point
  const late = analyze(
    groupWindows(
      [
        stored('five_hour', RESET_A, [[RESET_A - HOUR, 30]]),
        stored('five_hour', RESET_B, [[curStart + HOUR, 5]]),
      ],
      'five_hour',
    ),
    'five_hour',
    curStart + 2 * HOUR,
  )!
  expect(late.previous.length).toBe(1)
  expect(paneFacts(late).rows[0]?.note).toBe('no earlier window at this point')
})

test('the pane mounts on desktop, terminal, vscode and mobile', async ($, on) => {
  mock.store(on)
  mock.clock(on, { now: RESET_A - 2 * HOUR })
  on('command.register', () => ({ value: { command: 'usage-forecast' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.usage', () => ({
    value: {
      startedAt: 0,
      context: { window: 200000 },
      rateLimits: [{ kind: 'five_hour', percentUsed: 20, resetsAt: iso(RESET_A) }],
    },
  }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  for (const surface of ['desktop', 'terminal', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await ui.find({ type: 'Text', text: /^20%$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^Prediction$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^Earlier windows$/ })).toBeDefined()
    await ui.unmount()
  }
})

// Jason's live window, rebuilt: usage dropped to 0 inside the window (31 -> 0
// at 1.95 days) and stale cached readings (30, 18) followed.
const near = (a: number, b: number, tol = 1e-3) => Math.abs(a - b) < tol
const day = (d: number, pct: number) => ({ x: d * DAY, pct })
const JASON = [
  day(1.02, 0), day(1.5, 12), day(1.94, 31), day(1.95, 0), day(1.96, 1),
  day(1.965, 30), day(1.966, 18), day(1.97, 2), day(2.22, 24), day(2.47, 35),
  day(2.72, 47),
]

function jasonAnalysis() {
  const len = 7 * DAY
  const cur = RESET_B + 100 * DAY
  const at = (r: number, list: [number, number][]) =>
    stored('seven_day', r, list.map(([d, p]) => [r - len + d * DAY, p] as [number, number]))
  const sw: StoredWindow[] = [
    // started at 0 and has a value at 2.72 days: qualifies
    at(cur - 2 * len, [[0, 0], [1, 1], [3, 30], [6, 58]]),
    // first seen at 2.9 days at 20%: says nothing about 2.72 days
    at(cur - 3 * len, [[2.9, 20], [5, 81]]),
    at(cur, JASON.map(p => [p.x / DAY, p.pct] as [number, number])),
  ]
  return analyze(groupWindows(sw, 'seven_day'), 'seven_day', cur - len + 2.72 * DAY)!
}

test('Jason reconstruction: usage consumed, rates and hit times', () => {
  const cons = consumption(JASON, 7 * DAY)
  expect(near(valueAt(cons, 2.72 * DAY)!, 78)).toBe(true)
  expect(near(valueAt(cons, 1.94 * DAY)!, 31)).toBe(true)
  const r = recentRates(cons, 2.72 * DAY, 'seven_day')!
  // per day: since start (2.72 d) 28.676, 6 h 48, 1 d 66
  expect(near(r.lo * DAY, 28.676)).toBe(true)
  expect(near(r.mid * DAY, 48)).toBe(true)
  expect(near(r.hi * DAY, 66)).toBe(true)

  const a = jasonAnalysis()
  expect(a.previous.length).toBe(2)
  expect(a.history).toBe(undefined) // only 1 earlier window qualifies
  expect(a.cone?.n).toBe(0)
  const c = a.cone!
  const end = c.mean.length - 1
  expect(c.mean[end]).toBe(100)
  expect(c.lo[end]).toBe(100)
  expect(c.hi[end]).toBe(100)
  const el = a.current!.elapsed
  expect(near((c.hit.mean! - el) / HOUR, 26.5, 0.01)).toBe(true)
  expect(near((c.hit.hi! - el) / HOUR, 19.273, 0.01)).toBe(true)
  expect(near((c.hit.lo! - el) / HOUR, 44.357, 0.01)).toBe(true)
  // the corner of each edge is drawn exactly where it crosses 100
  expect(c.xs).toContain(c.hit.mean!)
  const text = statLines(a).join('\n')
  expect(text).toMatch(/100% in about 1d 2h/)
  expect(text).toMatch(/\(range 19h 16m-1d 20h\)/)
  expect(text).toMatch(/from recent usage, so the limit would be hit first/)
  expect(text).toMatch(/Recent rate: 48 pts\/day \(range 28\.7-66\)\./)
  const f = paneFacts(a)
  expect(f.rows.find(r => r.label === 'Prediction')?.value).toBe('100% in 1d 2h')
  expect(f.rows.find(r => r.label === 'Rate')?.value).toBe('48 pts/day')
  expect(f.rows.some(r => r.warn)).toBe(true)
})

test('5-hour steady use: 16 pts/h, a band that narrows toward the reset', () => {
  const len = 5 * HOUR
  const start = RESET_B - len
  const run = (n: number, nowH: number) =>
    analyze(
      groupWindows(
        [
          stored(
            'five_hour',
            RESET_B,
            Array.from({ length: n }, (_, i) => [start + 0.25 * (i + 1) * HOUR, 4 * (i + 1)] as [number, number]),
          ),
        ],
        'five_hour',
      ),
      'five_hour',
      start + nowH * HOUR,
    )!
  const a = run(8, 2) // 32% at 2 h
  const c = a.cone!
  expect(c.n).toBe(0)
  expect(near(c.rate.lo * HOUR, 12)).toBe(true)
  expect(near(c.rate.mid * HOUR, 16)).toBe(true)
  expect(near(c.rate.hi * HOUR, 20)).toBe(true)
  const end = c.mean.length - 1
  expect(near(c.mean[end]!, 80)).toBe(true)
  expect(near(c.lo[end]!, 68)).toBe(true)
  expect(near(c.hi[end]!, 92)).toBe(true)
  expect(c.hit).toEqual({})
  expect(statLines(a).join('\n')).toMatch(/Prediction: 80% at reset \(range 68-92%\), from recent usage\./)
  expect(statLines(a).join('\n')).toMatch(/Recent rate: 16 pts\/hour \(range 12-20\)\./)
  expect(paneFacts(a).rows.find(r => r.label === 'Rate')?.note).toBe('range 12-20')
  expect(paneFacts(a).rows.some(r => r.warn)).toBe(false)
  // the same use read at 4 h: the band is 8 wide at the reset instead of 24
  const b = run(16, 4).cone!
  const bend = b.mean.length - 1
  expect(near(b.mean[bend]!, 80)).toBe(true)
  expect(near(b.lo[bend]!, 76)).toBe(true)
  expect(near(b.hi[bend]!, 84)).toBe(true)
  expect(b.hi[bend]! - b.lo[bend]! < c.hi[end]! - c.lo[end]!).toBe(true)
  // zero width now, widest at the reset
  expect(c.hi[0]! - c.lo[0]!).toBe(0)
})

test('a stale low reading is not a reset; a real drop is', () => {
  const len = 7 * DAY
  const m = 60_000
  const stale = [day(2, 40), { x: 2 * DAY + 5 * m, pct: 41 }, { x: 2 * DAY + 10 * m, pct: 0 }, { x: 2 * DAY + 15 * m, pct: 42 }]
  expect(near(consumption(stale, len).at(-1)!.pct, 42)).toBe(true)
  // 40 -> 0 -> 1 -> 2: a real reset inside the window; usage before it stays
  const real = [day(2, 40), { x: 2 * DAY + 5 * m, pct: 0 }, { x: 2 * DAY + 10 * m, pct: 1 }, { x: 2 * DAY + 15 * m, pct: 2 }]
  expect(near(consumption(real, len).at(-1)!.pct, 42)).toBe(true)
  // a window that only rises consumes what it reads
  expect(near(consumption([day(1, 10), day(2, 25)], len).at(-1)!.pct, 25)).toBe(true)
  expect(consumption([], len)).toEqual([{ x: 0, pct: 0 }])
})

test('forecast: edges', () => {
  const len = 7 * DAY
  // already at the limit: it is hit now
  const full = forecast(100, 2 * DAY, len, 'seven_day', [day(1, 100)], [])!
  expect(full.hit.mean).toBe(2 * DAY)
  expect(full.mean.every(v => v === 100)).toBe(true)
  // no use at all: a flat cone at the current pct with no hit
  const flat = forecast(10, 2 * DAY, len, 'seven_day', [{ x: 0, pct: 10 }], [])!
  expect(flat.rate).toEqual({ lo: 0, mid: 0, hi: 0 })
  expect(flat.mean.every(v => v === 10)).toBe(true)
  expect(flat.lo.every(v => v === 10)).toBe(true)
  expect(flat.hi.every(v => v === 10)).toBe(true)
  expect(flat.hit).toEqual({})
  // too early, an unknown kind, no time elapsed
  expect(forecast(10, HOUR, len, 'seven_day', [day(0.01, 10)], [])).toBe(undefined)
  expect(forecast(10, 2 * DAY, len, 'weekly', [day(1, 10)], [])).toBe(undefined)
  expect(recentRates([{ x: 0, pct: 0 }], 0, 'seven_day')).toBe(undefined)
  // the old maths on its own, with one earlier window: nothing
  expect(buildCone(10, 2 * DAY, len, [{ points: [day(1, 5), day(4, 30)], peak: 30 }])).toBe(undefined)
})

test('reset or stale: judged by what the next reading does, not by the clock', () => {
  const len = 7 * DAY
  const m = 60_000
  // 40, a stale 0, then 42 only 90 minutes later: still not a reset
  const gap = [day(2, 40), { x: 2 * DAY + 5 * m, pct: 0 }, { x: 2 * DAY + 90 * m, pct: 42 }]
  expect(near(consumption(gap, len).at(-1)!.pct, 42)).toBe(true)
  // 40, a real reset, then a quick climb to 15: 40 + 15
  const quick = [day(2, 40), { x: 2 * DAY + 5 * m, pct: 0 }, { x: 2 * DAY + 20 * m, pct: 15 }]
  expect(near(consumption(quick, len).at(-1)!.pct, 55)).toBe(true)
})

test('reset or stale: a stale low, a recovery, then a real reset', () => {
  const len = 7 * DAY
  const at = (list: [number, number][]) => list.map(([mn, pct]) => ({ x: 2 * DAY + mn * 60_000, pct }))
  // 31, a stale 0, back at 31, then a real reset to 2 and a rise to 5: 31 + 5
  const back = at([[0, 31], [5, 0], [8, 31], [12, 2], [60, 5]])
  expect(near(consumption(back, len).at(-1)!.pct, 36)).toBe(true)
  // two stale lows in a row, then 42 well after: no reset
  const twice = at([[0, 40], [5, 0], [6, 1], [90, 42]])
  expect(near(consumption(twice, len).at(-1)!.pct, 42)).toBe(true)
  // a real reset whose stale copies include the pre-drop 31 itself: still a
  // reset, as the lowest of the copies (18) is below 31
  const copies = JASON.map(p => (p.pct === 30 ? { ...p, pct: 31 } : p))
  expect(near(valueAt(consumption(copies, len), 2.72 * DAY)!, 78)).toBe(true)
})

test('an earlier window with a reset inside it predicts the usage, not a fall', () => {
  const len = 5 * HOUR
  const curStart = RESET_B - len
  const at = (i: number, list: [number, number][]) => {
    const r = RESET_A - i * len
    return stored('five_hour', r, list.map(([h, p]) => [r - len + h * HOUR, p] as [number, number]))
  }
  const sw = [
    at(2, [[0.5, 10], [3, 30]]), // +20 after 1 h
    // 30 -> 0 at 1.6 h: 20 used before the reset, 11 after it: +31
    at(1, [[0.5, 10], [1.5, 30], [1.6, 0], [1.7, 1], [3, 11]]),
    stored('five_hour', RESET_B, [[curStart + 0.5 * HOUR, 10]]),
  ]
  const a = analyze(groupWindows(sw, 'five_hour'), 'five_hour', curStart + HOUR)!
  expect(near(a.history!.mean.at(-1)!, 10 + (20 + 31) / 2)).toBe(true)
  // recent usage ends at 30; the blend is the average of the two
  expect(near(a.cone!.mean.at(-1)!, (30 + 35.5) / 2)).toBe(true)
})

test('a reset taken while idle (no reading just before it) still counts', () => {
  const len = 7 * DAY
  // 40 at day 1, idle, 0 at day 2, then +4 pts an hour for 6 h: 40 + 24
  const pts = [day(1, 40), day(2, 0)]
  for (let h = 1; h <= 6; h++) pts.push({ x: 2 * DAY + h * HOUR, pct: 4 * h })
  const now = 2.25 * DAY
  const cons = consumption(pts, len)
  expect(near(valueAt(cons, now)!, 64)).toBe(true)
  // per day: 6 h 24/0.25 = 96, 1 d 24, since start 64/2.25 = 28.444
  const r = recentRates(cons, now, 'seven_day')!
  expect(near(r.mid * DAY, 64 / 2.25)).toBe(true)
  expect(near(r.lo * DAY, 0.75 * (64 / 2.25))).toBe(true)
  expect(near(r.hi * DAY, 96)).toBe(true)
  // 76 points to go from 24%
  const f = forecast(24, now, len, 'seven_day', pts, [])!
  expect(near((f.hit.mean! - now) / HOUR, (76 / (64 / 2.25)) * 24)).toBe(true)
  expect(near((f.hit.hi! - now) / HOUR, 19)).toBe(true)
  expect(near((f.hit.lo! - now) / HOUR, (76 / (0.75 * (64 / 2.25))) * 24)).toBe(true)
  // the same gap, but the readings climb back to 42: a stale low, no reset
  expect(near(consumption([day(1, 40), day(2, 0), day(2.1, 42)], len).at(-1)!.pct, 42)).toBe(true)
})

test('a window first seen late spreads its first reading over the time before it', () => {
  const len = 7 * DAY
  // first seen at 20% at 2.9 d, 21% at 3 d: none of the 20 belongs to the last 6 h
  const pts = [day(2.9, 20), day(3, 21)]
  const r = recentRates(consumption(pts, len), 3 * DAY, 'seven_day')!
  // per day: 6 h (21 - 20 * 2.75 / 2.9) / 0.25, 1 d 21 - 20 * 2 / 2.9, since start 7
  const r6 = (21 - (20 * 2.75) / 2.9) / 0.25
  const r24 = 21 - (20 * 2) / 2.9
  expect(near(r.mid * DAY, r24)).toBe(true)
  expect(near(r.lo * DAY, 0.75 * r24)).toBe(true)
  expect(near(r.hi * DAY, Math.max(r6, 1.25 * r24))).toBe(true)
  // about 50% at reset: no false hit
  expect(forecast(21, 3 * DAY, len, 'seven_day', pts, [])!.hit).toEqual({})
})

test('at 100% the prediction says the limit is reached', () => {
  const len = 5 * HOUR
  const start = RESET_B - len
  const a = analyze(
    groupWindows([stored('five_hour', RESET_B, [[start + HOUR, 100]])], 'five_hour'),
    'five_hour',
    start + 2 * HOUR,
  )!
  const text = statLines(a).join('\n')
  expect(text).toMatch(/Prediction: the limit is already reached, from recent usage\./)
  expect(text).not.toMatch(/in about 0m/)
  expect(chartSvg(a)).not.toMatch(/in ~0m/)
  expect(chartSvg(a)).toMatch(/>limit reached</)
  const f = paneFacts(a)
  expect(f.rows.find(r => r.label === 'Prediction')?.value).toBe('limit reached')
  expect(f.rows.some(r => r.warn)).toBe(true)
})

test('the warning follows the same hit as the prediction text', () => {
  const a = jasonAnalysis()
  expect(a.cone!.hit.mean).toBeDefined()
  expect(paneFacts(a).rows.some(r => r.warn)).toBe(true)
  expect(statLines(a).join('\n')).toMatch(/limit would be hit first/)
  const b = coneFixture([20, 30, 40])
  expect(b.cone!.hit.mean).toBe(undefined)
  expect(paneFacts(b).rows.some(r => r.warn)).toBe(false)
  expect(statLines(b).join('\n')).not.toMatch(/limit would be hit/)
})

test('chart: Jason reconstruction draws the cone, edges, hit marker and legend', () => {
  const svg = chartSvg(jasonAnalysis())!
  expect(svg).toMatch(/<path[^>]*fill-opacity="0.13"/) // band
  expect(svg.match(/<path[^>]*stroke-opacity="0.3" stroke-width="1"/g)?.length).toBe(2) // edges
  expect(svg).toMatch(/<path[^>]*stroke-dasharray="5 4"/) // dashed centre
  expect(svg).toMatch(/<circle[^>]*r="3" fill="#2f81f7"/) // hit marker
  expect(svg).toMatch(/>100% in ~1d 2h</)
  expect(svg).toMatch(/<rect[^>]*fill-opacity="0.13"/) // legend swatch
  expect(svg).toMatch(/>prediction</)
  expect(svg.length).toBeLessThanOrEqual(MAX_SOURCE)
})

// Chart labels, read back from the markup: text boxes, the hit marker, the
// last-window dot and the band's y-range over an x-span (from the band path).
function chartLabels(svg: string) {
  const labels = [...svg.matchAll(/<text x="([\d.-]+)" y="([\d.-]+)" text-anchor="(start|end)"[^>]*>([^<]*)<\/text>/g)]
    .map(m => ({ x: Number(m[1]), y: Number(m[2]), anchor: m[3] as 'start' | 'end', text: m[4]! }))
  const hit = labels.find(l => /^100% in|^limit reached$/.test(l.text))
  const last = labels.find(l => l.text.startsWith('last window ended at'))
  const circle = (fill: string) => {
    const m = svg.match(new RegExp(`<circle cx="([\\d.]+)" cy="([\\d.]+)" r="3" fill="${fill}"/>`))
    return m ? { x: Number(m[1]), y: Number(m[2]) } : undefined
  }
  const d = svg.match(/<path d="M([^"]*)Z" fill="#2f81f7" fill-opacity="0.13"/)?.[1]
  const pts = d ? d.split('L').map(s => s.split(' ').map(Number) as [number, number]) : []
  const n = pts.length / 2
  const top = pts.slice(0, n)
  const bottom = pts.slice(n).reverse()
  const yAt = (edge: [number, number][], x: number) => {
    for (let i = 1; i < edge.length; i++) {
      const [xa, ya] = edge[i - 1]!
      const [xb, yb] = edge[i]!
      if (x >= xa && x <= xb) return xb > xa ? ya + ((x - xa) / (xb - xa)) * (yb - ya) : ya
    }
    return undefined
  }
  // y-range of the band over [x0, x1], sampled every pixel
  const band = (x0: number, x1: number) => {
    let lo = Infinity
    let hi = -Infinity
    for (let x = x0; ; x = Math.min(x + 1, x1)) {
      const t = yAt(top, x)
      const b = yAt(bottom, x)
      if (t !== undefined && b !== undefined) {
        lo = Math.min(lo, t)
        hi = Math.max(hi, b)
      }
      if (x >= x1) break
    }
    return lo <= hi ? { y0: lo, y1: hi } : undefined
  }
  return { hit, last, marker: circle('#2f81f7'), dot: circle('#9aa0a8'), band }
}

function checkLabels(svg: string) {
  const { hit, last, marker, band } = chartLabels(svg)
  const boxes = [hit, last].filter(l => l !== undefined).map(labelBox)
  for (const b of boxes) {
    expect(b.x0 >= 38 && b.x1 <= W && b.y0 >= 0 && b.y1 <= H).toBe(true)
  }
  if (boxes.length === 2) {
    const [p, q] = boxes as [Box, Box]
    expect(p.x0 < q.x1 && q.x0 < p.x1 && p.y0 < q.y1 && q.y0 < p.y1).toBe(false)
  }
  if (hit) {
    // beside its marker, within about 20 px of the 100% line
    expect(Math.abs(hit.y - marker!.y) <= 20).toBe(true)
    expect(near(Math.abs(hit.x - marker!.x), 6, 0.11)).toBe(true)
  }
  if (last) {
    const b = labelBox(last)
    const r = band(b.x0, b.x1)
    expect(r !== undefined && b.y0 < r.y1 && r.y0 < b.y1).toBe(false)
  }
  return { hit, last }
}

test('chart labels: a late hit sits by its marker and the last-window label clears the band', () => {
  const len = 7 * DAY
  const cur = RESET_B + 100 * DAY
  const at = (r: number, list: [number, number][]) =>
    stored('seven_day', r, list.map(([d, p]) => [r - len + d * DAY, p] as [number, number]))
  const mk = (prev: [number, number][][], now: [number, number][], nowD: number) =>
    analyze(
      groupWindows([...prev.map((p, i) => at(cur - (prev.length - i) * len, p)), at(cur, now)], 'seven_day'),
      'seven_day',
      cur - len + nowD * DAY,
    )!
  // earlier windows end near 90; the current one reaches 100 late in the window
  const late = mk(
    [[[0, 0], [3.5, 45], [6.9, 90]], [[0, 0], [3.5, 44], [6.9, 89]], [[0, 0], [3.5, 46], [6.9, 91]]],
    [[0, 0], [1, 17], [2, 34], [3, 50.4]],
    3,
  )
  expect(late.cone!.hit.mean! > 6 * DAY).toBe(true)
  const s = checkLabels(chartSvg(late)!)
  expect(s.hit?.text).toMatch(/^100% in ~/)
  expect(s.last).toBeDefined()
  // Jason's window: hit mid-window, the last-window label well away from it
  const j = checkLabels(chartSvg(jasonAnalysis())!)
  expect(j.hit?.text).toBe('100% in ~1d 2h')
  expect(j.last).toBeDefined()
  // at 100%: "limit reached" by the marker too
  const full = mk([[[0, 0], [3.5, 40], [6.9, 80]], [[0, 0], [3.5, 45], [6.9, 85]]], [[0, 0], [2, 50], [4, 90], [4.5, 100]], 4.5)
  expect(checkLabels(chartSvg(full)!).hit?.text).toBe('limit reached')
})

test('chart labels: the last-window label moves off a band that covers its dot', () => {
  const len = 5 * HOUR
  const curStart = RESET_B - len
  const sw: StoredWindow[] = [20, 25, 30].map((f, i) => {
    const r = RESET_A - (3 - i) * len
    return stored('five_hour', r, [[r - len + 0.5 * HOUR, 10], [r - len + 3 * HOUR, f]])
  })
  sw.push(stored('five_hour', RESET_B, [[curStart + 0.5 * HOUR, 10], [curStart + HOUR, 12]]))
  const a = analyze(groupWindows(sw, 'five_hour'), 'five_hour', curStart + HOUR)!
  const svg = chartSvg(a)!
  const { last, dot, band } = chartLabels(svg)
  // the band covers the spot just above the dot, where the label used to go
  const above = labelBox({ ...last!, y: dot!.y - 6 })
  const r = band(above.x0, above.x1)!
  expect(above.y0 < r.y1 && r.y0 < above.y1).toBe(true)
  checkLabels(svg)
  // still near its dot
  expect(Math.abs(last!.y - dot!.y) <= 30).toBe(true)
})

test('chart: no hit draws the cone without a marker; a one-x cone draws no line', () => {
  const len = 5 * HOUR
  const start = RESET_B - len
  const pts = Array.from({ length: 8 }, (_, i) => [start + 0.25 * (i + 1) * HOUR, 4 * (i + 1)] as [number, number])
  const a = analyze(groupWindows([stored('five_hour', RESET_B, pts)], 'five_hour'), 'five_hour', start + 2 * HOUR)!
  const svg = chartSvg(a)!
  expect(svg).toMatch(/<path[^>]*fill-opacity="0.13"/)
  expect(svg).toMatch(/<path[^>]*stroke-dasharray="5 4"/)
  expect(svg).toMatch(/>prediction</)
  expect(svg).not.toMatch(/100% in ~/)
  expect(svg).not.toMatch(/stroke-dasharray="1 3"/)
  // exactly one dashed path: the centre, and no straight-line fallback
  expect(svg.match(/<path[^>]*stroke-dasharray/g)?.length).toBe(1)
  // a cone with a single x (nothing left to predict) draws no band, line or legend
  const one = { ...a, cone: { ...a.cone!, xs: [a.cone!.xs[0]!], mean: [1], lo: [1], hi: [1], hit: {} } }
  const s = chartSvg(one)!
  expect(s).not.toMatch(/<path[^>]*stroke-dasharray/)
  expect(s).not.toMatch(/fill-opacity="0.13"/)
  expect(s).not.toMatch(/>prediction</)
})

test('cached readings at a restart: no false reset, and the level ignores them', () => {
  const len = 7 * DAY
  const s = 1 / 86400
  // a restart at 2.8 d: sessions report cached 18, 30, 2, 44, 15 among the real 47
  const cluster = [18, 47, 30, 2, 44, 15, 47].map((p, i) => day(2.8 + i * s, p))
  const live = [...JASON, ...cluster, day(2.81, 48), day(2.83, 49)]
  expect(near(consumption(live, len).at(-1)!.pct, 80)).toBe(true)
  expect(currentPct(live, len)).toBe(49)
  // read mid-restart, ending at the cached 2 or the cached 15: still 78, at 47
  for (const k of [15, 17]) {
    const part = live.slice(0, k)
    expect(near(consumption(part, len).at(-1)!.pct, 78)).toBe(true)
    expect(currentPct(part, len)).toBe(47)
  }
  const r = recentRates(consumption(live, len), 2.9 * DAY, 'seven_day')!
  expect(near(r.lo * DAY, 80 / 2.9)).toBe(true)
  expect(near(r.mid * DAY, 56)).toBe(true)
  expect(near(r.hi * DAY, 70)).toBe(true)
})

test('a cached high after a reset, and a reset followed by a long gap', () => {
  const len = 7 * DAY
  const at = (list: [number, number][]) => list.map(([mn, pct]) => ({ x: 2 * DAY + mn * 60_000, pct }))
  // 40, a reset to 0, a cached 30, then 5 three hours later: 40 + 5
  expect(near(consumption(at([[0, 40], [5, 0], [10, 30], [180, 5]]), len).at(-1)!.pct, 45)).toBe(true)
  // 40, a reset to 0, then 45 a day later: 40 + 45
  expect(near(consumption(at([[0, 40], [5, 0], [1445, 45]]), len).at(-1)!.pct, 85)).toBe(true)
  // 45 within 16.8 h of the 0: the 0 was a cached low
  expect(near(consumption(at([[0, 40], [5, 0], [965, 45]]), len).at(-1)!.pct, 45)).toBe(true)
})

test('a cached reading as the latest one: the current level ignores it', () => {
  const len = 7 * DAY
  const start = RESET_B - len
  const at = (list: [number, number][]) =>
    list.map(([mn, pct]) => [start + 2 * DAY + mn * 60_000, pct] as [number, number])
  for (const tail of [15, 2]) {
    const a = analyze(
      groupWindows([stored('seven_day', RESET_B, at([[0, 60], [30, 61], [60, tail]]))], 'seven_day'),
      'seven_day',
      start + 3 * DAY,
    )!
    expect(a.current!.pct).toBe(61)
    expect(near(valueAt(consumption(a.current!.points, len), a.current!.elapsed)!, 61)).toBe(true)
    expect(paneFacts(a).current!.pct).toBe('61%')
    expect(a.cone!.mean[0]).toBe(61)
  }
})

test('a cached start reading is only kept as the first of a running window', async () => {
  const $ = fake()
  const now = RESET_A - 2 * HOUR
  const lim = (pct: number, r = RESET_A) => [{ kind: 'five_hour', percentUsed: pct, resetsAt: iso(r) }]
  await recordSamples($, lim(12), now, 'sa', { cached: true }) // empty store: kept
  await recordSamples($, lim(3), now + 1000, 'sb', { cached: true }) // the window has readings: skipped
  await recordSamples($, lim(13), now + 2000, 'sb') // a measure: kept
  await recordSamples($, lim(9, RESET_A - 5 * HOUR), now + 3000, 'sc', { cached: true }) // an ended window: skipped
  const all = await loadAll($)
  expect(all.flatMap(w => w.s.map(x => x.pct)).sort((a, b) => a - b)).toEqual([12, 13])
})

// Jason's live window at 2.72 d: level 47, usage 31 + 47 = 78, one reset (31 pts
// back at 1.95 d). The window before it stood at 1 at 2.72 d, without a reset.
test('a reset in the window: Linear and Pace count usage, not the meter', () => {
  const a = jasonAnalysis()
  expect(a.current!.pct).toBe(47)
  expect(near(a.current!.used, 78)).toBe(true)
  expect(a.current!.resets.length).toBe(1)
  expect(near(a.current!.resets[0]!.x, 1.95 * DAY)).toBe(true)
  expect(a.current!.resets[0]!.before).toBe(31)
  // 47 + 78 / 2.72 d x 4.28 d = 169.735 (the meter alone said 47 x 7 / 2.72 = 121)
  expect(a.projected).toBe(169.7)
  expect(statLines(a).join('\n')).toMatch(/Linear projection: >100% at reset/)
  expect(paneFacts(a).rows.find(r => r.label === 'Linear')?.value).toBe('>100% at reset')
  // usage 78 against 1: +77 (the meter said 47 - 1 = +46)
  expect(a.paceDelta).toBe(77)
  expect(paneFacts(a).rows.find(r => r.label === 'Pace')?.value).toBe('+77 pts')
  expect(projection(47, 2.72 * DAY, 7 * DAY)).toBe(121)
  expect(projection(30, 1 * DAY, 7 * DAY, 30)).toBe(210)
  expect(projection(10, 1 * DAY, 7 * DAY, 40)).toBe(250)
})

test('the Reset row says when it was used, what it gave back and the usage', () => {
  const a = jasonAnalysis()
  const when = fmtDate(RESET_B + 100 * DAY - 7 * DAY + 1.95 * DAY)
  const f = paneFacts(a)
  const row = f.rows.find(r => r.label === 'Reset')!
  expect(row.value).toBe(when)
  expect(row.value).toMatch(/^[A-Z][a-z]{2} \d{1,2} \d\d:\d\d$/)
  expect(row.note).toBe('gave back 31 pts \u00b7 78 pts used this window')
  expect(row.warn).toBe(undefined)
  expect(statLines(a).join('\n')).toContain(`Reset: ${when}, gave back 31 pts · 78 pts used this window.`)
  // no reset in the window: no row
  const len = 5 * HOUR
  const start = RESET_B - len
  const plain = analyze(
    groupWindows([stored('five_hour', RESET_B, [[start + HOUR, 10], [start + 2 * HOUR, 20]])], 'five_hour'),
    'five_hour',
    start + 2 * HOUR,
  )!
  expect(plain.current!.resets).toEqual([])
  expect(paneFacts(plain).rows.some(r => r.label === 'Reset')).toBe(false)
  expect(statLines(plain).join('\n')).not.toMatch(/Reset:/)
})

test('an earlier window ends at its level, not at a stale last reading', () => {
  const len = 5 * HOUR
  const prevStart = RESET_A - len
  const a = analyze(
    groupWindows(
      [
        stored('five_hour', RESET_A, [
          [prevStart + HOUR, 50],
          [prevStart + 2 * HOUR, 94],
          [prevStart + 2 * HOUR + 60_000, 82], // a stale cached copy, last
        ]),
        stored('five_hour', RESET_B, [[RESET_B - len + HOUR, 10]]),
      ],
      'five_hour',
    ),
    'five_hour',
    RESET_B - len + HOUR,
  )!
  expect(a.previous[0]?.peak).toBe(94)
  expect(a.previous[0]?.final).toBe(94)
  expect(statLines(a).join('\n')).toMatch(/ended at 94%, peak 94%/)
})

test('the reset hint shows only when the limit is predicted before the reset', () => {
  // Jason's window: 100% in 1d 2h at 48 pts/day, so a reset would give ~2d 2h
  const hit = paneFacts(jasonAnalysis()).rows.find(r => r.label === 'Warning')!
  expect(hit.value).toBe('Limit hit before reset')
  expect(hit.warn).toBe(true)
  // the window already holds a reset, so it is "another"
  expect(hit.note).toBe('if you have another usage reset, using it at the limit refills 100 pts: ~2d 2h at this rate')
  expect(statLines(jasonAnalysis()).join('\n')).toMatch(
    /Warning: limit hit before reset; if you have another usage reset, using it at the limit refills 100 pts: ~2d 2h at this rate\./,
  )
  // 16 pts/h to 80% at reset: no Warning, no hint
  const len = 5 * HOUR
  const start = RESET_B - len
  const pts = Array.from({ length: 8 }, (_, i) => [start + 0.25 * (i + 1) * HOUR, 4 * (i + 1)] as [number, number])
  const ok = analyze(groupWindows([stored('five_hour', RESET_B, pts)], 'five_hour'), 'five_hour', start + 2 * HOUR)!
  expect(paneFacts(ok).rows.some(r => r.label === 'Warning')).toBe(false)
  expect(statLines(ok).join('\n')).not.toMatch(/usage reset/)
})

// Reset markers (a session saw a reading fall to ~0 inside its own key).
const withMarks = (w: StoredWindow, r: number[]): StoredWindow => ({ ...w, r })

function fiveHour(list: [number, number][], r?: number[]) {
  const start = RESET_B - 5 * HOUR
  const w = stored('five_hour', RESET_B, list.map(([m, p]) => [start + m * 60_000, p] as [number, number]))
  return analyze(
    groupWindows([r ? withMarks(w, r.map(m => start + m * 60_000)) : w], 'five_hour'),
    'five_hour',
    start + 3 * HOUR,
  )!
}

test('a marked 5-hour reset followed by fast use within 15 minutes is a reset', () => {
  // 30 at 1 h, 0 at 2 h (marked), then 25 and 40 within 10 minutes, 60 at 3 h
  const list: [number, number][] = [[60, 30], [120, 0], [125, 25], [130, 40], [180, 60]]
  const a = fiveHour(list, [120])
  expect(a.current!.pct).toBe(60)
  // 30 before + 25 + 15 + 20 after the reset
  expect(near(a.current!.used, 90)).toBe(true)
  expect(a.current!.resets.length).toBe(1)
  expect(a.current!.resets[0]!.before).toBe(30)
  expect(near(a.current!.resets[0]!.x, 2 * HOUR)).toBe(true)
  // 60 + 90 / 3 h x 2 h = 120
  expect(a.projected).toBe(120)
  // without a marker the same readings are read as stale (no reset, used 60)
  const old = fiveHour(list)
  expect(old.current!.resets.length).toBe(0)
  expect(near(old.current!.used, 60)).toBe(true)
})

test('a marked reset as the latest reading shows the post-reset level at once', () => {
  const a = fiveHour([[60, 50], [120, 0]], [120])
  expect(a.current!.pct).toBe(0)
  expect(near(a.current!.used, 50)).toBe(true)
  expect(a.current!.resets[0]!.before).toBe(50)
  expect(paneFacts(a).current!.pct).toBe('0%')
  expect(paneFacts(a).rows.find(r => r.label === 'Reset')?.note).toBe('gave back 50 pts · 50 pts used this window')
  // unmarked, the single low reading is held as stale
  expect(fiveHour([[60, 50], [120, 0]]).current!.pct).toBe(50)
})

test('stale copies after a marked reset are ignored and the reset keeps its time', () => {
  const len = 7 * DAY
  const cur = RESET_B + 100 * DAY
  const start = cur - len
  const w = stored('seven_day', cur, [
    [start + 1.94 * DAY, 31],
    [start + 1.95 * DAY, 0],
    [start + 1.955 * DAY, 30],
    [start + 1.956 * DAY, 18],
    [start + 1.96 * DAY, 2],
  ])
  const a = analyze(
    groupWindows([withMarks(w, [start + 1.95 * DAY])], 'seven_day'),
    'seven_day',
    start + 2 * DAY,
  )!
  expect(a.current!.pct).toBe(2)
  expect(near(a.current!.used, 33)).toBe(true)
  expect(a.current!.resets.length).toBe(1)
  expect(near(a.current!.resets[0]!.x, 1.95 * DAY)).toBe(true)
  expect(a.current!.resets[0]!.before).toBe(31)
})

test('data without markers analyses exactly as before; a marker with no low reading is ignored', () => {
  const len = 7 * DAY
  const cur = RESET_B + 100 * DAY
  const start = cur - len
  const list = JASON.map(p => [start + p.x, p.pct] as [number, number])
  const run = (w: StoredWindow) =>
    analyze(groupWindows([w], 'seven_day'), 'seven_day', start + 2.72 * DAY)!
  const base = stored('seven_day', cur, list)
  const plain = run(base)
  expect(run({ ...base, r: [] })).toEqual(plain)
  const noLow = run(withMarks(base, [start + 1.5 * DAY, start + 2.22 * DAY]))
  expect(noLow.current!.pct).toBe(plain.current!.pct)
  expect(noLow.current!.used).toBe(plain.current!.used)
  expect(noLow.current!.resets).toEqual(plain.current!.resets)
  expect(noLow.cone).toEqual(plain.cone)
  expect(noLow.paceDelta).toBe(plain.paceDelta)
  expect(plain.current!.w.resetMarks).toBe(undefined)
})

test('a measured fall to ~0 inside one key records a marker; nothing else does', async () => {
  const $ = fake()
  const t = RESET_A - 3 * HOUR
  const lim = (pct: number) => [{ kind: 'five_hour', percentUsed: pct, resetsAt: iso(RESET_A) }]
  const get = async (sid: string) =>
    (await $.store.get(`w:five_hour:${RESET_A}:${sid}`)) as StoredWindow
  await recordSamples($, lim(31), t, 'sa')
  await recordSamples($, lim(22), t + 1000, 'sa') // down 9, not to ~0
  await recordSamples($, lim(12), t + 2000, 'sa')
  await recordSamples($, lim(8), t + 3000, 'sa')
  expect((await get('sa')).r).toBe(undefined)
  await recordSamples($, lim(0), t + 4000, 'sa') // 8 -> 0: down only 8
  expect((await get('sa')).r).toBe(undefined)
  await recordSamples($, lim(40), t + 5000, 'sa')
  await recordSamples($, lim(2), t + 6000, 'sa') // 40 -> 2
  expect((await get('sa')).r).toEqual([t + 6000])
  // another session starting at 0 has no earlier reading in its own key
  await recordSamples($, lim(0), t + 7000, 'sb')
  expect((await get('sb')).r).toBe(undefined)
  // a cached reading never marks
  await recordSamples($, lim(50), t + 8000, 'sc')
  await recordSamples($, lim(0), t + 9000, 'sc', { cached: true })
  expect((await get('sc')).r).toBe(undefined)
  // the marker survives later writes of the key
  await recordSamples($, lim(5), t + 10_000, 'sa')
  expect((await get('sa')).r).toEqual([t + 6000])
})

test('compaction keeps the markers of every key, and a window clusters them', async () => {
  const $ = fake()
  const t = RESET_A - 2 * HOUR
  const lim = (pct: number) => [{ kind: 'five_hour', percentUsed: pct, resetsAt: iso(RESET_A) }]
  for (const [sid, off] of [['a', 0], ['b', 20_000]] as const) {
    await recordSamples($, lim(30), t + off, sid)
    await recordSamples($, lim(0), t + 60_000 + off, sid)
    await recordSamples($, lim(4), t + 120_000 + off, sid)
  }
  expect((await $.store.keys()).length).toBe(2)
  // a new window opens after the old one reset: that triggers the compaction
  await recordSamples($, [{ kind: 'five_hour', percentUsed: 1, resetsAt: iso(RESET_B) }], RESET_A + HOUR, 'a')
  const merged = (await $.store.get(`w:five_hour:${RESET_A}:merged`)) as StoredWindow
  expect(merged.r).toEqual([t + 60_000, t + 80_000])
  await compactPast($, RESET_A + HOUR) // idempotent
  expect(((await $.store.get(`w:five_hour:${RESET_A}:merged`)) as StoredWindow).r).toEqual(merged.r)
  // the two sessions saw one reset: the window keeps the earliest
  const w = groupWindows(await loadAll($), 'five_hour')
  expect(w[0]?.resetMarks).toEqual([t + 60_000])
  expect(w[1]?.resetMarks).toBe(undefined)
  // a merged window without markers gets no `r`
  const $2 = fake()
  await $2.store.set(`w:five_hour:${RESET_A}:a`, stored('five_hour', RESET_A, [[t, 5]]))
  await compactPast($2, RESET_A + HOUR)
  expect('r' in ((await $2.store.get(`w:five_hour:${RESET_A}:merged`)) as object)).toBe(false)
})

test('stored values with or without markers load; a malformed marker list is treated as absent', async () => {
  const $ = fake()
  const base = stored('five_hour', RESET_A, [[1000, 5]])
  await $.store.set(`w:five_hour:${RESET_A}:old`, base)
  await $.store.set(`w:five_hour:${RESET_A}:new`, { ...base, r: [1000] })
  await $.store.set(`w:five_hour:${RESET_A}:empty`, { ...base, r: [] })
  await $.store.set(`w:five_hour:${RESET_A}:str`, { ...base, r: 'x' })
  await $.store.set(`w:five_hour:${RESET_A}:mixed`, { ...base, r: [1000, 'x'] })
  await $.store.set(`w:five_hour:${RESET_A}:null`, { ...base, r: null })
  const all = await loadAll($)
  // a malformed list is dropped, the samples beside it are kept
  expect(all.length).toBe(6)
  expect(all.every(w => w.s.length === 1)).toBe(true)
  expect(all.map(w => w.r).filter(r => r !== undefined).length).toBe(2)
})

test('compaction keeps the reset reading and the level before it when use resumes fast', async () => {
  const $ = fake()
  const len = 5 * HOUR
  const t0 = RESET_A - len
  // a rise to 40 over 2 h, a reset (marked) to 0, then a fast rise to 30 (a
  // reading every 20 s: the reset reading is one of many)
  const sorted: Sample[] = []
  for (let i = 0; i <= 360; i++) sorted.push({ t: t0 + i * 20_000, pct: Math.round(i / 9) })
  const mark = t0 + 361 * 20_000
  sorted.push({ t: mark, pct: 0 })
  for (let i = 1; i <= 300; i++) sorted.push({ t: mark + i * 20_000, pct: Math.min(30, i) })
  await $.store.set(`w:five_hour:${RESET_A}:a`, { kind: 'five_hour', resets: RESET_A, s: sorted, r: [mark] })
  const before = analyze(groupWindows(await loadAll($), 'five_hour'), 'five_hour', RESET_A + HOUR)!
  await compactPast($, RESET_A + HOUR)
  const merged = (await $.store.get(`w:five_hour:${RESET_A}:merged`)) as StoredWindow
  expect(merged.s.some(x => x.t === mark && x.pct === 0)).toBe(true)
  const after = analyze(groupWindows(await loadAll($), 'five_hour'), 'five_hour', RESET_A + HOUR)!
  expect(after.previous[0]!.final).toBe(before.previous[0]!.final)
  expect(after.previous[0]!.final).toBe(30)
  expect(resetsIn(after.previous[0]!.points, len, after.previous[0]!.marks).length).toBe(1)
  await compactPast($, RESET_A + HOUR) // idempotent
  expect(((await $.store.get(`w:five_hour:${RESET_A}:merged`)) as StoredWindow).s).toEqual(merged.s)
})

// A cached first reading can be a stale high; a measured 0 after it in the same
// key then looks like a fall. The store cannot tell (the sample has no flag), so
// this records a marker: documented here, not guarded.
test('a measured 0 after a cached first reading in one key records a marker', async () => {
  const $ = fake()
  const t = RESET_A - 2 * HOUR
  const lim = (pct: number) => [{ kind: 'five_hour', percentUsed: pct, resetsAt: iso(RESET_A) }]
  await recordSamples($, lim(50), t, 'sx', { cached: true })
  await recordSamples($, lim(0), t + 1000, 'sx')
  const v = (await $.store.get(`w:five_hour:${RESET_A}:sx`)) as StoredWindow
  expect(v.s.map(x => x.pct)).toEqual([50, 0])
  expect(v.r).toEqual([t + 1000])
})

// CP3: the chart, the wording and the edges of reset handling.

test('chart: a dashed marker and a "reset" label at each reset, clear of the other labels', () => {
  const a = jasonAnalysis()
  const svg = chartSvg(a)!
  const rx = 38 + (a.current!.resets[0]!.x / a.lenMs) * (W - 38 - 14)
  const m = [...svg.matchAll(/<line x1="([\d.]+)" x2="([\d.]+)" y1="22" y2="246" stroke="#2f81f7" stroke-opacity="0.5" stroke-dasharray="4 3"\/>/g)]
  expect(m.length).toBe(1)
  expect(near(Number(m[0]![1]), rx, 0.06)).toBe(true)
  const labels = [...svg.matchAll(/<text x="([\d.-]+)" y="([\d.-]+)" text-anchor="(start|end)"[^>]*>([^<]*)<\/text>/g)]
    .map(t => ({ x: Number(t[1]), y: Number(t[2]), anchor: t[3] as 'start' | 'end', text: t[4]! }))
  const reset = labels.find(l => l.text === 'reset')!
  expect(reset).toBeDefined()
  const rb = labelBox(reset)
  expect(rb.x0 >= 38 && rb.x1 <= W - 14 && rb.y0 >= 22 && rb.y1 <= 246).toBe(true)
  // beside its line
  expect(Math.min(Math.abs(rb.x0 - rx), Math.abs(rb.x1 - rx)) <= 6).toBe(true)
  for (const o of labels.filter(l => l !== reset && /^100% in|^last window/.test(l.text)).map(labelBox)) {
    expect(rb.x0 < o.x1 && o.x0 < rb.x1 && rb.y0 < o.y1 && o.y0 < rb.y1).toBe(false)
  }
  // two resets: two markers, two labels that do not overlap each other
  const two = fiveHour([[30, 40], [60, 0], [90, 30], [120, 0], [150, 20]], [60, 120])
  const s2 = chartSvg(two)!
  expect(s2.match(/stroke-opacity="0.5" stroke-dasharray="4 3"/g)?.length).toBe(2)
  const l2 = [...s2.matchAll(/<text x="([\d.-]+)" y="([\d.-]+)" text-anchor="(start|end)"[^>]*>reset<\/text>/g)]
    .map(t => labelBox({ x: Number(t[1]), y: Number(t[2]), anchor: t[3] as 'start' | 'end', text: 'reset' }))
  expect(l2.length).toBe(2)
  expect(l2[0]!.x0 < l2[1]!.x1 && l2[1]!.x0 < l2[0]!.x1 && l2[0]!.y0 < l2[1]!.y1 && l2[1]!.y0 < l2[0]!.y1).toBe(false)
  // no reset in the window: no marker
  const plain = fiveHour([[60, 10], [120, 20]])
  expect(chartSvg(plain)).not.toMatch(/stroke-dasharray="4 3"|>reset</)
})

test('chart: lines are drawn from the cleaned readings and end at the level', () => {
  const len = 5 * HOUR
  const prevStart = RESET_A - len
  const a = analyze(
    groupWindows(
      [
        stored('five_hour', RESET_A, [
          [prevStart + HOUR, 50],
          [prevStart + 2 * HOUR, 94],
          [prevStart + 2 * HOUR + 60_000, 82], // stale cached copy, last
        ]),
        stored('five_hour', RESET_B, [[RESET_B - len + HOUR, 10]]),
      ],
      'five_hour',
    ),
    'five_hour',
    RESET_B - len + HOUR,
  )!
  const py = (p: number) => Math.round((22 + (1 - p / 100) * 224) * 10) / 10
  const svg = chartSvg(a)!
  const path = svg.match(/<path d="([^"]*)" fill="none" stroke="#9aa0a8"/)![1]!
  expect(path).toContain(`V${py(94)}`)
  expect(path).not.toContain(`V${py(82)}`)
  // the dot sits where the line ends
  expect(svg).toContain(`cy="${py(94)}" r="3" fill="#9aa0a8"`)
  expect(svg).toMatch(/>last window ended at 94%</)
  expect(svg).not.toMatch(/last seen/)
  // the current line leaves out the stale copies (30 and 18) after the reset
  const j = chartSvg(jasonAnalysis())!
  const cur = j.match(/<path d="([^"]*)" fill="none" stroke="#2f81f7" stroke-width="3"/)![1]!
  expect(cur).not.toContain(`V${py(30)}`)
  expect(cur).not.toContain(`V${py(18)}`)
  expect(cur).toContain(`V${py(47)}`)
  expect(jasonAnalysis().current!.clean.map(p => p.pct)).not.toContain(30)
  expect(jasonAnalysis().current!.clean.at(-1)!.pct).toBe(47)
})

test('wording: the Reset row for one reset and for several', () => {
  const one = fiveHour([[60, 50], [120, 0], [150, 20]], [120])
  const row = paneFacts(one).rows.find(r => r.label === 'Reset')!
  expect(row.value).toBe(fmtDate(RESET_B - 5 * HOUR + 120 * 60_000))
  expect(row.note).toBe('gave back 50 pts \u00b7 70 pts used this window')
  const two = fiveHour([[30, 40], [60, 0], [90, 30], [120, 0], [150, 20]], [60, 120])
  expect(two.current!.resets.length).toBe(2)
  const latest = fmtDate(RESET_B - 5 * HOUR + 120 * 60_000)
  const r2 = paneFacts(two).rows.find(r => r.label === 'Reset')!
  expect(r2.value).toBe('2 resets, 70 pts back')
  expect(r2.note).toBe(`latest ${latest} \u00b7 90 pts used this window`)
  expect(statLines(two).join('\n')).toContain(`Reset: 2 resets, 70 pts back, latest ${latest} \u00b7 90 pts used this window.`)
})

test('wording: a plain window gets the plain hint, a window with a reset gets "another"', () => {
  const len = 5 * HOUR
  const start = RESET_B - len
  // 40 pts/h: the limit is hit well before the reset, no reset in the window
  const pts = Array.from({ length: 8 }, (_, i) => [start + 0.25 * (i + 1) * HOUR, 10 * (i + 1)] as [number, number])
  const a = analyze(groupWindows([stored('five_hour', RESET_B, pts)], 'five_hour'), 'five_hour', start + 2 * HOUR)!
  expect(a.current!.resets.length).toBe(0)
  const w = paneFacts(a).rows.find(r => r.label === 'Warning')!
  expect(w.value).toBe('Limit hit before reset')
  expect(w.note).toMatch(/^if you have a usage reset, using it at the limit refills 100 pts: ~/)
  expect(statLines(a).join('\n')).toMatch(/Warning: limit hit before reset; if you have a usage reset, /)
})

test('an early-ended window is listed with its real end', () => {
  const len = 5 * HOUR
  const tA = RESET_A - 3 * HOUR // a usage reset at this time opened a new window
  const w = analyze(
    groupWindows(
      [
        stored('five_hour', RESET_A, [[RESET_A - len + HOUR, 40], [tA - 600_000, 70]]),
        stored('five_hour', tA + len, [[tA, 0], [tA + 30 * 60_000, 10]]),
      ],
      'five_hour',
    ),
    'five_hour',
    tA + HOUR,
  )!
  expect(w.current!.w.resets).toBe(tA + len)
  expect(w.previous[0]!.endedAt).toBe(tA)
  const f = paneFacts(w)
  expect(f.earlier[0]).toEqual({ date: fmtDate(tA), final: '70%', peak: '70%', early: true })
  expect(statLines(w).join('\n')).toContain(`Earlier, reset early ${fmtDate(tA)}: ended at 70%, peak 70%.`)
  // the line and dot stop at the real end, not at the window's end
  const svg = chartSvg(w)!
  const px = (x: number) => 38 + (x / len) * (W - 38 - 14)
  const endX = tA - (RESET_A - len)
  const dot = svg.match(/<circle cx="([\d.]+)" cy="[\d.]+" r="3" fill="#9aa0a8"\/>/)!
  expect(near(Number(dot[1]), px(endX), 0.06)).toBe(true)
  // an ordinary ended window has no end of its own
  const plain = analyze(
    groupWindows(
      [stored('five_hour', RESET_A, [[RESET_A - len + HOUR, 40]]), stored('five_hour', RESET_B, [[RESET_B - len + HOUR, 5]])],
      'five_hour',
    ),
    'five_hour',
    RESET_B - len + HOUR,
  )!
  expect(plain.previous[0]!.endedAt).toBe(undefined)
  expect(paneFacts(plain).earlier[0]!.early).toBe(undefined)
})

test('when readings stop, the pane says since when', () => {
  const len = 5 * HOUR
  const last = RESET_A - len + 2 * HOUR
  const a = analyze(
    groupWindows([stored('five_hour', RESET_A, [[RESET_A - len + HOUR, 50], [last, 94]])], 'five_hour'),
    'five_hour',
    RESET_A + 28 * HOUR,
  )!
  expect(a.current).toBe(undefined)
  expect(a.lastReading).toBe(last)
  expect(paneFacts(a).empty).toBe(`No 5-hour reading since ${fmtDate(last)}`)
  expect(statLines(a)[0]).toBe(`No 5-hour window is active: no reading since ${fmtDate(last)}.`)
  // nothing recorded at all: the old wording
  const none = analyze([], 'five_hour', RESET_A)!
  expect(none.lastReading).toBe(undefined)
  expect(paneFacts(none).empty).toBe('No 5-hour window active')
})

test('the chart alt text mentions the resets', async ($, on) => {
  mock.store(on)
  const clock = mock.clock(on, { now: RESET_A - 4 * HOUR })
  on('session.measure', (_, e) => ({ changed: e.changed }))
  const read = (pct: number) =>
    $.session.measure({
      context: { window: 200000 },
      rateLimits: [{ kind: 'five_hour', percentUsed: pct, resetsAt: iso(RESET_A) }],
      changed: ['rateLimits'],
    })
  await read(40)
  await clock.set(RESET_A - 4 * HOUR + 600_000)
  await read(0) // a measured fall to ~0 in the same key: a usage reset
  await clock.set(RESET_A - 4 * HOUR + 1_200_000)
  await read(6)
  await clock.set(RESET_A - 2 * HOUR)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const svg = (await ui.find({ type: 'Svg' })) as { props?: { alt?: string } } | undefined
  expect(svg?.props?.alt).toMatch(/ A usage reset at [A-Z][a-z]{2} \d{1,2} \d\d:\d\d gave back 40 points, marked by a dashed vertical line\.$/)
  await ui.unmount()
})

test('compaction keeps same-time samples of different keys', async () => {
  const $ = fake()
  const t = RESET_A - 2 * HOUR
  await $.store.set(`w:five_hour:${RESET_A}:a`, stored('five_hour', RESET_A, [[t, 10], [t + 1000, 20]]))
  await $.store.set(`w:five_hour:${RESET_A}:b`, stored('five_hour', RESET_A, [[t + 1000, 25], [t + 2000, 30]]))
  await compactPast($, RESET_A + HOUR)
  const merged = (await $.store.get(`w:five_hour:${RESET_A}:merged`)) as StoredWindow
  expect(merged.s.map(x => x.pct)).toEqual([10, 20, 25, 30])
  expect(merged.s.map(x => x.t)).toEqual([t, t + 1000, t + 1000, t + 2000])
  // with a marker at that time both are still kept
  const $2 = fake()
  await $2.store.set(`w:five_hour:${RESET_A}:a`, { ...stored('five_hour', RESET_A, [[t, 10], [t + 1000, 20]]), r: [t + 1000] })
  await $2.store.set(`w:five_hour:${RESET_A}:b`, stored('five_hour', RESET_A, [[t + 1000, 25]]))
  await compactPast($2, RESET_A + HOUR)
  const m2 = (await $2.store.get(`w:five_hour:${RESET_A}:merged`)) as StoredWindow
  expect(m2.s.map(x => x.pct)).toEqual([10, 20, 25])
})

test('readSettings: defaults, mapping, and bad values fall back', () => {
  expect(readSettings({})).toEqual({
    showButton: true,
    defaultWindow: 'five_hour',
    showPrediction: true,
    showEarlier: true,
    warnAt: 100,
  })
  expect(readSettings(undefined).warnAt).toBe(100)
  expect(
    readSettings({ showButton: false, defaultWindow: '7-day', showPrediction: false, showEarlier: false, warnAt: 80 }),
  ).toEqual({
    showButton: false,
    defaultWindow: 'seven_day',
    showPrediction: false,
    showEarlier: false,
    warnAt: 80,
  })
  // out of range: clamped to 50..100
  expect(readSettings({ warnAt: 10 }).warnAt).toBe(50)
  expect(readSettings({ warnAt: 250 }).warnAt).toBe(100)
  expect(readSettings({ warnAt: 72.5 }).warnAt).toBe(72.5)
  // wrong types: the default
  expect(readSettings({ warnAt: '80' }).warnAt).toBe(100)
  expect(readSettings({ warnAt: Number.NaN }).warnAt).toBe(100)
  expect(readSettings({ warnAt: Infinity }).warnAt).toBe(100)
  const bad = readSettings({
    showButton: 'no',
    showPrediction: 0,
    showEarlier: ['x'],
    defaultWindow: 'month',
  })
  expect(bad.showButton).toBe(true)
  expect(bad.showPrediction).toBe(true)
  expect(bad.showEarlier).toBe(true)
  expect(bad.defaultWindow).toBe('five_hour')
})

// Four earlier windows (rising to 90) and a current one: a prediction and
// faint earlier lines are both drawn.
function settingsFixture() {
  const len = 5 * HOUR
  const sw: StoredWindow[] = []
  for (let i = 0; i < 4; i++) {
    const r = RESET_A - (4 - i) * len
    sw.push(stored('five_hour', r, [[r - len + 0.5 * HOUR, 10], [r - len + 3 * HOUR, 90]]))
  }
  sw.push(stored('five_hour', RESET_B, [[RESET_B - len + 0.5 * HOUR, 40], [RESET_B - len + HOUR, 45]]))
  return analyze(groupWindows(sw, 'five_hour'), 'five_hour', RESET_B - len + 1.2 * HOUR)!
}

test('chart options: cone off leaves out the prediction; earlier off the earlier windows', () => {
  const a = settingsFixture()
  const full = chartSvg(a)!
  expect(full).toMatch(/>prediction</)
  expect(full).toMatch(/fill-opacity="0.13"/)
  expect(full).toMatch(/stroke-dasharray="5 4"/)
  expect(full).toMatch(/>previous windows</)
  expect(full).toMatch(/<path[^>]*stroke="#9aa0a8"/)
  expect(chartSvg(a, {})).toBe(full)

  const noCone = chartSvg(a, { cone: false })!
  expect(noCone).not.toMatch(/>prediction</)
  expect(noCone).not.toMatch(/fill-opacity="0.13"/)
  expect(noCone).not.toMatch(/stroke-dasharray="5 4"/)
  expect(noCone).not.toMatch(/% in ~/)
  expect(noCone).toMatch(/>previous windows</)

  const noEarlier = chartSvg(a, { earlier: false })!
  expect(noEarlier).not.toMatch(/>previous windows</)
  expect(noEarlier).not.toMatch(/<path[^>]*stroke="#9aa0a8"/)
  expect(noEarlier).not.toMatch(/<circle[^>]*fill="#9aa0a8"/)
  expect(noEarlier).not.toMatch(/last window ended/)
  expect(noEarlier).toMatch(/>prediction</)
})

test('warnAt: the warning fires at the chosen level, not only at 100', () => {
  const a = fiveHour([[60, 30], [150, 50]])
  const end = a.cone!.mean.length - 1
  expect(a.cone!.mean[end]).toBeGreaterThan(83)
  expect(a.cone!.mean[end]).toBeLessThan(84)
  const warn = (f: ReturnType<typeof paneFacts>) => f.rows.find(r => r.label === 'Warning')
  expect(warn(paneFacts(a))).toBe(undefined)
  expect(warn(paneFacts(a, { warnAt: 100 }))).toBe(undefined)
  expect(warn(paneFacts(a, { warnAt: 90 }))).toBe(undefined)
  const w = warn(paneFacts(a, { warnAt: 80 }))!
  expect(w.warn).toBe(true)
  expect(w.value).toBe('Over 80% before reset')
  expect(w.note).toMatch(/^about 80% in \d/)
  // the level met only at the reset itself
  const atEnd = warn(paneFacts(a, { warnAt: a.cone!.mean[end]! }))!
  expect(atEnd.value).toMatch(/^Over 83\.\d% before reset$/)
  expect(atEnd.note).toMatch(/^about 83\.\d% at reset$/)
  // reaching the limit itself still reads as the limit
  const hit = fiveHour([[60, 40], [170, 70]])
  expect(warn(paneFacts(hit, { warnAt: 80 }))?.value).toBe('Limit hit before reset')
})

test('hitX: crossing a level below 100', () => {
  expect(hitX([0, 10, 20], [50, 70, 90], 80)).toBe(15)
  expect(hitX([0, 10], [50, 60], 75)).toBe(undefined)
  expect(hitX([0, 10, 20], [50, 100, 100])).toBe(10)
})


test('default settings: the pane opens on 5-hour and carries the settings caption', async ($, on) => {
  mock.store(on)
  mock.clock(on, { now: RESET_A - 2 * HOUR })
  on('command.register', () => ({ value: { command: 'usage-forecast' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.usage', () => ({
    value: {
      startedAt: 0,
      context: { window: 200000 },
      rateLimits: [
        { kind: 'five_hour', percentUsed: 20, resetsAt: iso(RESET_A) },
        { kind: 'seven_day', percentUsed: 33, resetsAt: iso(RESET_A + 3 * DAY) },
      ],
    },
  }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /^20%$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^33%$/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /Settings: \/config/ })).toBeDefined()
  // control for the "off" test below: by default the same fixture draws all of it
  const svg = (await ui.find({ type: 'Svg' })) as { props?: { source?: string; alt?: string } } | undefined
  expect(svg).toBeDefined()
  expect(svg?.props?.source).toMatch(/>prediction</)
  expect(svg?.props?.source).toMatch(/>previous windows</)
  expect(svg?.props?.alt).toMatch(/previous windows, with a shaded/)
  expect(await ui.find({ type: 'Text', text: /^Earlier windows$/ })).toBeDefined()
  await ui.unmount()
})

test('defaultWindow 7-day: the pane opens on the 7-day window', { options: { defaultWindow: '7-day' } }, async ($, on) => {
  mock.store(on)
  mock.clock(on, { now: RESET_A - 2 * HOUR })
  on('command.register', () => ({ value: { command: 'usage-forecast' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.usage', () => ({
    value: {
      startedAt: 0,
      context: { window: 200000 },
      rateLimits: [
        { kind: 'five_hour', percentUsed: 20, resetsAt: iso(RESET_A) },
        { kind: 'seven_day', percentUsed: 33, resetsAt: iso(RESET_A + 3 * DAY) },
      ],
    },
  }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /^33%$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^20%$/ })).toBeUndefined()
  await ui.unmount()
})

test('showPrediction and showEarlier off: the pane hides them', { options: { showPrediction: false, showEarlier: false } }, async ($, on) => {
  mock.store(on)
  mock.clock(on, { now: RESET_A - 2 * HOUR })
  on('command.register', () => ({ value: { command: 'usage-forecast' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.usage', () => ({
    value: {
      startedAt: 0,
      context: { window: 200000 },
      rateLimits: [{ kind: 'five_hour', percentUsed: 20, resetsAt: iso(RESET_A) }],
    },
  }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const svg = (await ui.find({ type: 'Svg' })) as { props?: { source?: string; alt?: string } } | undefined
  expect(svg).toBeDefined()
  expect(typeof svg?.props?.source).toBe('string')
  expect(svg?.props?.source).not.toMatch(/>prediction</)
  expect(svg?.props?.source).not.toMatch(/>previous windows</)
  expect(svg?.props?.alt).toMatch(/^Line chart of 5-hour usage percent/)
  expect(svg?.props?.alt).not.toMatch(/shaded|previous windows/)
  expect(await ui.find({ type: 'Text', text: /^Earlier windows$/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /^Prediction$/ })).toBeDefined()
  await ui.unmount()
})

test('settings never reach the store: only w: keys after a session', { options: { showButton: false, defaultWindow: '7-day', showPrediction: false, showEarlier: false, warnAt: 80 } }, async ($, on) => {
  // an in-memory store, kept here so the test can read its keys
  const mem = new Map<string, unknown>()
  on('store.get', (_, e) => ({ value: structuredClone(mem.get(e.key)) }))
  on('store.set', (_, e) => {
    mem.set(e.key, structuredClone(e.value))
    return { value: undefined }
  })
  on('store.delete', (_, e) => {
    mem.delete(e.key)
    return { value: undefined }
  })
  on('store.keys', () => ({ value: [...mem.keys()] }))
  mock.clock(on, { now: RESET_A - 2 * HOUR })
  on('command.register', () => ({ value: { command: 'usage-forecast' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.usage', () => ({
    value: {
      startedAt: 0,
      context: { window: 200000 },
      rateLimits: [{ kind: 'five_hour', percentUsed: 20, resetsAt: iso(RESET_A) }],
    },
  }))
  on('session.measure', (_, e) => ({ changed: e.changed }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.unmount()
  const keys = [...mem.keys()]
  expect(keys.length).toBeGreaterThan(0)
  expect(keys.every(k => k.startsWith('w:'))).toBe(true)
})

const MODE = { plugin: 'usage-forecast', component: 'SessionMode', props: { modes: ['focus'] } } as const

test('showButton on: the footer button follows the engine labels; a press opens the pane', async ($, on) => {
  const opened: { id: string; title?: string }[] = []
  on('ui.render', { component: 'SessionMode' }, ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>focus</Text>
  })
  on('ui.open', (_, e) => {
    opened.push({ id: e.id, title: e.title })
    return { value: { isPlaced: true } }
  })
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...MODE, surface })
    expect(await ui.drawn()).toMatchObject({ children: [{ type: 'Text' }, { type: 'Button', props: { key: 'usage' } }] })
    expect((await ui.find({ type: 'Button', key: 'usage' }))?.text).toBe('Usage')
    await ui.press({ key: 'usage' })
    await ui.unmount()
  }
  expect(opened).toEqual([
    { id: 'usage-forecast', title: 'Usage' },
    { id: 'usage-forecast', title: 'Usage' },
  ])
})

test('showButton on: a refused open throws nothing', async ($, on) => {
  on('ui.render', { component: 'SessionMode' }, ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>focus</Text>
  })
  on('ui.open', () => {
    throw new Error('refused')
  })
  const ui = await $.ui.mount({ ...MODE, surface: 'desktop' })
  await ui.press({ key: 'usage' })
  expect(await ui.find({ type: 'Button', key: 'usage' })).toBeDefined()
  await ui.unmount()
})

test('showButton off: the footer is the engine labels alone', { options: { showButton: false } }, async ($, on) => {
  on('ui.render', { component: 'SessionMode' }, ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>focus</Text>
  })
  on('ui.open', () => ({ value: { isPlaced: true } }))
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...MODE, surface })
    expect(await ui.find({ type: 'Button', key: 'usage' })).toBeUndefined()
    expect(await ui.drawn()).toMatchObject({ type: 'Text' })
    await ui.unmount()
  }
})
