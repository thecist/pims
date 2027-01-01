# PIMS host

See [configured actions, events and signals](docs/actions.md) for the LogTime walkthrough, [owner approval and previews](docs/actions.md#choose-approval-for-one-registration) and migration requirements. This development build uses storage format 8. See [subscriptions and webhook delivery](docs/delivery.md) for a walkthrough. Keep older hosts off the upgraded database. Interactive use requires a real configured identity provider.

PIMS serves the host API for workspaces, tables, views and access grants. Attach PostgreSQL once and create logical tables in a workspace. Each table has its own fields, default view, rows and direct grants. A replacement host can recover them using the same configuration and storage credential.

Start with the [host guide](host/README.md) or [follow a write through the API](docs/code-tour.md). This checkout runs independently of the other projects.

| Repository | Responsibility |
| --- | --- |
| [pims-types](https://github.com/thecist/pims-types) | Type implementations, signed identities, pins, contracts and examples |
| [pims-cli](https://github.com/thecist/pims-cli) | Authoring, signing, publication, acquisition and installation |
| [pims-renderers](https://github.com/thecist/pims-renderers) | Browser table client and offline type playground |

## Sign in with Cognito

Sharing uses a [separate approval link](docs/sharing.md). Configure the external page and its verification key before changing rules or manual group membership. The ordinary login and existing read grants continue to work without that configuration. Stop older hosts before upgrading storage to format 5.

The [Cognito setup guide](docs/cognito.md) runs the local API with a real external issuer, a separate PostgreSQL volume and a separately configured table renderer. Cognito handles the credentials. PIMS verifies the ID token and issues a scoped session. Use this path for the interactive table demo, including [typed cells and proposal review](docs/typed-cells.md). Use the pool's verified subject IDs for grants.

## Isolated compatibility tests

Install Node.js 24 and Docker with Compose. Run these commands from the repository root.

```sh
npm ci
npm run demo:init
docker compose up -d --wait db
```

Compose uses pinned image digests and the host installs its locked npm dependencies. The initializer generates a random database password in the ignored `.env` file and preserves it on later runs. The local stack binds its published ports to loopback. PostgreSQL has its own service and named volume. The host container holds no durable state.

The database alone is sufficient for automated compatibility checks. Tests can also use `PIMS_TEST_DATABASE_URL` and temporary signing keys in the test process. For interactive use, follow the [Cognito guide](docs/cognito.md). To run the base host and gateway below, first set `PIMS_HOST_CONFIG` to a private host configuration for your provider and `PIMS_OWNER_SUB` to its verified owner subject. Use a separate volume and workspace for each identity configuration. Never repurpose a legacy test volume for interactive login.

The [host API guide](http://127.0.0.1:8080/docs) includes a complete token exchange and Inventory read. The host serves [OpenAPI JSON](http://127.0.0.1:8080/openapi.json) from the same route definitions used for validation. A [versioned copy](docs/openapi.json) ships with the source.

Row and table deletion are disabled while retention and recovery are designed. A table is a view. Writers can add rows and propose edits under the field’s approval policy. Owners can approve their own changes. See [review safeguards](docs/review-checks.md).

### HTTPS and verification

The local gateway provides HTTPS at `https://localhost:8443` using a locally generated certificate authority. These commands verify the certificate and query the host from a terminal.

```sh
docker compose cp gateway:/data/caddy/pki/authorities/local/root.crt .scratch/demo-ca.crt
curl --fail --cacert .scratch/demo-ca.crt https://localhost:8443/healthz
```

On Windows PowerShell, use `curl.exe` for the curl command. For interactive use, follow the [Cognito setup guide](docs/cognito.md).

```sh
npm test
npm run test:postgres
```

- `npm test` checks the published API contract, external token verification, signed package installation, rollback and isolated type execution.
- `npm run test:postgres` creates disposable schemas in the local demo database. It exercises field renames, concurrent edits, direct grants across workspaces, table-scoped sessions, and an atomic export/import into an independently bootstrapped destination.
- See the [signed PostgreSQL tests](docs/typed-cells.md#recovery-and-tests) for verified installations, host restart and transfer coverage.

### Restart

```sh
docker compose stop
docker compose up -d --wait
```

This command replaces only the host while the database is running.

```sh
docker compose up -d --wait --no-deps --force-recreate host
```

Keep the database volume and its matching credential across restarts. To update the host stack from a changed checkout, run `docker compose up --build -d --wait`. After changing the API, run `npm run openapi` and `npm test` and include the resulting contract in the change.

## Install pinned data types

The [installation and recovery guide](host/README.md#install-and-recover-data-types) covers installation through `pims-cli`, the read-only package directory and the independently stored fingerprint. Install a verified type before creating a field. On a configured host, inspect the mounted packages and compare them with the expected fingerprint using `docker compose exec -T host npm run types:verify`.

## Storage, permissions and portability

See [typed fields and proposal review](docs/typed-cells.md) for the API 2 integration, schema preparation, approval policies and recovery limits. Bootstrap an existing store with its configured owner before running this host. Each field must have a complete binding to an installed release. The host checks the exact release and settings before serving a workspace or restoring a manifest.

| Resource | Durable representation |
| --- | --- |
| Workspace | Stable ID, display name and explicitly bootstrapped owner identified by issuer and subject |
| Table | A logical table ID with one home workspace |
| Field | A stable ID, name, position, attributes and an exact API 2 binding with settings, presence and approval rules. |
| Row | One authoritative map of field IDs to JSON values. Renaming a field preserves its values |
| Cell history | Full checkpoints with smaller deltas between them. Versions preserve proposals, decisions and effective edits. |
| View | Stable view ID and definition. The initial table view displays all fields in field order |
| Rule | Allow or deny `read:view` or `write:view` to an account or manual group on one view or all views in a workspace. A matching deny wins for collaborators. |
| Session | Digest of a short-lived opaque token, its principal, host audience, workspace, scopes and optional view or table limit |

PostgreSQL-specific storage and transactions live in [the adapter](host/store.js). The [physical schema](host/schema.sql) is versioned with the host. The API and renderer use logical IDs. Sharing with a person or an API client uses the same grant operation. A recipient can open a shared resource without joining its home workspace. Each protected operation checks its session and current permissions. The default workspace and its owner are created by an explicit bootstrap command.

The exchange accepts an externally signed RS256 JWT issued for this host. The issuer, audience and JWKS URL come from the host config. Request operation scopes in the form body and optionally bind the session to `urn:pims:table:<table-id>`. The issued session expires within 15 minutes or at the upstream expiry, whichever comes first. [Token exchange standard](https://www.rfc-editor.org/rfc/rfc8693.html)

### Trusting more than one issuer

Set `issuers` in [the host configuration](config/host.example.json). Begin with one entry. Add a separate entry for each trusted signing authority and set `ownerIssuer` to the exact issuer of the subject you pass to bootstrap when the list has multiple entries.

```json
{
  "ownerIssuer": "https://one.example/",
  "issuers": [
    { "issuer": "https://one.example/", "jwksUrl": "https://one.example/keys", "audience": "first-client", "tokenUse": "id" },
    { "issuer": "https://two.example/", "jwksUrl": "https://two.example/keys", "audience": "second-client" }
  ]
}
```

The legacy `identity` object still works alone. To migrate, put the object unchanged in the array and remove `identity`. Keep the exact issuer spelling, including any trailing slash. Empty lists, duplicate issuers and mixed formats fail startup. The token can only select a configured entry. PIMS verifies RS256 against that entry’s keys and checks its exact issuer, audience, expiry, subject and any configured `tokenUse`. A provider that issues multiple JWT kinds should distinguish ID tokens by audience or use `tokenUse: "id"` when supported.

Restart the host after editing its config. A session requires its original issuer and audience pair to remain trusted. Removing the pair blocks its use. It does not erase database records. Restoring the pair before the original deadline can make the session usable again. End individual sessions explicitly where needed. Adding an issuer neither links people with matching subjects nor changes ownership, group membership or grants. Subject-only sharing still refers to the acting owner’s issuer. An additional login therefore starts without access to private resources unless authorized independently.

PIMS receives a signed proof. External login pages, provider selection, refresh tokens and renewal limits belong to the client and provider. A service that only forwards another provider’s proof needs no issuer entry of its own. Configure whoever signs the proof PIMS actually receives. Every exchange creates a separate scoped session. An independent approval stays with the session that opened it.

Moving to another compatible host takes four steps.

1. As the source owner, GET `/v1/workspace/export` with a `read:view` session. The manifest contains workspace, table, field, view and row IDs, definitions and values.
2. Point the destination at an empty store, set its workspace ID to the exported ID, and bootstrap its verified owner. Select the issuer and audience appropriate to the destination.
3. As that destination owner, POST the manifest to `/v1/workspace/import` with `write:view`. The import runs in one transaction. A conflict or invalid field reference rolls it back.
4. Grant destination recipients access explicitly. Past author and reviewer identities are attribution only. The manifest excludes ownership, sessions, credentials and grants. An existing store retains its authoritative grants when a host is replaced.

The `pims.workspace.v3` manifest carries complete cell histories, proposal revisions, decisions and ordered events. It requires matching installed pins. Back up the store and exact installation before upgrading. Run bootstrap with older hosts stopped. Storage format 5 preserves verified field histories, existing read grants and their expiry times. It supports workspace and view rules, manual groups and session-bound sharing requests. Snapshot-only imports fail. The JSON import limit defaults to 8 MiB. A destination operator can set `manifestMaxBytes` in its host config for larger exports that fit in memory. The week-one renderer loads a table’s rows together.

## Run a host on AWS with external PostgreSQL

Use this path on a Docker-capable Linux VM with a DNS name pointed at it. Allow inbound TCP 80 and 443 for the HTTPS gateway. Supply a reachable PostgreSQL service, the provider’s TLS trust configuration, a trusted issuer with an RS256 JWKS endpoint, and the verified subject of the first owner. The local demo’s database and signer have their own development-only Compose configuration.

1. Copy `config/host.example.json` to `config/local.host.json`. Choose the workspace UUID once and retain it across deployments. A new workspace ID can be generated with `node -p "crypto.randomUUID()"`. Set each real issuer, its audience and its JWKS URL. Browser renderers from any origin can use the bearer API. Existing configs may remove the obsolete `rendererOrigins` setting.
2. Supply `PIMS_DOMAIN` and `PIMS_DATABASE_URL` in the deployment environment or in a private `.env.host` file readable by the operator. The JSON config names the environment variable that holds the storage credential. Use the provider’s CA and server identity verification, such as `sslmode=verify-full`. Keep private CA material outside Git and mount it into the host if your provider requires it.
3. The bootstrap connection needs permission to create the PIMS objects in a dedicated database or schema. A separate runtime login can use schema usage and table privileges for the adapter’s reads and writes. Select that credential after bootstrap. Use the same search path for both logins.
4. On the VM, replace `VERIFIED_OWNER_SUBJECT` below with the subject identifier supplied by the issuer. Bootstrap is repeatable for the same owner. It rejects an attempt to replace an existing owner.

```sh
docker compose --env-file .env.host -f compose.host.yaml build host
docker compose --env-file .env.host -f compose.host.yaml run --rm --no-deps host node host/bootstrap.js "VERIFIED_OWNER_SUBJECT" "My workspace"
docker compose --env-file .env.host -f compose.host.yaml up -d
```

The gateway obtains a certificate for the configured hostname. Check `https://YOUR_HOST/healthz`, `/docs` and `/openapi.json`. On the user’s device, run `npm start` in `pims-renderers`, open the local renderer and enter the HTTPS host origin and an external token. Replay the two-table sharing demo. To replace that deployment’s host, run the same Compose invocation with `up -d --no-deps --force-recreate host` and reopen both tables.

## Resume here

The week-one browser, real PostgreSQL round trip, current permissions, host replacement and portable import were verified locally. Hosting the PIMS API on AWS is deferred indefinitely. On December 17, three accounts signed in with Cognito in one browser, with sign-out between users. The owner saw both example tables. Each recipient saw just the table shared with them. The host rejected writes from both recipients and rejected each ended session on its next read.

On December 14, the standalone TypeScript project `pims-types` published signed `duration@1.0.0` and `tag-set@1.0.0` releases to a private CodeArtifact repository. An independent verifier checked their signatures, identities and pinned digests, exercised both types, and rejected changed assets. Both archives installed offline. Keep the historical packages, locks and pins archived. The current runtime and release tools exclusively target type API 2.0.0.

On December 15, two fresh host containers verified identical Duration and TagSet installations against the same PostgreSQL service. One used a restored copy and the other used a separate install in reverse order. A changed archive stopped startup before the listener opened. All five type operations also ran in a disconnected container.

On December 18, two fresh Node processes repeated the replacement and tamper checks with the split CLI and signed 1.0.0 releases. The subsequent API 2 exercise used a fresh installation of only test-signed Duration and TagSet 2.0.0 packages. Three Cognito users verified the v4 result and permissions across a Docker host replacement. [Project working agreements](AGENTS.md)
