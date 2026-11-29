# usage-forecast

Formerly usage-graph.

Records your account's rate-limit usage over time and graphs the current reset window against earlier ones, with a prediction of where it will end, from your recent usage rate, blended with earlier windows when 2 or more cover this point. Works the same for the 5-hour and the 7-day window.

## Install

```
claude plugin marketplace add jason-tucker/usage-forecast
claude plugin install usage-forecast@usage-forecast-github
```

Or in one step (Claude Code 2.1.275 or later), also from inside the app:

```
/plugin install usage-forecast --marketplace jason-tucker/usage-forecast
```

Restart Claude Code after installing. Installs come from the repo's main branch, so a change is available only once it is merged there.

- Samples are taken when a session starts, if the window has no reading yet (the reading a session starts with may be cached and stale), and whenever a rate-limit window moves a whole point (`session.measure`).
- They are kept in the mod's own store, one key per session per window while the window runs, so sessions running at once never overwrite each other. When a window has reset it is folded into one key of about 60 samples. The newest 100 five-hour and 52 seven-day windows (about a year) are kept: about 0.3 MB of the 4 MiB store, plus the live keys. A window that peaked at 0% is not counted toward those numbers, is left out of the chart, pace and prediction, and is deleted once it has ended.
- Run `/usage-forecast`, or press the **Usage** button in the session footer (terminal and desktop app; see `showButton`), to open the **Usage** pane. Pick the 5-hour or 7-day window.
- Chart (desktop app): the current window bold and up to four earlier windows faint. From now to the reset a prediction is drawn: a shaded band with thin edges, a dashed centre line, and, where the centre reaches 100% before the reset, a marker and label for when. The centre continues at the median of your recent rates (measured over the last 15 min, 1 h and 3 h for the 5-hour window, or 6 h, 1 day and 3 days for the 7-day window, each limited to the time elapsed); the band runs from the lowest to the highest of those rates, at least 25% either side of the centre, so it starts narrow and widens toward the reset. Usage before an in-window drop to 0 is kept, and stale cached readings (low or high, such as copies of earlier values written when sessions restart) are left out of the usage, the current percentage and the prediction. When 2 or more earlier windows have a value at this point, their climb (mean plus and minus one standard deviation) is averaged 50/50 with the recent-rate prediction. Everything is kept between the current percentage and 100%.
- Usage resets: when a reading falls to about 0 from a higher one in the same session's key, a reset marker is stored with it (older data without markers is judged from the readings alone). The chart draws a dashed vertical line and a small "reset" label at each reset in the current window, and the lines show the level: stale cached readings are left out, and an earlier window's line ends at the same value as its dot ("last window ended at 94%"). A window that ended early because a reset opened a new one is listed with its real end and "reset early". When no window of the kind is active the pane says "No 5-hour reading since <date>" (the host may stop sending a window after a reset).
- Nothing is predicted until max(10 minutes, 5% of the window) has passed: 15 minutes for the 5-hour window, about 8.4 hours for the 7-day. An earlier window with no sample yet at this point counts as 0 there if its first reading is 5% or less. A straight-line figure above 100% reads ">100%"; the Warning shows when the predicted centre reaches 100% before the reset.
- Pane layout, top to bottom:
  - a header with the current percentage used (large) and the time until reset, with the reset date below;
  - label/value rows, each with its label above the value: **Pace** (points ahead or behind the last window at this point; "no earlier window at this point" when none covers it), **Prediction** (percentage at reset, or the time until 100%, with the range and whether it comes from recent usage alone or also earlier windows), **Rate** (recent points per hour or day, with range), **Linear** (the straight-line figure), a **Reset** row when the window holds a usage reset (its date and "gave back N pts · M pts used this window"; with several, "2 resets, 95 pts back"), and a **Warning** row when the prediction centre reaches 100%, with a hint worded as "if you have a usage reset, using it at the limit refills 100 pts" ("another" after a reset);
  - **Earlier windows**: a table of up to 5 rows with end date (the real end for a window that a reset ended early), final and peak percentage.
- Rate-limit windows are only reported on a Claude subscription, after a session's first response. Off a subscription the pane says so.
- No network access and no files outside the mod's store.

## Settings

Set these in `/config` (rows named `usage-forecast.<field>`), with `claude plugin configure usage-forecast`, or at install time with `--config key=value`. A change reloads the plugin.

| Setting | Default | Effect |
|---|---|---|
| `showButton` | `true` | Show or hide a Usage button in the session footer. The button opens the pane, like `/usage-forecast`. It shows on the terminal and desktop app only. |
| `defaultWindow` | `5-hour` | The window the pane opens on, `5-hour` or `7-day`. A pick made in the pane wins for the rest of the session. |
| `showPrediction` | `true` | `false` leaves the shaded band, centre line, limit marker and legend entry off the chart. The Prediction, Rate and Linear rows stay. |
| `showEarlier` | `true` | `false` leaves the faint earlier-window lines, the last-window dot and label and the Earlier windows table out. Pace and the prediction still use earlier windows. |
| `warnAt` | `100` | The Warning row shows when the predicted usage reaches this percentage before the reset (50 to 100; other values are clamped, non-numbers give 100). Below 100 it reads, for example, "Over 90% before reset", with when the centre crosses that level; if the limit itself would be hit it still says so. |
