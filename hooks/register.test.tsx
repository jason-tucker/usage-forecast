import { expect, mock, test } from 'claude-code/testing'

import { MAX_SOURCE, chartSvg, thin } from './chart'
import {
  DAY,
  HOUR,
  analyze,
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
  valueAt,
  type StoredWindow,
} from './model'
import { compactPast, loadAll, recordSamples, type Dollar } from './store'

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
  expect(a.cone).toBe(undefined)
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
  const c = a.cone!
  expect(c.n).toBe(3)
  expect(c.xs.length).toBe(25)
  expect(c.mean[0]).toBe(10)
  expect(c.lo[0]).toBe(10)
  expect(c.hi[0]).toBe(10)
  const end = c.mean.length - 1
  // predictions 10+10, 10+20, 10+30 -> mean 30, population sd sqrt(200/3)
  expect(Math.abs(c.mean[end]! - 30) < 1e-9).toBe(true)
  const sd = Math.sqrt(200 / 3)
  expect(Math.abs(c.hi[end]! - (30 + sd)) < 1e-9).toBe(true)
  expect(Math.abs(c.lo[end]! - (30 - sd)) < 1e-9).toBe(true)
  const text = statLines(a).join('\n')
  expect(text).toMatch(/Prediction: 30% at reset \(range 21\.8-38\.2%, from 3 earlier windows\)\./)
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
})

test('cone: falls back to a dashed linear line without earlier windows', () => {
  const a = coneFixture([])
  expect(a.cone).toBe(undefined)
  expect(a.projected).toBe(50)
  expect(statLines(a).join('\n')).toMatch(/^Projection: 50% at reset/m)
  const svg = chartSvg(a)!
  expect(svg).toMatch(/<path[^>]*stroke-dasharray="5 4"/)
  expect(svg).not.toMatch(/<path[^>]*fill-opacity="0.13"/)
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
  expect(a.cone?.n).toBe(2)
  const end = a.cone!.mean.length - 1
  expect(Math.abs(a.cone!.mean[end]! - 40) < 1e-9).toBe(true) // 10 + mean(20, 40)
  const svg = chartSvg(a)!
  expect(svg).toMatch(/<path[^>]*fill-opacity="0.13"/)
  expect(svg).toMatch(/>prediction</)
  expect(paneFacts(a).rows.find(r => r.label === 'Prediction')?.note).toMatch(/2 windows/)
})

test('7-day: fewer than 2 earlier windows draws the dashed linear line', () => {
  for (const n of [0, 1]) {
    const a = sevenFixture(n === 0 ? [] : [40])
    expect(a.cone).toBe(undefined)
    expect(a.projected).toBe(35) // 10% after 2 of 7 days
    const svg = chartSvg(a)!
    expect(svg).toMatch(/<path[^>]*stroke-dasharray="5 4"/)
    expect(svg).not.toMatch(/<path[^>]*fill-opacity="0.13"/)
    expect(paneFacts(a).rows.find(r => r.label === 'Prediction')?.note).toBe('linear')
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
  expect(f.rows.map(r => r.label)).toEqual(['Pace', 'Prediction', 'Linear', 'Warning'])
  expect(f.rows[3]?.warn).toBe(true)
  expect(f.rows[1]?.value).toBe('100% at reset')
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

test('linear above 100 reads ">100%"; the warning waits for 25% of the window', () => {
  const len = 7 * DAY
  const start = RESET_B - len
  const at = (ms: number) =>
    analyze(groupWindows([stored('seven_day', RESET_B, [[start + 1000, 40]])], 'seven_day'), 'seven_day', start + ms)!
  const soon = paneFacts(at(1.5 * DAY)) // 21% of the window
  expect(soon.rows.find(r => r.label === 'Prediction')?.value).toBe('>100% at reset')
  expect(soon.rows.some(r => r.warn)).toBe(false)
  expect(statLines(at(1.5 * DAY)).join('\n')).not.toMatch(/limit would be hit/)
  const later = paneFacts(at(2 * DAY)) // 28.6%
  expect(later.rows.some(r => r.warn)).toBe(true)
  expect(statLines(at(2 * DAY)).join('\n')).toMatch(/>100% at reset.*limit would be hit/)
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
  expect(a.cone?.n).toBe(2)
  const end = a.cone!.mean.length - 1
  expect(Math.abs(a.cone!.mean[end]! - 42) < 1e-9).toBe(true) // 10 + mean(42, 22)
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
