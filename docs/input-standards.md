# Input standards for API 2

A type can declare one operation or a complete versioned group. A renderer chooses which of those inputs it can send faithfully. Presentation, keyboard shortcuts, field settings, authorization, review, reconciliation and history remain separate concerns. Existing releases without this optional metadata work unchanged.

## A field edit

A type author can request `{"standards":["pims.text.edit@1"]}` or just `{"standards":["pims.text.replace@1"]}`. A group is shorthand for its complete pinned list of operations. For example, a Markdown source type could import replace directly. It would have to honor the same units, constraints, result and rejection rules. Having a similarly named method provides no evidence of compatibility.

An existing cell proposal still carries an ordered `inputs` array. The operation definition fixes the public property names. JSON object order is immaterial.

```json
{
  "inputs": [
    {"kind":"replace","start":2,"end":5,"text":"Sam"}
  ]
}
```

This fragment changes `🌿 Lee` to `🌿 Sam` using visible characters. A full proposal still supplies its proposal ID, revision and base version. The host checks the declared schema for a recognized kind and invokes the existing `interpret(current,input,settings)` path. A type can accept additional syntax, such as Duration's `+15m`. Other kinds and shortcuts still go through the type's interpreter. Only the existing six API 2 methods are required.

The next text draft counts extended grapheme clusters in the value before each step. In `A👩‍💻B` the public delete range `[1,2)` addresses the whole emoji. The next String type translates that input to the range its history engine uses. Preserve the original request, interpreted edits and effective edits separately. Never submit a stored edit as if it were the original input. Signed 3.0.0 releases retain their code point interface.

## Discover and copy

1. With `read:view`, call `GET /v1/types`. For each release that opts in, `standards` lists its explicit claims, `standardsDigest` pins the full bundle, and `operations` lists the expanded `{id,kind,digest}` entries. Each operation digest covers its signed envelope. Matching is one level deep. Match the field's four-part pin to its installed API 2 release. Compare its verified operations with the renderer's independently reviewed IDs, kinds and signed digests. A match enables that specific input on a compatible existing value even when the renderer has never encountered the type. Settings, initialization and other type-specific actions still need their own support.
2. To download the full reference, call `POST /v1/types/standards` with `{"pin":{...}}` using exactly `id`, `version`, `digest` and `manifestDigest` from the release. An installed legacy release returns `{"bundle":null}`. An unknown pin is an invalid request. This read requires the same scope as discovery. See the [OpenAPI document](openapi.json).
3. Save the returned `bundle` value as JSON. It includes signatures, schemas, behavior and examples. Verify against the digest from an independently accepted release or standard. An operator can extract it from a local installation using the CLI without a running host.

Only the installed type is needed to edit. A renderer never has to download the standard at startup or before a write. Type installation and restore still require the exact signed releases and the approved installation fingerprint. Archive the complete type releases and lock with the deployment backup. A workspace data export does not include software packages.

## Distribution format under review

The signed type archive carries `pimsStandards` in its ESM `package.json`. This value and the standalone JSON bundle share the following fields.

| Field | Meaning |
| --- | --- |
| `format` | `pims.inputs.v1` |
| `standards` | An array of directly claimed versioned IDs |
| `definitions` | An array of signed `{record,signature}` envelopes containing exactly the necessary operations and groups |

Every record contains `format`, `id`, `publicKey` and `behavior`. IDs are dotted, case-sensitive names ending in a positive integer version, such as `pims.text.replace@1`. Operation records use `pims.operation.v1`, with a self-contained Draft 2020-12 `inputSchema` and `cases`. The schema describes a closed object with a required string `kind` constant unique in the type. A group uses `pims.group.v1` with direct `members` of the form `{id,digest}`. Each digest must match a signed operation in this bundle. Imports preserve signatures across publishers. Groups cannot contain other groups.

Each case gives `before`, `input` and either `after` or `reject:true`. Per-case settings are invalid. The type author can put one optional `pimsStandardSettings` object alongside `pimsStandards` in the signed package. It defaults to `{}` and applies across all claimed operations, groups and negative cases. Local tools can supply one object for a separate run. The checker returns the settings once in its report. These test settings never reconfigure a user's field. The type defines its defaults and describes configured values through `POST /v1/types/describe`. Reusable examples do not prescribe a renderer settings vocabulary or the type's internal coordinates.

Successful cases may also require exact recorded `edits` when the distinction carries intent. Every operation has success and rejection examples. The host validates the initial value, exercises the isolated interpreter, checks the applied value and checks any promised edits. Negative cases require the interpreter itself to reject. A release that declares the rejection format below must throw a valid rejection. Unmarked releases retain their earlier exception behavior. A bad starting state, an interrupted VM or an error in apply cannot satisfy that check. Examples establish specific behavior and cannot prove every possible execution.

The current limits are 512 KiB of canonical JSON, 64 definitions, 64 claims, 64 members per group, 64 cases per operation and 128 cases per bundle. The normal archive, schema and VM limits also apply. Installation checks run before activation and again when loading the approved bytes. Invalid definitions cause the candidate to fail. There is no network fallback.

## Length limits and type measurements

A configured value schema can carry the optional PIMS annotation `x-pims-length`. It works on different value types. The type decides what to count and enforces its limits. A renderer can display a limit even when it cannot calculate the count.

```json
{"type":"string","x-pims-length":{"maximum":100,"unit":"characters","measurement":"unicode-grapheme-17.0.0"}}
```

| Member | Meaning |
| --- | --- |
| `minimum`, `maximum` | Supply at least one inclusive nonnegative safe integer. The minimum cannot exceed the maximum. Zero is valid. |
| `unit` | Optional plain-text label such as `characters`, `source characters` or `tags`. |
| `measurement` | Optional identifier for an exact counting rule the renderer can implement locally. Unknown identifiers leave operations available. |

Both strings must be nonblank, single-line text without controls, directional overrides or unpaired surrogates. No other members are defined. A client may ignore the annotation. Strict schema compilers can register it as an annotation. The earlier local `x-pims-graphemeLength` form remains readable. Do not combine the two on a schema.

The rule `unicode-grapheme-17.0.0` counts Unicode 17.0.0 extended grapheme clusters in the **whole resulting string**. Markdown source includes its punctuation. Adding U+200D between 👩 and 💻 changes two characters to one. Ordinary JSON Schema string length keywords count code points. Avoid copying grapheme bounds into those keywords. Position units come from the selected operation. Neither a display label nor a counting rule changes them.

### Ordinary responses

A type with the annotation on its root value schema may implement synchronous `measureLength(value, settings)`. The host invokes it inside the existing isolated runtime. The six required API 2 methods are unchanged. Missing, failed or invalid measurements yield no count. The host accepts only nonnegative safe integers and never uses a count to authorize or reject an edit.

| Response | Optional member | Exact value measured |
| --- | --- | --- |
| GET a cell | `valueLength` | Present `state.value` at the returned cell version |
| POST a proposal | `proposedLength` | Present `submission.proposed.value` for the returned proposal ID and revision, before reconciliation |

A pending proposal can measure zero while the cell is still absent. The submitted and committed values may differ after review or a merge. Use the next normal cell read for the saved count. Counts are derived for the individual response, omitted from nested history and stored data, and never accepted from callers. A retry after settings change may omit the count.

Show a returned count only for its matching field, binding, version or proposal revision and value. For example, a late count of 10 for `**coffee**` cannot replace the count of 11 for `**coffee!**`, even at the same base version. If the current draft differs, recompute with a known measurement or show just the bounds. No per-keystroke request is needed.

## Reporting domain rejections

A type can opt in with `"pimsRejections":"pims.rejection.v1"` in its signed package metadata. A rejected `interpret` call throws a plain object with exactly two fields, for example

```json
{"kind":"pims.rejection.v1","message":"This edit would leave 1 character. This field requires at least 2."}
```

The host also supplies `true` as an optional third argument to an opted-in type's `validate` when checking a field value. This lets the type explain an invalid initial value using the same rejection object. Its ordinary two-argument validation still returns a boolean. Both the configured value schema and validation must pass.

The host returns HTTP 400 with `error` set to `type_rejected` and the type's text in `error_description`. Supply a nonblank, single-line message of at most 256 UTF-16 units without control characters, directional controls or unpaired surrogates. Use user-facing text and omit private data. Clients display the reason as plain text and keep the draft. Authorization failures, schema errors and unexpected guest failures use the host’s own errors. Internal exceptions and stack traces stay private.

## Integrity and location

Use the [type signing encoder](../host/types/trust.js). Recursively order object keys as in the encoder, preserve array order, and encode compact ECMAScript JSON as UTF-8. In particular, ECMAScript serializes array-index property names in ascending numeric order. Each Ed25519 signature covers the canonical record. Encode the SPKI DER public key and signature as standard base64. Content identifiers use `sha256:` followed by lowercase hex over the canonical signed envelope or whole bundle. The signed type archive also covers the embedded bundle. JSON pretty printing and the download URL have no role in the digest.

A self-supplied key establishes no namespace authority. Review the source and publisher independently and pin the exact digest. A new signer or changed definition requires explicit review. If a publication site disappears, use a local copy, another mirror, or an installed type. An existing installation continues working. A first install without any surviving copy cannot reconstruct the missing bytes. No registry, automatic key rotation or revocation service is part of this format.

[Implementation](../host/types/standards.js) · [Adversarial checks](../test/types.test.js) · [Typed fields and review](typed-cells.md)
