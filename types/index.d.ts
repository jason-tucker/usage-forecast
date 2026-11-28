export type UsageForecastKind = 'five_hour' | 'seven_day'

declare module 'claude-code' {
  interface PluginState {
    'usage-forecast': {
      // Which window the pane graphs.
      kind: Shaped<UsageForecastKind>
      // Bumped after a sample is recorded, so an open pane redraws.
      rev: Shaped<number>
    }
  }
}
