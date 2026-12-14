---
"tesla-fleet-api": minor
---

`select_dispatch_route` now picks `cloud` for gateway firmware 27.2.0 and later, and for unknown firmware, when Remote Services is off, so it no longer returns `unavailable`. The reason stays `remote_services_disabled`, and the cloud refuses the dispatch if Remote Services cannot be turned on.
