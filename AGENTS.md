# Working on PIMS

PIMS gives people control of their data, its presentation, and who can access it. Tables and views are the core objects. A renderer uses the published host API. Someone should be able to move their data to another compatible host and keep the resource IDs, type references, and view definitions that make it usable.

## Agreed design

- Give every resource a home workspace. A workspace is a top-level permission boundary. One physical data store can serve many workspaces. Start people in a default workspace. Direct grants can expose an individual resource across workspace boundaries without revealing siblings or requiring membership.
- Attach external storage. Start with PostgreSQL and a small adapter for the operations the host needs. Multiple logical PIMS tables share physical storage for table definitions, fields, rows, and views. Field IDs survive renames. Field descriptors have attributes and a versioned type reference. Store each row's authoritative value once. Keep PostgreSQL-specific representations inside the adapter.
- Keep durable PIMS state with the data, including workspace definitions, resource mappings, view definitions and grants. A replaceable host reads its own config for connection details and credential references. A manifest can describe a mapping. Importing it conveys no authority. Keep secrets out of version control.
- Authenticate externally. Publish a host endpoint for exchanging verified identity tokens for temporary, scoped PIMS sessions. Bootstrap the first owner explicitly. People, API clients and agents can receive scoped grants. The host enforces current permissions on every request, including from sessions opened before a revocation.
- Publish the versioned OpenAPI contract from day one. The first-party renderer uses the same contract available to other clients. Keep a machine-readable spec and human-readable docs accessible from a running host.

## First three demos

1. **December 11, 2026 — hosted table app.** In the local renderer, create Inventory and Projects with different text fields and add and edit rows over HTTPS. Run the Dockerized host on AWS with separately hosted PostgreSQL. Share Inventory with a person and Projects with an API client. Demonstrate an allowed read, a denied read on the other table, and denial on the next read after revocation. Replace the host container and reopen both tables with rows and grant state intact.
2. **December 18 — author and publish types.** Author Duration and TagSet independently of the host. Publish signed, versioned releases to CodeArtifact. Fetch, verify and exercise exact versions from a separate program.
3. **December 25 — install pinned types.** A replacement host verifies and installs pinned versions and digests. Repeat with a fresh container and the same database. Reject a changed archive before serving traffic.

Start week one with a single working path: create Inventory and a text field, write a row, reopen the renderer, and read the row back through the documented API. These are acceptance criteria. Record actual implementation and demo status when verified.

## Working agreements

Push back when a proposal makes ordinary users understand infrastructure, creates two authoritative copies of the same data, or adds a service or dependency before there is a concrete need. Explain the tradeoff and suggest a simpler way to deliver the behavior. Bring up earlier decisions and open questions when they affect current work.

Keep public instructions, run commands, verified milestones and open decisions current in the repository so a new contributor or chat can resume from a clean checkout. Keep private conversations and credentials outside the repository.

Future design topics include additional database adapters, hosted multi-tenant isolation, document buckets, and agent-assisted grant cleanup. Identity quotas, automated role suggestions, and sharding are open ideas. The first demo does not depend on resolving them.

## Resume the implementation

Use the [README](README.md) for clean-checkout startup, token exchange, verification, storage portability and AWS deployment commands. The local HTTPS browser demo has passed against a separate PostgreSQL service, including next-request revocation and replacement of the actual host container. Production AWS, external PostgreSQL and identity-provider configuration are still pending. Keep that deployment status current as it is verified.
