# PIMS host

PIMS serves the host API for workspaces, tables, views and access grants. Attach PostgreSQL once and create logical tables in a workspace. Each table has its own fields, default view, rows and direct read grants. A replacement host can recover them using the same configuration and storage credential.

Start with the [host guide](host/README.md) or [follow a write through the API](docs/code-tour.md). This checkout runs independently of the other projects.

| Repository | Responsibility |
| --- | --- |
| [pims-types](https://github.com/thecist/pims-types) | Type implementations, signed identities, pins, contracts and examples |
| [pims-cli](https://github.com/thecist/pims-cli) | Authoring, signing, publication, acquisition and installation |
| [pims-renderers](https://github.com/thecist/pims-renderers) | Browser table client and offline type playground |

## Start the local demo

Install Node.js 24 and Docker with Compose. Run these commands from the repository root.

```sh
npm ci
npm run demo:init
docker compose up --build -d --wait
```

Compose uses pinned image digests and the host installs its locked npm dependencies. The initializer generates a random database password in the ignored `.env` file and preserves it on later runs. The local stack binds its published ports to loopback. PostgreSQL has its own service and named volume. The host container holds no durable state.

To use the browser demo, start the table client from a separate [pims-renderers](https://github.com/thecist/pims-renderers) checkout with `npm start` or `docker compose up --build -d`. Use port 4173 for the browser acceptance test. The host API and its documentation are also usable on their own.

1. Open the [local demo issuer](http://127.0.0.1:4100/), select `owner`, and copy the token.
2. Open the [local renderer](http://127.0.0.1:4173/). Use the prefilled loopback host address, paste the token, and choose **Connect**. The renderer remembers the host and selected table. Closing the page clears the session token from memory.
3. Create **Inventory**, add the text field **Item**, and save a row containing `Desk lamp`. Change the value to `Reading lamp` and choose **Save changes**. Close the tab, reconnect as owner, and reopen Inventory.
4. Create **Projects** with a **Project title** field. Add and edit a project. Under **Sharing**, grant Inventory to `reader` and Projects to `projects-api`. Each recipient can discover only its shared table. Revoke the Inventory grant and try another read with the reader’s existing session.

The local issuer provides three synthetic subjects for this demo. It runs in a separate container. The production host image accepts tokens from the configured issuer and contains only the host and its documentation.

The [host API guide](http://127.0.0.1:8080/docs) includes a complete token exchange and Inventory read. The host serves [OpenAPI JSON](http://127.0.0.1:8080/openapi.json) from the same route definitions used for validation. A [versioned copy](docs/openapi.json) ships with the source.

Owners can choose **Delete row** beside a saved row or **Delete table** below Sharing. Confirming a table deletion permanently removes its rows, fields, views and direct grants. Both actions require an owner session with `tables:write`.

### HTTPS and verification

The local gateway provides HTTPS at `https://localhost:8443` using a locally generated certificate authority. These commands verify the certificate and query the host from a terminal.

```sh
docker compose cp gateway:/data/caddy/pki/authorities/local/root.crt .scratch/demo-ca.crt
curl --fail --cacert .scratch/demo-ca.crt https://localhost:8443/healthz
```

On Windows PowerShell, use `curl.exe` for the curl command. For interactive HTTPS, use a browser profile that trusts the demo CA and enter `https://localhost:8443` in the renderer. The automated browser check verifies the certificate chain and pins that gateway’s public key in its temporary browser. It leaves the machine trust store alone.

```sh
npm test
npm run test:postgres
npx playwright install chromium
npm run demo:verify
```

- `npm test` checks the published API contract, external token verification, signed package installation, rollback and isolated type execution.
- `npm run test:postgres` creates disposable schemas in the local demo database. It exercises field renames, concurrent edits, direct grants across workspaces, table-scoped sessions, and an atomic export/import into an independently bootstrapped destination.
- `npm run demo:verify` requires the separately running table client on port 4173. It drives the renderer over HTTPS, checks the edited Inventory row with an independent PostgreSQL connection, and tests two signed-in recipients. It verifies the next request after revocation, replaces just the host container, compares container IDs and reopens both tables. It leaves the example tables available to inspect. On a repeat run, example names receive a unique suffix when the originals already exist. An installed Edge or Chrome can be selected with `PIMS_BROWSER_CHANNEL=msedge` or `chrome` in the test process environment.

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

The [installation and recovery guide](host/README.md#install-and-recover-data-types) covers installation through `pims-cli`, the read-only package directory and the independently stored fingerprint. The default configuration runs with built-in text alone. On a configured host, inspect the mounted packages and compare them with the expected fingerprint using `docker compose exec -T host npm run types:verify`.

## Storage, permissions and portability

See [typed fields and proposal review](docs/typed-cells.md) for the API 2 integration, schema preparation, approval policies and recovery limits. Bootstrap an existing store with its configured owner before running this host. Existing text fields keep their bindings.

| Resource | Durable representation |
| --- | --- |
| Workspace | Stable ID, display name and explicitly bootstrapped owner identified by issuer and subject |
| Table | A logical table ID with one home workspace |
| Field | A stable ID, name, position, attributes and built-in text or an exact API 2 binding with settings, presence and approval rules |
| Row | One authoritative map of field IDs to JSON values. Renaming a field preserves its values |
| Typed cell | Committed transitions with effective edits, attributed proposal revisions, decisions and a separate table change cursor |
| View | Stable view ID and definition. The initial table view displays all fields in field order |
| Direct grant | Read, propose or review access for an issuer and subject on one table. Other resources remain private |
| Session | Digest of a short-lived opaque token, its principal, host audience, workspace, scopes and optional table limit |

PostgreSQL-specific storage and transactions live in [the adapter](host/store.js). The [physical schema](host/schema.sql) is versioned with the host. The API and renderer use logical IDs. Sharing with a person or an API client uses the same grant operation. A recipient can open a shared resource without joining its home workspace. Each protected operation checks its session and current permissions. The default workspace and its owner are created by an explicit bootstrap command.

The exchange accepts an externally signed RS256 JWT issued for this host. The issuer, audience and JWKS URL come from the host config. Request operation scopes in the form body and optionally bind the session to `urn:pims:table:<table-id>`. The issued session expires within 15 minutes or at the upstream expiry, whichever comes first. [Token exchange standard](https://www.rfc-editor.org/rfc/rfc8693.html)

Moving to another compatible host takes four steps.

1. As the source owner, GET `/v1/workspace/export` with a `tables:read` session. The manifest contains workspace, table, field, view and row IDs, definitions and values.
2. Point the destination at an empty store, set its workspace ID to the exported ID, and bootstrap its verified owner. Select the issuer and audience appropriate to the destination.
3. As that destination owner, POST the manifest to `/v1/workspace/import` with `tables:write`. The import runs in one transaction. A conflict or invalid field reference rolls it back.
4. Grant destination recipients access explicitly. The manifest schema excludes owners, sessions, credentials and grants. An existing store retains its authoritative grants when a host is replaced.

Typed snapshots require matching installed pins at the destination. They carry current values and definitions. Keep the database to preserve proposals and history. The JSON import limit defaults to 8 MiB. A destination operator can set `manifestMaxBytes` in its host config for larger exports that fit in memory. The week-one renderer loads a table’s rows together.

## Run a host on AWS with external PostgreSQL

Use this path on a Docker-capable Linux VM with a DNS name pointed at it. Allow inbound TCP 80 and 443 for the HTTPS gateway. Supply a reachable PostgreSQL service, the provider’s TLS trust configuration, a trusted issuer with an RS256 JWKS endpoint, and the verified subject of the first owner. The local demo’s database and signer have their own development-only Compose configuration.

1. Copy `config/host.example.json` to `config/local.host.json`. Choose the workspace UUID once and retain it across deployments. A new workspace ID can be generated with `node -p "crypto.randomUUID()"`. Set the real issuer, audience and JWKS URL. Browser renderers from any origin can use the bearer API. Existing configs may remove the obsolete `rendererOrigins` setting.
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

The week-one browser, real PostgreSQL round trip, current permissions, host replacement and portable import were verified locally. Hosting the PIMS API on AWS is deferred indefinitely. The local demo still uses a synthetic identity selector and a pasted token.

On December 14, the standalone TypeScript project `pims-types` published signed `duration@1.0.0` and `tag-set@1.0.0` releases to a private CodeArtifact repository. An independent verifier checked their signatures, identities and pinned digests, exercised both types, and rejected changed assets. Both archives installed offline. To repeat the offline check from the extracted release kit with Node.js 24 or newer and `tar`, run `node dist/verifier/verify.js 1.0.0 releases` in that kit.

On December 15, two fresh host containers verified identical Duration and TagSet installations against the same PostgreSQL service. One used a restored copy and the other used a separate install in reverse order. A changed archive stopped startup before the listener opened. All five type operations also ran in a disconnected container.

On December 18, two fresh Node processes repeated the replacement and tamper checks with the split CLI and signed 1.0.0 releases. The API 2 integration was exercised separately with test-signed builds, PostgreSQL and three browser sessions. [Project working agreements](AGENTS.md)
