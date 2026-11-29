// The plugin's userConfig values, validated. Pure: the host fills in defaults
// and checks types, but a value can still be missing or odd (a stale store,
// a manual edit), so every field is checked here too.
import type { PluginOptions } from 'claude-code'

import type { UsageForecastKind } from '../types'

export type Settings = {
  showButton: boolean
  defaultWindow: UsageForecastKind
  showPrediction: boolean
  showEarlier: boolean
  warnAt: number
}

export const WARN_MIN = 50
export const WARN_MAX = 100

const bool = (v: unknown): boolean => (typeof v === 'boolean' ? v : true)

export function readSettings(o: PluginOptions | undefined): Settings {
  const w = o?.warnAt
  return {
    showButton: bool(o?.showButton),
    defaultWindow: o?.defaultWindow === '7-day' ? 'seven_day' : 'five_hour',
    showPrediction: bool(o?.showPrediction),
    showEarlier: bool(o?.showEarlier),
    warnAt:
      typeof w === 'number' && Number.isFinite(w)
        ? Math.min(WARN_MAX, Math.max(WARN_MIN, w))
        : WARN_MAX,
  }
}
