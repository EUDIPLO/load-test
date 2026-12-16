import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, test } from 'node:test';
import http from 'k6/http';
import {
    createIssuanceOffer,
    createPresentationRequest,
    readSession,
    requestOperatorToken,
    revokeSession,
    sendTokenRequest,
    statusListAggregationUrl,
} from '../lib/operator.ts';
import {
    clearIssuerEndpoints,
    issuerEndpoints,
    pickAuthorizationServer,
    PRE_AUTHORIZED_GRANT,
    wellKnownUrl,
} from '../lib/flows/issuer-metadata.ts';

const original = { get: http.get, post: http.post };
afterEach(() => {
    http.get = original.get;
    http.post = original.post;
});

const target = {
    baseUrl: 'http://backend',
    tenantId: 'demo',
    clientId: 'c',
    clientSecret: 's',
    credentialConfigId: 'pid',
    requestId: 'age-over-18',
};

function response(status, body) {
    return {
        status,
        body: typeof body === 'string' ? body : JSON.stringify(body),
        json() {
            return typeof body === 'string' ? JSON.parse(body) : body;
        },
    };
}

describe('operator token', () => {
    test('sends client credentials as JSON and reads the token', () => {
        let sent;
        http.post = (url, body, params) => {
            sent = { url, body: JSON.parse(body), stage: params.tags.stage };
            return response(201, { access_token: 'at', token_type: 'Bearer', expires_in: 120 });
        };
        const before = Date.now();
        const token = requestOperatorToken(target, { stage: 'setup' });
        assert.deepEqual(sent, {
            url: 'http://backend/api/oauth2/token',
            body: { grant_type: 'client_credentials', client_id: 'c', client_secret: 's' },
            stage: 'setup',
        });
        assert.equal(token.token, 'at');
        assert.ok(token.expiresAt >= before + 120_000 && token.expiresAt <= Date.now() + 120_000);
    });

    test('a refused request fails with status and body', () => {
        http.post = () => response(401, { message: 'bad secret' });
        assert.throws(() => requestOperatorToken(target), /Failed to obtain operator token: 401 .*bad secret/);
    });

    test('sendTokenRequest reports a refusal or a non-JSON answer without throwing', () => {
        http.post = () => response(401, { message: 'no' });
        assert.equal(sendTokenRequest(target).accepted, false);
        http.post = () => response(502, '<html>');
        const result = sendTokenRequest(target);
        assert.equal(result.accepted, false);
        assert.equal(result.accessToken, undefined);
    });
});

describe('operator sessions', () => {
    test('an issuance offer names the credential configuration and returns session and URI', () => {
        let sent;
        http.post = (url, body, params) => {
            sent = { url, body: JSON.parse(body), auth: params.headers.Authorization, stage: params.tags.stage };
            return response(201, { session: 's-1', uri: 'openid-credential-offer://?credential_offer_uri=x' });
        };
        const offer = createIssuanceOffer(target, 't', { stage: 'offer' });
        assert.deepEqual(sent, {
            url: 'http://backend/api/issuer/offer',
            body: { response_type: 'uri', credentialConfigurationIds: ['pid'], flow: 'pre_authorized_code' },
            auth: 'Bearer t',
            stage: 'offer',
        });
        assert.deepEqual(offer, { sessionId: 's-1', uri: 'openid-credential-offer://?credential_offer_uri=x' });
    });

    test('a presentation request names the presentation configuration', () => {
        let sent;
        http.post = (url, body) => {
            sent = { url, body: JSON.parse(body) };
            return response(201, { session: 's-2', uri: 'openid4vp://?request_uri=y' });
        };
        const offer = createPresentationRequest(target, 't');
        assert.deepEqual(sent, {
            url: 'http://backend/api/verifier/offer',
            body: { response_type: 'uri', requestId: 'age-over-18' },
        });
        assert.equal(offer.sessionId, 's-2');
    });

    test('a refused offer fails with the status', () => {
        http.post = () => response(403, { message: 'forbidden' });
        assert.throws(() => createIssuanceOffer(target, 't'), /create offer: unexpected status 403/);
    });

    test('revoke posts the session with status 1 and expects 204', () => {
        let sent;
        http.post = (url, body) => {
            sent = { url, body: JSON.parse(body) };
            return response(204, '');
        };
        revokeSession(target, 't', 's-1');
        assert.deepEqual(sent, { url: 'http://backend/api/session/revoke', body: { sessionId: 's-1', status: 1 } });
        http.post = () => response(403, {});
        assert.throws(() => revokeSession(target, 't', 's-1'), /revoke: unexpected status 403/);
    });

    test('readSession returns no session for a refusal or a non-JSON body', () => {
        http.get = () => response(200, { status: 'completed' });
        assert.equal(readSession(target, 't', 's').session.status, 'completed');
        http.get = () => response(404, {});
        assert.equal(readSession(target, 't', 's').session, undefined);
        http.get = () => response(200, 'not json');
        assert.equal(readSession(target, 't', 's').session, undefined);
    });

    test('status list aggregation URL of the tenant', () => {
        assert.equal(
            statusListAggregationUrl(target),
            'http://backend/issuers/demo/status-management/status-list-aggregation',
        );
    });
});

describe('issuer metadata discovery', () => {
    beforeEach(() => clearIssuerEndpoints());

    test('the well-known suffix goes between host and path', () => {
        assert.equal(
            wellKnownUrl('https://host/issuers/demo', 'openid-credential-issuer'),
            'https://host/.well-known/openid-credential-issuer/issuers/demo',
        );
        assert.equal(
            wellKnownUrl('http://localhost:3000/', 'oauth-authorization-server'),
            'http://localhost:3000/.well-known/oauth-authorization-server',
        );
        assert.throws(() => wellKnownUrl('issuers/demo', 'x'), /Not an http\(s\) identifier/);
    });

    const ctx = { ...target, inSetup: false };
    const issuer = 'http://backend/issuers/demo';
    const offer = { credential_issuer: issuer };

    test('endpoints come from the metadata and are fetched once per issuer', () => {
        const requested = [];
        http.get = (url, params) => {
            requested.push(`${params.tags.stage} ${url}`);
            if (url.includes('openid-credential-issuer')) {
                return response(200, {
                    credential_endpoint: `${issuer}/vci/credential`,
                    nonce_endpoint: `${issuer}/vci/nonce`,
                    authorization_servers: [issuer],
                });
            }
            return response(200, { token_endpoint: `${issuer}/authorize/token` });
        };
        const endpoints = issuerEndpoints(ctx, offer);
        assert.deepEqual(endpoints, {
            credentialIssuer: issuer,
            tokenEndpoint: `${issuer}/authorize/token`,
            nonceEndpoint: `${issuer}/vci/nonce`,
            credentialEndpoint: `${issuer}/vci/credential`,
        });
        assert.equal(issuerEndpoints(ctx, offer), endpoints);
        assert.deepEqual(requested, [
            'metadata http://backend/.well-known/openid-credential-issuer/issuers/demo',
            'metadata http://backend/.well-known/oauth-authorization-server/issuers/demo',
        ]);
    });

    test('requests in setup are tagged setup', () => {
        const stages = [];
        http.get = (url, params) => {
            stages.push(params.tags.stage);
            return response(200, { credential_endpoint: 'c', nonce_endpoint: 'n', token_endpoint: 't' });
        };
        issuerEndpoints({ ...ctx, inSetup: true }, offer);
        assert.deepEqual(stages, ['setup', 'setup']);
    });

    test('missing metadata fails with the reason', () => {
        assert.throws(() => issuerEndpoints(ctx, {}), /without credential_issuer/);
        http.get = () => response(404, 'nope');
        assert.throws(() => issuerEndpoints(ctx, offer), /credential issuer metadata: unexpected status 404/);
        http.get = () => response(200, { credential_endpoint: 'c', token_endpoint: 't' });
        assert.throws(() => issuerEndpoints(ctx, offer), /without nonce_endpoint/);
        http.get = () => response(200, { credential_endpoint: 'c', nonce_endpoint: 'n' });
        assert.throws(() => issuerEndpoints(ctx, offer), /without token_endpoint/);
    });

    test('the authorization server named in the offer wins', () => {
        const picked = pickAuthorizationServer(
            issuer,
            { grants: { [PRE_AUTHORIZED_GRANT]: { authorization_server: 'http://as-2' } } },
            ['http://as-1', 'http://as-2'],
            (server) => ({ token_endpoint: `${server}/token` }),
        );
        assert.equal(picked.server, 'http://as-2');
    });

    test('otherwise the first server that supports the pre-authorized code grant', () => {
        const metadata = {
            'http://as-1': { token_endpoint: 'a', grant_types_supported: ['authorization_code'] },
            'http://as-2': { token_endpoint: 'b', grant_types_supported: [PRE_AUTHORIZED_GRANT] },
        };
        assert.equal(
            pickAuthorizationServer(issuer, {}, ['http://as-1', 'http://as-2'], (s) => metadata[s]).server,
            'http://as-2',
        );
        // none lists the grant: the first one, and the token request will say why
        assert.equal(
            pickAuthorizationServer(issuer, {}, ['http://as-1'], (s) => metadata[s]).server,
            'http://as-1',
        );
        // no authorization_servers: the issuer is its own authorization server
        assert.equal(pickAuthorizationServer(issuer, {}, undefined, () => ({})).server, issuer);
    });
});

describe('operator boundary', () => {
    // The wallet flows follow the specifications; product paths belong in
    // lib/operator.ts only.
    const root = fileURLToPath(new URL('..', import.meta.url));
    const files = ['k6.config.ts', 'lib', 'lib/flows', 'scenarios'].flatMap((entry) =>
        entry.endsWith('.ts')
            ? [entry]
            : readdirSync(join(root, entry))
                  .filter((name) => name.endsWith('.ts'))
                  .map((name) => `${entry}/${name}`),
    );

    test('no product path in a string outside the adapter', () => {
        const productPath = /['"`][^'"`\n]*\/(api|issuers|presentations|vci|authorize)\//;
        const offenders = files
            .filter((file) => file !== 'lib/operator.ts')
            .filter((file) =>
                readFileSync(join(root, file), 'utf8')
                    .split('\n')
                    .some((line) => !/^\s*(\*|\/\/|\/\*)/.test(line) && productPath.test(line)),
            );
        assert.deepEqual(offenders, []);
    });
});
