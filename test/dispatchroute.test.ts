import { describe, expect, it } from "vitest";
import { select_dispatch_route } from "../src/dispatchroute.js";

const route = (firmware: string | null | undefined, locally_paired: boolean, remote_services: boolean | null | undefined) =>
    select_dispatch_route({ firmware, locally_paired, remote_services });

describe("select_dispatch_route", () => {
    describe.each(["27.1.9", "27.1.0 ce38fd36", "26.26.4", "24.12.6-PW3-AFCI 008bf6ff", "27", "27.1"])("below 27.2.0: %s", (firmware) => {
        it.each([true, false, null])("goes local when paired, whatever Remote Services is (%s)", (remote) => {
            expect(route(firmware, true, remote)).toEqual({ route: "local", reason: "locally_paired" });
        });

        it.each([true, false, null])("goes to the cloud when not paired, whatever Remote Services is (%s)", (remote) => {
            expect(route(firmware, false, remote)).toEqual({ route: "cloud", reason: "not_locally_paired" });
        });
    });

    describe.each(["27.2.0", "27.2", "27.2.0 ce38fd36", "27.2.1", "27.10.0", "28.0.0", "2025.14.3"])("27.2.0 or later: %s", (firmware) => {
        it.each([true, false])("never goes local (paired %s)", (paired) => {
            expect(route(firmware, paired, true)).toEqual({ route: "cloud", reason: "remote_services_enabled" });
            expect(route(firmware, paired, false)).toEqual({ route: "unavailable", reason: "remote_services_disabled" });
            expect(route(firmware, paired, null)).toEqual({ route: "cloud", reason: "remote_services_unknown" });
            expect(route(firmware, paired, undefined)).toEqual({ route: "cloud", reason: "remote_services_unknown" });
        });
    });

    describe.each([null, undefined, "", "Unknown", "ce38fd36 27.1.0", " "])("unknown firmware %j counts as 27.2.0 or later", (firmware) => {
        it("never goes local", () => {
            expect(route(firmware, true, true)).toEqual({ route: "cloud", reason: "remote_services_enabled" });
            expect(route(firmware, true, false)).toEqual({ route: "unavailable", reason: "remote_services_disabled" });
            expect(route(firmware, true, null)).toEqual({ route: "cloud", reason: "remote_services_unknown" });
        });
    });

    it("compares numerically, not as strings", () => {
        expect(route("27.10", true, false).route).toBe("unavailable");
        expect(route("27.1.10", true, false).route).toBe("local");
    });
});
