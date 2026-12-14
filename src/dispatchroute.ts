import { firmwareCompare } from "./util.js";

/** The first gateway firmware that refuses local battery dispatch ("operation 1770 not granted"). */
export const LOCAL_DISPATCH_REFUSED_FIRMWARE = "27.2.0";

/** `select_dispatch_route` never returns `unavailable`; it stays so callers compile. */
export type DispatchRoute = "local" | "cloud" | "unavailable";

export type DispatchRouteReason =
    /** Firmware below 27.2.0 and paired on the LAN. */
    | "locally_paired"
    /** Firmware below 27.2.0 and not paired on the LAN. */
    | "not_locally_paired"
    /** Firmware 27.2.0 or later, or unknown, with Remote Services on. */
    | "remote_services_enabled"
    /** Firmware 27.2.0 or later, or unknown, and the Remote Services state was not read. */
    | "remote_services_unknown"
    /** Firmware 27.2.0 or later, or unknown, with Remote Services off. The route is still `cloud`. */
    | "remote_services_disabled";

export interface DispatchRouteDecision {
    route: DispatchRoute;
    reason: DispatchRouteReason;
}

export interface DispatchRouteOptions {
    /** Gateway firmware as the gateway or `site_info` reports it, such as `"27.2.0 ce38fd36"`. */
    firmware: string | null | undefined;
    /** Whether this client holds a local (LAN) pairing with the gateway. */
    locally_paired: boolean;
    /** `system.supportMode.remoteService.isEnabled`, or `null` when it could not be read. */
    remote_services: boolean | null | undefined;
}

/**
 * Pick where to send `dispatch_battery_power` and its stop.
 *
 * Firmware 27.2.0 and later refuse local dispatch, so they pick `cloud` whatever
 * Remote Services is: the cloud can turn it on for a dispatch, and answers for itself
 * when it cannot. Firmware that is missing or does not start with a dotted number
 * counts as 27.2.0 or later, so it never picks `local`. `cloud` still needs the
 * cloud key paired with the site.
 */
export function select_dispatch_route({ firmware, locally_paired, remote_services }: DispatchRouteOptions): DispatchRouteDecision {
    const version = /^\s*v?(\d+(?:\.\d+)*)/.exec(firmware ?? "")?.[1];
    if (version !== undefined && firmwareCompare(version, LOCAL_DISPATCH_REFUSED_FIRMWARE) < 0) {
        return locally_paired ? { route: "local", reason: "locally_paired" } : { route: "cloud", reason: "not_locally_paired" };
    }
    if (remote_services === true) {
        return { route: "cloud", reason: "remote_services_enabled" };
    }
    if (remote_services === false) {
        return { route: "cloud", reason: "remote_services_disabled" };
    }
    return { route: "cloud", reason: "remote_services_unknown" };
}
