import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { HOMEY_DUPLICATE_CHUNK_WINDOW_MS, HOMEY_MAX_WRITE_SIZE, HOMEY_SCAN_TIMEOUT_MS, HOMEY_SETUP_TIMEOUT_MS, HOMEY_UNSUBSCRIBE_TIMEOUT_MS, HomeyBleTransport, HomeyPeripheralLike } from "../../../src/bluetooth/adapters/homey.js";
import { RoutableMessage } from "@teslemetry/tesla-protocol/command/universal_message";
import { ReassemblingBuffer, prependLength, splitFrame } from "../../../src/bluetooth/framing.js";
import { BleNotSubmittedError } from "../../../src/bluetooth/transport.js";
import { flush, noHandlers, STUB_NAME, stubHomey } from "../../helpers/stubbackends.js";

describe("HomeyBleTransport", () => {
    function subject(options?: ConstructorParameters<typeof HomeyBleTransport>[1]) {
        const stub = stubHomey();
        return { ...stub, transport: new HomeyBleTransport(stub.ble, options) };
    }

    it("imports nothing of Homey's", () => {
        const source = readFileSync(resolve(import.meta.dirname, "../../../src/bluetooth/adapters/homey.ts"), "utf8");
        expect(source).not.toMatch(/from\s+["']homey/);
    });

    it("never passes discover a filter", async () => {
        const { transport, link } = subject();
        await transport.scan({ timeoutMs: 1000, matches: () => true });
        await transport.scan({ timeoutMs: 1000 });
        expect(link.calls.filter((call) => call.name === "scan").map((call) => call.args)).toEqual([[], []]);
    });

    it("drops nameless adverts when matching, and keeps them when not", async () => {
        const { transport } = subject();
        expect((await transport.scan({ timeoutMs: 1000, matches: (name) => name === STUB_NAME })).map((device) => device.id)).toEqual(["homey-peripheral-uuid"]);
        expect(await transport.scan({ timeoutMs: 1000 })).toHaveLength(2);
    });

    it("maps an advert to a device", async () => {
        const { transport } = subject();
        const [device] = await transport.scan({ timeoutMs: 1000 });
        expect(device).toEqual({ id: "homey-peripheral-uuid", name: STUB_NAME, rssi: -60, connectable: true });
    });

    it("connects by the uuid alone, for the probe's fallback when no name is seen", async () => {
        const { transport, link } = subject();
        await transport.connect({ id: "homey-peripheral-uuid" }, noHandlers());
        expect(link.calls.find((call) => call.name === "find")?.args).toEqual(["homey-peripheral-uuid"]);
    });

    it("discovers as the probe does: compact UUID, no characteristic filter", async () => {
        const { transport, link, device } = subject();
        await transport.connect(device, noHandlers());
        expect(link.calls.find((call) => call.name === "discover")?.args).toEqual(["00000211b2d143f09b88960cebf8b91e"]);
        expect(link.calls.find((call) => call.name === "characteristics")?.args).toEqual([]);
    });

    it("defaults to one write per frame, as measured by BLE-00 HW-0", async () => {
        const { transport, device } = subject();
        expect(HOMEY_MAX_WRITE_SIZE).toBeNull();
        expect((await transport.connect(device, noHandlers())).maxWriteSize).toBeNull();
    });

    it("keeps 20-byte chunking available", async () => {
        const { transport, device } = subject({ maxWriteSize: 20 });
        expect((await transport.connect(device, noHandlers())).maxWriteSize).toBe(20);
    });

    it("bounds a scan at 15 s, above the fixed 10 s window", () => {
        const { transport } = subject();
        expect(HOMEY_SCAN_TIMEOUT_MS).toBe(15_000);
        expect(transport.scanTimeoutMs).toBe(HOMEY_SCAN_TIMEOUT_MS);
    });

    it("takes a larger write size", async () => {
        const { transport, device } = subject({ maxWriteSize: 100 });
        expect((await transport.connect(device, noHandlers())).maxWriteSize).toBe(100);
    });

    it("keeps null instead of falling back to the default", async () => {
        const { transport, device } = subject({ maxWriteSize: null });
        expect((await transport.connect(device, noHandlers())).maxWriteSize).toBeNull();
    });

    it("trusts neither isConnected nor the event to write: a stale true still tries", async () => {
        const { transport, link, device, peripheral } = subject();
        const connection = await transport.connect(device, noHandlers());
        link.open = false; // A silent drop: no event, and isConnected stays true.
        expect(peripheral.isConnected).toBe(true);
        link.failing.add("write");
        const error = await connection.write(Buffer.from([1])).catch((caught: unknown) => caught);
        expect(error).not.toBeInstanceOf(BleNotSubmittedError);
        expect(link.count("write")).toBe(1);
    });

    it("sets no connect timeout of its own: a hung connect waits for the library", async () => {
        vi.useFakeTimers();
        try {
            const { transport, link, device } = subject();
            link.gate.hold("connect");
            let settled = false;
            void transport.connect(device, noHandlers()).finally(() => {
                settled = true;
            });
            await vi.advanceTimersByTimeAsync(HOMEY_SETUP_TIMEOUT_MS * 10);
            expect(settled).toBe(false);
        } finally {
            vi.useRealTimers();
        }
    });

    it("frees the slot when discovery hangs on an open link", async () => {
        vi.useFakeTimers();
        try {
            const { transport, link, device } = subject();
            link.gate.hold("discover");
            const failed = transport.connect(device, noHandlers()).catch((caught: unknown) => caught);
            await vi.advanceTimersByTimeAsync(HOMEY_SETUP_TIMEOUT_MS);
            expect(await failed).toBeInstanceOf(Error);
            expect(link.open).toBe(false);
        } finally {
            vi.useRealTimers();
        }
    });

    it("unsubscribes before it disconnects, as connect() can return the same link", async () => {
        const { transport, link, device } = subject();
        const connection = await transport.connect(device, noHandlers());
        await connection.disconnect();
        const names = link.calls.map((call) => call.name);
        expect(names.indexOf("unsubscribe")).toBeLessThan(names.indexOf("disconnect"));
    });

    it("still disconnects when unsubscribing hangs on a dead link", async () => {
        vi.useFakeTimers();
        try {
            const { transport, link, device } = subject();
            const connection = await transport.connect(device, noHandlers());
            link.gate.hold("unsubscribe");
            const closing = connection.disconnect();
            await vi.advanceTimersByTimeAsync(HOMEY_UNSUBSCRIBE_TIMEOUT_MS);
            await closing;
            expect(link.count("disconnect")).toBe(1);
            expect(link.open).toBe(false);
        } finally {
            vi.useRealTimers();
        }
    });

    it("leaves no disconnect listener behind", async () => {
        const { transport, device, peripheral } = subject();
        const connection = await transport.connect(device, noHandlers());
        await connection.disconnect();
        expect(peripheral.count("disconnect")).toBe(0);
    });

    it("fails softly when Generic Access is hidden: no radio I/O, and a clear error class", async () => {
        const { transport, device, peripheral } = subject();
        const connection = await transport.connect(device, noHandlers());
        const getService = peripheral.getService;
        peripheral.getService = async (uuid: string) => (uuid === "1800" ? { discoverCharacteristics: async () => [] } : getService(uuid));
        await expect(connection.read("appearance")).rejects.toBeInstanceOf(BleNotSubmittedError);
    });

    it("rejects a hidden Generic Access service as unresolved, which the library keeps the link through, and tries again", async () => {
        const { transport, link, device } = subject();
        const connection = await transport.connect(device, noHandlers());
        link.failing.add("discover");
        await expect(connection.read("deviceName")).rejects.toBeInstanceOf(BleNotSubmittedError);
        expect(Buffer.from(await connection.read("deviceName")).toString()).toBe("name");
    });

    it("closes an attempt that lands after the attempt that replaced it has gone", async () => {
        const { transport, ble, link, device, peripheral, advertisement } = subject();
        let land!: (value: HomeyPeripheralLike) => void;
        const landing = new Promise<HomeyPeripheralLike>((resolve) => {
            land = resolve;
        });
        ble.find = async () => ({ ...advertisement, connect: () => landing }) as never;
        const abandoned = transport.connect(device, noHandlers());
        await flush();

        ble.find = async () => advertisement;
        const live = await transport.connect(device, noHandlers());
        await live.disconnect();
        expect(link.count("disconnect")).toBe(1);

        peripheral.isConnected = true;
        link.open = true;
        land(peripheral);
        await abandoned.then(
            (connection) => connection.disconnect(),
            () => undefined,
        );
        expect(link.open).toBe(false);
    });

    // Issue 63: with a second subscription on Homey's shared link, every
    // notification arrived twice, 2 to 5 ms apart.
    describe("a notification Homey delivers twice", () => {
        async function subscribed() {
            const stub = subject();
            const received: Buffer[] = [];
            await stub.transport.connect(stub.device, noHandlers({ onNotify: (chunk) => received.push(Buffer.from(chunk)) }));
            return { ...stub, received };
        }

        it("reaches the library once when the copy lands 3 ms later", async () => {
            vi.useFakeTimers();
            try {
                const { link, received } = await subscribed();
                link.notify(Buffer.from([0, 3, 1, 2, 3]));
                vi.advanceTimersByTime(3);
                link.notify(Buffer.from([0, 3, 1, 2, 3]));
                expect(received).toEqual([Buffer.from([0, 3, 1, 2, 3])]);
            } finally {
                vi.useRealTimers();
            }
        });

        it("still passes on the same bytes once the window has passed", async () => {
            vi.useFakeTimers();
            try {
                const { link, received } = await subscribed();
                link.notify(Buffer.from([0, 1, 9]));
                vi.advanceTimersByTime(HOMEY_DUPLICATE_CHUNK_WINDOW_MS + 1);
                link.notify(Buffer.from([0, 1, 9]));
                expect(received).toHaveLength(2);
            } finally {
                vi.useRealTimers();
            }
        });

        it("passes on different chunks that arrive together", async () => {
            const { link, received } = await subscribed();
            link.notify(Buffer.from([0, 4, 1, 2]));
            link.notify(Buffer.from([3, 4]));
            expect(received).toEqual([Buffer.from([0, 4, 1, 2]), Buffer.from([3, 4])]);
        });

        it("compares against the bytes as delivered, even if the backend reuses its buffer", async () => {
            const { link, received } = await subscribed();
            const shared = Buffer.from([0, 1, 5]);
            link.notify(shared);
            shared[2] = 6;
            link.notify(shared);
            expect(received).toEqual([Buffer.from([0, 1, 5]), Buffer.from([0, 1, 6])]);
        });

        it("reassembles a two-chunk reply doubled as 1, 1, 2, 2, as in the issue", async () => {
            // Payload only, so the splice lands inside opaque bytes and still decodes, as the issue's did.
            const reply = RoutableMessage.create({ protobufMessageAsBytes: Buffer.from(Array.from({ length: 150 }, (_, i) => i)) });
            const chunks = splitFrame(prependLength(RoutableMessage.encode(reply).finish()), 112);
            expect(chunks).toHaveLength(2);
            const messages: RoutableMessage[] = [];
            const buffer = new ReassemblingBuffer((message) => messages.push(message));
            const { transport, link, device } = subject();
            await transport.connect(device, noHandlers({ onNotify: (chunk) => buffer.receive(chunk) }));

            for (const chunk of chunks) {
                link.notify(Buffer.from(chunk));
                link.notify(Buffer.from(chunk));
            }

            expect(messages).toEqual([reply]);
        });
    });
});
