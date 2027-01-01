# View permissions

A table is a view. A renderer can label its controls **Can read** and **Can edit**. The host checks the same two permissions for every field type and renderer. The account is the verified issuer and subject. Use `GET /v1/views` to discover the visible view IDs, definitions, table IDs and current access. `GET /v1/views/{viewId}` addresses one view. Use its `tableId` to fetch rows, field definitions, proposals and history through the existing table API. Multiple presentations of the same table share a single set of rules. A reference to another resource confers no access there.

| Permission | Allowed for a collaborator | Effect of a matching deny |
| --- | --- | --- |
| `read:view` | List and read that view, its rows, committed history and the caller's own proposals | Hide the view and block reads and edits |
| `write:view` | Includes reading. Add rows with initial values, propose cell changes and withdraw own pending submissions | Block editing. Reading remains possible if allowed |

For [saved subscriptions and delivery](delivery.md), a reader needs a session with `subscribe:view` and read access. An owner registers each method with `configure:delivery`. Authorize one separate worker subject by signing the exact `deliver:method:<methodId>` rule on this view. A worker requests `deliver:job` alone. The delivery grant confers no table access. A current read denial or matching method denial blocks the worker. Group membership may apply a denial. Only individual workers receive allows.

Field policies determine automatic acceptance. Owners keep manual review, creating views and changing fields. They retain access to their own workspace. Deletion remains unavailable. `manage:grants` permits the owner to start a sharing request. Every change still requires independent approval.

## How the host decides

1. Exchange a verified external identity at `POST /v1/token`. The default scope is `read:view`. Request the needed space-separated scopes. A session can be restricted to `urn:pims:view:<id>` or `urn:pims:table:<id>`. Legacy `tables:read`, `tables:write` and `grants:manage` map to the corresponding canonical names.
2. Check session lifetime and scope on each complete request. Re-exchanging a valid provider credential creates a fresh session. Each session lasts at most 15 minutes and ends by the provider credential's expiry. Replacing a session leaves the rule deadlines unchanged.
3. In the transaction, match the account and all its current manual groups against active rules on the view and its workspace. An allow for either permission enables reading. A read deny blocks both actions. Editing also needs a write allow and no write deny. A direct rule cannot override a workspace deny and a workspace rule cannot override a direct deny. An empty match provides no access. The same check runs after a writer waits on another transaction.
4. Use `access` from table and view responses to display `owner`, `write` or `read`. An invisible view returns 404, a visible but forbidden action returns 403 and an expired session returns 401. A write already authorized can finish. The next action checks again. Successful confirmation never displaces an active deny. Only expiration or confirmed removal ends that rule. A group rule also stops matching when a person leaves the group.

## Host setup

1. Back up the database and stop every old host connected to it. Run the existing bootstrap command with the verified owner. Storage format 5 keeps existing read grants and deadlines, invalidates outstanding requests under the earlier contract, and adds manual groups, workspace rules and denies. Older hosts cannot enforce these rules. Workspace export remains `pims.workspace.v3` and carries no sharing authority.
2. Choose a trusted, separately operated approval site. Check its public Ed25519 key independently. Use the existing login provider and account. Keep the approval signing key on that service. No credential or provider code passes through the sharing API.
3. Add the following section to the local host configuration, with the real public key and origins. This example uses loopback for both services. The host origin must be reachable from the browser. Use HTTPS and a dedicated approval hostname off loopback. Configure the renderer at another origin.

```json
{
  "approval": {
    "origin": "http://127.0.0.1:4184",
    "hostOrigin": "http://127.0.0.1:8081",
    "publicKey": { "kty": "OKP", "crv": "Ed25519", "x": "REPLACE_WITH_PUBLIC_X" }
  }
}
```

4. Restart the host. Check `GET /healthz`, then test a grant and revocation with the configured login. Without this section, ordinary sign-in and existing grants keep working. New sharing requests return 503. Keep an independently verified approval service available for revocations.

## Renderer contract

Use a session with `manage:grants` and current ownership. Choose `/v1/views/{viewId}` or `/v1/tables/{tableId}` for the same underlying data. Choose `/v1/workspace` to apply rules to all current and future views there. Use the chosen prefix for every step.

- POST `/sharing-requests` with either body below. The result is 201 with `id` and `approvalUrl`. Open the full link without sending bearer headers. Treat it as private because it describes the accounts and table. Never record it in logs, rows, history or analytics.
- The selected external service handles sign-in and the independent decision. A page load has no effect. Only the initiating session can GET `/sharing-requests/{id}` to observe `pending`, `approved`, `cancelled`, `expired`, `stale` or `applied`.
- After `approved`, POST an empty JSON object to `/sharing-requests/{id}/apply`. The client cannot edit or select a subset. Recheck status after an interrupted delivery. The application transaction checks current ownership and changes every requested grant together, or none. It invalidates outstanding requests for changed recipients. Replays fail. GET `/grants` lists the active rules set directly at that prefix. To display both levels, also load the workspace list.

```json
{
  "action": "grant", "useBefore": null,
  "grants": [
    { "subject": "ada", "permission": "write:view", "effect": "deny", "expiresAt": null },
    { "groupId": "34dd97bb-26ee-48a3-acda-8c49aca47bda", "permission": "write:view", "effect": "allow", "expiresAt": "2030-06-01T18:30:00.000Z" }
  ]
}
```

```json
{
  "action": "revoke", "useBefore": null,
  "grantIds": ["02c25d8f-653f-49b8-85ae-a251682989ba"]
}
```

Use verified subjects in the configured issuer and the actual IDs returned by the host. A null `useBefore` means the end of this session. A specified deadline must be no later. A null `expiresAt` keeps that rule active until revoked. Use future UTC timestamps with milliseconds for scheduled ends. Each entry uses either `subject` or `groupId`. An identical active rule keeps its ID. To change its lifetime revoke it first. The old direct PUT and DELETE routes are retired. A legacy account request with `permission: "read"` creates only a read allow.

## Manual groups

The workspace owner can call `GET /v1/groups` for IDs, names and current members. Send each of the following as its own request to `POST /v1/workspace/sharing-requests`. Use the same approval, polling and apply steps. Replace the example ID with the one returned in the group list after creation.

```json
{"action":"createGroup","name":"Editors","members":["ada"],"useBefore":null}
```

```json
{"action":"addMembers","groupId":"34dd97bb-26ee-48a3-acda-8c49aca47bda","members":["jo"],"useBefore":null}
```

```json
{"action":"removeMembers","groupId":"34dd97bb-26ee-48a3-acda-8c49aca47bda","members":["ada"],"useBefore":null}
```

A group recipient follows membership. For a fixed list, send one individual rule per selected member instead. The approval site shows affected group rules when membership changes. If these rules change before application, get fresh approval. Members are named accounts at the configured issuer. Groups are flat and local to the workspace. Group IDs, memberships, grants, approvals and sessions stay out of manifests. No processing of email domains, identity linking or anonymous grants is involved.

## Link and receipt

Review labels show invisible control and formatting characters as Unicode escapes such as `\u{200D}`. A literal backslash appears twice. This lets the approval page display earlier view names and recipients during revocation. Stored names, account identifiers and rule IDs stay unchanged.

The [link adapter](../host/approval.js) encodes an exact UTF-8 JSON document as base64url after `/#` on the configured site. The decoded document can be at most 48,000 bytes. The host persists a SHA-256 digest of these bytes with the immutable scope and session. This draft format includes a unique ID, reply address, deadline, expected issuer and account, action, resource name, stable IDs, and every affected account, permission, end time and existing grant reference for revocation. The approval page owns all presentation. It needs no PIMS library, database connection or API lookup. The document is readable by the browser and the approval site. A fragment is not encryption.

The browser returns a single form field `receipt` to the exact `reply` address from the link. The /v1/sharing-decisions endpoint verifies a short-lived Ed25519 JWS with `alg=EdDSA`, `typ=approval+jwt`, site origin as `iss`, exact reply URL as `aud`, request UUID as `jti`, `iat`, `exp`, the original bytes' base64url SHA-256 `digest`, verified `provider` and `subject`, and `decision` of `approve` or `cancel`. A valid result only updates the pending decision. The service is trusted to authenticate and display the exact scope. Selecting a different service requires verifying its trust and public key. A compromised signer could misrepresent a decision.

## Verification

Run `npm test` and [the disposable PostgreSQL suite](typed-cells.md#recovery-and-tests). See [signer tests](../test/approval.test.js) and [sharing tests](../test/sharing.test.js). Exercise the configured provider separately before deployment. Check [current access and deny precedence](../test/authorization.test.js). There is no fallback to a renderer-provided approval flag.
