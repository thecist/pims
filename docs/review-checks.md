# Reviewing the host

Check the actual branch diff against the applicable decision IDs before each PR update. Publish the observed behavior, result, gap and follow-up for each one. Use Compliant, Partial, Deviation or Deferred. Do not assume that a passing test establishes the desired behavior. Ask the maintainer before introducing policy changes.

Run `npm test` and `npm run test:postgres` with both verified installations and their independent fingerprints as described in [typed fields](typed-cells.md#recovery-and-tests). Check the run for skipped tests. Use an isolated store. Record the previous failing behavior for a regression.

| ID | Expected outcome | Check |
| --- | --- | --- |
| AUTH-01, AUTH-02, AUTH-03 | Configured provider, no credentials in exported data, scope checks on complete requests and live permission checks | [Token and scope checks](../test/contract.test.js), [session tests](../test/postgres.test.js), [export tests](../test/decisions.test.js), [provider walkthrough](cognito.md) |
| AUTH-04–07, ACCESS-01, PORT-01 | One external link and explicit consent for the exact grant or revocation. No ordinary session bypass. Expiry, replay and unrelated sessions fail. | [Sharing tests](../test/sharing.test.js), [signer checks](../test/approval.test.js), [integration guide](sharing.md) |
| AUTH-08, ACCESS-05–09 | Independent session and rule lifetimes, shared view and table permissions, manual group membership and deny precedence in both directions | [Authorization tests](../test/authorization.test.js) and [upgrade tests](../test/history.test.js) |
| ACCESS-01, ACCESS-08, REVIEW-01, REVIEW-04–06 | Preserve legacy read access. Writers add rows and submit proposals. Owners keep manual review and self-approval. Check unchanged state on denial | [Decision tests](../test/decisions.test.js) and [signed review](../test/typed.test.js) |
| REVIEW-08–11, TYPE-08, HISTORY-01 | Resolution lists allow only offered choices. An explicit null always waits. A setting name never dictates the choice. Preserve archived decisions and the signed legacy format. | [Resolution checks](../test/types.test.js), [signed legacy review](../test/typed.test.js) and the type collection’s signed resolution integration tests |
| REVIEW-02, REVIEW-03, FIELD-01, SYNC-01 | Exact revisions, distinct retries, type-defined partial results, required values, null, independent cursors | [Signed review](../test/typed.test.js) and [cursor checks](../test/decisions.test.js) |
| FIELD-01, FIELD-02, FIELD-05 | Require an exact installed binding at creation, startup and restore. Use proposals for edits. A present value starts at v1 and an absent cell at v0. | [Field rejection and rollback](../test/typed.test.js), [API contract](../test/contract.test.js) and [signed restart and transfer](../test/installed.test.js) |
| HISTORY-01, HISTORY-02, HISTORY-03 | History survives transfer and restart, bounded version reads, row and table deletion disabled | [History and upgrade](../test/history.test.js), [round trips](../test/typed.test.js) and [denied deletion](../test/postgres.test.js) |
| PORT-01, TYPE-01, TYPE-02, TYPE-03 | Exact API 2 installation, independent host verification, isolated type calls, no field rebinding | [Registry](../test/types.test.js), [signed review](../test/typed.test.js), [host recovery](../host/README.md#install-and-recover-data-types) |
| TYPE-04, FIELD-01, REVIEW-03 | Settings and value schemas, closed merge outcomes, refusal of invalid writes with unchanged history | [Type contract](typed-cells.md#what-counts-as-an-installable-data-type), [negative fixtures](../test/types.test.js), [PostgreSQL checks](../test/typed.test.js) |

After opening a PR and after each push, follow [PROCESS-02](../AGENTS.md#required-decision-checks). Record the commit checked, reviewer mode, evidence, failures and any remaining limitations. Repeat the check on the new commit after correcting a finding.

Run the companion renderer's `npm run test:browser` for RENDER-01, including a supported field alongside a lookalike release. Test a configured real sign-in separately. Keep synthetic users inside automated fixtures. Preserve prior data and pins in separate backups when checking an upgrade.
