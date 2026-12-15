const $ = (id) => document.getElementById(id);
const node = (tag, content) => {
  const element = document.createElement(tag);
  if (content !== undefined) element.textContent = content;
  return element;
};
let host = '',
  token = '',
  active = null,
  generation = 0,
  expiryTimer;
const loopback = (hostname) => ['localhost', '127.0.0.1', '[::1]'].includes(hostname);
$('address').value = localStorage.getItem('pims.host') || 'http://127.0.0.1:8080';
$('demo-link').hidden = !loopback(location.hostname);

function status(message, error = false) {
  $('status').textContent = message;
  $('status').className = error ? 'error' : '';
}
function disconnect() {
  ++generation;
  clearTimeout(expiryTimer);
  token = '';
  active = null;
  $('session-expiry').hidden = true;
  $('disconnect').textContent = 'Disconnect';
  $('jwt').value = '';
  $('workspace').hidden = $('disconnect').hidden = true;
  $('connect').hidden = false;
  $('host-label').textContent = 'Local renderer';
  for (const id of ['tables', 'grid', 'grants', 'table-title', 'workspace-name'])
    $(id).replaceChildren();
  status('Disconnected.');
}
$('disconnect').onclick = disconnect;

async function api(path, method = 'GET', body) {
  const requestToken = token;
  const headers = {};
  if (requestToken) headers.Authorization = 'Bearer ' + requestToken;
  if (body) headers['Content-Type'] = 'application/json';
  let response;
  try {
    response = await fetch(host + path, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store'
    });
  } catch {
    throw new Error(
      'Could not reach ' + host + ' from ' + location.origin +
      '. Check the host address, network connection, and HTTPS certificate if applicable.'
    );
  }
  if (!response.ok) {
    if (response.status === 401 && requestToken && requestToken === token) {
      disconnect();
      throw Error('Your session is no longer valid. Reconnect with a fresh identity token.');
    }
    const error = await response.json().catch(() => ({}));
    throw Error(error.error_description || 'The request failed (' + response.status + ').');
  }
  return response.status === 204 ? null : response.json();
}

function action(element, event, fn) {
  element.addEventListener(event, async (e) => {
    e.preventDefault();
    const button = e.submitter ?? (element.tagName === 'BUTTON' ? element : null);
    if (button) button.disabled = true;
    try {
      await fn();
    } catch (error) {
      status(error.message, true);
    } finally {
      if (button) button.disabled = false;
    }
  });
}

action($('login'), 'submit', async () => {
  const address = new URL($('address').value);
  if (
    address.username ||
    address.password ||
    address.search ||
    address.hash ||
    address.pathname !== '/' ||
    (address.protocol !== 'https:' && !(address.protocol === 'http:' && loopback(address.hostname)))
  ) {
    throw Error('Enter an HTTPS host origin, or use HTTP on loopback for development.');
  }
  host = address.origin;
  const session = await api('/v1/token', 'POST', {
    grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
    subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
    subject_token: $('jwt').value.trim(),
    scope: 'tables:read tables:write grants:manage'
  });
  $('jwt').value = '';
  token = session.access_token;
  const lifetime = session.expires_in * 1000;
  const deadline = new Date(Date.now() + lifetime);
  const expiry = $('session-expiry');
  expiry.dateTime = deadline.toISOString();
  expiry.textContent = 'Session ends around ' + deadline.toLocaleTimeString() + '.';
  expiry.hidden = false;
  clearTimeout(expiryTimer);
  expiryTimer = setTimeout(() => {
    expiry.textContent = 'Sign in again to continue.';
    $('disconnect').textContent = 'Reconnect';
  }, lifetime);
  localStorage.setItem('pims.host', host);
  $('host-label').textContent = host;
  $('connect').hidden = true;
  $('workspace').hidden = $('disconnect').hidden = false;
  await refresh();
  status('Connected.');
});

async function refresh(preferred = active?.id ?? localStorage.getItem('pims.table.' + host)) {
  const turn = ++generation;
  const data = await api('/v1/tables');
  if (turn !== generation) return;
  $('workspace-name').textContent = data.workspace?.name ?? 'Shared with me';
  $('create-table').hidden = !data.workspace;
  $('tables').replaceChildren();
  for (const table of data.tables) {
    const button = node('button', table.name);
    button.dataset.id = table.id;
    action(button, 'click', () => openTable(table.id));
    $('tables').append(button);
  }
  const selected = data.tables.find((t) => t.id === preferred) ?? data.tables[0];
  if (selected) return openTable(selected.id);
  active = null;
  $('detail').hidden = true;
  $('empty').hidden = false;
  $('empty-copy').textContent = data.workspace
    ? 'Create your first table to add fields and rows.'
    : 'No tables have been shared with you.';
}

async function openTable(id) {
  const turn = ++generation;
  active = null;
  $('detail').hidden = true;
  $('empty-copy').textContent = 'Opening table…';
  $('empty').hidden = false;
  const base = '/v1/tables/' + id;
  let table, data, grants;
  try {
    [table, data] = await Promise.all([api(base), api(base + '/rows')]);
    grants = table.access === 'owner' ? (await api(base + '/grants')).grants : [];
  } catch (error) {
    if (turn === generation) $('empty-copy').textContent = 'This table could not be opened.';
    throw error;
  }
  if (turn !== generation) return;
  active = table;
  localStorage.setItem('pims.table.' + host, id);
  for (const button of $('tables').children)
    button.setAttribute('aria-current', String(button.dataset.id === id));
  $('table-title').textContent = table.name;
  $('permission').textContent = table.access === 'owner' ? 'Owner' : 'Read only';
  $('delete-table').hidden = $('add-field').hidden = $('sharing').hidden = table.access !== 'owner';
  $('field-name').value = $('recipient').value = '';
  renderRows(table, data.rows);
  renderGrants(table, grants);
  $('empty').hidden = true;
  $('detail').hidden = false;
  status(table.name + ' opened.');
}

async function refreshAfterWrite(message, reload) {
  // The mutation has committed. A separate read can require a fresh session.
  status(message);
  try {
    await reload();
  } catch (error) {
    throw Error(message + ' ' + error.message);
  }
  status(message);
}

action($('create-table'), 'submit', async () => {
  const table = await api('/v1/tables', 'POST', { name: $('table-name').value.trim() });
  $('table-name').value = '';
  localStorage.setItem('pims.table.' + host, table.id);
  await refreshAfterWrite('Table created.', () => refresh(table.id));
});
action($('add-field'), 'submit', async () => {
  const id = active.id;
  await api('/v1/tables/' + id + '/fields', 'POST', { name: $('field-name').value.trim() });
  await refreshAfterWrite('Field added.', () => openTable(id));
});

action($('delete-table'), 'click', async () => {
  const table = active;
  if (!confirm('Permanently delete “' + table.name + '” and all its rows, fields, views and sharing grants?')) return;
  await api('/v1/tables/' + table.id, 'DELETE');
  if (!token) return;
  if (active?.id === table.id) {
    active = null;
    $('detail').hidden = true;
    localStorage.removeItem('pims.table.' + host);
  }
  await refreshAfterWrite('Table deleted.', () => refresh());
});

function renderRows(table, rows) {
  const grid = $('grid');
  grid.replaceChildren();
  if (!table.fields.length && !rows.length) {
    const tr = grid.insertRow();
    tr.insertCell().textContent = 'This table has no fields yet.';
    return;
  }
  const owner = table.access === 'owner';
  const head = grid.createTHead().insertRow();
  if (!table.fields.length) head.append(node('th', 'Row'));
  for (const field of table.fields) head.append(node('th', field.name));
  if (owner) head.append(node('th', 'Actions'));
  const body = grid.createTBody();
  function rowEditor(row, index) {
    const tr = body.insertRow(),
      inputs = new Map();
    if (!table.fields.length) tr.insertCell().textContent = String(index + 1);
    for (const field of table.fields) {
      const td = tr.insertCell(),
        value = row?.values[field.id] ?? '';
      if (!owner) {
        td.textContent = value;
        continue;
      }
      const input = node('input');
      input.value = value;
      input.maxLength = 65536;
      input.setAttribute('aria-label', row ? field.name + ' row ' + (index + 1) : 'New ' + field.name);
      inputs.set(field.id, input);
      td.append(input);
    }
    if (!owner) return;
    const button = node('button', row ? 'Save changes' : 'Add row');
    button.className = row ? 'secondary' : '';
    const actions = tr.insertCell();
    if (table.fields.length) actions.append(button);
    action(button, 'click', async () => {
      const values = {};
      for (const [id, input] of inputs) {
        if (!row || input.value !== (row.values[id] ?? '')) values[id] = input.value;
      }
      if (row && !Object.keys(values).length) return status('No edits to save.');
      const base = '/v1/tables/' + table.id + '/rows';
      await api(row ? base + '/' + row.id : base, row ? 'PATCH' : 'POST', { values });
      await refreshAfterWrite(row ? 'Changes saved.' : 'Row added.', () => openTable(table.id));
    });
    if (row) {
      const remove = node('button', 'Delete row');
      remove.className = 'delete';
      remove.setAttribute('aria-label', 'Delete row ' + (index + 1));
      actions.append(remove);
      action(remove, 'click', async () => {
        if (!confirm('Permanently delete row ' + (index + 1) + ' from “' + table.name + '”?')) return;
        await api('/v1/tables/' + table.id + '/rows/' + row.id, 'DELETE');
        if (active?.id === table.id) {
          await refreshAfterWrite('Row deleted.', () => openTable(table.id));
        }
      });
    }
  }
  rows.forEach(rowEditor);
  if (owner && table.fields.length) rowEditor(null, rows.length);
}

function renderGrants(table, grants) {
  $('grants').replaceChildren();
  for (const grant of grants) {
    const li = node('li'),
      revoke = node('button', 'Revoke');
    revoke.setAttribute('aria-label', 'Revoke ' + grant.subject);
    li.append(node('span', grant.subject), revoke);
    $('grants').append(li);
    action(revoke, 'click', async () => {
      await api('/v1/tables/' + table.id + '/grants/' + grant.id, 'DELETE');
      await refreshAfterWrite('Access revoked.', () => openTable(table.id));
    });
  }
}
action($('grant-form'), 'submit', async () => {
  const id = active.id;
  await api('/v1/tables/' + id + '/grants', 'PUT', { subject: $('recipient').value.trim() });
  await refreshAfterWrite('Read access granted.', () => openTable(id));
});
