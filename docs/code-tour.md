# PIMS code tour

Follow one click on **Create table**. It takes you through the renderer, the public API, the permission check, and the PostgreSQL transaction. Read the expiry test immediately afterward to see where one action ends and the next begins.

## First pass · Create table

| Stop | Where to look | What happens |
| --- | --- | --- |
| 1 | The `create-table` submit handler in [renderer/app.js](https://github.com/thecist/pims-renderers/blob/main/table/app.js#L315) | The form sends `POST /v1/tables` with a name. The shared `api()` helper attaches the in-memory PIMS bearer token. |
| 2 | The route helper and [table creation route](../host/app.js#L169) | Fastify receives the complete body. The protected route checks the session and its `write:view` scope, validates the input, and calls `store.createTable()`. |
| 3 | [authorize()](../host/auth.js#L80) and [session()](../host/store.js#L160) | The host hashes the bearer and looks up a live session for this workspace, issuer and audience. Scope determines which operation the session can attempt. |
| 4 | [createTable()](../host/store.js#L238) | Inside the transaction the store checks workspace ownership, inserts the logical table, and gives it a default view. The transaction commits before the route returns HTTP 201. |
| 5 | [refreshAfterWrite()](https://github.com/thecist/pims-renderers/blob/main/table/app.js#L304) | The renderer acknowledges the committed table and reloads the catalog. That read is a new request. If sign-in expires in between, the user still sees that the table was created. |

Then compare [addField()](../host/store.js#L266). Creating a table and adding fields require owner authority. A writer can add rows and submit proposals on an existing view. The [expiry test](../test/postgres.test.js#L24) exercises both owner operations across session expiry.

## Second pass · How the pieces fit

- **Startup.** [compose.yaml](../compose.yaml) shows the API host, PostgreSQL, isolated test issuer, bootstrap job and HTTPS gateway. [host/main.js](../host/main.js) wires configuration, the PostgreSQL store and the HTTP app together. The [host](../host/README.md) and [renderer](https://github.com/thecist/pims-renderers/blob/main/table/README.md) have independent startup guides.
- **Sign-in.** The [Cognito setup](cognito.md) obtains an ID token from the configured provider. The [Connect handler](https://github.com/thecist/pims-renderers/blob/main/table/app.js#L161) exchanges it at `POST /v1/token`. [exchange()](../host/auth.js#L46) issues the opaque session token and caps its lifetime at 15 minutes or the identity token’s remaining lifetime, whichever is shorter. Refresh tokens are deferred.
- **Storage and sharing.** [host/schema.sql](../host/schema.sql) defines workspaces, tables, fields, views, rows, grants, sharing requests and sessions. A row stores cells by stable field ID, so renaming a column preserves its values. See [table visibility](../host/store.js) and follow [the approval link](../host/approval.js) through [the grant and revocation transaction](../host/sharing.js).
- **API types.** [host/contract.js](../host/contract.js#L43) defines the shared shapes. The route definitions use them for validation and OpenAPI. [docs/index.html](index.html) renders the human-readable reference from the running host’s contract.
- **End-to-end proof.** [test/contract.test.js](../test/contract.test.js) covers request handling and the published contract. [test/postgres.test.js](../test/postgres.test.js) covers durable state and access. [test/installed.test.js](../test/installed.test.js) reopens a workspace with a signed installation and checks that a second store restores its values and revisions without copying authority.
