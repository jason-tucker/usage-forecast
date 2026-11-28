# usage-forecast

Formerly usage-graph.

Records your account's rate-limit usage over time and graphs the current reset window against earlier ones, with a prediction of where it will end. Works the same for the 5-hour and the 7-day window.

- Samples are taken when a session starts and whenever a rate-limit window moves a whole point (`session.measure`).
- They are kept in the mod's own store, one key per session per window while the window runs, so sessions running at once never overwrite each other. When a window has reset it is folded into one key of about 60 samples. The newest 100 five-hour and 52 seven-day windows (about a year) are kept: about 0.3 MB of the 4 MiB store, plus the live keys. A window that peaked at 0% is not counted toward those numbers, is left out of the chart, pace and prediction, and is deleted once it has ended.
- Run `/usage-forecast` to open the **Usage** pane. Pick the 5-hour or 7-day window.
- Chart (desktop app): the current window bold and up to four earlier windows faint. From now to the reset a faint prediction is drawn: a dashed centre line and a shaded band. The prediction takes every earlier window that has a value at this point of the window and adds the climb it made from here on to the current percentage. The centre is the mean of those; the band is the mean plus and minus one standard deviation, kept between the current percentage and 100%. With fewer than 2 such windows, a faint dashed line to the linear projection is drawn instead.
- Nothing is predicted until max(10 minutes, 5% of the window) has passed: 15 minutes for the 5-hour window, about 8.4 hours for the 7-day. An earlier window with no sample yet at this point counts as 0 there if its first reading is 5% or less. A straight-line figure above 100% reads ">100%", and the warning for it only shows once a quarter of the window has passed (the cone warns whenever its centre reaches 100%).
- Pane layout, top to bottom:
  - a header with the current percentage used (large) and the time until reset, with the reset date below;
  - label/value rows, each with its label above the value: **Pace** (points ahead or behind the last window at this point; "no earlier window at this point" when none covers it), **Prediction** (percentage at reset, range and number of windows; "linear" when too few earlier windows), **Linear** (the straight-line figure, shown beside a cone), and a **Warning** row when the prediction reaches 100%;
  - **Earlier windows**: a table of up to 5 rows with reset date, final and peak percentage.
- Rate-limit windows are only reported on a Claude subscription, after a session's first response. Off a subscription the pane says so.
- No network access and no files outside the mod's store.
