import { inspect } from "node:util";
import { beforeEach, describe, expect, it } from "vitest";
import { Domain, MessageFaultE, RoutableMessage } from "@teslemetry/tesla-protocol/command/universal_message";
import { SessionInfoStatus } from "@teslemetry/tesla-protocol/command/signatures";
import {
    CommandStatus,
    FromVCSECMessage,
    InformationRequest,
    InformationRequestType,
    OperationStatusE,
    SignedMessageInformationE,
    UnsignedMessage,
    VehicleLockStateE,
    VehicleStatus,
    WhitelistOperationInformationE,
} from "@teslemetry/tesla-protocol/command/vcsec";
import { GenericErrorE } from "@teslemetry/tesla-protocol/command/errors";
import {
    Action,
    ActionStatus,
    AutoSeatClimateAction_AutoSeatPositionE,
    GetVehicleData,
    OperationStatusE as ActionOperationStatusE,
    RemoteNavTripOrderE,
    Response,
    VehicleAction,
} from "@teslemetry/tesla-protocol/command/car_server";
import { VehicleData } from "@teslemetry/tesla-protocol/command/vehicle";
import Commands, { SendOptions, SendRequires } from "../src/commands.js";
import TeslaFleetApi from "../src/teslafleetapi.js";
import Vehicle from "../src/vehicle.js";
import {
    InvalidResponse,
    NotOnWhitelistFault,
    SessionInfoAuthenticationFault,
    SignedMessageInformationFaultNotOnWhitelist,
    SigningDisabled,
    TeslaFleetMessageFaultIncorrectEpoch,
    TeslaFleetMessageFaultInvalidSignature,
    TeslaFleetMessageFaultInvalidTokenOrCounter,
    WhitelistOperationNoPermissionToAdd,
    WhitelistOperationStatus,
} from "../src/exceptions.js";
import { publicKeyFor } from "../src/signing/crypto.js";
import { AutoSeat, NavigationOrder, Seats } from "../src/const.js";
import { FAKE_PING_TIMESTAMP, FakeVehicle } from "./helpers/fakevehicle.js";

const VIN = "5YJXCAE43LF123456";
const OUR_PRIVATE_KEY = Buffer.from("10181f262d343b424950575e656c737a81888f969da4abb2b9c0c7ced5dce3ea", "hex");

function makeParent(): Vehicle {
    // The API is only reached for its debug logger; `_send` never makes a request.
    return new Vehicle(new TeslaFleetApi({ server: "https://fleet.test" }));
}

/** Concrete `Commands` whose `_send` seam is a direct in-process call into a `FakeVehicle`. */
class TestCommands extends Commands {
    readonly _transport_name = "test";
    fakeVehicle = new FakeVehicle();
    sendCount = 0;
    /** FIFO queue of artificial network delays (ms), one consumed per `_send` call - lets tests force reordering that would occur over a real, unlocked, concurrent network round trip. */
    sendDelaysMs: number[] = [];

    constructor(vin: string = VIN) {
        super(makeParent(), vin, OUR_PRIVATE_KEY);
        this.retryDelayMs = 0; // don't actually wait during WAIT-retry tests
        this.handshakeRetryDelayMs = 0;
    }

    protected async _send(msg: RoutableMessage, _requires: SendRequires, _options?: SendOptions): Promise<RoutableMessage> {
        this.sendCount++;
        const delay = this.sendDelaysMs.shift();
        if (delay) {
            await new Promise((resolve) => setTimeout(resolve, delay));
        }
        const replyBytes = this.fakeVehicle.handle(Buffer.from(RoutableMessage.encode(msg).finish()));
        const resp = RoutableMessage.decode(replyBytes);
        this.validate_msg(resp, Buffer.from(msg.uuid), msg.toDestination?.domain);
        return resp;
    }
}

describe("Commands: constructor validation", () => {
    // privateKey/publicKey are native private fields (not just TS `private`) -
    // not reachable off the instance at all, so these tests verify key
    // derivation the same way any real caller would observe it: what
    // actually goes out on the wire.
    class RecordingCommands extends Commands {
        readonly _transport_name = "test";
        sentMessages: RoutableMessage[] = [];

        protected async _send(msg: RoutableMessage): Promise<RoutableMessage> {
            this.sentMessages.push(msg);
            throw new Error("stop-after-send-capture");
        }
    }

    it("rejects a VIN that is not 17 characters", () => {
        expect(() => new RecordingCommands(makeParent(), "TOOSHORT", OUR_PRIVATE_KEY)).toThrow(/17-character/);
    });

    it("rejects construction with no private key available anywhere", () => {
        expect(() => new RecordingCommands(makeParent(), VIN)).toThrow(/No private key/);
    });

    it("falls back to the parent Vehicle's private_key when none is passed explicitly, and uses it for real signing", async () => {
        const parent = makeParent();
        parent.private_key = OUR_PRIVATE_KEY;
        const commands = new RecordingCommands(parent, VIN);

        await expect(commands.door_lock()).rejects.toThrow("stop-after-send-capture");

        const sentPublicKey = Buffer.from(commands.sentMessages[0].sessionInfoRequest!.publicKey);
        expect(sentPublicKey.toString("hex")).toBe(publicKeyFor(OUR_PRIVATE_KEY).toString("hex"));
    });

    it("derives its own public key from the private key when none is passed", async () => {
        const commands = new RecordingCommands(makeParent(), VIN, OUR_PRIVATE_KEY);

        await expect(commands.door_lock()).rejects.toThrow("stop-after-send-capture");

        const sentPublicKey = Buffer.from(commands.sentMessages[0].sessionInfoRequest!.publicKey);
        expect(sentPublicKey).toHaveLength(65);
        expect(sentPublicKey[0]).toBe(0x04);
        expect(sentPublicKey.toString("hex")).toBe(publicKeyFor(OUR_PRIVATE_KEY).toString("hex"));
    });
});

describe("Commands: session handshake", () => {
    it("performs a handshake before the first command on a domain", async () => {
        const commands = new TestCommands();
        const result = await commands.door_lock();
        expect(result.response.result).toBe(true);
        // One send for the handshake, one for the signed RKE command.
        expect(commands.sendCount).toBe(2);
    });

    it("does not re-handshake once a domain session is established", async () => {
        const commands = new TestCommands();
        await commands.door_lock();
        const afterFirst = commands.sendCount;
        await commands.door_unlock();
        // Only one additional send (the command itself) - no second handshake.
        expect(commands.sendCount).toBe(afterFirst + 1);
    });

    it("handshakes VCSEC and Infotainment domains independently", async () => {
        const commands = new TestCommands();
        await commands.door_lock(); // VCSEC
        const afterVcsec = commands.sendCount;
        await commands.charge_start(); // Infotainment - separate domain, separate handshake
        expect(commands.sendCount).toBe(afterVcsec + 2);
    });

    it("throws when the vehicle reports this key is not on its whitelist", async () => {
        const commands = new TestCommands();
        commands.fakeVehicle.rejectNextAsNotWhitelisted();
        await expect(commands.door_lock()).rejects.toThrow(NotOnWhitelistFault);
    });

    // Regression test for a round-2 fix: real VCSEC hardware leaves
    // request_uuid empty on its replies (protocol.md's handshake section),
    // so its absence must never be treated as a rejection - only the
    // session_info_tag (verified separately, and still checked here) is
    // authentication. A prior fix's overly strict echo guard broke every
    // VCSEC command - door_lock, door_unlock, trunk, charge port,
    // remote_start_drive - against real vehicles.
    it("accepts a real-VCSEC-style handshake reply that omits request_uuid entirely", async () => {
        const commands = new TestCommands();
        commands.fakeVehicle.omitRequestUuidLikeRealVcsec();

        await expect(commands.door_lock()).resolves.toEqual({ response: { result: true, reason: "" } });

        const vcsecSession = (commands as any).sessions[2];
        expect(vcsecSession.ready).toBe(true);
    });

    it("still rejects a tampered tag even when request_uuid is omitted (the tag remains the real authentication)", async () => {
        const commands = new TestCommands();
        commands.fakeVehicle.omitRequestUuidLikeRealVcsec();
        commands.fakeVehicle.corruptNextSessionInfoTag(3);

        await expect(commands.door_lock()).rejects.toThrow(/authentication/i);
    });
});

describe("Commands: a session info reply with no public key", () => {
    it("raises NotOnWhitelistFault, not a crypto error, for an unpaired key", async () => {
        const commands = new TestCommands();
        commands.fakeVehicle.replyToNextHandshakeWithoutPublicKey(SessionInfoStatus.SESSION_INFO_STATUS_KEY_NOT_ON_WHITELIST);
        await expect(commands.door_lock()).rejects.toThrow(NotOnWhitelistFault);
        expect((commands as any).sessions[2].ready).toBe(false);
    });

    it("raises SessionInfoAuthenticationFault for any other status", async () => {
        const commands = new TestCommands();
        commands.fakeVehicle.replyToNextHandshakeWithoutPublicKey(SessionInfoStatus.SESSION_INFO_STATUS_OK, 3);
        await expect(commands.door_lock()).rejects.toThrow(SessionInfoAuthenticationFault);
        expect((commands as any).sessions[2].ready).toBe(false);
    });
});

describe("Commands: VCSEC commandStatus", () => {
    const commandStatus = (status: Partial<CommandStatus>) => FromVCSECMessage.create({ commandStatus: CommandStatus.create(status) });
    const error = (status: Partial<CommandStatus>) => commandStatus({ ...status, operationStatus: OperationStatusE.OPERATIONSTATUS_ERROR });
    const whitelist = (whitelistOperationInformation: WhitelistOperationInformationE) => ({
        whitelistOperationInformation,
        signerOfOperation: undefined,
        operationStatus: OperationStatusE.OPERATIONSTATUS_OK,
    });

    it("raises the signed-message fault on ERROR", async () => {
        const commands = new TestCommands();
        commands.fakeVehicle.replyToNextVcsecCommandWith(
            error({
                signedMessageStatus: {
                    counter: 0,
                    signedMessageInformation: SignedMessageInformationE.SIGNEDMESSAGE_INFORMATION_FAULT_NOT_ON_WHITELIST,
                },
            }),
        );
        await expect(commands.door_unlock()).rejects.toThrow(SignedMessageInformationFaultNotOnWhitelist);
    });

    it("raises the whitelist fault on ERROR", async () => {
        const commands = new TestCommands();
        commands.fakeVehicle.replyToNextVcsecCommandWith(
            error({ whitelistOperationStatus: whitelist(WhitelistOperationInformationE.WHITELISTOPERATION_INFORMATION_NO_PERMISSION_TO_ADD) }),
        );
        await expect(commands.door_unlock()).rejects.toThrow(WhitelistOperationNoPermissionToAdd);
    });

    it.each([
        ["no sub-message", {}],
        ["an empty signed-message status", { signedMessageStatus: { counter: 0, signedMessageInformation: SignedMessageInformationE.SIGNEDMESSAGE_INFORMATION_NONE } }],
        ["an unmapped signed-message status", { signedMessageStatus: { counter: 0, signedMessageInformation: 9999 as SignedMessageInformationE } }],
        ["an empty whitelist status", { whitelistOperationStatus: whitelist(WhitelistOperationInformationE.WHITELISTOPERATION_INFORMATION_NONE) }],
    ])("fails, never succeeds, on ERROR with %s", async (_name, status) => {
        const commands = new TestCommands();
        commands.fakeVehicle.replyToNextVcsecCommandWith(error(status));
        await expect(commands.door_unlock()).resolves.toEqual({ response: { result: false, reason: "OPERATIONSTATUS_ERROR" } });
    });

    it("raises for a whitelist operation rejected under an outer OK", async () => {
        const commands = new TestCommands();
        commands.fakeVehicle.replyToNextVcsecCommandWith(
            commandStatus({
                operationStatus: OperationStatusE.OPERATIONSTATUS_OK,
                whitelistOperationStatus: whitelist(WhitelistOperationInformationE.WHITELISTOPERATION_INFORMATION_NO_PERMISSION_TO_ADD),
            }),
        );
        await expect(commands.door_unlock()).rejects.toThrow(WhitelistOperationNoPermissionToAdd);
    });

    it("raises the base class for an unknown whitelist status", async () => {
        const commands = new TestCommands();
        commands.fakeVehicle.replyToNextVcsecCommandWith(
            commandStatus({
                operationStatus: OperationStatusE.OPERATIONSTATUS_OK,
                whitelistOperationStatus: whitelist(9999 as WhitelistOperationInformationE),
            }),
        );
        await expect(commands.door_unlock()).rejects.toThrow(WhitelistOperationStatus);
    });

    it("succeeds for an accepted whitelist operation", async () => {
        const commands = new TestCommands();
        commands.fakeVehicle.replyToNextVcsecCommandWith(
            commandStatus({
                operationStatus: OperationStatusE.OPERATIONSTATUS_OK,
                whitelistOperationStatus: whitelist(WhitelistOperationInformationE.WHITELISTOPERATION_INFORMATION_NONE),
            }),
        );
        await expect(commands.door_unlock()).resolves.toEqual({ response: { result: true, reason: "" } });
    });

    it("fails with the generic error name on nominalError", async () => {
        const commands = new TestCommands();
        commands.fakeVehicle.replyToNextVcsecCommandWith(
            FromVCSECMessage.create({ nominalError: { genericError: GenericErrorE.GENERICERROR_CLOSURES_OPEN } }),
        );
        await expect(commands.door_lock()).resolves.toEqual({ response: { result: false, reason: "GENERICERROR_CLOSURES_OPEN" } });
    });
});

describe("Commands: handshake authentication retry", () => {
    it("discards one bad session tag and succeeds on the next reply", async () => {
        const commands = new TestCommands();
        commands.fakeVehicle.corruptNextSessionInfoTag();
        await expect(commands.door_lock()).resolves.toEqual({ response: { result: true, reason: "" } });
        // Two handshakes, one command.
        expect(commands.sendCount).toBe(3);
    });

    it("retries past a present but empty tag", async () => {
        const commands = new TestCommands();
        commands.fakeVehicle.emptyNextSessionInfoTag();
        await expect(commands.handshakeVehicleSecurity()).resolves.toBeUndefined();
        expect(commands.sendCount).toBe(2);
        expect((commands as any).sessions[2].ready).toBe(true);
    });

    it("raises after three bad tags, having sent three requests", async () => {
        const commands = new TestCommands();
        commands.fakeVehicle.corruptNextSessionInfoTag(3);
        await expect(commands.door_lock()).rejects.toThrow(SessionInfoAuthenticationFault);
        expect(commands.sendCount).toBe(3);
        expect((commands as any).sessions[2].ready).toBe(false);
    });

    it("retries each request with a fresh uuid", async () => {
        const uuids: string[] = [];
        class Uuids extends TestCommands {
            protected async _send(msg: RoutableMessage, requires: SendRequires, options?: SendOptions): Promise<RoutableMessage> {
                uuids.push(Buffer.from(msg.uuid).toString("hex"));
                return super._send(msg, requires, options);
            }
        }
        const commands = new Uuids();
        commands.fakeVehicle.corruptNextSessionInfoTag(2);
        await commands.handshakeInfotainment();
        expect(new Set(uuids).size).toBe(3);
    });

    it("does not retry a whitelist rejection", async () => {
        const commands = new TestCommands();
        commands.fakeVehicle.replyToNextHandshakeWithoutPublicKey(SessionInfoStatus.SESSION_INFO_STATUS_KEY_NOT_ON_WHITELIST);
        await expect(commands.door_lock()).rejects.toThrow(NotOnWhitelistFault);
        expect(commands.sendCount).toBe(1);
    });

    it("waits one second between attempts by default", () => {
        class Defaults extends Commands {
            readonly _transport_name = "test";
            protected _send(): Promise<RoutableMessage> {
                throw new Error("unused");
            }
            get retry() {
                return [this.handshakeAttempts, this.handshakeRetryDelayMs];
            }
        }
        expect(new Defaults(makeParent(), VIN, OUR_PRIVATE_KEY).retry).toEqual([3, 1000]);
    });
});

describe("Commands: the _send seam", () => {
    class Seam extends TestCommands {
        calls: Array<{ requires: SendRequires; options?: SendOptions }> = [];
        infotainmentOptions: Array<{ mutating?: boolean } | undefined> = [];

        protected async _send(msg: RoutableMessage, requires: SendRequires, options?: SendOptions): Promise<RoutableMessage> {
            this.calls.push({ requires, options });
            return super._send(msg, requires, options);
        }

        protected sendInfotainment(action: Action, options?: { mutating?: boolean }) {
            this.infotainmentOptions.push(options);
            return super.sendInfotainment(action, options);
        }

        lockWithBroadcast(confirmBroadcast: (status: VehicleStatus) => boolean) {
            return this.sendVehicleSecurity(UnsignedMessage.create({ RKEAction: 1 }), { confirmBroadcast });
        }

        probe(timeoutMs: number) {
            return this.handshake(Domain.DOMAIN_INFOTAINMENT, { timeoutMs });
        }

        routing() {
            return { fromDestination: this.fromDestination, publicKey: this.publicKey, session: this.sessionFor(Domain.DOMAIN_INFOTAINMENT) };
        }

        request(domain: Domain) {
            return this.sessionInfoRequest(domain);
        }

        ensure(domain: Domain) {
            return this.ensureHandshake(domain);
        }
    }

    it("asks for session_info on a handshake and the payload on a command", async () => {
        const commands = new Seam();
        await commands.door_lock();
        expect(commands.calls.map((call) => call.requires)).toEqual(["session_info", "protobuf_message_as_bytes"]);
    });

    it("marks a VCSEC actuation as expecting no data, and an Infotainment command as expecting data", async () => {
        const commands = new Seam();
        await commands.door_lock();
        await commands.charge_start();
        expect(commands.calls[1].options?.expectsData).toBe(false);
        expect(commands.calls[3].options?.expectsData ?? true).toBe(true);
    });

    it("threads confirmBroadcast to _send on every attempt", async () => {
        const commands = new Seam();
        const confirmBroadcast = () => true;
        commands.fakeVehicle.queueWaits(1);
        await commands.lockWithBroadcast(confirmBroadcast);
        const sends = commands.calls.filter((call) => call.requires === "protobuf_message_as_bytes");
        expect(sends).toHaveLength(2);
        expect(sends.every((call) => call.options?.confirmBroadcast === confirmBroadcast)).toBe(true);
    });

    it("threads a handshake's timeout to _send", async () => {
        const commands = new Seam();
        await expect(commands.probe(1000)).resolves.toBe(true);
        expect(commands.calls[0].options?.timeoutMs).toBe(1000);
    });

    it("gives a subclass the routing address, public key, session and request", async () => {
        const commands = new Seam();
        const { fromDestination, publicKey, session } = commands.routing();
        const request = commands.request(Domain.DOMAIN_VEHICLE_SECURITY);
        expect(fromDestination).toHaveLength(16);
        expect(publicKey.toString("hex")).toBe(publicKeyFor(OUR_PRIVATE_KEY).toString("hex"));
        expect(session.domain).toBe(Domain.DOMAIN_INFOTAINMENT);
        expect(request.toDestination?.domain).toBe(Domain.DOMAIN_VEHICLE_SECURITY);
        expect(Buffer.from(request.fromDestination!.routingAddress!).equals(fromDestination)).toBe(true);
        expect(Buffer.from(request.sessionInfoRequest!.publicKey).equals(publicKey)).toBe(true);
    });

    it("ensureHandshake opens a session once, and survives concurrent callers on VCSEC", async () => {
        const commands = new Seam();
        await Promise.all([commands.ensure(Domain.DOMAIN_VEHICLE_SECURITY), commands.ensure(Domain.DOMAIN_VEHICLE_SECURITY)]);
        await commands.ensure(Domain.DOMAIN_VEHICLE_SECURITY);
        expect(commands.calls).toHaveLength(1);
        await commands.ensure(Domain.DOMAIN_INFOTAINMENT);
        expect(commands.calls).toHaveLength(2);
    });

    it("marks only ping as non-mutating", async () => {
        const commands = new Seam();
        await commands.ping();
        await commands.honk_horn();
        expect(commands.infotainmentOptions[0]).toEqual({ mutating: false });
        expect(commands.infotainmentOptions[1]?.mutating ?? true).toBe(true);
    });
});

describe("Commands: privateKey", () => {
    class NoSend extends Commands {
        readonly _transport_name = "test";
        sends = 0;

        protected async _send(): Promise<RoutableMessage> {
            this.sends++;
            throw new Error("nothing may be sent");
        }

        get publicKeyForTest(): Buffer {
            return this.publicKey;
        }
    }

    it("false disables signing, and any handshake raises before anything is sent", async () => {
        const commands = new NoSend(makeParent(), VIN, false);
        await expect(commands.door_lock()).rejects.toThrow(SigningDisabled);
        await expect(commands.charge_start()).rejects.toThrow(SigningDisabled);
        await expect(commands.handshakeVehicleSecurity()).rejects.toThrow(SigningDisabled);
        await expect(commands.handshakeInfotainment()).rejects.toThrow(SigningDisabled);
        expect(() => commands.shared_key(publicKeyFor(OUR_PRIVATE_KEY))).toThrow(SigningDisabled);
        expect(commands.sends).toBe(0);
        expect(commands.publicKeyForTest).toHaveLength(0);
    });

    it("false wins over a parent key", async () => {
        const parent = makeParent();
        parent.private_key = OUR_PRIVATE_KEY;
        await expect(new NoSend(parent, VIN, false).door_lock()).rejects.toThrow(SigningDisabled);
    });

    it("undefined with no parent key still throws, rather than disabling signing", () => {
        expect(() => new NoSend(makeParent(), VIN, undefined)).toThrow(/No private key/);
    });

    function dump(value: unknown): string {
        const seen = new WeakSet<object>();
        return JSON.stringify(value, (_key, item) => {
            if (typeof item === "object" && item !== null) {
                if (seen.has(item)) return undefined;
                seen.add(item);
            }
            return item;
        });
    }

    it.each([
        ["passed directly", (parent: Vehicle) => [parent, VIN, OUR_PRIVATE_KEY] as const],
        ["from the Vehicle parent", (parent: Vehicle) => ((parent.private_key = OUR_PRIVATE_KEY), [parent, VIN] as const)],
        ["from the client", (parent: Vehicle) => ((parent.parent.private_key = OUR_PRIVATE_KEY), [parent, VIN] as const)],
    ])("keeps a key %s, and the session keys, out of JSON and inspection", async (_name, args) => {
        const commands = new TestCommands();
        await commands.door_lock();
        const session = (commands as any).sessions[2];
        const secrets = [OUR_PRIVATE_KEY, session.sharedKey, session.hmacKey, session.sessionInfoKey];
        const other = new NoSend(...args(makeParent()));

        for (const target of [commands, other]) {
            const json = dump(target);
            const text = inspect(target, { depth: 12 });
            for (const secret of secrets) {
                expect(json).not.toContain(JSON.stringify(secret.toJSON().data).slice(1, -1));
                expect(text).not.toContain(secret.toString("hex"));
            }
        }
    });
});

describe("Commands: reply payloads and reads", () => {
    class ReadingCommands extends TestCommands {
        readVehicleSecurity(): Promise<VehicleStatus> {
            return this._getVehicleSecurity(
                UnsignedMessage.create({
                    InformationRequest: InformationRequest.create({ informationRequestType: InformationRequestType.INFORMATION_REQUEST_TYPE_GET_STATUS }),
                }),
            );
        }

        readInfotainment(): Promise<VehicleData> {
            return this._getInfotainment(
                Action.create({ vehicleAction: VehicleAction.create({ getVehicleData: GetVehicleData.create({ getChargeState: {} }) }) }),
            );
        }

        callManagedChargingSites(): Promise<Awaited<ReturnType<Commands["ping"]>> & Record<string, any>> {
            return this.vehicleAction(VehicleAction.create({ getManagedChargingSitesRequest: {} })) as any;
        }
    }

    const lockedStatus = VehicleStatus.create({ vehicleLockState: VehicleLockStateE.VEHICLELOCKSTATE_LOCKED });

    it("returns a payload under its field name, with result and reason", async () => {
        const commands = new ReadingCommands();
        const sites = { sites: [{ siteId: "one" }] };
        commands.fakeVehicle.replyToNextInfotainmentCommandWith(Response.create({ getManagedChargingSitesResponse: sites as any }));
        const reply = await commands.callManagedChargingSites();
        expect(reply.response).toMatchObject({ result: true, reason: "" });
        expect(reply.response.getManagedChargingSitesResponse.sites).toHaveLength(1);
    });

    it("keeps an action status alongside a payload", async () => {
        const commands = new ReadingCommands();
        commands.fakeVehicle.replyToNextInfotainmentCommandWith(
            Response.create({
                actionStatus: ActionStatus.create({
                    result: ActionOperationStatusE.OPERATIONSTATUS_ERROR,
                    resultReason: { plainText: "busy" },
                }),
                getManagedChargingSitesResponse: { sites: [] } as any,
            }),
        );
        const reply = await commands.callManagedChargingSites();
        expect(reply.response).toMatchObject({ result: false, reason: "busy" });
        expect(reply.response.getManagedChargingSitesResponse).toBeDefined();
    });

    it("tells an empty payload from a reply with no payload", async () => {
        const commands = new ReadingCommands();
        commands.fakeVehicle.replyToNextInfotainmentCommandWith(Response.create({ getManagedChargingSitesResponse: { sites: [] } as any }));
        const empty = await commands.callManagedChargingSites();
        expect("getManagedChargingSitesResponse" in empty.response).toBe(true);

        const none = await commands.callManagedChargingSites();
        expect("getManagedChargingSitesResponse" in none.response).toBe(false);
    });

    it("ping returns the timestamp as reason", async () => {
        const commands = new ReadingCommands();
        await expect(commands.ping()).resolves.toEqual({ response: { result: true, reason: FAKE_PING_TIMESTAMP.toISOString() } });
    });

    it("vehicleStatus is success for an actuation", async () => {
        const commands = new ReadingCommands();
        commands.fakeVehicle.replyToNextVcsecCommandWith(FromVCSECMessage.create({ vehicleStatus: lockedStatus }));
        await expect(commands.door_lock()).resolves.toEqual({ response: { result: true, reason: "" } });
    });

    it("vehicleStatus is the data for a read", async () => {
        const commands = new ReadingCommands();
        commands.fakeVehicle.replyToNextVcsecCommandWith(FromVCSECMessage.create({ vehicleStatus: lockedStatus }));
        const status = await commands.readVehicleSecurity();
        expect(status.vehicleLockState).toBe(VehicleLockStateE.VEHICLELOCKSTATE_LOCKED);
    });

    it("returns vehicleData for an Infotainment read", async () => {
        const commands = new ReadingCommands();
        commands.fakeVehicle.replyToNextInfotainmentCommandWith(Response.create({ vehicleData: VehicleData.create({ chargeState: { chargeLimitSoc: 80 } as any }) }));
        const data = await commands.readInfotainment();
        expect(data.chargeState?.chargeLimitSoc).toBe(80);
    });

    it("raises InvalidResponse for a read answered with only an outcome", async () => {
        const commands = new ReadingCommands();
        await expect(commands.readVehicleSecurity()).rejects.toThrow(InvalidResponse);
        await expect(commands.readInfotainment()).rejects.toThrow(InvalidResponse);
    });

    it("exposes handshakes that always reach the vehicle", async () => {
        const commands = new ReadingCommands();
        await commands.handshakeVehicleSecurity();
        await commands.handshakeVehicleSecurity();
        await commands.handshakeInfotainment();
        expect(commands.sendCount).toBe(3);
        expect((commands as any).sessions[Domain.DOMAIN_VEHICLE_SECURITY].ready).toBe(true);
        expect((commands as any).sessions[Domain.DOMAIN_INFOTAINMENT].ready).toBe(true);
    });

    it("shared_key derives the protocol's key", () => {
        const client = Buffer.from("2538CDC29A97C19C1E99A637D6CF4F8C970C118B56EDE1E6323E6D162C4B30DB", "hex");
        const vehicle = Buffer.from(
            "04c7a1f47138486aa4729971494878d33b1a24e39571f748a6e16c5955b3d877d3a6aaa0e955166474af5d32c410f439a2234137ad1bb085fd4e8813c958f11d97",
            "hex",
        );
        class Keyed extends Commands {
            readonly _transport_name = "test";
            protected _send(): Promise<RoutableMessage> {
                throw new Error("unused");
            }
        }
        expect(new Keyed(makeParent(), VIN, client).shared_key(vehicle).toString("hex")).toBe("1b2fce19967b79db696f909cff89ea9a");
    });
});

describe("Commands: VCSEC dispatch serialization", () => {
    // Regression test for a round-2 fix: VCSEC requires messages to arrive in
    // counter order (and the spec warns against simultaneous VCSEC requests
    // at all), but the lock previously covered only the synchronous
    // message-build step, releasing it before the network round trip - so
    // two concurrent VCSEC commands could race and reach the vehicle out of
    // counter order. `sendDelaysMs` simulates that race deterministically: the
    // first command's network leg is made slower than the second's, which
    // would reorder their arrival at the vehicle if dispatch weren't
    // serialized end-to-end.
    it("delivers concurrent VCSEC commands to the vehicle in strict counter order", async () => {
        const commands = new TestCommands();
        await commands.door_lock(); // establish the session first, outside the race

        commands.sendDelaysMs = [30, 5]; // first command's _send is slower than the second's
        const [a, b] = await Promise.all([commands.door_unlock(), commands.door_lock()]);

        expect(a).toEqual({ response: { result: true, reason: "" } });
        expect(b).toEqual({ response: { result: true, reason: "" } });

        const arrivals = commands.fakeVehicle.vcsecCounterArrivals;
        expect(arrivals.length).toBeGreaterThanOrEqual(2);
        for (let i = 1; i < arrivals.length; i++) {
            expect(arrivals[i]).toBeGreaterThan(arrivals[i - 1]);
        }
    });
});

describe("Commands: session-info authentication (rejects tampered/spoofed handshake state)", () => {
    it("rejects a handshake reply whose session_info_tag was tampered with", async () => {
        const commands = new TestCommands();
        commands.fakeVehicle.corruptNextSessionInfoTag(3);
        await expect(commands.door_lock()).rejects.toThrow(/authentication/i);
    });

    it("does not adopt the tampered session's epoch/counter after rejecting it", async () => {
        const commands = new TestCommands();
        commands.fakeVehicle.corruptNextSessionInfoTag(3);
        await expect(commands.door_lock()).rejects.toThrow();

        const vcsecSession = (commands as any).sessions[2];
        expect(vcsecSession.ready).toBe(false);

        // A retry with an honest handshake must still succeed - the earlier
        // rejection didn't corrupt any state that would block recovery.
        await expect(commands.door_lock()).resolves.toEqual({ response: { result: true, reason: "" } });
    });

    it("rejects a session-info reply replayed against a request it wasn't tagged for", async () => {
        const commands = new TestCommands();
        commands.fakeVehicle.spoofNextSessionInfoChallenge(3);
        const error = await commands.door_lock().catch((e: unknown) => e);
        expect(error).toBeInstanceOf(SessionInfoAuthenticationFault);
        expect((error as SessionInfoAuthenticationFault).data).toMatch(/outstanding request/i);
    });

    it("rejects a validly-signed but stale (rolled-back clock, same epoch) session-info resync", async () => {
        const commands = new TestCommands();
        // Establish a real, current session first (commits the initial clock time).
        await commands.door_lock();
        const vcsecSession = (commands as any).sessions[2];
        const counterBefore = vcsecSession.counter;
        const deltaBefore = vcsecSession.delta;

        // Piggy-back an honestly-signed but stale resync (same epoch, clock
        // far in the past) onto the reply of the *next* ordinary command,
        // exactly as the spec describes for "Recovering from synchronization
        // errors" - this must not go through the handshake path at all.
        commands.fakeVehicle.attachSessionInfoToNextReply();
        commands.fakeVehicle.replayStaleSessionInfo(1, Math.floor(Date.now() / 1000) - 100000);

        const error = await commands.door_unlock().catch((e: unknown) => e);
        expect(error).toBeInstanceOf(SessionInfoAuthenticationFault);
        expect((error as SessionInfoAuthenticationFault).data).toMatch(/stale/i);
        // The rejected resync's stale counter (1) and clock must not have been
        // adopted - the counter only ever moves forward (from signing the
        // outgoing door_unlock itself), and delta is untouched entirely.
        expect(vcsecSession.counter).toBeGreaterThan(counterBefore);
        expect(vcsecSession.delta).toBe(deltaBefore);
    });

    it("never lowers the counter even when a later (authentic) session-info resync claims a smaller one", async () => {
        const commands = new TestCommands();
        await commands.door_lock();
        await commands.door_lock();
        const vcsecSession = (commands as any).sessions[2];
        const counterAfterTwoCommands = vcsecSession.counter;
        expect(counterAfterTwoCommands).toBeGreaterThanOrEqual(2);

        // An honestly-signed resync, same epoch, non-regressing clock, but a
        // lower counter - must be clamped, not adopted.
        commands.fakeVehicle.attachSessionInfoToNextReply();
        commands.fakeVehicle.replayStaleSessionInfo(1, Math.floor(Date.now() / 1000) + 100000);
        await commands.door_lock();

        expect(vcsecSession.counter).toBeGreaterThanOrEqual(counterAfterTwoCommands);
    });
});

describe("Commands: HMAC round trip against an independent vehicle simulator", () => {
    it("locks and unlocks the vehicle", async () => {
        const commands = new TestCommands();
        await expect(commands.door_lock()).resolves.toEqual({ response: { result: true, reason: "" } });
        await expect(commands.door_unlock()).resolves.toEqual({ response: { result: true, reason: "" } });
    });

    it("increments the per-domain counter across successive commands", async () => {
        const commands = new TestCommands();
        await commands.door_lock();
        await commands.door_unlock();
        await commands.honk_horn();
        // honk_horn is Infotainment, doors are VCSEC - independent counters, both > 1 after 2 VCSEC sends.
        const vcsecSession = (commands as any).sessions[2];
        expect(vcsecSession.counter).toBeGreaterThanOrEqual(2);
    });

    it("retries on a WAIT reply and eventually succeeds", async () => {
        const commands = new TestCommands();
        commands.fakeVehicle.queueWaits(2);
        const result = await commands.charge_start();
        expect(result.response.result).toBe(true);
    });

    it("gives up after exhausting WAIT retries", async () => {
        const commands = new TestCommands();
        commands.fakeVehicle.queueWaits(10);
        const result = await commands.charge_start();
        expect(result).toEqual({ response: { result: false, reason: "Too many retries" } });
    });
});

// Intent: github.com/Teslemetry/python-tesla-fleet-api/issues/272. A command refused
// for an invalid signature is signed again and sent once more, never a third time.
describe("Commands: a command the vehicle refuses", () => {
    async function connected(): Promise<TestCommands> {
        const commands = new TestCommands();
        await commands.handshakeInfotainment();
        commands.sendCount = 0;
        return commands;
    }

    it("is re-signed with the session info in an invalid signature reply, and runs once", async () => {
        const commands = await connected();
        commands.fakeVehicle.restart(Domain.DOMAIN_INFOTAINMENT);
        commands.fakeVehicle.attachSessionInfoToNextReply();

        await expect(commands.charge_start()).resolves.toEqual({ response: { result: true, reason: "" } });

        expect(commands.sendCount).toBe(2);
        expect(commands.fakeVehicle.infotainmentActions).toHaveLength(1);
    });

    it("fails after 2 sends when an invalid signature reply has no session info", async () => {
        const commands = await connected();
        commands.fakeVehicle.restart(Domain.DOMAIN_INFOTAINMENT);

        await expect(commands.charge_start()).rejects.toBeInstanceOf(TeslaFleetMessageFaultInvalidSignature);

        expect(commands.sendCount).toBe(2);
        expect(commands.fakeVehicle.infotainmentActions).toEqual([]);
    });

    it("fails after 2 sends when the invalid signature repeats despite session info", async () => {
        const commands = await connected();
        commands.fakeVehicle.rejectNextAsBadSignature(4);
        commands.fakeVehicle.attachSessionInfoToNextReply();

        await expect(commands.charge_start()).rejects.toBeInstanceOf(TeslaFleetMessageFaultInvalidSignature);

        expect(commands.sendCount).toBe(2);
        expect(commands.fakeVehicle.infotainmentActions).toEqual([]);
    });

    it("gets one invalid signature retry in all, even with another fault in between", async () => {
        const commands = await connected();
        commands.fakeVehicle.refuseNextWith(
            MessageFaultE.MESSAGEFAULT_ERROR_INVALID_SIGNATURE,
            MessageFaultE.MESSAGEFAULT_ERROR_INCORRECT_EPOCH,
            MessageFaultE.MESSAGEFAULT_ERROR_INVALID_SIGNATURE,
        );

        await expect(commands.charge_start()).rejects.toBeInstanceOf(TeslaFleetMessageFaultInvalidSignature);

        expect(commands.sendCount).toBe(3);
    });

    it("still gets its invalid signature retry after another retried fault", async () => {
        const commands = await connected();
        commands.fakeVehicle.refuseNextWith(MessageFaultE.MESSAGEFAULT_ERROR_INCORRECT_EPOCH, MessageFaultE.MESSAGEFAULT_ERROR_INVALID_SIGNATURE);

        await expect(commands.charge_start()).resolves.toEqual({ response: { result: true, reason: "" } });

        expect(commands.sendCount).toBe(3);
    });

    it.each([
        ["incorrect epoch", MessageFaultE.MESSAGEFAULT_ERROR_INCORRECT_EPOCH, TeslaFleetMessageFaultIncorrectEpoch],
        ["invalid token or counter", MessageFaultE.MESSAGEFAULT_ERROR_INVALID_TOKEN_OR_COUNTER, TeslaFleetMessageFaultInvalidTokenOrCounter],
    ])("fails after 4 sends when the fault is a repeated %s", async (_name, fault, error) => {
        const commands = await connected();
        commands.fakeVehicle.refuseNextWith(...Array<MessageFaultE>(5).fill(fault));

        await expect(commands.charge_start()).rejects.toBeInstanceOf(error);

        expect(commands.sendCount).toBe(4);
    });
});

describe("Commands: drivenote and calendar entries are signed, not sent unsigned", () => {
    // Regression test: take_drivenote and upcoming_calendar_entries are inherited
    // from VehicleSpecific and previously fell through to the plaintext
    // /command/... REST endpoint, silently bypassing /signed_command on vehicles
    // that require the vehicle-command protocol. They are now overridden to sign
    // and dispatch as Infotainment VehicleActions (matching python-tesla-fleet-api).

    /** Captures every signed Infotainment VehicleAction that actually goes out over `_send`. */
    class CapturingCommands extends TestCommands {
        capturedActions: VehicleAction[] = [];

        protected async _send(msg: RoutableMessage, requires: SendRequires, options?: SendOptions): Promise<RoutableMessage> {
            if (msg.protobufMessageAsBytes && msg.protobufMessageAsBytes.length > 0 && msg.toDestination?.domain === Domain.DOMAIN_INFOTAINMENT) {
                const action = Action.decode(msg.protobufMessageAsBytes);
                if (action.vehicleAction) {
                    this.capturedActions.push(action.vehicleAction);
                }
            }
            return super._send(msg, requires, options);
        }
    }

    it("signs take_drivenote as an Infotainment VehicleAction instead of falling through unsigned", async () => {
        const commands = new CapturingCommands();
        await expect(commands.take_drivenote("check tire pressure")).resolves.toMatchObject({ response: { result: true } });
        expect(commands.capturedActions.some((a) => a.takeDrivenoteAction?.note === "check tire pressure")).toBe(true);
    });

    it("signs upcoming_calendar_entries as an Infotainment VehicleAction instead of falling through unsigned", async () => {
        const commands = new CapturingCommands();
        await expect(commands.upcoming_calendar_entries("BEGIN:VCALENDAR")).resolves.toMatchObject({ response: { result: true } });
        expect(commands.capturedActions.some((a) => a.uiSetUpcomingCalendarEntries?.calendarData === "BEGIN:VCALENDAR")).toBe(true);
    });
});

describe("Commands: protobuf construction for representative commands", () => {
    let commands: TestCommands;

    beforeEach(() => {
        commands = new TestCommands();
    });

    it("charge_start / charge_stop / charge_max_range / charge_standard all succeed", async () => {
        await expect(commands.charge_start()).resolves.toMatchObject({ response: { result: true } });
        await expect(commands.charge_stop()).resolves.toMatchObject({ response: { result: true } });
        await expect(commands.charge_max_range()).resolves.toMatchObject({ response: { result: true } });
        await expect(commands.charge_standard()).resolves.toMatchObject({ response: { result: true } });
    });

    it("actuate_trunk builds a front or rear trunk closure request", async () => {
        await expect(commands.actuate_trunk("front")).resolves.toMatchObject({ response: { result: true } });
        await expect(commands.actuate_trunk("rear")).resolves.toMatchObject({ response: { result: true } });
        await expect(commands.actuate_trunk("side" as any)).rejects.toThrow(/Invalid trunk/);
    });

    it("window_control builds vent/close, not a REST-style command string", async () => {
        await expect(commands.window_control("vent")).resolves.toMatchObject({ response: { result: true } });
        await expect(commands.window_control("close")).resolves.toMatchObject({ response: { result: true } });
    });

    it("set_charge_limit, set_charging_amps, set_temps all succeed", async () => {
        await expect(commands.set_charge_limit(80)).resolves.toMatchObject({ response: { result: true } });
        await expect(commands.set_charging_amps(16)).resolves.toMatchObject({ response: { result: true } });
        await expect(commands.set_temps(21, 21)).resolves.toMatchObject({ response: { result: true } });
    });

    it("remote_seat_heater_request rejects an unmapped seat position", async () => {
        await expect(commands.remote_seat_heater_request(9 as any, 1)).rejects.toThrow(/Invalid seat position/);
    });

    it("set_climate_keeper_mode accepts both string and numeric modes", async () => {
        await expect(commands.set_climate_keeper_mode("Dog")).resolves.toMatchObject({ response: { result: true } });
        await expect(commands.set_climate_keeper_mode(2)).resolves.toMatchObject({ response: { result: true } });
    });

    it("set_cop_temp accepts the enum index and both unit aliases", async () => {
        await expect(commands.set_cop_temp(1)).resolves.toMatchObject({ response: { result: true } });
        await expect(commands.set_cop_temp(35)).resolves.toMatchObject({ response: { result: true } });
        await expect(commands.set_cop_temp(95)).resolves.toMatchObject({ response: { result: true } });
    });

    it("rejects cross-transport gaps rather than silently dropping data", async () => {
        await expect(commands.sun_roof_control("stop")).rejects.toThrow(/not representable/);
    });

    it("navigation_sc_request carries both the supercharger id and the trip order on the wire", async () => {
        const sent: VehicleAction[] = [];
        class CapturingCommands extends TestCommands {
            protected async _send(msg: RoutableMessage, requires: SendRequires, options?: SendOptions): Promise<RoutableMessage> {
                if (msg.protobufMessageAsBytes && msg.protobufMessageAsBytes.length > 0 && msg.toDestination?.domain === Domain.DOMAIN_INFOTAINMENT) {
                    const action = Action.decode(msg.protobufMessageAsBytes);
                    if (action.vehicleAction) sent.push(action.vehicleAction);
                }
                return super._send(msg, requires, options);
            }
        }
        const capturing = new CapturingCommands();

        await expect(capturing.navigation_sc_request(12345, NavigationOrder.APPEND)).resolves.toMatchObject({ response: { result: true } });
        await expect(capturing.navigation_sc_request(67890)).resolves.toMatchObject({ response: { result: true } });

        expect(sent.map((a) => a.navigationSuperchargerRequest)).toEqual([
            { id: 12345, remoteNavTripOrder: RemoteNavTripOrderE.RemoteNavTripOrderAppend },
            { id: 67890, remoteNavTripOrder: RemoteNavTripOrderE.RemoteNavTripOrderReplace },
        ]);
    });
});

describe("Commands: Seats and AutoSeat drive the signed seat maps", () => {
    class CapturingCommands extends TestCommands {
        capturedActions: VehicleAction[] = [];

        protected async _send(msg: RoutableMessage, requires: SendRequires, options?: SendOptions): Promise<RoutableMessage> {
            if (msg.protobufMessageAsBytes && msg.protobufMessageAsBytes.length > 0 && msg.toDestination?.domain === Domain.DOMAIN_INFOTAINMENT) {
                const action = Action.decode(msg.protobufMessageAsBytes);
                if (action.vehicleAction) {
                    this.capturedActions.push(action.vehicleAction);
                }
            }
            return super._send(msg, requires, options);
        }
    }

    it.each([
        ["FRONT_LEFT", 0, "carSeatFrontLeft"],
        ["FRONT_RIGHT", 1, "carSeatFrontRight"],
        ["REAR_LEFT", 2, "carSeatRearLeft"],
        ["REAR_LEFT_BACK", 3, "carSeatRearLeftBack"],
        ["REAR_CENTER", 4, "carSeatRearCenter"],
        ["REAR_RIGHT", 5, "carSeatRearRight"],
        ["REAR_RIGHT_BACK", 6, "carSeatRearRightBack"],
        ["THIRD_LEFT", 7, "carSeatThirdRowLeft"],
        ["THIRD_RIGHT", 8, "carSeatThirdRowRight"],
        ["THIRD_ROW_LEFT", 7, "carSeatThirdRowLeft"],
        ["THIRD_ROW_RIGHT", 8, "carSeatThirdRowRight"],
    ] as const)("remote_seat_heater_request maps Seats.%s (%i) to %s", async (name, value, field) => {
        expect(Seats[name]).toBe(value);
        for (const seat of [name, value]) {
            const commands = new CapturingCommands();
            await expect(commands.remote_seat_heater_request(seat, 2)).resolves.toMatchObject({ response: { result: true } });
            const heater = commands.capturedActions[0]?.hvacSeatHeaterActions?.hvacSeatHeaterAction[0];
            expect(heater?.[field]).toBeDefined();
            expect(heater?.seatHeaterMed).toBeDefined();
        }
    });

    it.each([
        ["FRONT_LEFT", 1, AutoSeatClimateAction_AutoSeatPositionE.AutoSeatPosition_FrontLeft],
        ["FRONT_RIGHT", 2, AutoSeatClimateAction_AutoSeatPositionE.AutoSeatPosition_FrontRight],
    ] as const)("remote_auto_seat_climate_request maps AutoSeat.%s (%i) to the proto position", async (name, value, position) => {
        expect(AutoSeat[name]).toBe(value);
        for (const seat of [name, value]) {
            const commands = new CapturingCommands();
            await expect(commands.remote_auto_seat_climate_request(seat, true)).resolves.toMatchObject({ response: { result: true } });
            expect(commands.capturedActions[0]?.autoSeatClimateAction?.carseat[0]).toMatchObject({ on: true, seatPosition: position });
        }
    });

    it("remote_auto_seat_climate_request rejects the 0-based Seats value", async () => {
        await expect(new TestCommands().remote_auto_seat_climate_request(0, true)).rejects.toThrow(/Invalid seat position/);
    });
});
