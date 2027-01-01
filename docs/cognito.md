# Sign in to a local PIMS workspace with Cognito

Run the API and PostgreSQL on loopback and use Amazon Cognito for authentication. This setup has its own Compose project, database volume, workspace and configuration. The synthetic issuer stays off. Existing demo grants and owners remain in the original store.

## Configure the issuer once

Use a development pool in a standard AWS commercial region with username sign-in. For the three-account exercise, allow only administrators to create users and use administrator recovery. These are interactive test accounts. In particular, `projects-api` is a stand-in for a recipient. Machine credentials require a separate design.

1. Configure a Cognito prefix domain with managed login, a dedicated public app client without a secret, Cognito as its provider, the authorization code grant and the `openid` scope. Assign a managed login style to the client. The tested setup uses Essentials, 15-minute ID and access tokens and a 60-minute refresh lifetime.
2. Register exactly `http://127.0.0.1:4174/` as both the callback URL and sign-out URL. Keep the trailing slash. Use HTTPS outside loopback. The API has no renderer origin allowlist. Cognito separately checks redirect URLs for its own client.
3. Create `owner`, `reader` and `projects-api` with unique passwords. Keep them out of source control and terminal history. Use confirmed accounts or finish the first password change at Cognito. In the pool, verify the owner and find the immutable `sub` attribute for each account. A Cognito username alone conveys no PIMS authority.

The trusted public settings are the pool ID, client ID and domain prefix. Never put AWS credentials, user passwords or a client secret in either application. [AWS authorization code and PKCE flow](https://docs.aws.amazon.com/cognito/latest/developerguide/authorization-endpoint.html) · [Cognito ID token claims](https://docs.aws.amazon.com/cognito/latest/developerguide/amazon-cognito-user-pools-using-the-id-token.html)

## Bootstrap the local host once

Install Node.js 24 and a current Docker Compose with support for `!override` and `!reset`. Run from the host repository root. Substitute your verified values.

```sh
node demo/configure-cognito.js POOL_ID APP_CLIENT_ID VERIFIED_OWNER_SUB
docker compose --env-file .env.cognito -f compose.yaml -f compose.cognito.yaml up --build -d --wait
```

The initializer creates a new workspace UUID, derives the issuer and signing-key URL from the pool ID, sets the application client as audience and requires `token_use=id`. It writes ignored files `config/local.cognito.json` and `.env.cognito`. Keep them with the deployment. The bootstrap job checks that the existing owner matches on restart. Never change the issuer of a populated workspace without an explicit identity migration.

Check [API health](http://127.0.0.1:8081/healthz) and [API documentation](http://127.0.0.1:8081/docs). The optional local TLS gateway listens on port 8444 with its own development CA. PostgreSQL has no published port. Use the same Compose command to restart, omitting `--build` if the image is current. Use `stop` instead of `up --build -d --wait` to pause the stack.

## Verify with the table renderer

Set up [independent sharing approval](sharing.md) for the sharing steps below. Continue using the existing issuer and account. Grant and revoke each open the configured approval link. Confirm the action there and wait for the original tab to report the result.

Follow [Cognito managed login in pims-renderers](https://github.com/thecist/pims-renderers/blob/main/table/README.md#cognito-managed-login) using the same pool, client and prefix. Use `http://127.0.0.1:8081` as the host and [open the renderer](http://127.0.0.1:4174/).

1. Sign in as `owner`. Create Inventory and Projects. Share Inventory with the reader's verified subject ID and Projects with the other recipient's subject ID. Sign out.
2. Sign in as `reader`. Only Inventory should appear, with read-only access. Sign out and repeat with `projects-api`. Only Projects should appear. Expand a username to check its subject ID.
3. Sign back in as `owner` and verify both tables. A protected request with a signed-out PIMS bearer should return 401. A recipient's request for the other table should return 404. Adding a row or managing grants on a shared table should return 403.

The configured renderer uses the authorization code flow with PKCE. Its server can retain and rotate the provider refresh token independently of PIMS. It sends only the ID token as the external JWT to `POST /v1/token`. The host verifies the RS256 signature, issuer, audience, subject, expiry and token use. Authorization still comes from the issuer and subject stored with the workspace and grants. The opaque PIMS session lasts at most 15 minutes and ends by upstream expiry. `DELETE /v1/session` ends the current PIMS bearer. The renderer also uses [Cognito logout](https://docs.aws.amazon.com/cognito/latest/developerguide/logout-endpoint.html) to clear the managed login cookie. Previously issued upstream JWTs have their own expiry.

To exercise [typed cells](typed-cells.md), configure `PIMS_TYPES_DIR` and the independently approved `PIMS_TYPES_FINGERPRINT` before starting Compose. Add an optional field to a populated table or start a new table for a required field. Owners can submit a proposal and approve it. Both other accounts have read-only access to shared tables.

`npm test` checks token verification with a signing fixture. `npm run test:postgres` checks session termination, grants and typed proposals in disposable schemas. These automated tests need no Cognito password or running token selector.
