# Project agent memory

This file is the project's committed home for project-intrinsic agent knowledge: build, test, release, architecture, and sharp-edge notes that should travel with the code. `CLAUDE.md` is a symlink to it.

## Build & tooling

- `pnpm install` (whose `prepare` runs `tsdown`) is the build gate. In an existing checkout, run `pnpm install --frozen-lockfile` before trusting a build, `tsc` or test result: a stale `node_modules` gives false `tsc` errors in `src/powerwall/` and `test/homey-adapter.types.ts`, or no `tsdown` or `tsx` at all. `npx tsc --noEmit` typechecks `src`, and `npx tsc -p tsconfig.test.json --noEmit` typechecks `test/*.types.ts` and `scripts/`, which must keep its literal `scripts/*.ts`. Vitest and plain `tsc` never typecheck `test/*.test.ts`.
- The public surface is exactly `package.json`'s `exports`, with deep `dist/...` imports blocked by design. A new subpath needs an entry in both that and `tsdown.config.ts`. `./tariff` must never pull in `@teslemetry/tesla-protocol` (`@teslemetry/api` inlines it), and `./types` is type-only. CI runs `attw --pack . --profile node16`, `test/consumers/` from both module systems, and a grep of `dist/tariff.*`.
- Pin `@teslemetry/tesla-protocol` with `~`, and bump it on purpose: its middle digit can break, and `test/proto-coverage-lock.test.ts` forces a decision on each new field. It is the only source of Tesla protobuf types, as ts-proto output: `Type.create`, `Type.encode(msg).finish()`, `Type.decode`.
- No native module and no hard dependency on a GATT library, ever: Homey is the primary consumer.
- `pnpm parity --python <clone>` compares Python's public surface with `src`, and its tables hold each deliberate difference. Use a fresh clone of the reference repository.

## API rules

- Keep Python's `snake_case` names, so docs and routers line up across languages. `@teslemetry/api` is the `camelCase` client. Python keyword-heavy methods take an options object; short ones stay positional, in Python's order. Node times are milliseconds, and the name says so.
- Put a new method on the bound class only (`VehicleSpecific`, `EnergySpecific` and subclasses), not on the VIN-free `Vehicle` or `Energy`. Methods with no VIN stay there.
- Backend methods must not use overloads: the router's `infer` reads only the last one.
- A refusal by the device stays a resolved `{ response: { result: false, reason } }`. Router failover depends on exceptions only.

## Signed commands

- Every command a signing-required vehicle would reject in plaintext **must** be overridden in `Commands`. `test/proto-coverage-lock.test.ts` enforces this, and `test/cross-transport-parity.test.ts` holds the accepted REST/signed gaps with reasons.
- A `SessionInfo` is untrusted until `Commands.validate_msg` verifies its tag.
- **The vehicle key is pinned at first contact, as in Tesla's Go SDK, and nothing clears the pin.**
- Vectors in `test/fixtures/ss256_vectors.json` and `test/fixtures/keys.ts` come from outside this repository: never regenerate them.

## Bluetooth (`src/bluetooth/`)

- `./bluetooth` is the only way in: the root entry must never load it (`test/bluetooth/entry.test.ts`).
- **A timed-out mutating command is unresolved, never failed, and is never sent again.** Only `BluetoothTransportError` and `BluetoothCommandFailed` are safe to replay. After a write, every failure but the car's own refusal goes through `leavesOutcomeUnknown`. The known exception, matching Python, is the resend when VCSEC reports the car asleep.
- `scripts/ble-live/` is the live harness. `STEPS` is a closed list, and the CLI takes step names, never a command name. Never add a pass-through, a destructive command or a re-send after a timeout.

## Energy

- A site signs only with the `private_key` passed to it: unlike vehicles, an omitted key means unsigned. `TeslemetryEnergySite` overrides each `EnergySpecific` method that sends through `_command` (`test/teslemetry-energy.test.ts`).
- A signed energy command, cloud or LAN, is sent once and never retried: identical bytes execute again before `expires_at`.
- `set_island_mode`, `go_off_grid` and `reconnect_grid` must never reach the unsigned `grpc_command`: gateways acknowledge it without moving the contactor. `src/energyisland.ts` holds the mode check and rejection codes for cloud and LAN.

## Cloud clients

- Log lines go through `src/log.ts`: a new secret-bearing key belongs in `SECRET_KEYS`, and error `data` is never logged.

## Observation funnel (`src/funnel.ts`)

A funnel, not a selector: no source health, availability, grace windows or priority. It stays synchronous and never originates a request (`test/funnel.test.ts`). Translations are positive allowlists.

## Local Powerwall (`src/powerwall/`)

- The writes listed at the top of `docs/powerwall.md` have run on a real Powerwall; the rest only against `test/helpers/fakegateway.ts`. Send one to a real gateway only with its owner's yes for that session.
- TLS verification is off on `V1rTransport`'s own `https.Agent` only: never set `NODE_TLS_REJECT_UNAUTHORIZED`, which would also disable the cloud's checks.
- **Rules that differ from Python on purpose, so do not "fix" them back:** `cancel_max_backup` and `remove_authorized_client` tolerate only an empty reply, plus code 5 on a cancel. An island reply that does not decode raises. `connect_gateway` sends nothing to an address outside `is_lan_address`, and refuses another DIN. `write_config` rejects non-finite numbers and runs one at a time.
- Golden envelopes (`test/fixtures/powerwall-envelopes.json`) come from the real Python client, so never regenerate them.
- `scripts/powerwall-readonly-check.ts` runs on a real home's gateway, so it must stay unable to write and print only key names, types and pass or fail. `test/powerwall/readonly-check.test.ts` holds its allowlist: a new client method counts as a write until added to `READS`, and a new write joins the table in `docs/powerwall.md`.

## Releases

Releases go through Changesets: a PR that changes behaviour includes a changeset. Merging to `main` runs `.github/workflows/publish.yml`, whose `validate` job re-runs `reusable-ci.yml` on the exact SHA and whose `release` job opens a "chore: version packages" PR or publishes.

- Keep checks in `reusable-ci.yml`, and keep `needs: validate`, so a stale run can never stand in for the SHA being published. Its `gate` job keeps the check name the `main` ruleset requires.
- The `production` environment has no required reviewers and accepts deployments only from `main`: merging "chore: version packages" is the only approval, and `release` publishes immediately.
- Publishing uses npm trusted publishing (OIDC, no `NPM_TOKEN`). `--provenance` needs `repository.url` to resolve to this repository, or it fails with `E422`.
- Check `npm view tesla-fleet-api@<version>` before assuming a version is live.

## Maintaining this file

Keep this file for knowledge useful to almost every future agent session in this project.
Do not repeat what the codebase already shows; point to the authoritative file or command instead.
Prefer rewriting or pruning existing entries over appending new ones.
When updating this file, preserve this bar for all agents and keep entries concise.
