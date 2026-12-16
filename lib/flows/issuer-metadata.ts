/**
 * OID4VCI endpoint discovery, wallet side.
 *
 * The wallet learns the Credential Issuer Identifier from the credential
 * offer and everything else from metadata:
 *
 *   GET <issuer origin>/.well-known/openid-credential-issuer<issuer path>
 *       → credential_endpoint, nonce_endpoint, authorization_servers
 *   GET <AS origin>/.well-known/oauth-authorization-server<AS path>
 *       → token_endpoint
 *
 * (OID4VCI 1.0 §12.2.2, RFC 8414 §3.1.) A wallet keeps metadata for a while,
 * so each VU fetches it once per issuer and reuses it. The two requests are
 * tagged `stage:metadata` and have no latency threshold.
 */

import http from 'k6/http';
import { fail } from 'k6';
import type { CredentialOffer } from '../helpers.ts';
import { type FlowContext, stage } from './context.ts';

export const PRE_AUTHORIZED_GRANT = 'urn:ietf:params:oauth:grant-type:pre-authorized_code';

export interface IssuerEndpoints {
    /** The Credential Issuer Identifier, the `aud` of key proofs. */
    credentialIssuer: string;
    tokenEndpoint: string;
    nonceEndpoint: string;
    credentialEndpoint: string;
}

interface CredentialIssuerMetadata {
    credential_endpoint?: string;
    nonce_endpoint?: string;
    authorization_servers?: string[];
}

interface AuthorizationServerMetadata {
    token_endpoint?: string;
    grant_types_supported?: string[];
}

/**
 * The well-known URL of an identifier: the suffix goes between the host and
 * the path of the identifier, `https://host/tenant` →
 * `https://host/.well-known/<suffix>/tenant`.
 */
export function wellKnownUrl(identifier: string, suffix: string): string {
    const match = /^(https?:\/\/[^/?#]+)([^?#]*)/.exec(identifier);
    if (!match) {
        fail(`Not an http(s) identifier: ${identifier}`);
    }
    const [, origin, path] = match!;
    return `${origin}/.well-known/${suffix}${path.replace(/\/+$/, '')}`;
}

/**
 * The authorization server to use for the pre-authorized code grant: the one
 * the offer names, otherwise the first of the issuer's servers that lists the
 * grant (or does not list grant types at all), otherwise the issuer itself.
 */
export function pickAuthorizationServer(
    credentialIssuer: string,
    offer: CredentialOffer,
    servers: string[] | undefined,
    metadataOf: (server: string) => AuthorizationServerMetadata,
): { server: string; metadata: AuthorizationServerMetadata } {
    const named = offer.grants?.[PRE_AUTHORIZED_GRANT]?.authorization_server;
    if (named) {
        return { server: named, metadata: metadataOf(named) };
    }
    const candidates = servers?.length ? servers : [credentialIssuer];
    let first: { server: string; metadata: AuthorizationServerMetadata } | undefined;
    for (const server of candidates) {
        const metadata = metadataOf(server);
        first = first ?? { server, metadata };
        const grants = metadata.grant_types_supported;
        if (!grants || grants.includes(PRE_AUTHORIZED_GRANT)) {
            return { server, metadata };
        }
    }
    return first!;
}

function fetchJson<T>(ctx: FlowContext, url: string, label: string): T {
    const res = http.get(url, {
        headers: { Accept: 'application/json' },
        tags: stage(ctx, 'metadata'),
    });
    if (res.status !== 200) {
        fail(`${label}: unexpected status ${res.status} from ${url}. Body: ${res.body}`);
    }
    try {
        return res.json() as T;
    } catch {
        fail(`${label}: ${url} did not return JSON. Body: ${res.body}`);
        return {} as T;
    }
}

/** Per-VU cache, by Credential Issuer Identifier. */
const cache = new Map<string, IssuerEndpoints>();

/** The issuer's endpoints for the offer, from the cache or from metadata. */
export function issuerEndpoints(ctx: FlowContext, offer: CredentialOffer): IssuerEndpoints {
    const credentialIssuer = offer.credential_issuer;
    if (!credentialIssuer) {
        fail('Credential offer without credential_issuer');
    }
    const cached = cache.get(credentialIssuer!);
    if (cached) return cached;

    const issuer = fetchJson<CredentialIssuerMetadata>(
        ctx,
        wellKnownUrl(credentialIssuer!, 'openid-credential-issuer'),
        'credential issuer metadata',
    );
    const { server, metadata } = pickAuthorizationServer(
        credentialIssuer!,
        offer,
        issuer.authorization_servers,
        (as) =>
            fetchJson<AuthorizationServerMetadata>(
                ctx,
                wellKnownUrl(as, 'oauth-authorization-server'),
                'authorization server metadata',
            ),
    );

    if (!issuer.credential_endpoint) {
        fail(`Credential issuer metadata of ${credentialIssuer} without credential_endpoint`);
    }
    if (!issuer.nonce_endpoint) {
        // The suite always sends a key proof with a c_nonce.
        fail(`Credential issuer metadata of ${credentialIssuer} without nonce_endpoint`);
    }
    if (!metadata.token_endpoint) {
        fail(`Authorization server metadata of ${server} without token_endpoint`);
    }

    const endpoints: IssuerEndpoints = {
        credentialIssuer: credentialIssuer!,
        tokenEndpoint: metadata.token_endpoint!,
        nonceEndpoint: issuer.nonce_endpoint!,
        credentialEndpoint: issuer.credential_endpoint!,
    };
    cache.set(credentialIssuer!, endpoints);
    return endpoints;
}

/** Forget cached metadata (unit tests). */
export function clearIssuerEndpoints(): void {
    cache.clear();
}
