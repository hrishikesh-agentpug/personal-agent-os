// relay/gateway-protocol.d.ts — BINDING signatures
export declare const GATEWAY_PROTOCOL_VERSION: 1;
export declare const PASS_ALG: 'ES256';
export declare const PASS_TYP: 'pa-pass+jwt';
export declare const PASS_LIFETIME_S: 120;
export declare const PASS_MAX_LIFETIME_S: 180;
export declare const CLOCK_SKEW_S: 30;
export declare const GOOGLE_TOKEN_MAX_AGE_S: 600;
export declare const PASS_FRAGMENT_KEY: 'pass';
export declare const INSTANCE_ID_RE: RegExp;            // /^[a-z0-9][a-z0-9-]{2,31}$/
export declare const ENROL_SECRET_KEY: 'PA_GATEWAY_ENROL_TOKEN';
export declare const START_PATH: '/start';
export declare const CALLBACK_PATH: '/callback';
export declare const APP_RETURN_PATH: '/app/return';
export declare const APP_REDEEM_PATH: '/api/app/redeem';
export declare const DIRECTORY_PATH: '/api/directory';
export declare const DESCRIPTOR_VERSION: 1;
export declare const DIRECTORY_VERSION: 1;
// Cookie names + lifetimes (contract 5); named here because the Worker ENTRY
// module (gateway.js) must not export scalar consts (workerd rejects them).
export declare const SESSION_COOKIE: '__Host-pa_gw';
export declare const FLOW_COOKIE: '__Host-pa_gw_flow';
export declare const SESSION_LIFETIME_S: 2592000;              // 30 days, matching D6
export declare const FLOW_LIFETIME_S: 600;
export declare const HANDOFF_LIFETIME_S: 120;
export declare function descriptorPath(instanceId: string): string;      // `/api/instances/${id}/descriptor`
export declare function passFragment(pass: string): string;              // `#pass=${pass}`
export declare function normalizeOrigin(text: unknown): string | null;
export declare function b64urlEncode(bytes: Uint8Array): string;
export declare function b64urlDecode(text: string): Uint8Array;          // throws on invalid input
export declare function sha256B64url(text: string): Promise<string>;
export declare function googleNonceFor(aud: string, jti: string): Promise<string>;
export declare function newJti(): string;                                // b64url of 16 random bytes (22 chars)
export interface PassHeader { alg: string; typ: string; kid: string }
export interface PassPayload { iss: string; aud: string; iat: number; exp: number; jti: string; idt: string }
export interface ParsedPass { header: PassHeader; payload: PassPayload; signingInput: Uint8Array; signature: Uint8Array }
export interface EcPublicJwk { kid: string; kty: 'EC'; crv: 'P-256'; x: string; y: string }
export interface RsaPublicJwk { kid: string; kty: 'RSA'; n: string; e: string; alg?: string; use?: string }
export declare function signPass(o: { privateKey: CryptoKey; kid: string; iss: string; aud: string; jti: string; idt: string; iatSec: number; lifetimeS?: number }): Promise<string>;
export declare function parsePass(token: unknown): ParsedPass | null;
export declare function verifyPassSignature(parsed: ParsedPass, keys: ReadonlyArray<EcPublicJwk>): Promise<boolean>;
export type PassClaimError = 'iss' | 'aud' | 'times' | 'lifetime' | 'expired' | 'future' | 'boot' | 'jti' | 'idt';
export declare function checkPassClaims(p: PassPayload, o: { issuer: string; audience: string; nowSec: number; bootSec: number }): 'ok' | { error: PassClaimError };
export declare function decodeJwtPayload(jwt: unknown): Record<string, unknown> | null;
export declare function verifyGoogleIdTokenSignature(idToken: string, keys: ReadonlyArray<RsaPublicJwk>): Promise<boolean>;
export declare function isLowercaseEmail(x: unknown): boolean;          // typeof x === 'string' && x === x.toLowerCase() && /^[^@\s]+@[^@\s]+$/.test(x)
export declare function validateDescriptor(o: unknown): 'ok' | { error: string };
export interface DirectoryDestination { instance_id: string; label: string; direct_origin: string; relay_origin: string | null; role: 'operator' | 'member'; sign_in_email: string }
export interface Directory { v: 1; identities: string[]; destinations: DirectoryDestination[] }
export declare function directoryFor(descriptors: ReadonlyArray<unknown>, identities: ReadonlyArray<string>, owners: ReadonlyMap<string, string>): Directory;
// Not in the SPEC block; exported for error messages and route validation
// (WP-04 brief rules).
export declare const ORIGIN_HELP: string;
export declare const START_PARAMS: readonly string[];
export declare const REDEEM_FIELDS: readonly string[];
