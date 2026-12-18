---
"tesla-fleet-api": patch
---

`TeslaFleetOAuth` now raises `InvalidResponse` for a token reply with an empty `access_token` or `refresh_token`, or an `expires_in` that is not a finite number above 0, and keeps the tokens it had. Before, such a reply replaced working tokens, and a lifetime of 0 or less made every request refresh again.
