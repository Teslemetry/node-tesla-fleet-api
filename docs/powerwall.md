# Local Powerwall

Control a Powerwall gateway over your LAN, with the cloud as a fallback.

**Status: published** as `tesla-fleet-api/powerwall`, after the read-only check below passed on a real gateway.

**Some writes have run from Node on a real Powerwall 3 (PW-16, 2026-11-04):** `set_backup_reserve_raw`, `set_operation_mode`, `set_export_rule`, `set_grid_charging`, `schedule_max_backup`, `cancel_max_backup`, `dispatch_battery_power`, `resume_battery_operation`, `go_off_grid` and `reconnect_grid`. The rest have only run against a fake gateway in this repository's tests. Read the state back after any write.

## Before you start

You need:

- The gateway's LAN address. A Teslemetry site can look it up with `find_gateway_address()`. `192.168.91.1` is the gateway's own Wi-Fi access point, and is only useful to a device joined to it.
- The gateway password. The client sends its last 5 characters. Pass the full password either way, because an early Gateway 1 unit needs all of it (use `PowerwallClient.legacy_gateway`).
- An RSA private key that is already paired with the gateway. Pairing goes through the cloud and needs a physical breaker toggle: see `add_authorized_client` and `wait_until_paired` on `TeslemetryEnergySite`.

The gateway's certificate is self-signed, so by default the client accepts any certificate, on its own connection only. Replies are not signed either, so the client cannot tell the gateway from another device on your LAN that intercepts its traffic. Turn on [certificate validation](#validating-the-certificate) to accept only the gateway you paired with.

Keep the key and password out of anything readable. On Homey, do not store them in `/userdata`, which is publicly served.

## Reading

```ts
import { PowerwallClient, PowerwallEnergySite, verify_local_gateway } from "tesla-fleet-api/powerwall";

const client = new PowerwallClient({ host, gatewayPassword, rsaPrivateKeyPem });
await verify_local_gateway(client);

const site = new PowerwallEnergySite(client);
const { response } = await site.live_status();
```

`verify_local_gateway` proves the password and the key separately. A plain `PowerwallAuthenticationError` means the password is wrong. `PowerwallKeyRejectedError`, a subclass, means the password worked and the key did not.

`PowerwallEnergySite` has the cloud site's method names and reply shapes. Keys `live_status` has no local source for are `null`, never guessed. Methods with no local mapping, such as `site_info` and `storm_mode`, are absent.

## Validating the certificate

`validateCertificate` is off by default. When it is on, the client accepts only the certificate you remembered while pairing. Every new connection is checked before anything is sent, so another device gets no password, and no settings change is signed for it.

Read the fingerprint once while pairing, on a network you trust, and store it. The library stores nothing.

```ts
import { get_certificate_fingerprint, PowerwallClient } from "tesla-fleet-api/powerwall";

const certificateFingerprint = await get_certificate_fingerprint(host); // Sends no password.

const client = new PowerwallClient({
    host,
    gatewayPassword,
    rsaPrivateKeyPem,
    validateCertificate: true,
    certificateFingerprint,
});
```

- The fingerprint is the SHA-256 of the whole certificate, as 64 hex digits. Colons and upper case are accepted.
- The constructor throws `RangeError` when `validateCertificate` is on without a valid fingerprint, or when a fingerprint comes with `validateCertificate` left out. `connect_gateway` rejects with the same error.
- Any other certificate raises `PowerwallCertificateError`, with the refused `host` and the `expected` and `presented` fingerprints. It does not mean a wrong password. Offer pairing again, and let the user decide: never store `presented` on your own.
- With `connect_gateway`, offer pairing again only on `refused`. On `not_found`, find the gateway's address first, because another device may have taken the old one.
- The error fails over, so a router with a cloud backend keeps working and hides it. To notice it, make a direct read on the local client, such as `get_battery_soe()`, or watch the router's `on_result`. If your own health check skips the local client, look for the error there. `connect()` is no check: after its first success it returns the cached DIN without a request.

**Not yet tried on a real gateway.** Whether a gateway keeps its certificate across restarts and firmware updates is unknown. If it changes, the client refuses the gateway until you pair again.

## With the cloud as a fallback

```ts
import { connect_gateway } from "tesla-fleet-api/powerwall";
import { EnergySiteRouter } from "tesla-fleet-api/router";

const { client, host, outcome } = await connect_gateway({
    client: { host: storedHost, gatewayPassword, rsaPrivateKeyPem },
    cloud: teslemetrySite,
});
if (outcome === "moved") {
    await saveHost(host); // `connect_gateway` persists nothing.
}

const router = new EnergySiteRouter([new PowerwallEnergySite(client), teslemetrySite]);
await router.live_status();
```

The cloud's answer is not trusted. An address outside the private and link-local IPv4 ranges gets no request, so a bad reply cannot collect the password. When the DIN is known, from `expectedDin` or the cloud site's `din`, a gateway with another DIN is refused. It has seen the login by then, because reading the DIN needs a token.

Build the router whatever the outcome. A client that cannot connect fails over to the cloud on each call, so the site degrades to cloud control.

| Outcome | Meaning | What to do |
| -- | -- | -- |
| `connected` | Connected at the stored host | Nothing |
| `rate_limited` | The gateway answered 429 or 503 | Nothing: it is there |
| `moved` | Connected at a new host | Persist `host` |
| `refused` | The cloud confirms the address and the gateway refused, or its certificate was. A wrong password lands here. | Ask for the password again, or offer pairing again when `error` is a `PowerwallCertificateError` |
| `not_found` | No usable address | Offer a repair |

Only some errors fail over:

| Local error | Fails over? |
| -- | -- |
| `PowerwallConnectionError`, `PowerwallRateLimitError`, `PowerwallAuthenticationError`, `PowerwallCertificateError` | Yes |
| `PowerwallCommandError`, `PowerwallNotSupportedError`, `PowerwallProtocolError`, `PowerwallFaultError` | No. The gateway answered, and the cloud reaches the same gateway. |

- A method the local site lacks goes straight to the cloud.
- A failed-over write can run twice. To avoid that, call `router.primary.powerwall` directly.
- `operation`, `backup` and `grid_import_export` all write `config.json`. Do not split them across backends, or one write can stomp another.
- `add_authorized_client` and `find_gateway_address` are registration and discovery. Call them on `router.secondary`.

## Polling and merging

`LiveStatusMerge` and `SiteInfoMerge` keep the latest cloud document and local reading, and overlay the keys local owns. They own no timer: call `poll()` on your own schedule, and attach a rejection handler.

```ts
const live = new LiveStatusMerge(site, cloudLiveStatus);
setInterval(() => {
    live.poll().then(publish).catch(reportBug);
}, ENERGY_LIVE_INTERVAL_MS);

live.set_cloud(nextCloudLiveStatus);
live.healthy; // null before the first poll, then true or false.
live.last_error;
```

- `poll()` resolves to the merged view, or `null` for a skipped tick. It rejects only on a bug. A failed read resolves, and falls back to cloud values.
- `LiveStatusMerge` backs off after failures: it tries every 2, 4, 8, then 12 ticks, and resets on a success.
- A zero reading overlays. A `null` does not.
- Pass `owned_keys` to leave a key at its cloud value.
- After a successful command, call `SiteInfoMerge.hold_command_value(key, value)`. It keeps the value through a poll that started before the command, and through a failed poll, until its source next reports the key.

## Writes

Every method in this table that is not listed at the top of this page is not yet verified from Node on hardware. [`OBSERVATIONS.md`](../OBSERVATIONS.md) records what ran.

| `PowerwallEnergySite` | `PowerwallClient` | Notes |
| -- | -- | -- |
| `operation` | `set_operation_mode` | Writes `config.json` |
| `backup` | `set_backup_reserve`, `set_backup_reserve_raw` | Writes `config.json`. `backup` takes the app's scale. |
| `grid_import_export` | `set_grid_import_export`, `set_export_rule`, `set_grid_charging` | Writes `config.json`. Both settings in one call is one write. |
| `set_island_mode`, `go_off_grid`, `reconnect_grid` | `set_island_mode`, `go_off_grid`, `reconnect_grid` | Moves the grid contactor. Takes mode 1 or 6 only. A success-shaped reply does not prove it moved: read `control.islanding.contactorClosed` afterwards. |
| `schedule_backup_event`, `cancel_backup_event` | `schedule_max_backup`, `cancel_max_backup` | Always starts now at maximum priority |
| `dispatch_battery_power`, `resume_battery_operation` | `dispatch_battery_power`, `resume_battery_operation` | Use short durations and renew them. The gateway refuses above its limit. |
| `remove_authorized_client` | `remove_authorized_client` | Removing the signing key locks this client out |
| | `write_config` | Any `config.json` key, by dotted path |
| | `set_tou_mode` | The gateway does not validate this value |
| | `set_on_grid_solar_curtailment`, `set_import_limit`, `set_export_limit` | Writes `config.json` |
| | `curtail`, `restore_from_curtailment` | Takes about 90 seconds to apply. The saved state does not survive a restart. |
| | `delay_battery_calibration`, `configure_ocpp` | Firmware may answer `PowerwallNotSupportedError` |
| | `trigger_islanding` | Black start. No hardware result is recorded, even from Python. |

A signed request executes again if it is re-sent before it expires, so a write is sent once and never retried.

Storm mode and the tariff schedule are not local. Use the cloud for those.

### Where to send a dispatch

Gateway firmware 27.2.0 and later refuses local `dispatch_battery_power` with "operation 1770 not granted". Send those through the cloud. `select_dispatch_route` picks `local` or `cloud`, with a reason code a client can show:

```ts
import { select_dispatch_route } from "tesla-fleet-api";
import { PowerwallClient, remote_service } from "tesla-fleet-api/powerwall";

declare const client: PowerwallClient;
const firmware = (await client.get_firmware_details()).system.version.text;
const { enabled } = remote_service(await client.get_device_controller());
const { route, reason } = select_dispatch_route({ firmware, locally_paired: true, remote_services: enabled });
```

Below 27.2.0 it picks `local` when locally paired and `cloud` otherwise. From 27.2.0 it picks `cloud` whatever the Remote Services state, and the reason reports that state. The gateway needs Remote Services on for a cloud dispatch: if it is off and cannot be turned on for you, Teslemetry answers HTTP 422 `energy_remote_access_disabled`. Firmware that is missing or unparseable counts as 27.2.0 or later, so it never picks `local`. A cloud dispatch also needs the cloud key paired with the site. A cloud-only client can pass `site_info`'s `version` as the firmware.

## The read-only check

`scripts/powerwall-readonly-check.ts` runs steps R1 to R12 of the live plan against a real gateway. It imports from `src/`, so it runs from a checkout:

```sh
POWERWALL_HOST=<address> \
POWERWALL_PASSWORD_PATH=<file holding the password> \
POWERWALL_KEY_PATH=<file holding the RSA key PEM> \
pnpm powerwall:check
```

- It has no code path to a write. `test/powerwall/readonly-check.test.ts` enforces that on its source, at run time, and on the wire.
- It prints key names, types and pass or fail, never a value, so its output is safe to share.
- It waits 1 second between steps and stops at the first unexpected error.
- R12 reads `live_status` every 5 seconds for 10 minutes, and prints how many `ECONNRESET` and rate-limit errors it saw. Set `POWERWALL_SOAK_TICKS` to shorten it.
- It exits 0 on a pass, 1 on a failed step and 2 on bad setup.

R13 (the same reads from Python) and R14 (`connect_gateway` with a real cloud lookup) are not in the script. R14 needs cloud credentials, which this script does not take.
