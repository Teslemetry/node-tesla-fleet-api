---
"tesla-fleet-api": patch
---

`TeslemetryVehicle` now sends the request bodies Teslemetry's API takes for six commands, which it rejected before: `set_outlets` sends `outlet_request` and `set_power_feed` sends `power_feed_request` as their enum names, `set_trailer_light_test` sends `start`, `set_powershare_feature` and `set_powershare_request` send `request` as `"on"` or `"off"`, and `get_nearby_charging_sites` sends `detail` as `include_metadata`. Their arguments are unchanged; `set_outlets` and `set_power_feed` now reject a number outside their enum with a `RangeError` before sending. `share_invites_redeem` sends the invite code in the JSON body instead of the query string.
