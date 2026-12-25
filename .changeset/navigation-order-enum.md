---
"tesla-fleet-api": minor
---

**Breaking:** `navigation_gps_request`, `navigation_sc_request` and `navigation_gps_destination_request` take a `NavigationOrder` for `order`, in place of a number: `REPLACE` (`"replace"`), `PREPEND` (`"prepend"`, the next stop) or `APPEND` (`"append"`, the last stop). A number now raises `RangeError` before anything is sent.

The Fleet API and the vehicle number these choices differently, so the same number gave different instructions by cloud and by signed command or Bluetooth. To keep what a call does today:

| Instruction | Number by cloud (`navigation_gps_request`, `navigation_sc_request`) | Number by signed command or Bluetooth | Now |
| --- | --- | --- | --- |
| Replace the trip | 0 or 1 | 0 | `NavigationOrder.REPLACE` |
| Add the next stop | 2 | 1 | `NavigationOrder.PREPEND` |
| Add the last stop | 3 | 2 | `NavigationOrder.APPEND` |

`TeslemetryVehicle.navigation_gps_destination_request` sent a number, which Teslemetry's API refuses; it now sends the word, and `order` may be left out. An omitted `order` means replace on every connection, and `navigation_sc_request` now sends it by cloud, where Teslemetry's API requires it.
