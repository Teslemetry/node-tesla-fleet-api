---
"tesla-fleet-api": patch
---

`getTariffPeriods` no longer starts the `upcoming` schedule in the past during a daylight-saving fall-back hour. When `now` is in the repeated hour, `upcoming[0].start` is `now` (to the minute), and a boundary whose wall-clock time occurs twice resolves to its first occurrence at or after `now`, for both `upcoming` and `nextChange`. `currentStart` is unchanged.
