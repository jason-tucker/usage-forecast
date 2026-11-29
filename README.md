# usage-forecast

Formerly usage-graph.

Records your account's rate-limit usage over time and graphs the current reset window against earlier ones, with a prediction of where it will end, from your recent usage rate, blended with earlier windows when 2 or more cover this point. Works the same for the 5-hour and the 7-day window.

- Samples are taken when a session starts and whenever a rate-limit window moves a whole point (`session.measure`).
- They are kept in the mod's own store, one key per session per window while the window runs, so sessions running at once never overwrite each other. When a window has reset it is folded into one key of about 60 samples. The newest 100 five-hour and 52 seven-day windows (about a year) are kept: about 0.3 MB of the 4 MiB store, plus the live keys. A window that peaked at 0% is not counted toward those numbers, is left out of the chart, pace and prediction, and is deleted once it has ended.
- Run `/usage-forecast` to open the **Usage** pane. Pick the 5-hour or 7-day window.
- Chart (desktop app): the current window bold and up to four earlier windows faint. From now to the reset a prediction is drawn: a shaded band with thin edges, a dashed centre line, and, where the centre reaches 100% before the reset, a marker and label for when. The centre continues at the median of your recent rates (measured over the last 15 min, 1 h and 3 h for the 5-hour window, or 6 h, 1 day and 3 days for the 7-day window, each limited to the time elapsed); the band runs from the lowest to the highest of those rates, at least 25% either side of the centre, so it starts narrow and widens toward the reset. Usage before an in-window drop to 0 and stale cached readings are handled. When 2 or more earlier windows have a value at this point, their climb (mean plus and minus one standard deviation) is averaged 50/50 with the recent-rate prediction. Everything is kept between the current percentage and 100%.
- Nothing is predicted until max(10 minutes, 5% of the window) has passed: 15 minutes for the 5-hour window, about 8.4 hours for the 7-day. An earlier window with no sample yet at this point counts as 0 there if its first reading is 5% or less. A straight-line figure above 100% reads ">100%"; the Warning shows when the predicted centre reaches 100% before the reset.
- Pane layout, top to bottom:
  - a header with the current percentage used (large) and the time until reset, with the reset date below;
  - label/value rows, each with its label above the value: **Pace** (points ahead or behind the last window at this point; "no earlier window at this point" when none covers it), **Prediction** (percentage at reset, or the time until 100%, with the range and whether it comes from recent usage alone or also earlier windows), **Rate** (recent points per hour or day, with range), **Linear** (the straight-line figure), and a **Warning** row when the prediction centre reaches 100%;
  - **Earlier windows**: a table of up to 5 rows with reset date, final and peak percentage.
- Rate-limit windows are only reported on a Claude subscription, after a session's first response. Off a subscription the pane says so.
- No network access and no files outside the mod's store.
