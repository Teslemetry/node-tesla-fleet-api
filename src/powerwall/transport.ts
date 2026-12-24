// HTTP and signing for the local gateway. Three kinds of request share one
// `https.Agent`: the login, bearer-token REST reads, and RSA-signed
// `RoutableMessage` posts to `/tedapi/v1r`, which carry no bearer token and no
// cookie. A token expiry therefore never affects a signed request.
//
// The gateway certificate is self-signed, and global `fetch` cannot accept one
// without a process-wide switch. Authority checks are off for this agent only, and
// `validateCertificate` compares a remembered fingerprint instead: never set `NODE_TLS_REJECT_UNAUTHORIZED`, which would disable them for the cloud too.
import crypto from "node:crypto";
import type { IncomingMessage } from "node:http";
import https from "node:https";
import type { Duplex } from "node:stream";
import type { TLSSocket } from "node:tls";
import { promisify } from "node:util";
import zlib from "node:zlib";
import {
    MessageFaultE,
    messageFaultEToJSON,
    RoutableMessage,
} from "@teslemetry/tesla-protocol/energy_device/signed_message";
import { EnergyDeviceSigner } from "../signing/energy.js";
import {
    PowerwallAuthenticationError,
    PowerwallCertificateError,
    PowerwallConnectionError,
    PowerwallError,
    PowerwallFaultError,
    PowerwallProtocolError,
    PowerwallRateLimitError,
} from "./exceptions.js";

/** A signed LAN message must reach the gateway within this window. */
const SIGNATURE_TTL_SECONDS = 12;
const DEFAULT_TIMEOUT_MS = 5000;

const gunzip = promisify(zlib.gunzip);
const utf8 = new TextDecoder("utf-8", { fatal: true });

function isAuthStatus(status: number): boolean {
    return status === 401 || status === 403;
}

function isRateLimitStatus(status: number): boolean {
    return status === 429 || status === 503;
}

/**
 * Firmware 25.42.2 and later can gzip any body, with or without a header, and
 * `node:https` decompresses nothing. A valid `RoutableMessage` cannot start with
 * the magic bytes, so they decide. A failed gunzip keeps the raw bytes.
 */
async function decompress(body: Buffer): Promise<Buffer> {
    if (body.length > 2 && body[0] === 0x1f && body[1] === 0x8b) {
        return gunzip(body).catch(() => body);
    }
    return body;
}

const AGENT_OPTIONS: https.AgentOptions = {
    keepAlive: true,
    rejectUnauthorized: false,
    ALPNProtocols: ["http/1.1"],
};

/** Returns an error to refuse the connection. `null` means the peer showed no certificate. */
type CertificateCheck = (fingerprint: string | null) => Error | undefined;

type CheckedRequestOptions = https.RequestOptions & {
    /** Bounds the handshake. Node withholds `signal` itself from the agent, but passes unknown options on. */
    handshakeSignal?: AbortSignal;
};

/**
 * Hands a request its socket only after the certificate check, so a refused peer
 * receives no HTTP byte. `checkServerIdentity` cannot do this: Node never calls it
 * for a self-signed certificate with `rejectUnauthorized: false`.
 */
class CertificateCheckingAgent extends https.Agent {
    readonly #check: CertificateCheck;

    constructor(check: CertificateCheck) {
        // A resumed session has no peer certificate to check.
        super({ ...AGENT_OPTIONS, maxCachedSessions: 0 });
        this.#check = check;
    }

    override createConnection(
        options: CheckedRequestOptions,
        callback?: (error: Error | null, socket: Duplex) => void,
    ): undefined {
        const socket = super.createConnection(options) as TLSSocket;
        const signal = options.handshakeSignal;
        const abort = (): void => {
            socket.destroy(signal?.reason as Error);
        };
        const settle = (error: Error | null): void => {
            signal?.removeEventListener("abort", abort);
            socket.off("error", settle).off("close", closed).off("secureConnect", check);
            if (error) {
                // A destroyed socket can still emit, and an unheard `error` ends the process.
                socket.on("error", () => undefined);
                socket.destroy();
            }
            callback?.(error, socket);
        };
        const closed = (): void => settle(new Error("connection closed during the TLS handshake"));
        const check = (): void => {
            const { raw } = socket.getPeerCertificate();
            settle(this.#check(raw ? crypto.createHash("sha256").update(raw).digest("hex") : null) ?? null);
        };
        socket.on("error", settle).on("close", closed).on("secureConnect", check);
        signal?.addEventListener("abort", abort, { once: true });
    }
}

/** The fingerprint to insist on, or `null` for no check. Never answers `null` for options that ask for one. */
function requiredFingerprint(validate: boolean | undefined, fingerprint: string | undefined): string | null {
    if (validate == null && fingerprint != null) {
        throw new RangeError("certificateFingerprint needs validateCertificate to be set, to true or false");
    }
    if (!validate) {
        return null;
    }
    if (typeof fingerprint !== "string" || !/^([0-9a-f]{64}|[0-9a-f]{2}(:[0-9a-f]{2}){31})$/i.test(fingerprint)) {
        throw new RangeError("validateCertificate needs certificateFingerprint, a SHA-256 of 64 hex digits");
    }
    return fingerprint.replaceAll(":", "").toLowerCase();
}

/** Handshake exactly as a checking client would, read the certificate, and refuse the connection. */
export async function readCertificateFingerprint(host: string, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<string> {
    const signal = AbortSignal.timeout(timeoutMs);
    const done = new Error("the peer showed no certificate");
    let fingerprint: string | null = null;
    const agent = new CertificateCheckingAgent((presented) => {
        fingerprint = presented;
        return done;
    });
    try {
        const error = await new Promise<Error>((resolve) => {
            const options: CheckedRequestOptions = { agent, signal, handshakeSignal: signal };
            https.request(new URL(`https://${host}/`), options).on("error", resolve);
        });
        if (fingerprint !== null) {
            return fingerprint;
        }
        const detail = signal.aborted ? "timed out" : `transport error: ${error.message}`;
        throw new PowerwallConnectionError(`Certificate read ${detail}`, { cause: error });
    } finally {
        agent.destroy();
    }
}

function loadPrivateKey(pem: string | Buffer): crypto.KeyObject {
    let key: crypto.KeyObject;
    try {
        key = crypto.createPrivateKey(pem);
    } catch (error) {
        throw new PowerwallAuthenticationError("Invalid RSA private key PEM", { cause: error });
    }
    if (key.asymmetricKeyType !== "rsa") {
        throw new PowerwallAuthenticationError(`v1r requires an RSA private key, got ${key.asymmetricKeyType}`);
    }
    return key;
}

export interface V1rTransportOptions {
    /** The gateway address, optionally `host:port`. */
    host: string;
    /** The full gateway password, or its last 5 characters. */
    password: string;
    rsaPrivateKeyPem: string | Buffer;
    /** Total time allowed per request. */
    timeoutMs?: number;
    /** Early Gateway 1 units reject the truncated login and need the full password. */
    legacyGateway?: boolean;
    /** Refuse any certificate but `certificateFingerprint`. */
    validateCertificate?: boolean;
    /** SHA-256 of the DER certificate, as hex with or without colons. */
    certificateFingerprint?: string;
}

/** A v1r reply with no inner message. Only `remove_authorized_client` and a cancel accept one. */
export class PowerwallEmptyReplyError extends PowerwallProtocolError {}

/** The gateway's wire protocol, with no knowledge of what each message means. */
export class V1rTransport {
    readonly #host: string;
    readonly #timeoutMs: number;
    // Native private fields: unreachable through `JSON.stringify` or a structured log.
    readonly #password: string;
    readonly #signer: EnergyDeviceSigner;
    readonly #agent: https.Agent;
    readonly #validating: boolean;
    #token: string | null = null;
    #login: Promise<string> | null = null;

    /**
     * @throws PowerwallAuthenticationError for a bad PEM or a key that is not RSA.
     * @throws RangeError for certificate options that do not fit together.
     */
    constructor(options: V1rTransportOptions) {
        this.#host = options.host;
        this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
        this.#password = options.legacyGateway ? options.password : options.password.slice(-5);
        this.#signer = new EnergyDeviceSigner(loadPrivateKey(options.rsaPrivateKeyPem), SIGNATURE_TTL_SECONDS);
        const expected = requiredFingerprint(options.validateCertificate, options.certificateFingerprint);
        this.#validating = expected !== null;
        this.#agent =
            expected === null
                ? new https.Agent(AGENT_OPTIONS)
                : new CertificateCheckingAgent((presented) =>
                      presented === expected
                          ? undefined
                          : new PowerwallCertificateError(options.host, expected, presented),
                  );
    }

    get host(): string {
        return this.#host;
    }

    get has_token(): boolean {
        return this.#token !== null;
    }

    /** Destroy the idle sockets. A later request opens a new one. */
    close(): void {
        this.#agent.destroy();
    }

    /**
     * Get a new bearer token. Concurrent callers share one request.
     * @throws PowerwallAuthenticationError on 401 or 403, which means a wrong password.
     * @throws PowerwallRateLimitError on 429 or 503.
     * @throws PowerwallProtocolError on any other status, or a reply with no token.
     * @throws PowerwallConnectionError on a transport failure or timeout.
     */
    login(): Promise<string> {
        this.#login ??= this.#requestToken().finally(() => {
            this.#login = null;
        });
        return this.#login;
    }

    /**
     * Fetch the gateway DIN with the bearer token.
     * @throws PowerwallProtocolError when the reply is empty or not UTF-8.
     */
    async fetch_din(): Promise<string> {
        const body = await this.#authedGet("/tedapi/din");
        let din: string;
        try {
            din = utf8.decode(body).trim();
        } catch (error) {
            throw new PowerwallProtocolError("DIN response is not UTF-8", { cause: error });
        }
        if (!din) {
            throw new PowerwallProtocolError("Empty DIN from gateway");
        }
        return din;
    }

    /**
     * GET a JSON REST endpoint with the bearer token, logging in again once on 401 or 403.
     * @throws PowerwallProtocolError when the body is not JSON.
     */
    async api_get(path: string): Promise<unknown> {
        const body = await this.#authedGet(path);
        try {
            return JSON.parse(body.toString("utf8"));
        } catch (error) {
            throw new PowerwallProtocolError(`GET ${path} did not return JSON`, { cause: error });
        }
    }

    /**
     * POST a signed `RoutableMessage`, once, and return the inner `MessageEnvelope` bytes.
     *
     * There is no retry at any level: the same bytes execute again if they arrive
     * before `expires_at`.
     * @param envelope The serialized `MessageEnvelope`.
     * @param din The gateway DIN.
     * @param signing `now` and `messageUuid` exist for test vectors.
     * @throws PowerwallAuthenticationError on 401 or 403, an unknown key fault, or the "authorization not verified" placeholder.
     * @throws PowerwallRateLimitError on 429 or 503.
     * @throws PowerwallFaultError on any other fault.
     * @throws PowerwallEmptyReplyError on a reply with no inner message.
     * @throws PowerwallProtocolError on any other status, or a malformed reply.
     * @throws PowerwallConnectionError on a transport failure or timeout.
     * @throws PowerwallCertificateError when validating and the certificate differs. Nothing was signed.
     */
    async post_v1r(
        envelope: Uint8Array,
        din: string,
        signing?: { now?: number; messageUuid?: Uint8Array },
    ): Promise<Uint8Array> {
        const sign = (): Promise<Uint8Array> => this.#signer.sign(envelope, din, signing);
        const { status, body } = await this.#request("v1r POST", "/tedapi/v1r", {
            method: "POST",
            headers: { "Content-Type": "application/octet-stream" },
            body: this.#validating ? sign : await sign(),
        });
        if (isAuthStatus(status)) {
            throw new PowerwallAuthenticationError(`v1r POST rejected with ${status}`);
        }
        if (isRateLimitStatus(status)) {
            throw new PowerwallRateLimitError(`Rate-limited by gateway on v1r POST (status ${status})`);
        }
        if (status !== 200) {
            throw new PowerwallProtocolError(`v1r POST returned ${status}`);
        }

        let response: RoutableMessage;
        try {
            response = RoutableMessage.decode(body);
        } catch (error) {
            throw new PowerwallProtocolError("Malformed RoutableMessage", { cause: error });
        }

        const fault = response.signedMessageStatus?.messageFault ?? MessageFaultE.MESSAGEFAULT_ERROR_NONE;
        if (fault === MessageFaultE.MESSAGEFAULT_ERROR_UNKNOWN_KEY_ID) {
            throw new PowerwallAuthenticationError(
                `RSA key not registered with this Powerwall (fault: ${messageFaultEToJSON(fault)})`,
            );
        }
        if (fault !== MessageFaultE.MESSAGEFAULT_ERROR_NONE) {
            const name = messageFaultEToJSON(fault);
            throw new PowerwallFaultError(name === "UNRECOGNIZED" ? `UNRECOGNIZED_FAULT_${fault}` : name);
        }

        const inner = response.protobufMessageAsBytes;
        // A gateway refuses an unverified key with HTTP 200, no fault and a placeholder
        // string in the envelope, worded differently across firmware.
        if (inner && /authorization not verified/i.test(Buffer.from(inner).toString("latin1"))) {
            throw new PowerwallAuthenticationError("v1r: client authorization not verified: the RSA key is not paired");
        }
        if (!inner?.length) {
            throw new PowerwallEmptyReplyError("RoutableMessage response is empty");
        }
        return inner;
    }

    async #requestToken(): Promise<string> {
        const { status, body } = await this.#request("Login", "/api/login/Basic", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: Buffer.from(
                JSON.stringify({
                    // Fixed protocol values, not account data.
                    username: "customer",
                    password: this.#password,
                    email: "customer@customer.domain",
                    clientInfo: { timezone: "America/Chicago" },
                }),
            ),
        });
        if (isAuthStatus(status)) {
            throw new PowerwallAuthenticationError(`Login rejected (${status}): check the gateway password`);
        }
        if (isRateLimitStatus(status)) {
            throw new PowerwallRateLimitError(`Rate-limited by gateway on login (status ${status})`);
        }
        if (status !== 200) {
            throw new PowerwallProtocolError(`Login failed (${status}): ${body.toString("utf8").slice(0, 200)}`);
        }

        let data: unknown;
        try {
            data = JSON.parse(body.toString("utf8"));
        } catch {
            data = null;
        }
        const token = (data as { token?: unknown } | null)?.token;
        if (typeof token !== "string" || !token) {
            throw new PowerwallProtocolError("Login response missing 'token'");
        }
        this.#token = token;
        return token;
    }

    async #authedGet(path: string): Promise<Buffer> {
        let token = this.#token ?? (await this.login());
        for (let attempt = 0; attempt < 2; attempt++) {
            const { status, body } = await this.#request(`GET ${path}`, path, {
                method: "GET",
                headers: { Authorization: `Bearer ${token}` },
            });
            if (status === 200) {
                return body;
            }
            if (isRateLimitStatus(status)) {
                throw new PowerwallRateLimitError(`Rate-limited by gateway on GET ${path} (status ${status})`);
            }
            if (!isAuthStatus(status)) {
                throw new PowerwallProtocolError(`GET ${path} returned ${status}`);
            }
            if (attempt === 0) {
                this.#token = null;
                token = await this.login();
            }
        }
        throw new PowerwallAuthenticationError(`GET ${path} unauthorized after token refresh`);
    }

    /**
     * Send one request and read the whole body. Every failure here is a
     * `PowerwallConnectionError`, or a `PowerwallCertificateError` for a refused certificate.
     * A `body` function runs only once the request holds a connection, which when
     * validating means a checked one.
     */
    async #request(
        label: string,
        path: string,
        init: { method: string; headers: Record<string, string>; body?: Uint8Array | (() => Promise<Uint8Array>) },
    ): Promise<{ status: number; body: Buffer }> {
        const signal = AbortSignal.timeout(this.#timeoutMs);
        try {
            const response = await new Promise<IncomingMessage>((resolve, reject) => {
                const { body } = init;
                const options: CheckedRequestOptions = {
                    method: init.method,
                    agent: this.#agent,
                    signal,
                    handshakeSignal: signal,
                    headers: {
                        ...init.headers,
                        "Accept-Encoding": "gzip",
                        ...(body instanceof Uint8Array ? { "Content-Length": String(body.length) } : {}),
                    },
                };
                const request = https.request(new URL(`https://${this.#host}${path}`), options, resolve);
                request.on("error", reject);
                if (typeof body !== "function") {
                    request.end(body);
                    return;
                }
                request.once("socket", () => {
                    body().then(
                        (bytes) => {
                            request.setHeader("Content-Length", String(bytes.length));
                            request.end(bytes);
                        },
                        (error: Error) => request.destroy(error),
                    );
                });
            });
            // `for await` rather than events, so a connection dropped mid-body throws.
            const chunks: Buffer[] = [];
            for await (const chunk of response) {
                chunks.push(chunk as Buffer);
            }
            return { status: response.statusCode ?? 0, body: await decompress(Buffer.concat(chunks)) };
        } catch (error) {
            if (error instanceof PowerwallError) {
                throw error;
            }
            const detail = signal.aborted ? "timed out" : `transport error: ${(error as Error).message}`;
            throw new PowerwallConnectionError(`${label} ${detail}`, { cause: error });
        }
    }
}
