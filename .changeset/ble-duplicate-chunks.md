---
"tesla-fleet-api": patch
---

`VehicleBluetooth` takes a new `duplicate_chunk_window_ms` option, `0` (off) by default. When set, it drops a Bluetooth notification identical to the one just before it on the same link within that many milliseconds, for a backend that delivers notifications twice, which spliced every reply longer than one chunk. A signed command reply that does not decode now raises `InvalidResponse` with the protobuf error as its `cause`, instead of protobuf's own `Error`, and after a mutating command's write it leaves the outcome unknown (`BluetoothUnconfirmedCommand`), as the raw error did.
