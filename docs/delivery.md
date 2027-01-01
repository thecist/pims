# Subscriptions and delivery

A subscriber chooses what to receive and what to do with it. A worker delivers a notification for the subscriber. The host stores the subscription and pending delivery references. Worker installation, routing, endpoint credentials and operation stay outside PIMS.

## Choose how to receive changes

- **Poll** with a current read session and your own cursor. The [polling subscriber](actions.md#events) still runs with `npm run events`. It can catch up and read authorized historical versions. Its local ledger is independent of push delivery.
- **Subscribe** to all future committed cell changes on one table, or a single field on that table. A subscription survives sign-out, worker outages and host replacement on the same database. PIMS rechecks current read authorization. It releases only a committed reference, even when the subscriber can see more.

Here is the complete example HTTP body.

```json
{
  "type": "cell.changed",
  "tableId": "12aa3571-233a-4237-87fd-629daa691190",
  "rowId": "bc2cc487-649b-48c2-98f5-63a6ce600a4f",
  "fieldId": "4c049fae-565b-4a31-ac6b-5ef960125c15",
  "version": 2
}
```

The body excludes values, edits, author, account, source code, cursors, subscriber identity and permissions. Fetching a version requires an independent authorized read through `GET /v1/tables/{tableId}/rows/{rowId}/cells/{fieldId}/versions/{version}`. The worker’s grant provides no such access. A subscriber can forward the reference to other systems.

## Walk through a webhook

Use Node 24 and PostgreSQL 17. Follow the [host setup](../README.md), [configured provider sign-in](cognito.md), [approved sharing](sharing.md) and [action example](actions.md). Use a separate development store for testing. This build uses format 8. Before an intentional upgrade, back up the store, stop all earlier hosts and run bootstrap with the existing owner. Older writers cannot enqueue notifications on commit. Retain the database, including its operational state, when replacing the host. A portable data export contains cell history. Worker rules, routing, subscriptions and deliveries remain local. Import starts without those destinations and never triggers historical deliveries.

1. As owner, open **Configure delivery** in Console. Register a webhook name and explanation and list one destination called **Office**. Record the returned method ID. Nothing can deliver yet.
2. Have the operator use a separate account with a verified subject at the configured identity provider. In Console choose the method, enter the worker subject and select **Review worker grant**. Check the account, table, method name, exact ID and duration on the independent approval site. Sign and apply that exact rule. Revoke it from **Sharing**. The form grants until revoked. The API also accepts an explicit grant deadline.
3. Give the subscriber read or write permission on the table through the same approved sharing flow. As that subscriber, open **Subscribe to changes**, select the method, field and **Office**, then subscribe. Signing out leaves the subscription in place. **Unsubscribe** removes queued work and the saved subscription.
4. Keep a private copy of [the operator configuration](../worker/webhook.example.json) outside web roots and version control. Set `origin` to the exact PIMS origin without a trailing slash, replace the sample method ID and configure a real receiver URL. Map each published name to its intended receiver. Only the operator selects URLs. Use HTTPS for the host and receiver. Plain HTTP is limited to literal loopback addresses for tests. The worker refuses redirects.
5. Provide `PIMS_WORKER_CONFIG` with the private file path. Set `PIMS_WEBHOOK_OFFICE` to the receiver’s shared signing key, encoded as `whsec_` followed by standard padded Base64 for 24–64 random bytes. Use a secret manager. Keep keys and tokens out of source files, arguments, labels, URLs and logs.
6. Supply one credential through the worker's private environment. Use `PIMS_WORKER_ID_TOKEN` for a fresh provider ID token accepted by this host, or `PIMS_WORKER_SESSION` for a current PIMS session issued with only `deliver:job`. The first option calls the existing `POST /v1/token` exchange. Never give the worker owner credentials. Sessions expire within 15 minutes or sooner with the provider token. The example exits on host refusal. Obtaining fresh provider credentials and restarting the worker belong to the operator.
7. In the host source directory, run `npm run deliver -- --once` for one attempt per configured method, or `npm run deliver` to keep claiming jobs. This launches an external Node process. Commit a cell change. For a field requiring review, observe that the pending proposal produces no job. Approve it and inspect the receiver's request. Run once again after acknowledgement to see `idle`.

The worker sends a signed JSON POST using the [Standard Webhooks symmetric signature format](https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md). The `webhook-id` header holds a stable delivery ID. `webhook-timestamp` is in Unix seconds. `webhook-signature` holds `v1,` followed by the Base64 HMAC-SHA256 of the ID, timestamp and **raw** body joined by dots. Verify the signature and timestamp before processing. Retain the ID to recognize retries. A successful 2xx response acknowledges the delivery. Use a receiver that can safely repeat an acknowledgement.

## Method and subscription API

The [OpenAPI contract](openapi.json) gives the complete shapes. The following examples use the same method and subscription as the walkthrough. An owner posts this configuration to `/v1/tables/{tableId}/delivery-methods` with `configure:delivery`.

```json
{
  "name": "Office notices",
  "description": "Send a committed cell reference to the selected office receiver.",
  "schema": {
    "type": "object",
    "additionalProperties": false,
    "required": ["endpoint"],
    "properties": {
      "endpoint": {"type": "string", "enum": ["Office"]}
    }
  }
}
```

The optional `standard` string describes shared behavior when applicable. The first supported schema subset has 1–6 required properties. Each accepts a listed string from 1–32 distinct choices. This lets a method ask for a named `device`, for example, without adding device support to the host. The reference HTTP worker accepts exactly one `endpoint` choice. A single operator may configure multiple method IDs with different mappings.

A `manage:grants` session can request an exact signed rule on that table using `deliver:method:<methodId>`, the worker subject, `allow` and the chosen deadline. The method is immutable and restricted to one table. Use a new ID for another configuration. Individual worker allows require a separate subject at the owner’s issuer. Owners, groups and unsigned requests have no implicit worker assignment. Direct or group read denials and exact method denials take precedence.

With a current read session, `GET /v1/tables/{tableId}/delivery-methods` returns authorized methods. Owners can also inspect inactive methods. Active means an effective worker grant exists. It does not measure worker availability. The listing excludes worker identity, secrets and fleet size. The following request goes to `POST /v1/tables/{tableId}/subscriptions` with `subscribe:view` and a read-capable session. Use the actual returned method and field IDs. Omit `fieldId` to watch the table.

```json
{
  "methodId": "60468cd9-3b19-410b-8b67-12e3cad99451",
  "fieldId": "4c049fae-565b-4a31-ac6b-5ef960125c15",
  "destination": {"endpoint": "Office"}
}
```

The host binds the subscriber to the verified issuer and subject. Only that subscriber can list their settings with `GET` on the same collection or cancel with `POST .../subscriptions/{subscriptionId}/cancel` and `{}`. Those operations require current table read access. A revoked reader receives no notifications. Outstanding work is discarded on a signed loss of access. New eligible commits can resume if access is restored. No backfill occurs. A newly authorized worker can take over pending work for the same method.

## Worker contract and failure handling

Use `POST` below `/v1/delivery-methods/{methodId}` with a separate `deliver:job` session. The host checks the exact grant, provider, current session, workspace and resource restrictions on each request.

| Operation | Request | Result |
| --- | --- | --- |
| `/claim` | `{}` | One opaque `deliveryId` and `leaseId` under `job`, or `job: null`. Another worker skips an active lease. |
| `/deliveries/{deliveryId}/open` | `{"leaseId":"…"}` | The assigned method, routing choices, delivery ID and reference under `delivery`. Only the active grant and lease can open once after a fresh read check. An unavailable ticket returns `delivery: null`. |
| `/deliveries/{deliveryId}/settle` | `{"leaseId":"…","result":"ack"}` | Retire this delivery. A stale or unopened lease cannot acknowledge it. |
| Same settlement path | `{"leaseId":"…","result":"retry"}` | Release the lease and reschedule the same delivery ID. |

A successful committed cell edit and its matching job references share one database transaction. New row values, submissions, pending changes, returns, permissions, signals, imports and discarded previews produce no delivery. A Partial that actually commits a new version produces a reference for that version. An unavailable worker leaves work pending without blocking the edit. A database failure writing the queue rolls back the edit with it.

The example uses 30-second leases, a 10-second HTTP timeout and an exponential retry delay starting at 2 seconds and capped at 5 minutes. A crash or uncertain settlement lets the lease expire. Jobs may arrive out of order or more than once. Retries have no fixed attempt limit. A permanently failing endpoint or unavailable method can accumulate pending references. Monitor these queues before deploying.

PIMS can stop disclosure until a worker opens a job. It cannot recall a reference after release. Trust each authorized worker and endpoint with the metadata it receives. Downstream processing and any later forwarding belong to the subscriber.

## Run the isolated example

After `npm ci`, set `PIMS_TEST_DATABASE_URL` to a disposable PostgreSQL database where tests may create their own schemas. Run the following from the host source directory.

```sh
node --test --test-concurrency=1 test/delivery.test.js test/webhook.test.js test/action-policy.test.js test/worker.test.js
```

These checks use isolated test identities and loopback networking. They include a receiver returning 503 then 204, two methods in one external process, sign-out, same-store restart, a competing claim, access loss before release, expiry, denial, rollback, duplicate action invocation and independent polling. Interactive use requires a real configured provider.
