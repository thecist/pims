# Configured actions, events and signals

This local implementation uses one approved host operation at a time. The same installation serves Console, direct API clients and a subscriber callback. A registration fixes the field, allowed rows and input sources. A client supplies only the advertised parameters. PIMS validates the result through the installed field type and routes it through ordinary reconciliation.

## Try LogTime

Use a separate development database. Back up before migration. Stop all older hosts for that database before starting this build. Bootstrap upgrades the database to format 8. Format 7 hosts cannot enqueue notifications on commit. Format 6 hosts would ignore a registration’s approval policy, including a requirement for manual review. Earlier hosts may also mistake a run grant for read access. Existing registrations continue to inherit field settings. Keep the trusted issuer configuration and signed type installations. Follow [Cognito setup](cognito.md), [independent sharing approval](sharing.md) and the [type installation guide](../host/README.md). The companion renderer supports active sessions and provider renewal. Use your actual provider and verified subjects.

1. In Console create a table, give it a Duration 3 field with manual approval, and save a row with 60,000 milliseconds. An action needs an initialized value.
2. Open **Configure actions**. Select [log-time.json](../host/actions/log-time.json), read the source and confirm installation. Pick the saved time field and row. Register **Pomodoro** with a fixed 25, then **Timesheet** with **Ask the caller**. Both use one package.
3. For a record binding, choose a compatible numeric property on the same row, for example a saved integer count of minutes. The host reads the current approved property under the table lock. Check its unit. Schema compatibility alone cannot convert milliseconds to minutes.
4. Share an explicit set through **Selected actions…**. Leave Read and Edit unchecked for run-only access. Confirm the independent approval link with the expected account, exact registration IDs and expiries. Each checked item creates one named rule. Later registrations are separate. No existing permission expands. A group grant includes future group members under the existing membership review.
5. The recipient signs in, then selects **Run an action**. They can run Pomodoro with no table access. For Timesheet, enter a whole minute count from 1 to 60. An accepted request can still be awaiting review. Refresh the owner's table, open the time cell, inspect its proposal and choose a resolution. The first Pomodoro changes 60,000 to 1,560,000 ms if approved without intervening edits.
6. A reader can follow the changes feed. A run grant alone cannot read this feed or the cell. To try live markers, open **Live positions** in two authorized sessions and choose the same saved value.

## HTTP walkthrough

Inspect the running contract at `/openapi.json` and the walkthrough at `/docs`. Use the normal bearer exchange. Request only the scopes each client needs. The session scope caps what a request can do. Authorization still depends on the issuer and subject, current grants, resource and denies.

| Request | Session scope | Result |
| --- | --- | --- |
| GET or POST /v1/actions | configure:action | Workspace owner lists packages or installs a JSON module |
| GET or POST /v1/tables/{tableId}/registrations | configure:action | Owner inspects or registers a configuration |
| GET /v1/registrations | run:action | Only runnable IDs, names and caller input schemas |
| POST /v1/registrations/{registrationId}/run | run:action | Restricted receipt |
| GET /v1/tables/{tableId}/changes?after=0 | read:view | Visible changes and next cursor |
| GET or POST /v1/tables/{tableId}/rows/{rowId}/cells/{fieldId}/signals | read:view | Current markers or expiry |

The following JavaScript uses an authenticated `api(path, method, body)` that parses successful JSON and throws on failure. Supply IDs from your own data. For installation send the JSON object from the package file. The owner registers it once per behavior.

```js
const installed = await api('/v1/actions','POST',pkg)
const route = '/v1/tables/'+tableId+'/registrations'
const register = (name,minutes) => api(route,'POST',{
  name,packageId:installed.id,rowId,fieldId,bindings:{minutes}
})
const timer = await register('Pomodoro',{source:'fixed',value:25})
const timesheet = await register('Timesheet',{source:'caller'})
const saved = await register('Scheduled',{
  source:'record',fieldId:planFieldId,path:['minutes']
})
```

Choose either a fixed `rowId` or a `records` list containing up to 100 distinct `{rowId,label}` pairs. Runners select a label through `inputs.record`. Labels, registration names and caller schema are deliberately visible to runners. Keep those public to the intended audience. Review code and data flow before installation. A run can reveal whether an operation was accepted, including through success or failure on a particular record. Avoid binding secrets or exposing sensitive choices.

Submit an independent sharing request using `manage:grants` on the target view. For example, grant only `'run:action:'+timer.id` to a subject. Use the existing approval service and application step. An applicable run, write or read denial blocks the delegated operation. The absence of a general read or write grant is allowed.

```js
const {registrations} = await api('/v1/registrations')
const registration = registrations.find(r => r.id === expectedId)
if (!registration) throw Error('Unavailable')
const request = {invocationId:crypto.randomUUID(),inputs:{minutes:5}}
const receipt = await api('/v1/registrations/'+registration.id+'/run','POST',request)
```

This example calls Timesheet. Send an empty object for Pomodoro. The response contains only `invocationId` and `accepted:true`. Retain the same request across transport retries. Reusing an ID with different inputs returns 409. After revocation new calls and retries are denied. A local pending submission remains available for the owner to decide at its exact revision and current head. Resubmitting altered content under that proposal ID is forbidden. An ordinary proposal retains its existing author checks. A returned action needs a new invocation.

## Choose approval for one registration

In Console, open **Configure actions** and select the target. **Follow the field’s current rules** uses the field policy at invocation time. **Choose for this action** replaces it for every authorized run of this registration. An owner can select any combination of Apply, Partial and Return. Leaving all three unchecked sends every submission to review. The field, other registrations and ordinary edits keep their own rules.

To try this with the signed Duration type, install the [ReviewTime package](../host/actions/review-time.json). Register it against an initialized manual field, ask the caller for minutes, and enable automatic Apply. Submit 10 minutes and then 45 minutes with different invocation IDs. With an ordinary selected Apply, the first adds 600,000 ms, while the second stays pending until the owner decides. Both callers see the same restricted receipt shape.

The owner sends the optional `approval` property only when creating the registration. For example, the following creates a use of the installed package on one row.

```js
await api('/v1/tables/'+tableId+'/registrations','POST',{
  name:'Review long sessions', packageId:installed.id, fieldId, rowId,
  bindings:{minutes:{source:'caller'}},
  approval:{automatic:['Apply']}
})
```

Omit `approval` to inherit. Use `{automatic:[]}` to require review. New registrations have separate IDs and need separate grants. Neither the run request nor an ordinary proposal accepts an approval override.

| Selected outcome | When automatic approval is allowed and the action submits |
| --- | --- |
| Apply | Save one version for the full resolution. |
| Partial | Save one version for the resolved part and retain the unresolved indices and reason. |
| Return | Close this submission with its reason and no new cell version. No automatic retry. |
| No selection | Keep the proposal pending, even when there is only one offer and all three kinds are enabled. |

## Inspect a proposal inside an action

The host passes a frozen second argument to the default function. `context.name` identifies this registration. `context.inputSources` maps input names to `fixed`, `caller` or `record`. The effective `context.approval` contains `source` (`field` or `registration`) and an `automatic` list. Resolved values arrive in the first argument as usual. The context omits row addresses, private binding paths, credentials and grants.

The original `["propose:cell"]` module still works. To inspect a proposed outcome, declare `["propose:cell","preview:cell"]` and also export a synchronous `decide` function. For example, this is the decision logic from ReviewTime.

```js
export function decide(change, {minutes}) {
  if (minutes > 30 || !change.canAutoApprove || change.selected?.kind !== 'Apply') {
    return change.submitForReview()
  }
  return change.submit()
}
```

The host checks the typed input against the locked cell. The action receives a frozen summary with `selected` (or null), `resolutions`, `reason` and `canAutoApprove`. Offers expose kind, ID, label, reason and unresolved indices when available. Candidate values and effective edits stay in the host. The second and third arguments to `decide` are the original resolved inputs and the context. An action has four options.

- `return change.submit()` asks the host to follow the effective policy. An ineligible selection goes to review.
- `return change.submitForReview()` requires manual review even if automatic approval is available.
- Return a different input of the declared kind to evaluate it against the same target. For example, a resource allocator can try a smaller request after a Partial. Only the final submitted input reaches history.
- `return change.cancel()` stops with no write. The caller receives the same generic refusal as other failed evaluations.

This build limits the module to four evaluations including the first. An invalid input, an undeclared operation, an asynchronous result, exhaustion or a changed outcome on the final independent check aborts the transaction. The action cannot choose a resolution, grant itself approval or write multiple cells. Evaluation creates no proposal or event. There is no preview endpoint for callers. Keep action branches free of sensitive tests whose success or failure would disclose private data.

## Package and review boundaries

The owner installs a reviewed JavaScript module with a default synchronous function. Declare a version, operation kind, `propose:cell` capability and required input schemas. Supported inputs include bounded strings, booleans, numbers, integers and closed objects. The module receives resolved data and returns one typed input of the declared kind. It has no API token, host imports, filesystem or network bridge. Each run uses a fresh QuickJS runtime with time, memory and output limits. Package digests detect accidental substitution. They do not certify the author. The host interprets the returned operation at the current cell version. An invalid input or function output rolls back the transaction.

Configurations are immutable in this build. Create a new registration when changing behavior, then independently grant it and revoke the previous rule as needed. Export includes package source, binding configuration and execution metadata. Protect archives accordingly. Import verifies the package digest, references and history. It carries no grants, sessions or local authority to skip the original author's permission check. Review imported sources before use.

## Events

A table cursor is a decimal string in one store. Gaps are valid. Only `kind: "cell"` is a committed cell edit. Submissions and decisions can have narrower visibility. The polling subscriber reads the exact saved version, then atomically updates a local SQLite ledger and checkpoint. A row's initial contents are not a synthetic edit. Use Node 24 or later for this subscriber. For push, see [subscriptions and external delivery workers](delivery.md).

Set `PIMS_ORIGIN` to an HTTPS or loopback HTTP origin with no trailing slash, `PIMS_TABLE` to the table UUID, `PIMS_SUBSCRIPTION` to a stable private consumer name, `PIMS_LEDGER` to a persistent local file and `PIMS_SESSION` to a current scoped read session from your trusted client. Keep credentials out of source, command history and logs.

```sh
npm run events -- --once
npm run events
npm run events -- --once --replay
```

Session expiry or revoked reads stop the process. Resume with a new authorized session. Replay rewinds the local cursor and keeps processed identities. Allocate a new subscription when changing account, source store, filter or effect. After a store transfer, start after zero in a new subscription. The ledger contains version addresses, never cell content. A polling subscriber may process several pages. It makes no general guarantee of exactly-once delivery to an outside service.

The optional external callback below is opt-in. Keep its source and destination distinct and avoid cycles. One client reads committed versions. A second can have only permission to run the configured action. The subscriber reserves the same invocation ID for crash recovery.

```js
import {openLedger,consume,actionHook} from './worker/events.js'
const ledger = openLedger(file,origin,tableId,'log-time-v1')
const hook = actionHook({
  rowId:sourceRowId,fieldId:sourceFieldId,registrationId,inputs:{minutes:2}
},runApi)
try { await consume(ledger,readApi,hook) } finally { ledger.close() }
```

## Signals

Publish either `{"kind":"pointer","version":1,"x":0.25,"y":0.6}` with coordinates relative to the rendered content or `{"kind":"caret","version":1,"unit":"utf16","offset":3}` with a zero-based position. Other supported units are `codePoint` and `grapheme`. A marker is an untrusted visual hint. Ignore positions the renderer cannot map. Do not send names or document contents.

Signals are scoped to the same saved version and visible to other sessions with current read access. A sender sees no echo. A new version, expiry, lost access or sign-out invalidates markers. They expire after four seconds, are bounded in memory per host process and never enter durable history, changes or exports. Each renderer chooses which kinds to show. Console only sends while its panel is open. Polling, limits and lifetime are implementation choices.

## Boundaries

There is no in-transaction hook engine, workflow scheduler or multi-field commit protocol here. An external, filtered post-commit callback can invoke the same registration. For two components that genuinely form one value, `test/compound.test.js` demonstrates ordinary review and a single atomic change. It does not coordinate separately addressable balances.
