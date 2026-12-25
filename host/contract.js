import { defaultView } from './model.js';

export const obj = (properties, required = Object.keys(properties)) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false
});
export const array = (items) => ({ type: 'array', items });
export const ref = (name) => ({ $ref: name + '#' });
export const id = { type: 'string', format: 'uuid' };
export const name = { type: 'string', minLength: 1, maxLength: 160, pattern: '\\S' };
export const subject = { type: 'string', minLength: 1, maxLength: 255, pattern: '\\S' };
export const attrs = { type: 'object', additionalProperties: true };
const str = { type: 'string' };
const exact = (value) => ({ type: 'string', enum: [value] });
export const permission = { type:'string', enum:['read:view','write:view'] };
const effect = { type:'string', enum:['allow','deny'] };
const deadline = { anyOf: [{ type:'string', format:'date-time' }, { type:'null' }] };
const rule = {permission, effect, expiresAt:deadline};
const recipient = {oneOf:[
  obj({subject,...rule}), obj({groupId:id,...rule}),
  // Compatibility with the original single-action read request.
  obj({subject, permission:exact('read'), expiresAt:deadline})
]};
const members = {...array(subject),minItems:1,uniqueItems:true};
const access = {type:'string', enum:['read','write','owner']};
const digest = { type: 'string', pattern: '^sha256:[0-9a-f]{64}$' };
export const pin = obj({ id: digest, version: str, digest, manifestDigest: digest });
export const binding = obj({
  pin, settings: attrs, required: { type: 'boolean' },
  approval: { anyOf: [
    { type: 'string', enum: ['manual', 'automatic', 'allowPartial'] },
    obj({ automatic: { ...array({type:'string',enum:['Apply','Partial','Return']}), uniqueItems:true, maxItems:3 } })
  ] }
});
const natural = { type: 'integer', minimum: 0, maximum: 2147483647 };
const revision = { ...natural, minimum: 1 };
const fields = { id, name, attributes: attrs, typeRef: ref('TypeRef') };
const proposal = { proposalId: id, revision, baseVersion: natural };
export const cellParams = obj({ tableId: id, rowId: id, fieldId: id });

export const schemas = {
  Error: obj({ error: str, error_description: str }),
  Workspace: obj({ id, name }),
  TypeRef: binding,
  Field: obj({ ...fields, valueSchema: attrs }, Object.keys(fields)),
  Installation: obj({ ...pin.properties, apiVersion: str, name: str, settingsSchema: attrs,
    mergeFormat: { type:'string',enum:['pims.resolutions.v1','pims.resolutions.v2'] },
    interpretFormat: exact('pims.operations.v1') },
    [...Object.keys(pin.properties),'apiVersion','name','settingsSchema']),
  Proposal: { oneOf: [
    obj({ ...proposal, inputs: { ...array({}), minItems: 1, maxItems: 64 } }),
    obj({ ...proposal, initialize: {} }),
    obj({ ...proposal, clear: { type: 'boolean', const: true } })
  ] },
  Decision: obj({
    proposalId: id, revision, headVersion: natural,
    action: { type: 'string', enum: ['approve', 'choose', 'keep', 'acceptProposed', 'return', 'reject', 'withdraw'],
      description: 'For a resolution list, choose an offered choiceId or approve its non-null selection. A Return also requires an offer. Reject and withdraw close work without applying it. The keep, acceptProposed and direct return actions are unavailable for lists.' },
    choiceId: name, reason: { type: 'string', maxLength: 1024 }
  }, ['proposalId','revision','headVersion','action']),
  Cell: obj({ version: natural, state: attrs, history: array(attrs), proposals: array(ref('Receipt')) }),
  Receipt: obj({ proposalId: id, revision, author: attrs,
    submission: { ...attrs, properties: {
      inputIndices: { ...array(natural), description: 'Original input index for each expanded edit, in order.' },
      returnDraft: { ...array({}), description: 'Optional private draft operations validated on the original base. Never automatically sent.' }
    } },
    decision: { anyOf: [attrs, { type: 'null' }] },
    preview: { ...attrs, properties: {
      requiresFreshBase: { type: 'boolean', description: 'A presence change prevents merging. Return the revision to its author for a fresh base.' }
    } },
    mine: { type: 'boolean' } },
    ['proposalId','revision','author','submission','decision']),
  View: obj({
    id,
    name,
    definition: obj({
      kind: exact(defaultView.kind),
      version: exact(defaultView.version),
      columns: exact(defaultView.columns)
    })
  }),
  Values: { type: 'object', additionalProperties: true,
    description: 'Field IDs map to JSON values. An absent key is empty. Use a cell proposal to change a value.' },
  Row: obj({ id, values: ref('Values') }),
  Grant: { ...obj({id, issuer:str, subject, groupId:id, ...rule},['id','issuer','permission','effect','expiresAt']),
    description: 'One rule for a subject or a manual group. Any matching active deny takes precedence.' },
  Group: obj({id,name,members:array(subject)}),
  SharingRequest: {
    description: 'useBefore is the latest application time, or null for session end. Each expiresAt is the end of access, or null until revoked. Use UTC ISO timestamps with milliseconds.',
    oneOf: [
      obj({action:exact('grant'), grants:{...array(recipient),minItems:1}, useBefore:deadline}),
      obj({action:exact('revoke'), grantIds:{...array(id),minItems:1}, useBefore:deadline})
    ]
  },
  WorkspaceRequest: {oneOf:[
    ref('SharingRequest'),
    obj({action:exact('createGroup'),name,members:array(subject),useBefore:deadline}),
    obj({action:{type:'string',enum:['addMembers','removeMembers']},groupId:id,members,useBefore:deadline})
  ]},
  SharingStatus: obj({id, status:{type:'string',enum:['pending','approved','cancelled','expired','applied','stale']}}),
  TableSummary: obj({ id, name, access }),
  AccessibleView: obj({id,tableId:id,name,access,definition:attrs}),
  Table: obj({
    id,
    name,
    access,
    fields: array(ref('Field')),
    views: array(ref('View'))
  }),
  Manifest: obj({
    format: exact('pims.workspace.v3'),
    workspace: ref('Workspace'),
    tables: array(
      obj({
        id,
        name,
        fields: array(ref('Field')),
        views: { ...array(ref('View')), minItems: 1 },
        rows: array(obj({ id, values: ref('Values'), histories: array(obj({
          fieldId: id, version: natural, entries: array(obj({version: revision, transition: attrs})),
          proposals: array(obj({ proposalId: id, revision, author: obj({ issuer: str, subject }),
            submission: obj({ request: ref('Proposal'), kind: str, edits: array({}),
              inputIndices: { ...array(natural), minItems:1 } },['request','kind','edits']),
            decision: { anyOf: [attrs, { type: 'null' }] } }))
        })) })),
        changeCount: natural,
        changes: array(obj({ event: attrs, author: { anyOf: [obj({ issuer: str, subject }), { type:'null' }] } }))
      })
    )
  }),
  TokenRequest: obj(
    {
      grant_type: {
        ...exact('urn:ietf:params:oauth:grant-type:token-exchange'),
        description: 'Selects the token exchange operation.'
      },
      subject_token_type: {
        ...exact('urn:ietf:params:oauth:token-type:jwt'),
        description: 'Identifies the format of the external identity token.'
      },
      subject_token: {
        type: 'string', minLength: 1, maxLength: 16384,
        description: 'Compact RS256 JWT signed by the configured issuer for this host audience.'
      },
      scope: {
        type: 'string', minLength: 1, maxLength: 256,
        description: 'Space-separated read:view (default), write:view (includes read) and manage:grants. Current rules are checked independently. A table is a view.'
      },
      resource: {
        type: 'string',
        pattern: '^urn:pims:(view|table):[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$',
        description: 'Restrict to one view or its table using urn:pims:view:<uuid> or urn:pims:table:<uuid>.'
      }
    },
    ['grant_type', 'subject_token_type', 'subject_token']
  ),
  TokenResponse: obj({
    access_token: {
      type: 'string',
      description: 'Opaque PIMS session token. Send its exact value in the Authorization header after Bearer and a space.'
    },
    issued_token_type: {
      ...exact('urn:ietf:params:oauth:token-type:access_token'),
      description: 'Identifies the credential returned by this exchange.'
    },
    token_type: {
      ...exact('Bearer'),
      description: 'HTTP authentication scheme for the returned token.'
    },
    expires_in: {
      type: 'integer', minimum: 1, maximum: 900,
      description: 'Remaining session lifetime in seconds, capped by the expiry of the external JWT.'
    },
    scope: {
      type: 'string',
      description: 'Space-separated operation scopes carried by this session.'
    }
  })
};
