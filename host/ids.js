import { invalid } from './errors.js';

// PostgreSQL uuid columns and JSON object keys must denote the same address.
// Only host-owned identifiers are normalized. User data, issuer, subject,
// signed pins, opaque type choices and interpreted edits are untouched.
export function uuid(value) {
  if (typeof value !== 'string' ||
      !/^(?:urn:uuid:)?[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value)) {
    throw invalid('Expected a UUID.');
  }
  return value.slice(-36).toLowerCase();
}

export function references(record) {
  if (record && typeof record === 'object') {
    for (const key of ['tableId','viewId','rowId','fieldId','grantId','proposalId','requestId','registrationId',
      'methodId','subscriptionId','deliveryId']) {
      if (Object.hasOwn(record,key)) record[key] = uuid(record[key]);
    }
  }
  return record;
}

export function cellValues(input) {
  const values = {};
  for (const [key,value] of Object.entries(input)) {
    const id = uuid(key);
    if (Object.hasOwn(values,id)) throw invalid('Ambiguous field IDs.');
    values[id] = value;
  }
  return values;
}

export function receiptIds(p) {
  references(p);
  if (p.execution) {
    p.execution.id = uuid(p.execution.id);
    p.execution.invocationId = uuid(p.execution.invocationId);
  }
  references(p.submission.request);
  references(p.decision?.request);
  return p;
}

export function tableIds(table) {
  table.id = uuid(table.id);
  const invocations = new Set();
  for (const item of [...table.views,...table.fields]) item.id = uuid(item.id);
  for (const row of table.rows) {
    row.id = uuid(row.id);
    row.values = cellValues(row.values);
    for (const cell of row.histories) {
      references(cell);
      for (const entry of cell.entries) references(entry.transition);
      for (const p of cell.proposals) {
        receiptIds(p);
        if (p.execution) {
          const key = JSON.stringify([p.execution.id,p.author.issuer,p.author.subject,p.execution.invocationId]);
          if (invocations.has(key)) throw invalid('Ambiguous invocation IDs.');
          invocations.add(key);
        }
      }
    }
  }
  for (const {event} of table.changes) references(event);
}
