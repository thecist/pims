# Start the PIMS host

The host serves the PIMS HTTP API. It uses PostgreSQL for durable state and trusts a configured identity provider. Any client that speaks the published API can connect.

For interactive sign-in, follow the [Cognito setup guide](../docs/cognito.md). Its Compose overlay runs independently on port 8081.

## Run a base host with a configured provider

Install Node.js 24 and Docker with Compose. Set `PIMS_HOST_CONFIG` to the approved host configuration and `PIMS_OWNER_SUB` to the verified owner subject. Use a separate workspace and database volume for this provider. Start Docker and run these commands from the repository root.

```sh
npm run demo:init
docker compose up --build -d --wait host
```

The initializer creates the local database password in `.env` on the first run and reuses it later. Compose starts PostgreSQL, bootstraps the verified workspace owner and starts the host. The renderer runs separately. For isolated automated tests, start just the database with `docker compose up -d --wait db`.

Open the [health endpoint](http://127.0.0.1:8080/healthz) to check startup. The [API guide](http://127.0.0.1:8080/docs) walks through exchanging an identity token and making a request. The [OpenAPI contract](http://127.0.0.1:8080/openapi.json) describes the endpoints.

- **Storage.** The host connects to database `pims` at `db:5432` on the Compose network. A database client on your computer can use `127.0.0.1:55432` with user `pims` and the password from `.env`. Docker keeps the data in a named volume.
- **HTTPS.** Run `docker compose up -d --wait gateway` to expose the host at `https://localhost:8443`. The [local HTTPS instructions](../README.md#https-and-verification) explain how to verify the demo certificate.

## Install and recover data types

Install from independently trusted pins and previously downloaded release directories. Each directory needs `manifest.json`, its detached Ed25519 signature `manifest.sig`, and `package.tgz`. The operator controls the files. The host needs no registry credentials. Keep the downloads and signing keys outside the host repository.

With sibling [pims-cli](https://github.com/thecist/pims-cli) and [pims-types](https://github.com/thecist/pims-types) checkouts and verified API 2 packages, run these commands from the PIMS root. The sample paths use downloaded Duration and TagSet 2.0.0 releases. A test build with the same version can have a different signing identity and digest. Keep its pins and installation separate from the release. Use a fresh installation directory and keep older locks separately. The CLI is only needed when preparing packages. A host can start directly from a restored installation.

```sh
npm ci --ignore-scripts
npm --prefix ../pims-cli ci --ignore-scripts
npm --prefix ../pims-cli run build
node ../pims-cli/dist/cli.js types:install . .pims/types ../pims-types/pins/duration/2.0.0.json ../pims-types/downloads/duration/2.0.0 ../pims-types/pins/tag-set/2.0.0.json ../pims-types/downloads/tag-set/2.0.0
npm run types:verify -- .pims/types
```

The first two arguments to `types:install` select the trusted host checkout and installation directory. Supply one or more pin and directory pairs in any order. Each pin selects an exact ID, version, archive digest and manifest digest. The installer keeps existing releases, accepts repeat installs and rejects changes to an existing ID and version. Another version can coexist. It publishes the lock by rename after every selected release passes verification. A failed batch may leave unused bundles, which the host ignores. If an interrupted installer leaves `types.lock.json.pending`, check that no writer is running before removing just that pending file.

Compare the receipt with the trusted pins. Save the fingerprint separately from the package directory. Add these settings to the existing private `.env.cognito` for the Cognito demo or `.env.host` for external Compose. Replace the example value with the full fingerprint from the approved installation. Keep the existing database settings.

```dotenv
PIMS_TYPES_DIR=./.pims/types
PIMS_TYPES_FINGERPRINT=sha256:REPLACE_WITH_64_HEX_DIGITS
```

For the Cognito stack, use the [Cognito Compose commands](../docs/cognito.md) and the same two Compose files for logs and verification. For the isolated compatibility fixture, rebuild and check the host with the following commands.

```sh
docker compose up --build -d --wait --no-deps --force-recreate host
docker compose logs --no-log-prefix host
docker compose exec -T host npm run types:verify
```

Compose mounts the directory read-only. Each new host verifies the expected fingerprint, identity chain, signatures, digests, package format and required API before listening. The startup log records the active fingerprint and package count. The verification command rechecks the mounted files against the configured fingerprint. The running registry stays fixed until restart. With both settings absent the demo uses the empty lock in `config/no-types`.

### Restore the same installation

1. Keep the same host image or verified build, database, workspace configuration and credentials. Back up `types.lock.json` and the entire `packages/` tree from the installation directory. Keep the expected fingerprint with trusted deployment configuration. The fingerprint covers the sorted pins, lock format and QuickJS WebAssembly binary.
2. Restore those files under `.pims/types` on the replacement, or rebuild the directory from the same trusted pins and exact downloads. Run `npm run types:verify -- .pims/types EXPECTED_FINGERPRINT` using the previously saved value. A mismatch requires investigation before activation.
3. With the database already running, run `docker compose up -d --wait --no-deps --force-recreate host`. Compare the startup fingerprint and the new receipt with the original. No network access is needed to load or run types. The host still connects to its database.

### Runtime boundary

The loader accepts self-contained ESM archives with a relative JavaScript entry point, local imports and a settings schema. Only the signed type API 2.0.0 is accepted. Each release must provide `describe`, `validate`, `interpret`, `apply`, `diff` and `merge` with ordered histories. The loader rejects scripts, external dependencies, duplicate paths, links and traversal. Verified files share storage by SHA-256 in memory. Each call gets its own QuickJS runtime with only its release's module map and JSON arguments. The guest has no host filesystem, credentials, network API, clock or random number source. Limits include 16 MiB of guest memory, a 250 ms interrupt deadline and 1 MiB each for serialized arguments and results.

Host code can use `app.types.receipt.packages` and `app.types.run(pin, operation, ...args)`. The operator CLI handles installation. See [typed fields and review](../docs/typed-cells.md) before upgrading a store. Bootstrap with the existing owner to add the review tables. Startup checks the workspace's bindings against the installation. Installing a release leaves all existing fields untouched.

### Local type tooling API 1

This number versions the operator protocol between the host and CLI. The only supported data type contract is 2.0.0.

[host/types/tooling.js](types/tooling.js) exposes a versioned Node module for trusted operator tools. It makes no database connection and provides no HTTP installation endpoint. An installation has a `types.lock.json` file with format `pims.types.v1` and an array of exact pins named `packages`. Bundle directories are `packages/<manifest digest hex>/`.

- `verifyInstallation(directory, expected)` reads the active lock and returns a receipt. A supplied expected fingerprint must match.
- `verifyCandidate(directory)` checks the same layout using `types.lock.json.pending`. Only the external installer may publish the candidate after verification succeeds.
- `loadTypes(directory, expected)` returns the verified registry and its receipt for local parity checks.
- `snapshot(directory, expected)` requires an approved fingerprint. It returns the receipt, release-local module maps and verified sources for offline tools. Keep these snapshots private when packages are private.
- `createDriver(engine, digest, platform)` provides the same isolated execution rules for developer tools using the matching engine. Ordinary HTTP clients have no need for this adapter.

## Run against external services

For a deployment with an external database and identity provider, use `compose.host.yaml` on the host machine. Supply the database connection, issuer, audience, public key endpoint, and owner subject. A browser renderer can call the API from any origin with an explicit bearer token for protected operations. The deployment runs the API and its HTTPS gateway. Follow the [configuration and bootstrap steps](../README.md#run-a-host-on-aws-with-external-postgresql).
