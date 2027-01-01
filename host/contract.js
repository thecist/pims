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
export const permission = { type:'string', anyOf:[
  {type:'string',enum:['read:view','write:view']},
  {type:'string',pattern:'^run:action:[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$'},
  {type:'string',pattern:'^deliver:method:[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$'}
] };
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
const measured = { type:'integer', minimum:0, maximum:Number.MAX_SAFE_INTEGER };
const natural = { type: 'integer', minimum: 0, maximum: 2147483647 };
const revision = { ...natural, minimum: 1 };
const fields = { id, name, attributes: attrs, typeRef: ref('TypeRef') };
const proposal = { proposalId: id, revision, baseVersion: natural };
export const cellParams = obj({ tableId: id, rowId: id, fieldId: id });
export const actionPackage=obj({ name,version:str,operation:str,
  capabilities:{...array({type:'string',enum:['propose:cell','preview:cell']}),
    enum:[['propose:cell'],['propose:cell','preview:cell']],
    description:'Declare propose:cell first. Add preview:cell second to export decide(change, inputs, context).'},
  inputs:attrs,source:{type:'string',minLength:1,maxLength:32768} });
export const actionBinding={oneOf:[obj({source:exact('caller')}),obj({source:exact('fixed'),value:{}}),
  obj({source:exact('record'),fieldId:id,path:{...array(str),maxItems:5}})]};
const actionBase={fieldId:id,bindings:{type:'object',additionalProperties:actionBinding}};
const targets={...array(obj({label:name,rowId:id})),minItems:1,maxItems:100};
const registrationApproval={...binding.properties.approval.anyOf[1],
  description:'Owner only. Omit to inherit current field approval. An empty automatic list always requires review.'};
function targetShape(extra){
  const target=fields=>obj({...fields,approval:registrationApproval},Object.keys(fields));
  return {oneOf:[target({...extra,...actionBase,rowId:id}),target({...extra,...actionBase,records:targets})]};
}
export const registrationInput=targetShape({packageId:id,name});
export const storedRegistration=obj({id,name,packageId:id,config:targetShape({})});
export const visibleRegistration=obj({id,name,inputSchema:attrs});
export const storedAction=obj({id,digest,package:actionPackage});

export const schemas = {
  Error: obj({ error: str, error_description: str }),
  Workspace: obj({ id, name }),
  TypeRef: binding,
  Field: obj({ ...fields, valueSchema: attrs }, Object.keys(fields)),
  InputStandards: obj({ format: exact('pims.inputs.v1'), standards: array(str),
    definitions: array(obj({ record: attrs, signature: str })) }),
  Installation: obj({ ...pin.properties, apiVersion: str, name: str, settingsSchema: attrs,
    standards: array(str), standardsDigest: digest, operations: array(obj({ id: str, kind: str, digest })),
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
  Cell: obj({ version: natural, state: attrs, history: array(attrs), proposals: array(ref('Receipt')),
    valueLength: { ...measured, description: 'Optional type count of state.value at this version. An absent value has no count.' }
  }, ['version','state','history','proposals']),
  Receipt: obj({ proposalId: id, revision, author: attrs, registration:obj({id,name,invocationId:id}),
    proposedLength: { ...measured, description: 'Optional type count of submission.proposed.value for this revision on submission. The committed value can differ.' },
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
    actions:obj({packages:array(storedAction),registrations:array(obj({tableId:id,...storedRegistration.properties}))}),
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
            execution:obj({id,name,invocationId:id,fingerprint:digest,approval:registrationApproval,
              reviewOnly:{type:'boolean',enum:[true]}},['id','name','invocationId','fingerprint']),
            decision: { anyOf: [attrs, { type: 'null' }] } },['proposalId','revision','author','submission','decision']))
        })) })),
        changeCount: natural,
        changes: array(obj({ event: attrs, author: { anyOf: [obj({ issuer: str, subject }), { type:'null' }] } }))
      })
    )
  },['format','workspace','tables']),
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
        description: 'Space-separated read:view (default), write:view (includes read), manage:grants, configure:action, run:action, configure:delivery and subscribe:view. Use deliver:job alone for workers. Run and delivery grants apply to exact registrations and confer no table read access.'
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
