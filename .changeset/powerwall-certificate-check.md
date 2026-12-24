---
"tesla-fleet-api": minor
---

`PowerwallClient` takes `validateCertificate`, off by default, and `certificateFingerprint`. When on, it accepts only the gateway certificate remembered at pairing, and raises the new `PowerwallCertificateError` for any other before it sends the password or signs a message. `get_certificate_fingerprint(host)` reads the fingerprint to store, without sending the password. With the option off, nothing changes.
