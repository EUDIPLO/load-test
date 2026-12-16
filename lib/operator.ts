/**
 * Operator adapter: everything the suite knows about the product under test
 * that OID4VCI and OID4VP do not define.
 *
 * A load test needs an operator next to the wallet: someone has to create the
 * credential offer the wallet redeems and the presentation request it
 * answers, revoke a credential, and read a session. The specifications leave
 * that API to the product. This module is the only place that calls it; the
 * wallet flows in `lib/flows/` take an offer URI from here and follow the
 * specifications from there on.
 *
 * EUDIPLO is the only implementation (see the README for the supported
 * versions):
 *
 *   POST /api/oauth2/token      operator token (client credentials)
 *   POST /api/issuer/offer      create a credential offer
 *   POST /api/verifier/offer    create a presentation request
 *   POST /api/session/revoke    revoke the credentials of an issuance session
 *   GET  /api/session/:id       read a session
 *
 * and one wallet-facing path that Token Status List does not make
 * discoverable without a credential: the tenant's status list aggregation.
 */

import http from 'k6/http';
import { check, fail } from 'k6';
import type { Params, RefinedResponse, ResponseType } from 'k6/http';
import { assertStatus } from './helpers.ts';

/** What the adapter needs to know about the deployment and its tenant. */
export interface OperatorTarget {
    baseUrl: string;
    tenantId: string;
    clientId: string;
    clientSecret: string;
    /** Credential configuration offered by the issuance flow. */
    credentialConfigId: string;
    /** Presentation configuration used by the presentation flow. */
    requestId: string;
}

type Tags = Record<string, string>;
type Response = RefinedResponse<ResponseType | undefined>;

/** An OAuth2 access token with its absolute expiry. */
export interface AccessToken {
    token: string;
    /** Epoch milliseconds. */
    expiresAt: number;
}

/** A session the operator created, and the URI the wallet opens. */
export interface OperatorOffer {
    sessionId: string;
    uri: string;
}

/** The operator's view of a session. */
export interface SessionView {
    status?: string;
    failureCode?: string;
    errorReason?: string;
}

/** A request for `http.batch`. */
export interface BatchRequest {
    method: string;
    url: string;
    body: string;
    params: Params;
}

function bearer(token: string, tags?: Tags): Params {
    return {
        headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
        },
        tags,
    };
}

// ---------------------------------------------------------------------------
// Operator token
// ---------------------------------------------------------------------------

/** Outcome of one client credentials token request. */
export interface TokenResult {
    res: Response;
    /** Whether the product answered with its success status. */
    accepted: boolean;
    accessToken?: string;
    tokenType?: string;
    expiresIn?: number;
}

/** Send one client credentials token request, without failing the iteration. */
export function sendTokenRequest(target: OperatorTarget, tags: Tags = { stage: 'token' }): TokenResult {
    const res = http.post(
        `${target.baseUrl}/api/oauth2/token`,
        JSON.stringify({
            grant_type: 'client_credentials',
            client_id: target.clientId,
            client_secret: target.clientSecret,
        }),
        { headers: { 'Content-Type': 'application/json' }, tags },
    );
    // EUDIPLO answers 201, not the 200 of RFC 6749.
    const result: TokenResult = { res, accepted: res.status === 201 };
    try {
        const body = res.json() as Record<string, unknown>;
        if (typeof body.access_token === 'string') result.accessToken = body.access_token;
        if (typeof body.token_type === 'string') result.tokenType = body.token_type;
        if (body.expires_in !== undefined) result.expiresIn = Number(body.expires_in);
    } catch {
        // not JSON: `accepted` and the missing fields say so
    }
    return result;
}

/** Obtain an operator token, failing the iteration when that is refused. */
export function requestOperatorToken(target: OperatorTarget, tags: Tags = { stage: 'token' }): AccessToken {
    const result = sendTokenRequest(target, tags);
    const ok = check(result, {
        'operator token: issued': (r) => r.accepted && !!r.accessToken,
    });
    if (!ok) {
        fail(`Failed to obtain operator token: ${result.res.status} ${result.res.body}`);
    }
    return {
        token: result.accessToken as string,
        expiresAt: Date.now() + (result.expiresIn || 300) * 1000,
    };
}

/**
 * Per-VU token cache. The operator token is obtained once in `setup()` and
 * handed to every VU; a VU refreshes it only when it is about to expire.
 * Fetching a token on every iteration would make the client-credentials
 * endpoint (secret verification is deliberately slow) the bottleneck of
 * flows that are supposed to measure issuance or presentation.
 */
let cachedToken: AccessToken | undefined;

export function operatorToken(target: OperatorTarget, initial?: AccessToken): string {
    if (!cachedToken && initial) {
        cachedToken = initial;
    }
    const refreshBefore = 60_000;
    if (!cachedToken || Date.now() > cachedToken.expiresAt - refreshBefore) {
        cachedToken = requestOperatorToken(target, { stage: 'token_refresh' });
    }
    return cachedToken.token;
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

/** The request that creates a credential offer (pre-authorized code flow). */
export function issuanceOfferRequest(target: OperatorTarget, token: string, tags?: Tags): BatchRequest {
    return {
        method: 'POST',
        url: `${target.baseUrl}/api/issuer/offer`,
        body: JSON.stringify({
            response_type: 'uri',
            credentialConfigurationIds: [target.credentialConfigId],
            flow: 'pre_authorized_code',
        }),
        params: bearer(token, tags),
    };
}

/** The request that creates a presentation request. */
export function presentationRequestRequest(target: OperatorTarget, token: string, tags?: Tags): BatchRequest {
    return {
        method: 'POST',
        url: `${target.baseUrl}/api/verifier/offer`,
        body: JSON.stringify({ response_type: 'uri', requestId: target.requestId }),
        params: bearer(token, tags),
    };
}

/** Whether a response to one of the two requests above created a session. */
export function sessionCreated(res: { status: number }): boolean {
    return res.status === 201;
}

function createSession(request: BatchRequest, label: string): OperatorOffer {
    const res = http.post(request.url, request.body, request.params);
    assertStatus(res, 201, label);
    const body = res.json() as { session?: unknown; uri?: unknown };
    const offer: OperatorOffer = {
        sessionId: typeof body.session === 'string' ? body.session : '',
        uri: typeof body.uri === 'string' ? body.uri : '',
    };
    check(offer, {
        [`${label}: session present`]: (o) => o.sessionId.length > 0,
        [`${label}: URI present`]: (o) => o.uri.length > 0,
    });
    return offer;
}

/** Create a credential offer and return its session and offer URI. */
export function createIssuanceOffer(target: OperatorTarget, token: string, tags?: Tags): OperatorOffer {
    return createSession(issuanceOfferRequest(target, token, tags), 'create offer');
}

/** Create a presentation request and return its session and request URI. */
export function createPresentationRequest(target: OperatorTarget, token: string, tags?: Tags): OperatorOffer {
    return createSession(presentationRequestRequest(target, token, tags), 'create presentation offer');
}

/**
 * Revoke all credentials of an issuance session. Exercises the status-list
 * write path: the bitstring is updated and the status list JWT re-signed.
 */
export function revokeSession(target: OperatorTarget, token: string, sessionId: string, tags?: Tags): void {
    const res = http.post(
        `${target.baseUrl}/api/session/revoke`,
        JSON.stringify({ sessionId, status: 1 }),
        bearer(token, tags),
    );
    assertStatus(res, 204, 'revoke');
}

/** Read a session; `session` is undefined when it cannot be read. */
export function readSession(
    target: OperatorTarget,
    token: string,
    sessionId: string,
    tags?: Tags,
): { res: Response; session?: SessionView } {
    const res = http.get(`${target.baseUrl}/api/session/${sessionId}`, bearer(token, tags));
    if (res.status !== 200) return { res };
    try {
        return { res, session: res.json() as SessionView };
    } catch {
        return { res };
    }
}

// ---------------------------------------------------------------------------
// Wallet-facing, but product-specific
// ---------------------------------------------------------------------------

/** Where the tenant lists its status lists (`{ status_lists: string[] }`). */
export function statusListAggregationUrl(target: OperatorTarget): string {
    return `${target.baseUrl}/issuers/${target.tenantId}/status-management/status-list-aggregation`;
}
