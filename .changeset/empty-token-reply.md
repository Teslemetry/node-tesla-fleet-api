---
"tesla-fleet-api": patch
---

Reject OAuth token replies with an empty access or refresh token, or a non-positive expires_in, instead of replacing working tokens with them.
