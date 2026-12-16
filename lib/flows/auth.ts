/**
 * OAuth2 client credentials token request, the baseline for the
 * authentication layer. Used by `api-auth` and by the token flow of `mixed`;
 * the other flows cache their operator token (see `operatorToken` in
 * operator.ts).
 */

import { check, group } from 'k6';
import { sendTokenRequest } from '../operator.ts';
import type { FlowContext } from './context.ts';

/** Request one token and check the response. Returns whether all checks passed. */
export function requestToken(ctx: FlowContext): boolean {
    let ok = false;
    group('client_credentials_flow', () => {
        const result = sendTokenRequest(ctx, { stage: 'token' });
        ok = check(result, {
            'token request accepted': (r) => r.accepted,
            'access_token present': (r) => !!r.accessToken,
            'token_type is Bearer': (r) => r.tokenType === 'Bearer',
        });
    });
    return ok;
}
