# Start the PIMS host

The host serves the PIMS HTTP API. It uses PostgreSQL for durable state and trusts a configured identity provider. Any client that speaks the published API can connect.

## Run the local host with Docker Compose

Install Node.js 24 and Docker with Compose. Start Docker and run these commands from the repository root (the directory containing `compose.yaml`).

```sh
npm run demo:init
docker compose up --build -d --wait host
```

The initializer creates the local database password in `.env` on the first run and reuses it later. Compose starts PostgreSQL and the demo identity issuer, bootstraps the workspace owner, and starts the host. The renderer runs separately.

Open the [health endpoint](http://127.0.0.1:8080/healthz) to check startup. The [API guide](http://127.0.0.1:8080/docs) walks through exchanging an identity token and making a request. The [OpenAPI contract](http://127.0.0.1:8080/openapi.json) describes the endpoints.

- **Identity.** Choose `owner` in the [demo issuer](http://127.0.0.1:4100/), or run `npm run demo:token -- owner`. Exchange the signed token at `POST /v1/token`. Use the returned access token for subsequent API calls.
- **Storage.** The host connects to database `pims` at `db:5432` on the Compose network. A database client on your computer can use `127.0.0.1:55432` with user `pims` and the password from `.env`. Docker keeps the data in a named volume.
- **HTTPS.** Run `docker compose up -d --wait gateway` to expose the host at `https://localhost:8443`. The [local HTTPS instructions](../README.md#https-and-verification) explain how to verify the demo certificate.

## Run against external services

For a deployment with an external database and identity provider, use `compose.host.yaml` on the host machine. Supply the database connection, issuer, audience, public key endpoint, and owner subject. A browser renderer can call the API from any origin with an explicit bearer token for protected operations. The deployment runs the API and its HTTPS gateway. Follow the [configuration and bootstrap steps](../README.md#run-a-host-on-aws-with-external-postgresql).
