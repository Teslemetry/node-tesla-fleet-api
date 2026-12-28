---
"tesla-fleet-api": patch
---

A command signed by `VehicleSigned` or `VehicleBluetooth` is now signed again and resent once when the vehicle refuses it with `TeslaFleetMessageFaultInvalidSignature`. The refusal normally carries the current session, so a command that failed because the session was out of date now succeeds. A second such fault is raised as before. A Bluetooth command sent with `confirmation: "optimistic"` does not wait for the refusal, so it is not resent. `TeslemetryVehicle` and `TessieVehicle` are unchanged.
