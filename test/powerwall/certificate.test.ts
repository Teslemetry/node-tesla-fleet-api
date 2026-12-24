// Intent: an optional check, off by default, that refuses any gateway certificate
// but the one remembered at pairing, before the password or a signed message is sent.
import net, { type AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PowerwallClient, type PowerwallClientOptions } from "../../src/powerwall/client.js";
import { PowerwallEnergySite } from "../../src/powerwall/energysite.js";
import { PowerwallCertificateError, PowerwallConnectionError } from "../../src/powerwall/exceptions.js";
import { connect_gateway, get_certificate_fingerprint } from "../../src/powerwall/gateway.js";
import { EnergySiteRouter } from "../../src/router/index.js";
import { EnergyDeviceSigner } from "../../src/signing/energy.js";
import {
    FAKE_GATEWAY_TLS_FINGERPRINT,
    GATEWAY_PASSWORD,
    OTHER_GATEWAY_TLS_CERT,
    OTHER_GATEWAY_TLS_KEY,
    TEST_KEY_PEM,
} from "../fixtures/powerwall.js";
import { FakeGateway, type GatewayOptions } from "../helpers/fakegateway.js";

const REMEMBERED = FAKE_GATEWAY_TLS_FINGERPRINT.replaceAll(":", "").toLowerCase();
const OTHER_TLS = { key: OTHER_GATEWAY_TLS_KEY, cert: OTHER_GATEWAY_TLS_CERT };

const cleanups: (() => unknown)[] = [];

async function startGateway(options?: GatewayOptions): Promise<FakeGateway> {
    const gateway = await FakeGateway.start(options);
    cleanups.push(() => gateway.stop());
    return gateway;
}

function options(host: string, overrides: Partial<PowerwallClientOptions> = {}): PowerwallClientOptions {
    return {
        host,
        gatewayPassword: GATEWAY_PASSWORD,
        rsaPrivateKeyPem: TEST_KEY_PEM,
        validateCertificate: true,
        certificateFingerprint: REMEMBERED,
        ...overrides,
    };
}

function clientFor(host: string, overrides?: Partial<PowerwallClientOptions>): PowerwallClient {
    const client = new PowerwallClient(options(host, overrides));
    cleanups.push(() => client.close());
    return client;
}

function requestsSeen(gateway: FakeGateway): number {
    return gateway.logins.length + gateway.gets.length + gateway.posts.length;
}

/** Accepts TCP connections and never answers the TLS handshake. */
async function startSilentPeer(): Promise<string> {
    const sockets: net.Socket[] = [];
    const server = net.createServer((socket) => sockets.push(socket.on("error", () => undefined)));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => {
        sockets.forEach((socket) => socket.destroy());
        server.close();
    });
    return `127.0.0.1:${(server.address() as AddressInfo).port}`;
}

afterEach(async () => {
    vi.restoreAllMocks();
    for (const cleanup of cleanups.splice(0).reverse()) {
        await cleanup();
    }
});

describe("the remembered certificate", () => {
    it("changes a setting", async () => {
        const gateway = await startGateway();
        await clientFor(gateway.host).write_config({ "site_info.backup_reserve_percent": 40 });
        expect(gateway.configJson.site_info.backup_reserve_percent).toBe(40);
    });

    it("accepts the colon and upper-case form", async () => {
        const gateway = await startGateway();
        const client = clientFor(gateway.host, { certificateFingerprint: FAKE_GATEWAY_TLS_FINGERPRINT });
        expect(await client.connect()).toBe(gateway.din);
    });

    it("is accepted again on a new connection", async () => {
        const gateway = await startGateway();
        const client = clientFor(gateway.host);
        await client.get_config();
        gateway.reply({ dropConnection: true });
        await expect(client.get_config()).rejects.toBeInstanceOf(PowerwallConnectionError);
        expect((await client.get_config()).default_real_mode).toBe("self_consumption");
    });
});

describe("any other certificate", () => {
    it("is refused before the password is sent, naming both certificates", async () => {
        const gateway = await startGateway({ tls: OTHER_TLS });
        const error = await clientFor(gateway.host).connect().catch((caught: unknown) => caught);

        expect(error).toBeInstanceOf(PowerwallCertificateError);
        expect(error).toMatchObject({
            host: gateway.host,
            expected: REMEMBERED,
            presented: await get_certificate_fingerprint(gateway.host),
        });
        expect(requestsSeen(gateway)).toBe(0);
    });

    it("is refused on a reconnect, with the settings change neither signed nor sent", async () => {
        const genuine = await startGateway();
        const client = clientFor(genuine.host);
        await client.get_config();
        const port = Number(genuine.host.split(":")[1]);
        await genuine.stop();
        const other = await startGateway({ tls: OTHER_TLS, port });
        const sign = vi.spyOn(EnergyDeviceSigner.prototype, "sign");

        await expect(client.write_config({ "site_info.backup_reserve_percent": 40 })).rejects.toBeInstanceOf(
            PowerwallCertificateError,
        );
        expect(sign).not.toHaveBeenCalled();
        expect(requestsSeen(other)).toBe(0);
    });

    it("fails over to the cloud", async () => {
        const gateway = await startGateway({ tls: OTHER_TLS });
        const cloud = { backup: vi.fn(async (_percent: number) => ({ response: { code: 201 } })) };
        const router = new EnergySiteRouter([new PowerwallEnergySite(clientFor(gateway.host)), cloud]);
        await router.backup(40);
        expect(cloud.backup).toHaveBeenCalledWith(40);
        expect(requestsSeen(gateway)).toBe(0);
    });

    it("is reported as refused by connect_gateway when the cloud confirms the address", async () => {
        const gateway = await startGateway({ tls: OTHER_TLS });
        const result = await connect_gateway({
            client: options(gateway.host),
            cloud: { find_gateway_address: async () => gateway.host },
        });
        cleanups.push(() => result.client.close());
        expect(result.outcome).toBe("refused");
        expect(result.error).toBeInstanceOf(PowerwallCertificateError);
    });

    it("is refused at a new address from the cloud", async () => {
        const moved = await startGateway({ tls: OTHER_TLS });
        const result = await connect_gateway({
            client: options("127.0.0.1:1"),
            cloud: { find_gateway_address: async () => moved.host },
            allow_address: () => true,
        });
        cleanups.push(() => result.client.close());
        expect(result.outcome).toBe("not_found");
        expect(requestsSeen(moved)).toBe(0);
    });
});

describe("the options", () => {
    it.each([{}, { validateCertificate: false }, { validateCertificate: false, certificateFingerprint: REMEMBERED }])(
        "accept any certificate with %o",
        async (certificateOptions) => {
            const gateway = await startGateway({ tls: OTHER_TLS });
            const client = clientFor(gateway.host, {
                validateCertificate: undefined,
                certificateFingerprint: undefined,
                ...certificateOptions,
            });
            expect(await client.connect()).toBe(gateway.din);
        },
    );

    it.each([undefined, "", REMEMBERED.slice(2), `${REMEMBERED}00`, `z${REMEMBERED.slice(1)}`])(
        "refuse to validate against %o",
        (certificateFingerprint) => {
            expect(() => new PowerwallClient(options("127.0.0.1:1", { certificateFingerprint }))).toThrow(RangeError);
        },
    );

    it("reject a fingerprint when validateCertificate is left out", () => {
        expect(() => new PowerwallClient(options("127.0.0.1:1", { validateCertificate: undefined }))).toThrow(RangeError);
    });

    it("reach a legacy gateway client", async () => {
        const gateway = await startGateway({ tls: OTHER_TLS });
        const client = PowerwallClient.legacy_gateway(options(gateway.host));
        await expect(client.connect()).rejects.toBeInstanceOf(PowerwallCertificateError);
    });
});

describe("get_certificate_fingerprint", () => {
    it("reads the certificate without a request", async () => {
        const gateway = await startGateway();
        expect(await get_certificate_fingerprint(gateway.host)).toBe(REMEMBERED);
        expect(requestsSeen(gateway)).toBe(0);
    });

    it("maps a refused connection", async () => {
        await expect(get_certificate_fingerprint("127.0.0.1:1")).rejects.toBeInstanceOf(PowerwallConnectionError);
    });
});

describe("a peer that never finishes the handshake", () => {
    it("times out for a validating client and for the fingerprint read", async () => {
        const host = await startSilentPeer();
        await expect(clientFor(host, { timeoutMs: 100 }).connect()).rejects.toThrow("Login timed out");
        await expect(get_certificate_fingerprint(host, { timeoutMs: 100 })).rejects.toThrow("Certificate read timed out");
    });
});
