import { textType, defaultView } from './model.js';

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

export const schemas = {
  Error: obj({ error: str, error_description: str }),
  Workspace: obj({ id, name }),
  TypeRef: obj({ id: exact(textType.id), version: exact(textType.version) }),
  Field: obj({ id, name, attributes: attrs, typeRef: ref('TypeRef') }),
  View: obj({
    id,
    name,
    definition: obj({
      kind: exact(defaultView.kind),
      version: exact(defaultView.version),
      columns: exact(defaultView.columns)
    })
  }),
  Values: { type: 'object', additionalProperties: { type: 'string', maxLength: 65536 } },
  Row: obj({ id, values: ref('Values') }),
  Grant: obj({ id, issuer: str, subject }),
  TableSummary: obj({ id, name, access: { type: 'string', enum: ['read', 'owner'] } }),
  Table: obj({
    id,
    name,
    access: { type: 'string', enum: ['read', 'owner'] },
    fields: array(ref('Field')),
    views: array(ref('View'))
  }),
  Manifest: obj({
    format: exact('pims.workspace.v1'),
    workspace: ref('Workspace'),
    tables: array(
      obj({
        id,
        name,
        fields: array(ref('Field')),
        views: { ...array(ref('View')), minItems: 1 },
        rows: array(ref('Row'))
      })
    )
  }),
  TokenRequest: obj(
    {
      grant_type: exact('urn:ietf:params:oauth:grant-type:token-exchange'),
      subject_token_type: exact('urn:ietf:params:oauth:token-type:jwt'),
      subject_token: { type: 'string', minLength: 1, maxLength: 16384 },
      scope: { type: 'string', minLength: 1, maxLength: 256 },
      resource: {
        type: 'string',
        pattern: '^urn:pims:table:[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$'
      }
    },
    ['grant_type', 'subject_token_type', 'subject_token']
  ),
  TokenResponse: obj({
    access_token: str,
    issued_token_type: exact('urn:ietf:params:oauth:token-type:access_token'),
    token_type: exact('Bearer'),
    expires_in: { type: 'integer' },
    scope: str
  })
};
