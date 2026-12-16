/**
 * Shared helpers of the wallet flows: offer parsing, assertions, think time
 * and environment variables. Nothing in here calls the operator API (see
 * operator.ts).
 */

import http from 'k6/http';
import { check, fail, sleep } from 'k6';
import type { RefinedResponse, ResponseType } from 'k6/http';

/** Credential offer shape returned by the resolve step. */
export interface CredentialOffer {
    credential_issuer?: string;
    credential_configuration_ids?: string[];
    grants?: {
        'urn:ietf:params:oauth:grant-type:pre-authorized_code'?: {
            'pre-authorized_code'?: string;
            authorization_server?: string;
        };
    };
}

/**
 * Build a URL-encoded form body string from a plain object.
 */
export function formEncode(params: Record<string, string>): string {
    return Object.entries(params)
        .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
        .join('&');
}

/**
 * Parse the query string portion of a URL into a plain object.
 * Works with any scheme (including openid-credential-offer://).
 */
export function parseQueryString(uri: string): Record<string, string> {
    const qsStart = uri.indexOf('?');
    if (qsStart < 0) return {};
    const qs = uri.slice(qsStart + 1);
    const result: Record<string, string> = {};
    for (const pair of qs.split('&')) {
        const eqIdx = pair.indexOf('=');
        if (eqIdx < 0) continue;
        const key = decodeURIComponent(pair.slice(0, eqIdx));
        const val = decodeURIComponent(pair.slice(eqIdx + 1).replace(/\+/g, ' '));
        result[key] = val;
    }
    return result;
}

/**
 * Resolve a credential offer URI into the parsed credential offer object.
 * Handles both inline (?credential_offer=) and by-reference (?credential_offer_uri=) forms.
 */
export function resolveCredentialOffer(
    offerUri: string,
    tags: Record<string, string> = { stage: 'resolve_offer' },
): CredentialOffer {
    const params = parseQueryString(offerUri);

    if (params.credential_offer) {
        return JSON.parse(params.credential_offer) as CredentialOffer;
    }

    if (params.credential_offer_uri) {
        const res = http.get(params.credential_offer_uri, {
            headers: { Accept: 'application/json' },
            tags,
        });
        const ok = check(res, {
            'credential offer fetch: status 200': (r) => r.status === 200,
        });
        if (!ok) {
            fail(`Failed to fetch credential offer: ${res.status} ${res.body}`);
        }
        return res.json() as CredentialOffer;
    }

    fail(`Unrecognised credential offer URI format: ${offerUri}`);
    // fail() throws, but TypeScript doesn't know that
    return {} as CredentialOffer;
}

/**
 * Extract the pre-authorized_code from a resolved credential offer.
 */
export function extractPreAuthCode(credentialOffer: CredentialOffer): string {
    const grants = credentialOffer.grants ?? {};
    const preAuthGrant =
        grants['urn:ietf:params:oauth:grant-type:pre-authorized_code'];
    if (!preAuthGrant || !preAuthGrant['pre-authorized_code']) {
        fail('Credential offer does not contain a pre-authorized_code grant');
    }
    return preAuthGrant!['pre-authorized_code'] as string;
}

/**
 * Assert that an HTTP response has the expected status code and fail the iteration
 * with a helpful message if not. `detail` adds context to the message (it is
 * only evaluated on failure); it goes before ". Body:", so failures with the
 * same detail are grouped in the CI annotation.
 */
export function assertStatus(
    res: RefinedResponse<ResponseType | undefined>,
    expectedStatus: number,
    label: string,
    detail?: () => string,
): void {
    const ok = check(res, {
        [`${label}: status ${expectedStatus}`]: (r) => r.status === expectedStatus,
    });
    if (!ok) {
        fail(`${label}: unexpected status ${res.status}${detail ? detail() : ''}. Body: ${res.body}`);
    }
}

/**
 * Pause for a random duration in `[min, max]` seconds, simulating the time a
 * user needs between two steps (scanning a QR code, confirming consent). A
 * zero range is a no-op, so `once` and `smoke` runs stay fast.
 */
export function thinkTime(range: { min: number; max: number }): void {
    if (range.max <= 0) return;
    sleep(range.min + Math.random() * (range.max - range.min));
}

/** Pick a random element. */
export function pickRandom<T>(items: T[]): T {
    return items[Math.floor(Math.random() * items.length)];
}

/** Read a numeric environment variable with a default. */
export function envNumber(name: string, fallback: number): number {
    const raw = __ENV[name];
    if (raw === undefined || raw === '') return fallback;
    const n = Number(raw);
    if (Number.isNaN(n)) {
        throw new Error(`${name} must be a number, got "${raw}"`);
    }
    return n;
}

/** Read a boolean environment variable (`true`/`false`, default given). */
export function envBool(name: string, fallback: boolean): boolean {
    const raw = __ENV[name];
    if (raw === undefined || raw === '') return fallback;
    return raw.toLowerCase() === 'true';
}
