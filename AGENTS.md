# Working on PIMS

PIMS gives people control of their data, its presentation, and who can access it. Tables and views are the core objects. A renderer uses the published host API. Someone should be able to move their data to another compatible host and keep the resource IDs, type references, and view definitions that make it usable.

## Agreed design

- Give every resource a home workspace. A workspace is a top-level permission boundary. One physical data store can serve many workspaces. Start people in a default workspace. Direct grants can expose an individual resource across workspace boundaries without revealing siblings or requiring membership.
- Attach external storage. Start with PostgreSQL and a small adapter for the operations the host needs. Multiple logical PIMS tables share physical storage for table definitions, fields, rows, and views. Field IDs survive renames. Field descriptors have attributes and a versioned type reference. Store each row's authoritative value once. Keep PostgreSQL-specific representations inside the adapter.
- Keep durable PIMS state with the data, including workspace definitions, resource mappings, view definitions and grants. A replaceable host reads its own config for connection details and credential references. A manifest can describe a mapping. Importing it conveys no authority. Keep secrets out of version control.
- Authenticate externally. Publish a host endpoint for exchanging verified identity tokens for temporary, scoped PIMS sessions. Bootstrap the first owner explicitly. People, API clients and agents can receive scoped grants. Check the session and operation scope for each complete protected request, then check the current resource permission inside the operation’s transaction. Let an authorized write finish if the session expires during database work. Acknowledge success after commit. Check the next action independently, including actions from sessions opened before a revocation.
- Publish the versioned OpenAPI contract from day one. The first-party renderer uses the same contract available to other clients. Keep a machine-readable spec and human-readable docs accessible from a running host.
- Accept compatible renderers from any origin. The person chooses the renderer, and the host enforces access to the resource. Renderers may combine or group shared resources as they see fit. Make planned loss of access understandable to collaborators and distinguish it from a routine sign-in expiry.

## First three milestones

1. **December 11, 2026 — local table app.** In the local renderer, create Inventory and Projects with different explicitly bound fields and add and edit rows over HTTPS. Use the local Dockerized host with a separate PostgreSQL service. Share Inventory with a person and Projects with an API client. Demonstrate an allowed read, a denied read on the other table, and denial on the next read after revocation. Replace the host container and reopen both tables with rows and grant state intact.
2. **December 14–16 — author and publish types.** Verified December 14. The independent TypeScript project `pims-types` published signed Duration and TagSet 1.0.0 releases to CodeArtifact. A separate program fetched, verified and exercised both archives. Offline npm installation also passed.
3. **December 25 — install pinned types.** Verified early on December 15. Two fresh host containers on the same PostgreSQL service loaded identical signed releases from a restored copy and an independent installation. A changed archive stopped startup before the listener opened.

Start week one with a single working path: create Inventory and a field bound to a verified type, write a row, reopen the renderer, and read the row back through the documented API. These are acceptance criteria. Record actual implementation and demo status when verified.

## Working agreements

After the initial commit on `main`, start each change on a branch from `main` for review through a pull request. Keep local credentials, generated releases and private conversations out of Git.

This repository owns the API, storage, runtime, server verification and host demo infrastructure. Keep collection source and contract experiments in `pims-types`, release and installation tools in `pims-cli`, and clients and the offline playground in `pims-renderers`.

Push back when a proposal makes ordinary users understand infrastructure, creates two authoritative copies of the same data, or adds a service or dependency before there is a concrete need. Explain the tradeoff and suggest a simpler way to deliver the behavior. Bring up earlier decisions and open questions when they affect current work.

Keep public instructions, run commands, verified milestones and open decisions current in the repository so a new contributor or chat can resume from a clean checkout. Keep private conversations and credentials outside the repository.

Future design topics include additional database adapters, hosted multi-tenant isolation, document buckets, and agent-assisted grant cleanup. Identity quotas, automated role suggestions, and sharding are open ideas. The first demo does not depend on resolving them.

## Required decision checks

Keep the sharing approval page independent and replaceable. The renderer opens one link. Only the trusted external page confirms the exact request using the existing login identity. Apply the same checks to revocation. Keep credentials and page implementation outside the host. See [sharing](docs/sharing.md) and AUTH-04 through AUTH-07.

1. **Decision register.** Before a change, identify the applicable PIMS decision IDs and consult the maintainer's register and original decisions. Record each consequential decision with its owner, date, scope, source, status, acceptance check and test location. Keep proposals, deferrals and superseded rules distinct. Get explicit maintainer approval before deviating from an agreed rule or introducing a consequential policy change.
2. **PR compliance review.** Before opening or updating a PR, compare the actual diff with each affected decision, including dependencies across repositories. Include a table in the description with ID, observed behavior, status (Compliant, Partial, Deviation or Deferred), tests and results, and any gap or approval. Refresh after every push. Identify skipped checks and unresolved choices. Do not mark an unapproved deviation ready to merge. The maintainer decides when to merge. Keep private sources out of the PR.
3. **Regression tests.** Derive tests from the approved behavior. Add or update executable checks for each changed rule and previous failure mode. Exercise permitted and denied paths, verify state after failure and show that a regression check detects the earlier discrepancy. Correct tests that enforce an unapproved choice. Run the affected suites and map results to the IDs. For documentation-only edits check wording, examples and links.
4. **Independent review (PROCESS-02).** After opening a PR and after every push, have a separate read-only reviewer examine the full base-to-head diff, decisions and dependencies. Check invalid inputs, denied actions and unchanged state. Record the commit, evidence, skips, risks and findings in the PR description. Reproduce and resolve findings, then review the new head again. If agents are unavailable or prohibited, label the separate self-review and its limitation. Leave merging to the maintainer.

## Resume the implementation

Use the [README](README.md) for clean-checkout startup, token exchange, verification and storage portability. The local HTTPS browser demo has passed against a separate PostgreSQL service, including next-request revocation and replacement of the actual host container. AWS hosting for the PIMS host is deferred indefinitely. [Cognito managed login](docs/cognito.md) passed the three-account browser exercise on December 17. Its isolated development workspace uses a verified owner subject. Identity migration and service credentials remain separate work. Provider renewal belongs outside the host. Scheduling a demonstration remains open.

The [host installation guide](host/README.md#install-and-recover-data-types) covers the operator CLI, offline restoration and independent fingerprint. The host verifies the signed archives before listening. The registry supports independent versions and a fresh QuickJS runtime per call. Keep acquisition separate from computation and keep mutable state and imports private to each release. For identical inputs, settings and edits a type must behave the same with or without a network. Type installation does not migrate any field.

See [typed fields and review](docs/typed-cells.md) for the first API 2 path and its open decisions. Keep earlier release archives intact. Run only the signed 2.0.0 data type interface. Package versions, the HTTP namespace, storage formats and CLI tooling protocol are independent. Preserve original interpreted edits, decisions and effective edits separately. A stale proposal commits against the current head. Only use diff to realize the exact proposed value deliberately selected during conflict resolution. Never accept a custom decision target. Keep absence distinct from JSON null and change cursors independent from cell versions. Test the host with `npm test` and `npm run test:postgres`, including the signed fixtures when available.

See [decision checks](docs/review-checks.md) for the current executable safeguards. A table is a view. ACCESS-07–09 supersede the read-only restriction for new grants. Check read:view and write:view on accounts and manual groups at both workspace and view level. The owner retains access. A matching deny wins for other recipients. Writers can add rows and submit edits. Keep field control, view creation, manual decisions and sharing with the owner. Preserve complete history and keep deletion disabled pending recovery design.

## Week 2 design context

The packages and independent verifier use TypeScript. Keep the type contract language independent and validate it at runtime. API 2 requires `describe(settings)`, `validate(value, settings)`, `interpret(current, input, settings)`, `apply(current, edit)`, `diff(previous, next)` and `merge(base, committedEdits, proposedEdits, settings)`. Preserve the interpreted operation when recording intent. A snapshot diff reproduces a target value.

Each package ID derives from a signed creation record. Check its signing history, version, manifest and archive digests against independent pins. Maintain access to old releases. Discovery and verification of updates can be automatic. Existing fields require an intentional, authorized migration even for patch releases. Evaluate how updates could change validation, merge outcomes and historical replay before considering any automatic activation.

An external setup tool should establish the first administrator and configure one default issuer. Support additional configured issuers with isolated key sets, audiences and issuer–subject identities (AUTH-10). For interactive sign-in and demos, use a real configured authentication provider (AUTH-01). Cognito is the first and currently only implemented provider. Keep the shared host contract provider-neutral. Never use locally generated identity tokens or a local token selector for interactive login. Keep synthetic principals isolated to automated fixtures. Workspace owners and grants are identified by issuer and subject, so an existing store needs an explicit identity mapping when changing issuers.

Renderers choose which types to recommend, search for, import or offer when creating fields. The host should honor the exact installed type on an existing field and support authorized installation of any compatible type independently of renderer recommendations.

Every data type must support merging so people can share a row or table regardless of its field types. Type authors define the merge semantics. A field can use type-declared settings such as conflict handling or display precision, and PIMS can separately require approval before a change takes effect. A merge returns effective edits to replay from the latest head, a partial resolution with unresolved input positions, or a request for review.

The draft API with configured descriptions and ordered edit histories lives in `pims-types`. Keep field migrations explicit and preserve all old pins.
