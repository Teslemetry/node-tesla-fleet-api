---
"tesla-fleet-api": minor
---

Signed and Bluetooth vehicles gain `manual_preconditioning_start()` and `manual_preconditioning_stop()`, which warm the battery for fast charging. `tesla-protocol` is now `~6.3.2`, so a Bluetooth `charge_state()` also carries `manualPreconSupported`, `manualPreconAllowed` and `manualPreconStatus`. Neither command is confirmed on a live vehicle yet.
