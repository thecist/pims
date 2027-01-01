# Typed fields and review

This is the first working API 2 integration. The wire format and approval policies are open for review. The HTTP namespace stays at `/v1`. Each signed manifest declares the type interface independently of the version of its release. Only the signed 2.0.0 type interface runs on this host. A lock containing a different interface is rejected before startup. Preserve earlier installations as separate archives.

## What counts as an installable data type

A PIMS data type defines which JSON values a field can store, what an instruction means, how an edit replays, and how concurrent edits reconcile. For example, adding 15 minutes to a 15-minute duration and doubling it both produce 30 minutes. They can lead to different results after someone else changes the duration. Preserve the interpreted edit in either case.

For this host, ship a [signed, self-contained ES module](../host/README.md#runtime-boundary) with a default export, a `settingsSchema` and six synchronous operations. The signed manifest selects type API `2.0.0`. The package version, CLI tooling protocol and HTTP namespace are separate. Use deterministic JSON inputs and outputs, preserve input order and leave arguments unchanged. The type receives domain data only. The host owns identity, permissions, the field’s approval policy and version records.

| Required operation | Behavior |
| --- | --- |
| `describe(settings)` | Reject invalid settings and return the configured value schema. |
| `validate(value, settings)` | Return a boolean. Every valid value must also satisfy the configured schema. The type can enforce stricter domain rules, such as sorted tags. |
| `interpret(current, input, settings)` | Turn one instruction into a meaningful edit, including deliberate operations that leave the value unchanged. Reject invalid input. |
| `apply(current, edit)` | Replay an edit or reject it if malformed or inapplicable. |
| `diff(previous, next)` | Produce an edit such that `apply(previous, diff(previous, next))` reproduces `next`. Never use a snapshot diff to infer intent. |
| `merge(base, committedEdits, proposedEdits, settings)` | Reconcile a nonempty ordered proposal against all effective edits since its original base. Replay the chosen result from the current head. |

Both schemas must be self-contained JSON objects declaring `"$schema": "https://json-schema.org/draft/2020-12/schema"`. The current installer requires an object settings schema with `properties` and a boolean `additionalProperties`. The host checks that schema before activation, the settings and configured description when binding, and both the configured schema and type validator on writes. A separate, bounded QuickJS runtime checks schemas offline. References must resolve within the document. The host never loads a schema from a URL.

Merge results have closed shapes. The host rejects unexpected fields, invalid indices, duplicate choice IDs or unreplayable candidates before accepting a change. Unmarked API 2 packages continue to use these shapes and replay their existing decisions.

- `Apply` carries `kind` and `effectiveEdits`. The array can be empty for an already satisfied proposal.
- `Partial` adds a nonblank `reason` and increasing, zero-based `unresolvedIndices`. Both lists are nonempty. A safe subset must remain independent of the unresolved edits.
- `NeedsReview` carries `kind`, a nonblank `reason` and optionally nonempty `choices`. Each choice has only `id`, `label` and `effectiveEdits`.

The installer checks the signature, pin, settings schema and operation names. The host checks configured behavior as it is exercised. Type authors still need examples that demonstrate their intended semantics, replay and reconciliation. A renderer can display an unfamiliar pin read-only. A supported editor requires explicit knowledge of that release's inputs.

## Prepare a host

Use [Cognito managed login](cognito.md) for the interactive walkthrough. Grant access using verified subject IDs. Usernames are display labels.

1. Stop older hosts using the same store. Back up the database and its approved installation. Run the existing bootstrap command with the configured owner before starting this build. Bootstrap moves the store to format 5, preserving read grants, cell versions and field bindings. Older hosts cannot enforce [the current rules](sharing.md).
2. Install the desired signed packages with their independent pins and configure the fingerprint as described in the [host guide](../host/README.md#install-and-recover-data-types). The development tests use temporary signing identities. Include all packages needed by existing fields.
3. Start the host. Startup checks every API 2 binding in the configured workspace against the installation. A missing pin or rejected configuration prevents startup.

See [input standards](input-standards.md) for optional versioned operations, local discovery, signed definitions and offline installation.

## Bind a field

With a session carrying `read:view`, GET `/v1/types` for the installed releases and their settings schemas. Choose a package with `apiVersion` equal to `2.0.0`. Copy exactly its `id`, `version`, `digest` and `manifestDigest` into `pin`. POST `{pin, settings}` to `/v1/types/describe` for the configured value schema. The type validates actual values in the host runtime.

The workspace owner can POST this shape to `/v1/tables/{tableId}/fields` with `write:view`. Replace the placeholders with the chosen release's actual pins.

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

Every field requires an explicit binding. Startup and import check the complete binding, including the exact installed release and its settings, even on a table with no rows. Omitting it fails without creating a field. Renaming a field leaves its binding intact. A required field can only be added before any rows exist.

Row creation accepts a map of field IDs to JSON values. A missing key means absent. A present key with JSON `null` is valid only if the type accepts it. Required cells must be present and valid. A supplied value starts at v1, an absent cell at v0. To change a saved row, submit a proposal for the affected cell. A proposal only affects that cell.

## Edit an existing field

As the owner with a write session, GET the table. Send a PUT to `/v1/tables/{tableId}/fields/{fieldId}/settings` with the field’s complete current `typeRef` in `expected` and the proposed `settings`, `required` and `approval` alongside it. Include every setting you want to retain. The response contains the updated field. The installed release stays fixed.

A stale precondition, an incompatible saved value or a change to the meaning of an open proposal returns 409 without a write. Fetch the table again before retrying. An approval policy change applies to future submissions. Pending revisions still need a decision. Earlier versions, submissions and decisions keep the settings in effect at the time. A successful change emits a field event. Identical settings produce no event.

GET `/v1/tables/{tableId}/review` with the same authorization to find cells with proposal history. Each entry in `cells` has `rowId`, `fieldId`, `total` and `pending`. Fetch the indicated cell for its revisions and available actions.

## Submit and review

Let `cell` stand for `/v1/tables/{tableId}/rows/{rowId}/cells/{fieldId}`. GET the cell for its version, current state, committed history and visible proposal revisions. POST to `cell/proposals` with a fresh UUID for each independent proposal.

```json
{"proposalId":"1dd29d43-4820-4584-bf9e-b32f1be3a60d","revision":1,"baseVersion":2,"inputs":["+15m"]}
```

Use exactly one of `inputs`, `initialize` (a valid value for a previously absent cell) or `clear: true` (an optional present cell). A revision stores the request, base version and original interpreted edits. The host reconstructs the base and proposed value for the receipt. A retry with identical content recovers that receipt. A new revision increments the number and supersedes any undecided predecessor. Returned and partially accepted work can be revised explicitly. A final withdrawal, rejection or approval closes that proposal.

The owner reads the latest preview, then POSTs to `cell/decisions`.

```json
{"proposalId":"1dd29d43-4820-4584-bf9e-b32f1be3a60d","revision":1,"headVersion":3,"action":"approve"}
```

A stale head or superseded revision returns 409. If a proposal to add 15 minutes started at 1,200 seconds on v2, the proposed value is 2,100. With 1,320 seconds on v3 the approved value becomes 2,220 on v4. The type supplies effective edits that replay from v3. The proposal keeps its original base and interpretation.

- `manual` requires an explicit decision. An owner may approve their own submission. `automatic` commits a complete Apply result. `allowPartial` also commits partial results, preserving the unresolved input indices in the receipt.
- For the original signed API 2 format, a decision can approve an available candidate, return the revision, reject it or select an offered `choiceId` with `choose`. For an edit conflict on a present value, `keep` records the current value with an empty transition. `acceptProposed` uses the exact submitted value. The latter calls the type's diff to realize that target and verifies replay. Clients cannot supply a value on a decision. A different value requires a separate proposal.
- With `write:view` a writer can add a row with initial values, submit a cell revision or withdraw their own pending revision. Existing cells always use proposals. The field can accept a proposal automatically. The owner alone can manually decide a proposal. Approval rechecks the original author's current permission. Earlier proposals from a former collaborator remain attributed history. They confer no write permission.
- GET `/v1/tables/{tableId}/changes?after=0` for up to 100 visible events. Continue with the returned string `nextCursor`. Treat it as opaque and keep it separately for each table and viewer. Submissions, withdrawals and decisions can advance it without a new cell version. Read the affected resources for details. After a change of identity or permissions, refresh the snapshot. There is no stream.

## Resolution lists in development

A signed package can opt in by declaring `"pimsMerge":"pims.resolutions.v1"` in its archived package.json. The installation receipt exposes `mergeFormat`. An unknown declaration fails verification. Older installations keep their original contract. Install this draft only on a compatible host. Existing fields keep their pins.

A signed `"pimsMerge":"pims.resolutions.v2"` uses the same resolution schema and receives a fifth merge argument, `{baseIsCurrent:boolean}`. Only the host supplies it. The host compares the proposal base with the head of the history under review, including during import. It counts committed versions even when their effective edit lists are empty. The context carries no user, grant or approval information. Unmarked packages and the v1 resolution format keep the four original arguments. All formats retain API 2.0.0.

The local millisecond Duration package uses this context. When an author at 30 minutes submits +10m, their target stays 40 minutes even if the cell is now at 60. Its owner-configured strategy can require revision against the latest version or select the original target. If the target is already satisfied, an approved empty Apply records a version. An approved Return leaves the version unchanged. Neither strategy changes the field's approval rules. The released seconds package retains its own exact pin, units and history.

A resolution-list package may additionally declare `"pimsInterpret":"pims.operations.v1"` in that archive. The installation then exposes `interpretFormat`. Unknown formats or an operations declaration without the merge marker fail verification. An unmarked interpretation remains a single edit, including an array-valued edit.

For the opt-in, each input returns exactly `{"operations":[...]}` with one or more operations. The host replays the ordered batch and validates its value before interpreting the next input. A standalone violation fails without creating a proposal. The existing 64-input request limit is unchanged. The returned submission retains the raw `request.inputs`, flattened `edits` and a zero-based `inputIndices` entry per edit. Import repeats interpretation against the pinned package and checks both the operations and this mapping.

For example, one ordered TagSet addition of z and a yields two edits with source indices `[0,0]`. A Partial with `unresolvedIndices:[1]` identifies only the second **edit**. The source index links it back to the first input. A full Return preserves every input and edit. For a marked submission the response can also include `submission.returnDraft`. This optional suggestion uses the type’s own selected Apply on the original base without intervening edits, verified to reproduce the author’s proposal. It can omit neutral operations from a retry. The host regenerates it separately from the stored receipt. A missing or invalid hint cannot change a decision. Reviewers cannot submit edited offers. An author must explicitly submit any revision.

The [result schema](../host/types/resolutions.schema.json) requires `resolutions` and `selectedId`. Every offer has its own ID, label and kind. The host checks all offers, including unselected ones, against the same head. It derives each candidate by replay, adds the selected kind to the preview and derives `NeedsReview` from an explicit null with a reason. There is no automatic choice in that case, even for one offer.

| Field approval | Eligible selections |
| --- | --- |
| `manual` | None |
| `automatic` | Apply |
| `allowPartial` | Apply and Partial |
| `{"automatic":["Apply","Return"]}` | Only the listed kinds. Any subset of Apply, Partial and Return can be enabled. |

An ineligible selection leaves the proposal pending. The host never falls through to another offer. An eligible owner can approve the selection or send `action: "choose"` with an offered `choiceId` and the exact proposal ID, revision and head version. An offer cannot be edited. A null selection requires an explicit choice even with only one offer. The host rejects `keep`, `acceptProposed` and direct `return` on these lists. Use the offered ID for a Return. A custom edit needs its own proposal.

Rejection and withdrawal close work without creating a version or selecting an offer. When a clear or initialization breaks the edit history, there is no type list. For these pins the host marks a stale presence conflict with `requiresFreshBase: true`. The host can return that proposal for revision, but it cannot accept the old value across the gap. Closed receipts from earlier hosts still replay against their original head. The host treats type settings as opaque and never infers automatic selection from a setting name.

An approved offer records its `resolutionId` separately from the original request, actor and decision. Apply completes the revision, including an already satisfied intent with no edits. Partial records a new version and identifies the remaining original operations by index. Both list formats allow an empty effective edit list when some work has been resolved without changing the value. Partial approval is still required. The unresolved indices must identify a nonempty, strictly ordered proper subset. For example, String may resolve an edit to a replaced letter and return only a blocked append. The receipt keeps the original operations, the remaining indices and the reason. The unmarked API 2 format retains its nonempty effective edit requirement for Partial. Return keeps the head and version unchanged, records a private decision with a reason and leaves the entire revision available for explicit rework. Authors refresh authorized history and revise from the current head. There is no automatic retry. Initialize, clear and cell presence conflicts still belong to the host.

## Recovery and tests

GET `cell/versions/{version}` for a specific committed value. The current row remains authoritative. Version 1 and every 32 versions thereafter are full checkpoints. Between checkpoints the host stores a Unicode splice of canonical JSON when smaller, or a full value. A specific read needs at most 31 deltas. Edits supplied by the type are stored independently for merge and audit.

The owner-only `pims.workspace.v3` export includes a history for every field on every row, including absent cells, plus all submitted revisions, decisions and ordered change events. Import requires an empty workspace with the same ID and exact pins. It validates history, receipt links, interpretation, replay and current values in one transaction. Incomplete or snapshot-only imports fail. Destination ownership and grants remain independent. Historical issuer and subject fields never create accounts or access. Start a fresh change cursor after import. Preserve the full database and approved installation for operational recovery. Row and table deletion are disabled.

Run `npm test` for the contract and registry checks. For `npm run test:postgres`, provide a disposable PostgreSQL database via `PIMS_TEST_DATABASE_URL` or the local Compose configuration. The tests sign short-lived tokens in process and publish only the temporary public key on loopback. Supply `PIMS_TEST_TYPES` and `PIMS_TEST_FINGERPRINT` for a verified Duration and TagSet 2.0.0 installation. Also set `PIMS_TEST_STRING_TYPES` and `PIMS_TEST_STRING_FINGERPRINT` for a verified installation containing String 3.0.0. Check the report for skips when either installation is omitted.

Export and import cross-check the ordered changes against every proposal revision. Each revision must have a private submission event and, if decided, its corresponding outcome. A committed outcome must follow its public cell version event. An incomplete sequence, a duplicate proposal event or a mismatched author fails the check. Each table carries a required `changeCount` matching the recorded events. An initial cell checkpoint can predate the recorded change stream. Transfer preserves the recorded events without inventing earlier ones. Re-export earlier draft transfers from the source store before importing. A rejected import leaves the destination unchanged. These consistency checks do not authenticate the source file.

Host UUIDs use lowercase for storage keys and comparisons. Mixed-case references retain the same identity. A row containing two spellings of the same field ID is ambiguous and stops bootstrap or import without applying changes. Normalization leaves subjects, type identities and user content alone. Imported approval requests must use the recorded action's allowed fields. A retired replacement is preserved only as prior history and cannot be submitted as a decision.

Full cell reads and reconciliation still process whole histories. The single-version endpoint uses bounded replay. Automatic catch-up in the UI, field migration and general input discovery remain open.
