---
"tesla-fleet-api": minor
---

`select_dispatch_route` picks whether a Powerwall battery dispatch should go over the LAN or the cloud, or cannot be sent: gateway firmware 27.2.0 and later refuses local dispatch, and accepts cloud dispatch only while Remote Services are on. `tesla-fleet-api/powerwall` gains `remote_service`, which reads the Remote Services state from `get_device_controller()`.
