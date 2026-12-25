// Compile-time checks, run by `npx tsc -p tsconfig.test.json --noEmit`. Never
// executed. The maintainer asked that trip order take no numbers: an unused
// `@ts-expect-error` is an error, so a signature that accepts one fails that command.
import type { VehicleBluetooth } from "../src/bluetooth/index.js";
import { NavigationOrder } from "../src/const.js";
import type { VehicleRouter } from "../src/router/index.js";
import type { TeslemetryVehicle } from "../src/teslemetryvehicle.js";

declare const cloud: TeslemetryVehicle;
declare const ble: VehicleBluetooth;
declare const router: VehicleRouter<[VehicleBluetooth, TeslemetryVehicle]>;

for (const vehicle of [cloud, ble] as const) {
    void vehicle.navigation_gps_request(1, 2, NavigationOrder.APPEND);
    // @ts-expect-error a number is not a trip order
    void vehicle.navigation_gps_request(1, 2, 1);
    // @ts-expect-error a number is not a trip order
    void vehicle.navigation_sc_request(9, 1);
    // @ts-expect-error a number is not a trip order
    void vehicle.navigation_gps_destination_request(1, 2, "Home", 1);
}

void router.navigation_gps_destination_request(1, 2, "Home", NavigationOrder.PREPEND);
// @ts-expect-error a number is not a trip order
void router.navigation_gps_request(1, 2, 1);
