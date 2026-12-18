# Typed fields and review

This is the first working API 2 integration. The wire format and approval policies are open for review. The HTTP namespace stays at `/v1`. Each signed manifest declares the type interface independently of the version of its release. Only the signed 2.0.0 type interface runs on this host. A lock containing a different interface is rejected before startup. Preserve earlier installations as separate archives.

## Prepare a host

Use [Cognito managed login](cognito.md) for the interactive walkthrough. Grant access using verified subject IDs. Usernames are display labels.

1. Stop older writers to the same store. Back up the database and its approved installation. Run the existing bootstrap command with the configured owner before starting this build. Bootstrap adds the grants column and history tables. Existing grants default to read and existing fields keep their original type.
2. Install the desired signed packages with their independent pins and configure the fingerprint as described in the [host guide](../host/README.md#install-and-recover-data-types). The development tests use temporary signing identities. There are no published 2.0.0 packages required for the ordinary text demo.
3. Start the host. Startup checks every API 2 binding in the configured workspace against the installation. A missing pin or rejected configuration prevents startup. Creating or importing a bound field advances the shared storage format to 2. Keep compatible writers on that database.

## Bind a field

With a session carrying `tables:read`, GET `/v1/types` for the installed releases and their settings schemas. Choose a package with `apiVersion` equal to `2.0.0`. Copy exactly its `id`, `version`, `digest` and `manifestDigest` into `pin`. POST `{pin, settings}` to `/v1/types/describe` for the configured value schema. The type validates actual values in the host runtime.

The workspace owner can POST this shape to `/v1/tables/{tableId}/fields` with `tables:write`. Replace the placeholders with the chosen release's actual pins.

```json
{
  "name": "Time budget",
  "binding": {
    "pin": {
      "id": "<identity digest>",
      "version": "2.0.0",
      "digest": "<archive digest>",
      "manifestDigest": "<manifest digest>"
    },
    "settings": {"maxSeconds": 7200},
    "required": true,
    "approval": "manual"
  }
}
```

Omitting the binding creates built-in text. Renaming a field leaves its binding intact. A required field can only be added before any rows exist. Backfill and changing bindings require a future migration path.

Row creation accepts a map of field IDs to JSON values. A missing key means absent. A present key with JSON `null` is valid only if the type accepts it. Required cells must be present and valid. A supplied value starts at v1, an absent cell at v0. PATCH of a row can edit text and leaves every omitted key alone. Direct PATCH of an installed field is rejected.

## Submit and review

Let `cell` stand for `/v1/tables/{tableId}/rows/{rowId}/cells/{fieldId}`. GET the cell for its version, current state, committed history and visible proposal revisions. POST to `cell/proposals` with a fresh UUID for each independent proposal.

```json
{"proposalId":"1dd29d43-4820-4584-bf9e-b32f1be3a60d","revision":1,"baseVersion":2,"inputs":["+15m"]}
```

Use exactly one of `inputs`, `initialize` (a valid value for a previously absent cell) or `clear: true` (an optional present cell). A revision stores its original request, base, interpreted edits and proposed value. A retry with identical content recovers that receipt. A new revision increments the number and supersedes any undecided predecessor. Returned and partially accepted work can be revised explicitly. A final withdrawal, rejection or approval closes that proposal.

A reviewer reads the latest preview, then POSTs to `cell/decisions`.

```json
{"proposalId":"1dd29d43-4820-4584-bf9e-b32f1be3a60d","revision":1,"headVersion":3,"action":"approve"}
```

A stale head or superseded revision returns 409. If a proposal to add 15 minutes started at 1,200 seconds on v2, the proposed value is 2,100. With 1,320 seconds on v3 the approved value becomes 2,220 on v4. The type supplies effective edits that replay from v3. The proposal keeps its original base and interpretation.

- `manual` requires another person to review. `automatic` commits a complete Apply result. `allowPartial` also commits partial results, preserving the unresolved input indices in the receipt.
- Reviewers can approve an available candidate, return work to the author, reject it, or choose a type-supplied resolution with `choose` and `choiceId`. For an edit needing review they may explicitly select a replacement with `replace` and `target`. Only that deliberate replacement uses a snapshot diff. The host replays and validates the result.
- Use owner-managed grants with `permission` of `read` (default), `propose` or `review`. Owners may propose and review. Authors can withdraw pending work. Self-approval is forbidden. Submission and decisions require `tables:write` and current resource permission. The author's permission is rechecked at approval.
- GET `/v1/tables/{tableId}/changes?after=0` for up to 100 visible events. Continue with the returned string `nextCursor`. Treat it as opaque and keep it separately for each table and viewer. Submissions, withdrawals and decisions can advance it without a new cell version. Read the affected resources for details. After a change of identity or permissions, refresh the snapshot. There is no stream.

## Recovery and tests

Replacing the host against the same PostgreSQL data and verified installation preserves proposals, decisions, versions, grants and sessions. Deleting a row removes its cell history and proposals. The `pims.workspace.v2` export is a portable snapshot of current data and definitions. Import validates the pins and values and starts fresh histories. Keep database backups for full recovery.

Run `npm test` for the contract and registry checks. For `npm run test:postgres`, provide a disposable PostgreSQL database via `PIMS_TEST_DATABASE_URL` or the local Compose configuration. The tests sign short-lived tokens in process and publish only the temporary public key on loopback. To run the signed integration case, supply `PIMS_TEST_TYPES` and `PIMS_TEST_FINGERPRINT` for a verified installation containing API 2 Duration and TagSet.

The first implementation reads complete cell histories and computes previews on demand. Large histories, automatic catch-up in the UI, portable revision history, migration and general input discovery remain open.
