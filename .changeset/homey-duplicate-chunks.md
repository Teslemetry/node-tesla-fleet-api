---
"tesla-fleet-api": patch
---

`HomeyBleTransport` now drops a Bluetooth notification identical to the one just before it within 20 ms (`HOMEY_DUPLICATE_CHUNK_WINDOW_MS`). Homey can deliver every notification twice while a second subscription exists on its shared link, which spliced every reply longer than one chunk. A signed command reply that does not decode now raises `InvalidResponse` with the protobuf error as its `cause`, instead of protobuf's own `Error`, and after a mutating command's write it leaves the outcome unknown (`BluetoothUnconfirmedCommand`), as the raw error did.
