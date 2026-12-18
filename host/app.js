import Fastify from 'fastify';
import cors from '@fastify/cors';
import formbody from '@fastify/formbody';
import swagger from '@fastify/swagger';
import { readFileSync } from 'node:fs';
import { authorize, bearerDigest, exchange, verifier } from './auth.js';
import { obj, array, ref, id, name, subject, attrs, schemas, binding, pin, permission, cellParams } from './contract.js';
import { describeType } from './types/fields.js';
import { cellRequest, changes } from './cells.js';
import { ApiError } from './errors.js';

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
        const value = await handler(request);
        return reply.code(status).send(value);
      }
    });
  }

  const read = 'tables:read',
    write = 'tables:write',
    manage = 'grants:manage';
  const t = '/v1/tables/:tableId';
  const params = obj({ tableId: id });
  const table = { params };
  route('GET', '/v1/types', 'List the verified releases and their settings schemas', read,
    {}, 200, obj({ packages: array(ref('Installation')) }),
    () => ({ packages: types?.receipt.packages ?? [] }));
  route('POST', '/v1/types/describe', 'Describe a configured API 2 value', read,
    { body: obj({ pin, settings: attrs }) }, 200, obj({ valueSchema: attrs }),
    r => ({ valueSchema: describeType(types, r.body) }));
  const cell = t + '/rows/:rowId/cells/:fieldId';
  const action = operation => r => cellRequest(store, types, r.principal, r.params, operation, r.body);
  route('GET', cell, 'Read the cell history and visible proposal revisions', read,
    { params: cellParams }, 200, ref('Cell'), action('read'));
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
    'DELETE',
    t,
    'Permanently delete a table, its rows, fields, views and direct grants',
    write,
    table,
    204,
    { type: 'null' },
    (r) => store.deleteTable(r.principal, r.params.tableId)
  );
  route(
    'POST',
    t + '/fields',
    'Add a text field or bind an exact installed API 2 release',
    write,
    { params, body: obj({ name, attributes: attrs, binding }, ['name']) },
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
    (r) => store.writeRow(r.principal, r.params.tableId, r.body.values)
  );
  route(
    'PATCH',
    t + '/rows/:rowId',
    'Update the supplied cells of a row',
    write,
    { params: obj({ tableId: id, rowId: id }), body: rowInput },
    200,
    ref('Row'),
    (r) => store.writeRow(r.principal, r.params.tableId, r.body.values, r.params.rowId)
  );
  route(
    'DELETE',
    t + '/rows/:rowId',
    'Permanently delete one row',
    write,
    { params: obj({ tableId: id, rowId: id }) },
    204,
    { type: 'null' },
    (r) => store.deleteRow(r.principal, r.params.tableId, r.params.rowId)
  );
  route(
    'GET',
    t + '/grants',
    'List the direct read grants on this table',
    manage,
    table,
    200,
    obj({ grants: array(ref('Grant')) }),
    (r) => store.grants(r.principal, r.params.tableId)
  );
  route(
    'PUT',
    t + '/grants',
    'Grant read, proposal or review access to one subject',
    manage,
    { params, body: obj({ subject, permission }, ['subject']) },
    200,
    ref('Grant'),
    (r) => store.grant(r.principal, r.params.tableId, r.body.subject, r.body.permission)
  );
  route(
    'DELETE',
    t + '/grants/:grantId',
    'Revoke a direct grant',
    manage,
    { params: obj({ tableId: id, grantId: id }) },
    204,
    { type: 'null' },
    (r) => store.revoke(r.principal, r.params.tableId, r.params.grantId)
  );
  route(
    'GET',
    '/v1/workspace/export',
    'Export data and definitions as an owner',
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
