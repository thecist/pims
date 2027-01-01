import Fastify from 'fastify';
import cors from '@fastify/cors';
import formbody from '@fastify/formbody';
import swagger from '@fastify/swagger';
import { readFileSync } from 'node:fs';
import { authorize, bearerDigest, exchange, verifier } from './auth.js';
import { obj, array, ref, id, name, attrs, schemas, binding, pin, cellParams } from './contract.js';
import { deliveryRoutes } from './delivery.js';
import { approvalConfig } from './approval.js';
import { listGrants, listGroups, requestSharing, sharingStatus, receiveDecision, applySharing } from './sharing.js';
import { describeType } from './types/fields.js';
import { cellRequest, changes } from './cells.js';
import { configureField, reviewIndex } from './field-settings.js';
import { references } from './ids.js';
import { ApiError, invalid } from './errors.js';
import { signalRoutes } from './signals.js';
import { actionPackage, registrationInput, visibleRegistration, storedRegistration, storedAction } from './contract.js';
import { manage as manageActions, register, discover, invoke } from './actions/registry.js';

const docs = readFileSync(new URL('../docs/index.html', import.meta.url), 'utf8');

export async function buildApp(config, store, types) {
  const app = Fastify({
    bodyLimit: 8 * 1024 * 1024,
    ajv: {
      customOptions: { coerceTypes: false, removeAdditional: false, useDefaults: false }
    }
  });
  if (types) app.decorate('types', types);
  const verify = verifier(config);
  const approval = approvalConfig(config.approval);
  await app.register(cors, {
    origin: '*',
    credentials: false,
    methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'],
    allowedHeaders: ['Authorization', 'Content-Type']
  });
  await app.register(formbody);
  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'PIMS Host API',
        version: '1.0.0',
        description:
          'Logical tables, current grants and a portable workspace. See /docs for the sign-in and editing walkthrough.'
      },
      components: {
        securitySchemes: {
          session: { type: 'http', scheme: 'bearer', bearerFormat: 'opaque PIMS session' }
        }
      },
      security: [{ session: [] }]
    },
    refResolver: { buildLocalReference: (schema, i) => schema.$id ?? 'schema' + i }
  });
  for (const [key, schema] of Object.entries(schemas)) app.addSchema({ $id: key, ...schema });
  app.decorateRequest('principal', null);
  app.addHook('onSend', async (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'no-referrer');
  });
  app.setErrorHandler((error, _request, reply) => {
    let status = 500,
      code = 'internal_error',
      message = 'The host could not complete the request.';
    if (error instanceof ApiError) {
      status = error.status;
      code = error.code;
      message = error.message;
    } else if (error.validation || (error.statusCode >= 400 && error.statusCode < 500)) {
      status = error.statusCode ?? 400;
      code = 'invalid_request';
      message = error.validation
        ? 'Request does not match the published schema.'
        : 'Invalid request body or content type.';
    } else {
      app.log.error({ code: error.code ?? 'unknown' }, 'Host request failed');
    }
    if (status === 401) reply.header('WWW-Authenticate', 'Bearer');
    reply.code(status).send({ error: code, error_description: message });
  });

  function route(method, url, summary, scope, details, status, result, handler) {
    const response = { [status]: result, default: ref('Error') };
    app.route({
      method,
      url,
      exposeHeadRoute: false,
      schema: {
        summary,
        description: scope ? 'Requires ' + scope + ' and current resource permission.' : summary,
        ...(scope ? {} : { security: [] }),
        ...details,
        response
      },
      // Check this action once its body has arrived, before running the resource operation.
      ...(scope ? { preValidation: authorize(store, scope) } : {}),
      ...(url === '/v1/workspace/import' ? { bodyLimit: config.manifestMaxBytes ?? 8388608 } : {}),
      handler: async (request, reply) => {
        references(request.params);
        const value = await handler(request);
        return reply.code(status).send(value);
      }
    });
  }

  const read = 'read:view',
    write = 'write:view',
    manage = 'manage:grants';
  const t = '/v1/tables/:tableId';
  const params = obj({ tableId: id });
  const table = { params };
  const configure='configure:action',execute='run:action',none=obj({});
  deliveryRoutes(route,store);
  route('GET','/v1/actions','Inspect installed actions as workspace owner',configure,{querystring:none},
    200,obj({packages:array(storedAction)}),r=>manageActions(store,r.principal));
  route('POST','/v1/actions','Install one immutable data action as workspace owner',configure,
    {body:actionPackage,querystring:none},201,obj({id,digest:{type:'string'}}),r=>manageActions(store,r.principal,r.body));
  route('GET',t+'/registrations','Inspect this table’s configured actions as owner',configure,
    {params,querystring:none},200,obj({registrations:array(storedRegistration)}),r=>register(store,r.principal,r.params.tableId));
  route('POST',t+'/registrations','Bind an installed action to selected records and one target field',configure,
    {params,body:registrationInput,querystring:none},201,visibleRegistration,r=>register(store,r.principal,r.params.tableId,r.body));
  route('GET','/v1/registrations','Discover only runnable behaviors and caller inputs',execute,
    {querystring:none},200,obj({registrations:array(visibleRegistration)}),r=>discover(store,r.principal));
  route('POST','/v1/registrations/:registrationId/run','Submit one typed operation under an exact action grant',execute,
    {params:obj({registrationId:id}),querystring:none,body:obj({invocationId:id,inputs:attrs})},
    200,obj({invocationId:id,accepted:{type:'boolean'}}),r=>invoke(store,types,r.principal,r.params.registrationId,r.body));
  route('GET', '/v1/types', 'List the verified releases and their settings schemas', read,
    {}, 200, obj({ packages: array(ref('Installation')) }),
    () => ({ packages: types?.receipt.packages ?? [] }));
  route('POST', '/v1/types/standards', 'Read the installed input definitions for an exact release', read,
    { body: obj({ pin }) }, 200, obj({ bundle: { anyOf: [ref('InputStandards'), { type: 'null' }] } }),
    r => {
      const { pin } = r.body;
      if (!types?.receipt.packages.some(p => Object.keys(pin).every(key => p[key] === pin[key]))) {
        throw invalid('An exact installed type pin is required.');
      }
      return { bundle: types.standards(pin) };
    });
  route('POST', '/v1/types/describe', 'Describe a configured API 2 value', read,
    { body: obj({ pin, settings: attrs }) }, 200, obj({ valueSchema: attrs }),
    r => ({ valueSchema: describeType(types, r.body) }));
  const cell = t + '/rows/:rowId/cells/:fieldId';
  signalRoutes(app,route,store,cell);
  const action = operation => r => cellRequest(store, types, r.principal, r.params, operation, references(r.body));
  route('GET', cell, 'Read the cell history and visible proposal revisions', read,
    { params: cellParams }, 200, ref('Cell'), action('read'));
  route('GET', cell + '/versions/:version', 'Read one committed cell version from a checkpoint', read,
    { params: obj({ ...cellParams.properties, version: { type:'string', pattern:'^[1-9][0-9]{0,9}$' } }) },
    200, attrs, action('version'));
  route('POST', cell + '/proposals', 'Submit an exact revision against a cell version', write,
    { params: cellParams, body: ref('Proposal') }, 200, ref('Receipt'), action('submit'));
  route('POST', cell + '/decisions', 'Decide or withdraw an exact revision at a known head', write,
    { params: cellParams, body: ref('Decision') }, 200, ref('Receipt'), action('decide'));
  route('GET', t + '/changes', 'Catch up on authorized table changes using an independent cursor', read,
    { params, querystring: obj({ after: { type: 'string', pattern: '^(0|[1-9][0-9]{0,18})$' } }, []) },
    200, obj({ changes: array(attrs), nextCursor: { type: 'string' } }),
    r => changes(store, r.principal, r.params.tableId, r.query.after ?? '0'));
  const body = ref('TokenRequest');
  route(
    'POST',
    '/v1/token',
    'Exchange an external JWT for a temporary PIMS session',
    null,
    { consumes: ['application/x-www-form-urlencoded', 'application/json'], body },
    200,
    ref('TokenResponse'),
    (r) => exchange(store, verify, r.body)
  );
  // The database checks and removes the current bearer in one operation, for any scope.
  route(
    'DELETE',
    '/v1/session',
    'End the current PIMS session without affecting other sign-ins',
    null,
    { security: [{ session: [] }] },
    204,
    { type: 'null' },
    (r) => store.endSession(bearerDigest(r))
  );
  route(
    'GET',
    '/v1/tables',
    'List only tables visible to this session',
    read,
    {},
    200,
    obj({
      workspace: { anyOf: [ref('Workspace'), { type: 'null' }] },
      tables: array(ref('TableSummary'))
    }),
    (r) => store.list(r.principal)
  );
  route(
    'POST',
    '/v1/tables',
    'Create a logical table and its default view',
    write,
    { body: obj({ name }) },
    201,
    ref('Table'),
    (r) => store.createTable(r.principal, r.body.name)
  );
  route('GET', t, 'Read table, field and view definitions', read, table, 200, ref('Table'), (r) =>
    store.describe(r.principal, r.params.tableId)
  );
  route(
    'POST',
    t + '/fields',
    'Add a field bound to an exact installed API 2 release',
    write,
    { params, body: obj({ name, attributes: attrs, binding }, ['name','binding']) },
    201,
    ref('Field'),
    (r) => store.addField(r.principal, r.params.tableId, r.body)
  );
  route(
    'PATCH',
    t + '/fields/:fieldId',
    'Rename a field or replace its attributes',
    write,
    {
      params: obj({ tableId: id, fieldId: id }),
      body: { ...obj({ name, attributes: attrs }, []), minProperties: 1 }
    },
    200,
    ref('Field'),
    (r) => store.editField(r.principal, r.params.tableId, r.params.fieldId, r.body)
  );
  route('PUT', t + '/fields/:fieldId/settings', 'Update compatible field settings with an exact binding precondition', write,
    {params:obj({tableId:id,fieldId:id}),body:obj({expected:binding,settings:attrs,
      required:{type:'boolean'},approval:binding.properties.approval})}, 200, ref('Field'),
    r=>configureField(store,r.principal,r.params,r.body));
  route('GET', t + '/review', 'List owner-visible proposal counts by cell', write,
    table, 200, obj({cells:array(obj({rowId:id,fieldId:id,total:{type:'integer'},pending:{type:'integer'}}))}),
    r=>reviewIndex(store,r.principal,r.params.tableId));
  route(
    'GET',
    t + '/rows',
    'Read the rows of a table',
    read,
    table,
    200,
    obj({ rows: array(ref('Row')) }),
    (r) => store.readRows(r.principal, r.params.tableId)
  );
  const rowInput = obj({ values: ref('Values') });
  route(
    'POST',
    t + '/rows',
    'Add a row keyed by stable field IDs',
    write,
    { params, body: rowInput },
    201,
    ref('Row'),
    (r) => store.addRow(r.principal, r.params.tableId, r.body.values)
  );
  route('GET','/v1/views','List visible views',read,{},200,
    obj({views:array(ref('AccessibleView'))}),r=>store.listViews(r.principal));
  route('GET','/v1/views/:viewId','Read one view and its table address',read,
    {params:obj({viewId:id})},200,ref('AccessibleView'),r=>store.listViews(r.principal,r.params.viewId));
  route('GET','/v1/groups','List manual groups in the owned workspace',manage,{},200,
    obj({groups:array(ref('Group'))}),r=>listGroups(store,r.principal));

  for (const [root,keys] of [[t,{tableId:id}],['/v1/views/:viewId',{viewId:id}],['/v1/workspace',{}]]) {
    const sharing = root + '/sharing-requests', request = sharing + '/:requestId';
    const base = {params:obj(keys),querystring:obj({})};
    const target = {params:obj({...keys,requestId:id}),querystring:obj({})};
    route('GET', root+'/grants', 'List rules set directly here', manage, base,
      200,obj({grants:array(ref('Grant'))}),r=>listGrants(store,r.principal,r.params));
    route('POST',sharing,'Request independent approval for one exact change',manage,
      {...base,body:ref(root==='/v1/workspace'?'WorkspaceRequest':'SharingRequest')},
      201,obj({id,approvalUrl:{type:'string'}}),
      r=>requestSharing(store,approval,r.principal,r.params,r.body));
    route('GET', request, 'Check the decision from the initiating session', manage,
      target, 200, ref('SharingStatus'), r => sharingStatus(store, r.principal, r.params));
    route('POST', request + '/apply', 'Apply the entire approved request once', manage,
      { ...target, body:obj({}) }, 200, ref('SharingStatus'),
      r => applySharing(store, approval, r.principal, r.params));
  }
  route('POST', '/v1/sharing-decisions', 'Receive a signed decision through the browser', null,
    { consumes:['application/x-www-form-urlencoded','application/json'],
      body:obj({ receipt:{type:'string',minLength:1,maxLength:8192} }) },
    200, { type:'string' }, async r => {
      const result = await receiveDecision(store,approval,r.body.receipt);
      return result === 'approved' ? 'Approved. Return to your app to finish.' : 'Cancelled. Access is unchanged.';
    });
  route(
    'GET',
    '/v1/workspace/export',
    'Export definitions, version histories and proposal records as an owner',
    read,
    {},
    200,
    ref('Manifest'),
    (r) => store.exportWorkspace(r.principal)
  );
  route(
    'POST',
    '/v1/workspace/import',
    'Import into an empty, already owned workspace with the same ID',
    write,
    { body: ref('Manifest') },
    201,
    obj({ tables: { type: 'integer' } }),
    (r) => store.importWorkspace(r.principal, r.body)
  );
  app.get('/healthz', { schema: { hide: true } }, async (_r, reply) => {
    try {
      await store.ready();
      return { status: 'ready' };
    } catch {
      return reply.code(503).send({ status: 'unavailable' });
    }
  });
  app.get('/openapi.json', { schema: { hide: true } }, async () => app.swagger());
  app.get('/docs', { schema: { hide: true } }, async (_r, reply) => reply.type('text/html').send(docs));
  await app.ready();
  return app;
}
