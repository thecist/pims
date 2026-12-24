# Approving table access

A renderer can ask for several named readers in one request. The owner reviews the entire request on an independent site. The original renderer session can apply exactly that request once. A revocation takes the same route. The owner can grant direct reads on one table at a time. Grants do not allow edits, proposal approval, sharing or deletion.

## Host setup

1. Back up the database and stop every old host connected to it. Run the existing bootstrap command with the verified owner. Storage format 4 adds optional expiry to existing grants and temporary request records. Older hosts ignore these boundaries. Workspace export remains `pims.workspace.v3` and carries no sharing authority.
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

Use a session with `grants:manage` and current ownership. All paths in this section start at `/v1/tables/{tableId}`.

- POST `/sharing-requests` with either body below. The result is 201 with `id` and `approvalUrl`. Open the full link without sending bearer headers. Treat it as private because it describes the accounts and table. Never record it in logs, rows, history or analytics.
- The selected external service handles sign-in and the independent decision. A page load has no effect. Only the initiating session can GET `/sharing-requests/{id}` to observe `pending`, `approved`, `cancelled`, `expired`, `stale` or `applied`.
- After `approved`, POST an empty JSON object to `/sharing-requests/{id}/apply`. The client cannot edit or select a subset. Recheck status after an interrupted delivery. The application transaction checks current ownership and changes every requested grant together, or none. It invalidates outstanding requests for changed recipients. Replays fail. GET `/grants` lists active reads.

```json
{
  "action": "grant", "useBefore": null,
  "grants": [
    { "subject": "ada", "permission": "read", "expiresAt": null },
    { "subject": "jo", "permission": "read", "expiresAt": "2030-06-01T18:30:00.000Z" }
  ]
}
```

```json
{
  "action": "revoke", "useBefore": null,
  "grantIds": ["02c25d8f-653f-49b8-85ae-a251682989ba"]
}
```

Use verified subjects in the configured issuer and the actual IDs returned by the host. A null `useBefore` means the end of this session. A specified deadline must be no later. A null `expiresAt` leaves that read active until revoked. Use future UTC timestamps with milliseconds for scheduled ends. The host rejects duplicate recipients and unknown actions, including group and link operations. An identical active read keeps its ID. Changing an active lifetime requires a separately approved revocation first. The old direct PUT and DELETE routes are retired.

## Link and receipt

The [link adapter](../host/approval.js) encodes an exact UTF-8 JSON document as base64url after `/#` on the configured site. The decoded document can be at most 48,000 bytes. The host persists a SHA-256 digest of these bytes with the immutable scope and session. This draft format includes a unique ID, reply address, deadline, expected issuer and account, action, resource name, stable IDs, and every affected account, permission, end time and existing grant reference for revocation. The approval page owns all presentation. It needs no PIMS library, database connection or API lookup. The document is readable by the browser and the approval site. A fragment is not encryption.

The browser returns a single form field `receipt` to the exact `reply` address from the link. The /v1/sharing-decisions endpoint verifies a short-lived Ed25519 JWS with `alg=EdDSA`, `typ=approval+jwt`, site origin as `iss`, exact reply URL as `aud`, request UUID as `jti`, `iat`, `exp`, the original bytes' base64url SHA-256 `digest`, verified `provider` and `subject`, and `decision` of `approve` or `cancel`. A valid result only updates the pending decision. The service is trusted to authenticate and display the exact scope. Selecting a different service requires verifying its trust and public key. A compromised signer could misrepresent a decision.

## Verification

Run `npm test` and [the disposable PostgreSQL suite](typed-cells.md#recovery-and-tests). See [signer tests](../test/approval.test.js) and [sharing tests](../test/sharing.test.js). Exercise the configured provider separately before deployment. This first implementation covers direct reads only. There is no fallback to a renderer-provided approval flag.
