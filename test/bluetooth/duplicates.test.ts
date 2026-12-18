// Issue 63: a backend that hands over every notification twice splices the copy
// into every reply longer than one chunk. `duplicate_chunk_window_ms` drops the
// copies, and is off unless set.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VehicleLockStateE, VehicleStatus } from "@teslemetry/tesla-protocol/command/vcsec";
import { BleHarnessOptions, bleHarness, finish, timed } from "../helpers/blevehicle.js";

beforeEach(() => {
    vi.useFakeTimers();
});

afterEach(() => {
    vi.useRealTimers();
});

async function doubled(options: BleHarnessOptions = {}) {
    const harness = bleHarness(options);
    harness.link.doublesNotifications = true;
    harness.fakeVehicle.vehicleStatus = VehicleStatus.create({ vehicleLockState: VehicleLockStateE.VEHICLELOCKSTATE_LOCKED });
    return harness;
}

describe("duplicate_chunk_window_ms", () => {
    it("reads through a link that doubles every notification", async () => {
        const { vehicle } = await doubled({ duplicate_chunk_window_ms: 20 });

        await expect(finish(vehicle.vehicle_state())).resolves.toMatchObject({ vehicleLockState: VehicleLockStateE.VEHICLELOCKSTATE_LOCKED });
    });

    it("is off by default, so the same link cannot complete a read", async () => {
        const { vehicle } = await doubled();
        expect(vehicle.duplicate_chunk_window_ms).toBe(0);

        const { value, error } = await timed(() => vehicle.vehicle_state());

        expect(value).toBeUndefined();
        expect(error).toBeInstanceOf(Error);
    });

    it("keeps an identical notification that arrives after the window", async () => {
        const { vehicle, link } = bleHarness({ duplicate_chunk_window_ms: 20 });
        await finish(vehicle.connect());
        const seen: VehicleLockStateE[] = [];
        vehicle.listen_vehicle_lock_state((state) => seen.push(state));

        link.injectVehicleStatus({ vehicleLockState: VehicleLockStateE.VEHICLELOCKSTATE_LOCKED });
        vi.advanceTimersByTime(21);
        link.injectVehicleStatus({ vehicleLockState: VehicleLockStateE.VEHICLELOCKSTATE_LOCKED });

        expect(seen).toHaveLength(2);
    });

    it("rejects a negative or infinite window", () => {
        expect(() => bleHarness({ duplicate_chunk_window_ms: -1 })).toThrow(RangeError);
        expect(() => bleHarness({ duplicate_chunk_window_ms: Number.POSITIVE_INFINITY })).toThrow(RangeError);
    });
});
