import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { UsageForecastKind } from '../types'
import { chartSvg, H, W } from './chart'
import { analyze, groupWindows, paneFacts, resetSummary } from './model'
import { readSettings } from './settings'
import { loadAll, recordSamples } from './store'

const PANE = 'usage-forecast'
const TITLE = 'Usage'

const revAtom = atom({ plugin: 'usage-forecast', key: 'rev' } as const, 0, {
  shape: 'rev-1',
})

const KINDS: { kind: UsageForecastKind; label: string }[] = [
  { kind: 'five_hour', label: '5-hour' },
  { kind: 'seven_day', label: '7-day' },
]

// Names this session's keys in the store; made once per load.
const SID = Math.random().toString(36).slice(2, 10)

export const register: Register = (on, options) => {
  const settings = readSettings(options)
  // Change the tag when what is stored changes: it declines an earlier shape.
  // Built here so the first window follows the setting; a pick made in the
  // session still wins, as state outlasts a reload.
  const kindAtom = atom(
    { plugin: 'usage-forecast', key: 'kind' } as const,
    settings.defaultWindow as UsageForecastKind,
    { shape: 'kind-1' },
  )
  on('session.start', async ($, e, next) => {
    try {
      await $.command.register({
        name: 'usage-forecast',
        description: 'Graph rate-limit usage against previous reset windows',
      })
    } catch {
      // Best effort.
    }
    const started = await next(e)
    try {
      const usage = await $.session.usage()
      await recordSamples($, usage.rateLimits, await $.clock.now(), SID, { cached: true })
      await update($, revAtom, n => n + 1)
    } catch {
      // Sampling is best effort and never blocks the session.
    }
    return started
  })

  on('command.run', { command: 'usage-forecast' }, async $ => {
    await $.ui.open({ id: PANE, title: TITLE })
    return { text: 'Usage pane opened.' }
  })

  on('session.measure', async ($, e, next) => {
    if (e.changed.includes('rateLimits')) {
      try {
        await recordSamples($, e.rateLimits, await $.clock.now(), SID)
        await update($, revAtom, n => n + 1)
      } catch {
        // Best effort.
      }
    }
    return next(e)
  })

  // The footer's Usage button, beside the engine's mode labels. Options are
  // fixed per activation, so with the setting off no hook is registered.
  if (settings.showButton) {
    on('ui.render', { component: 'SessionMode' }, async ($, e, next) => {
      const { Box, Button } = $.ui.resolve(e)
      const base = await next(e)
      return (
        <Box>
          {base}
          <Button
            key="usage"
            onPress={() => {
              // A refusal is not worth a message.
              $.ui.open({ id: PANE, title: TITLE }).catch(() => undefined)
            }}
          >
            Usage
          </Button>
        </Box>
      )
    })
  }

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const ui = $.ui.resolve(e)
    const { Box, Text, Button } = ui
    const kind = await read($, kindAtom)
    await read($, revAtom)
    const now = await $.clock.now()
    const stored = await loadAll($)
    const analysis = analyze(groupWindows(stored, kind), kind, now)
    const hasAny = stored.length > 0
    const facts = hasAny && analysis ? paneFacts(analysis, { warnAt: settings.warnAt }) : undefined
    const predicted = facts?.rows.find(r => r.label === 'Prediction')?.value
    const predictionAlt = predicted ? ` Prediction: ${predicted}.` : ''
    const rs = analysis ? resetSummary(analysis) : undefined
    const resetAlt = rs
      ? rs.count === 1
        ? ` A usage reset at ${rs.date} gave back ${Math.round(rs.back * 10) / 10} points, marked by a dashed vertical line.`
        : ` ${rs.count} usage resets, the latest at ${rs.date}, gave back ${Math.round(rs.back * 10) / 10} points in all, marked by dashed vertical lines.`
      : ''
    const source = analysis ? chartSvg(analysis, { cone: settings.showPrediction, earlier: settings.showEarlier }) : undefined
    // The terminal's table names Svg but draws none of it.
    const Svg = e.surface !== 'terminal' && 'Svg' in ui ? ui.Svg : undefined

    return (
      <Box flexDirection="column" gap={1}>
        <Box flexDirection="row" gap={1}>
          {KINDS.map(k => (
            <Button
              key={k.kind}
              label={k.label}
              variant={k.kind === kind ? 'primary' : 'secondary'}
              onPress={() => update($, kindAtom, () => k.kind)}
            />
          ))}
          <Button
            key="refresh"
            label="Refresh"
            onPress={() => update($, revAtom, n => n + 1)}
          />
        </Box>
        {!hasAny && (
          <Text>
            No rate-limit usage recorded yet. Windows are only reported on a
            Claude subscription, after the first response of a session; none
            is reported with an API key. Samples appear here as you work.
          </Text>
        )}
        {analysis && source && Svg && (analysis.current || analysis.previous.length > 0) && (
          <Svg
            source={source}
            alt={`Line chart of ${kind === 'five_hour' ? '5-hour' : '7-day'} usage percent against time since window start, current window${settings.showEarlier ? ' against previous windows' : ''}${analysis.cone && settings.showPrediction ? ', with a shaded prediction band from recent usage to the reset.' : '.'}${predictionAlt}${resetAlt}`}
            width={W}
            height={H}
          />
        )}
        {hasAny && !Svg && <Text dimColor>The chart needs the desktop app; stats below.</Text>}
        {facts?.current && (
          <Box flexDirection="column">
            <Box flexDirection="row" gap="sm" alignItems="flex-end">
              <Text size="title" weight="bold" tabular>
                {facts.current.pct}
              </Text>
              <Text dimColor>used</Text>
              <Text>{`  ${facts.current.toReset} to reset`}</Text>
            </Box>
            <Text dimColor size="caption">
              {`${facts.label} window resets ${facts.current.resetAt}`}
            </Text>
          </Box>
        )}
        {facts?.empty && <Text weight="semibold">{facts.empty}</Text>}
        {facts && facts.rows.length > 0 && (
          <Box flexDirection="column" gap="xs">
            {facts.rows.map(row => (
              <Box key={row.label} flexDirection="column">
                <Text dimColor size="caption">
                  {row.label}
                </Text>
                <Box flexDirection="row" gap="sm" flexWrap="wrap">
                  <Text weight="semibold" color={row.warn ? '#d29922' : undefined}>
                    {row.value}
                  </Text>
                  {row.note && <Text dimColor>{row.note}</Text>}
                </Box>
              </Box>
            ))}
          </Box>
        )}
        {facts && settings.showEarlier && (
          <Box flexDirection="column">
            <Text weight="semibold">Earlier windows</Text>
            {facts.earlier.length === 0 ? (
              <Text dimColor>None recorded yet</Text>
            ) : (
              <Box flexDirection="column">
                <Text dimColor mono>
                  {`${'Reset'.padEnd(14)}${'Final'.padStart(7)}${'Peak'.padStart(7)}`}
                </Text>
                {facts.earlier.map(e => (
                  <Text key={e.date} mono tabular>
                    {`${e.date.padEnd(14)}${e.final.padStart(7)}${e.peak.padStart(7)}${e.early ? '  reset early' : ''}`}
                  </Text>
                ))}
              </Box>
            )}
          </Box>
        )}
        <Text dimColor size="caption">
          Settings: /config, usage-forecast
        </Text>
      </Box>
    )
  })
}
