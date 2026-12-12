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
  Grant: {
    ...obj({ id, issuer: str, subject }),
    description: 'Direct read access to the table in the request path for this issuer and subject.'
  },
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
        description: 'Space-separated operation scopes: tables:read, tables:write, grants:manage. Defaults to tables:read. Resource permissions are checked separately.'
      },
      resource: {
        type: 'string',
        pattern: '^urn:pims:table:[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$',
        description: 'Restricts the session to one table. Use urn:pims:table:<uuid>.'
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
