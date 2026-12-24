// Connecting to a gateway whose address may have moved, and proving a stored
// password and key. Only the cloud can report the LAN address, so healing takes
// any `find_gateway_address`. Homey passes `parse_gateway_address` over a raw
// `@teslemetry/api` reply.
import { is_lan_address } from "../energyparsers.js";
import { DEFAULT_GATEWAY_HOST, PowerwallClient, type PowerwallClientOptions } from "./client.js";
import {
    PowerwallAuthenticationError,
    PowerwallConnectionError,
    PowerwallError,
    PowerwallKeyRejectedError,
    PowerwallRateLimitError,
} from "./exceptions.js";
import { readCertificateFingerprint } from "./transport.js";

export type GatewayOutcome =
    /** Connected at the stored host. */
    | "connected"
    /** The gateway answered 429 or 503: it is there, so there is nothing to repair. */
    | "rate_limited"
    /** Connected at a new host. The caller must persist `host`: nothing here does. */
    | "moved"
    /** The cloud confirms this address and the gateway refused us. A wrong password lands here. */
    | "refused"
    /** No usable address. The caller should offer a repair. */
    | "not_found";

export type ConnectGatewayOptions = {
    client: PowerwallClientOptions;
    /** A cloud site, or anything that can report the gateway's address. Its `din`, when set, is the DIN to expect. */
    cloud: { find_gateway_address(): Promise<string | null>; din?: string };
    /** Use `PowerwallClient.legacy_gateway` for an early Gateway 1 unit. */
    legacy_gateway?: boolean;
    /** Which reported addresses may receive the password. Defaults to private and link-local IPv4. */
    allow_address?: (address: string) => boolean;
};

export type ConnectGatewayResult = {
    client: PowerwallClient;
    host: string;
    outcome: GatewayOutcome;
    /** Why the stored host did not connect. Absent for `connected` and `moved`. */
    error?: PowerwallError;
};

function createClient(options: PowerwallClientOptions, legacy_gateway?: boolean): PowerwallClient {
    return legacy_gateway ? PowerwallClient.legacy_gateway(options) : new PowerwallClient(options);
}

/**
 * Connect at the stored host, and if that fails ask the cloud where the gateway
 * is. Any error is a lead, because another device may have taken the address.
 *
 * Certificate checks are off by default and a login sends the password, so the reported
 * address is not trusted: anything outside a private or link-local range gets no
 * request at all. A gateway whose DIN is not the expected one is refused after
 * login, because the DIN read needs a token. With `validateCertificate` on, a new
 * address must present the remembered certificate too.
 *
 * Every outcome returns a client, so the caller still builds the router. A stale
 * client's calls fail with `PowerwallConnectionError` and go to the cloud, so a
 * site degrades to cloud control and does not break.
 *
 * @throws PowerwallAuthenticationError for a bad PEM, which no address can repair.
 * @throws RangeError for certificate options that do not fit together.
 */
export async function connect_gateway(options: ConnectGatewayOptions): Promise<ConnectGatewayResult> {
    const { cloud, legacy_gateway, allow_address = is_lan_address } = options;
    const clientOptions = { ...options.client, expectedDin: options.client.expectedDin ?? cloud.din };
    const stored = clientOptions.host ?? DEFAULT_GATEWAY_HOST;
    const client = createClient(clientOptions, legacy_gateway);

    let error: PowerwallError;
    try {
        await client.connect();
        return { client, host: stored, outcome: "connected" };
    } catch (caught) {
        if (!(caught instanceof PowerwallError)) {
            throw caught;
        }
        if (caught instanceof PowerwallRateLimitError) {
            return { client, host: stored, outcome: "rate_limited", error: caught };
        }
        error = caught;
    }

    let address: string | null = null;
    try {
        address = await cloud.find_gateway_address();
    } catch {
        // A cloud failure says nothing about the gateway, so it counts as no address.
    }

    if (address === stored && !(error instanceof PowerwallConnectionError)) {
        return { client, host: stored, outcome: "refused", error };
    }
    if (address != null && address !== stored && allow_address(address)) {
        const moved = createClient({ ...clientOptions, host: address }, legacy_gateway);
        try {
            await moved.connect();
            client.close();
            return { client: moved, host: address, outcome: "moved" };
        } catch (caught) {
            moved.close();
            if (!(caught instanceof PowerwallError)) {
                throw caught;
            }
        }
    }
    return { client, host: stored, outcome: "not_found", error };
}

/**
 * Read the fingerprint of the certificate a gateway presents, to store while
 * pairing and pass back as `certificateFingerprint`. It makes a TLS handshake
 * only: no password, request or signature is sent. Whatever answers is trusted,
 * so call it on a network the user trusts.
 *
 * @returns SHA-256 of the DER certificate, as 64 lower-case hex digits.
 * @throws PowerwallConnectionError when there is no handshake, or no certificate.
 */
export function get_certificate_fingerprint(
    host: string = DEFAULT_GATEWAY_HOST,
    options: { timeoutMs?: number } = {},
): Promise<string> {
    return readCertificateFingerprint(host, options.timeoutMs);
}

/**
 * Prove a stored password and key against the gateway. A login proves the
 * password and a signed read proves the key: they are independent.
 *
 * @throws PowerwallAuthenticationError when the password is wrong.
 * @throws PowerwallKeyRejectedError when the password worked and the key did not.
 * @throws Any other `PowerwallError` when the gateway cannot be reached.
 */
export async function verify_local_gateway(client: PowerwallClient): Promise<void> {
    await client.connect();
    try {
        await client.get_status();
    } catch (error) {
        if (error instanceof PowerwallAuthenticationError) {
            throw new PowerwallKeyRejectedError("The gateway accepted the password but not the signing key", { cause: error });
        }
        throw error;
    }
}
