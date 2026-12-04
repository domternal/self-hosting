import assert from 'node:assert/strict';
import test from 'node:test';
import { SQLite } from '@hocuspocus/extension-sqlite';
import * as Y from 'yjs';
import { createCollabServer } from '../src/create-server.mjs';
import { createRestServer } from '../src/rest.mjs';
import { clientSchemaRevision, parseSchemaRevision, schemaRevisionPolicy } from '../src/schema-revision.mjs';
import { connect, waitFor } from './fixtures/seed-client.mjs';

test('only canonical schema revisions declare compatibility', () => {
  for (const raw of ['-1', '00', ' 2', '2 ', '1e2', '1.0', '2147483648', '2\n', '']) {
    assert.equal(parseSchemaRevision(raw), undefined, JSON.stringify(raw));
    assert.equal(clientSchemaRevision(new URLSearchParams({ schemaRevision: raw })), 0);
  }
  assert.equal(parseSchemaRevision('2147483647'), 2147483647);
  assert.equal(clientSchemaRevision(new URLSearchParams('schemaRevision=2&schemaRevision=2')), 0);
  assert.throws(() => schemaRevisionPolicy(-1), TypeError);
  assert.equal(schemaRevisionPolicy(() => undefined)('paper'), Infinity);
  assert.equal(schemaRevisionPolicy(() => { throw new Error('offline'); })('paper'), Infinity);
});

test('an active rolling upgrade preserves shared list labels across sync, offline reconnect, restore and REST', { timeout: 25_000 }, async t => {
  let minimum = 0;
  const tokens = new Set(['writer']);
  const viewers = new Set(['viewer']);
  const access = { tokens, readOnlyTokens: viewers, authorizeDocument: ({ documentName }) => documentName !== 'private' };
  const server = createCollabServer({ port: 0, host: '127.0.0.1', database: ':memory:', quiet: true, seed: null,
    minimumSchemaRevision: name => name === 'paper' ? minimum : 0, ...access });
  const rest = createRestServer({ collabServer: server, ...access });
  const clients = [];
  t.after(async () => {
    for (const client of clients) await client.close();
    for (const document of new Set(clients.map(client => client.document))) document.destroy();
    if (rest.listening) await new Promise(resolve => rest.close(resolve));
    const persistence = server.hocuspocus.configuration.extensions.find(extension => extension instanceof SQLite);
    await server.destroy();
    persistence.db.close();
  });
  await server.listen();
  await new Promise(resolve => rest.listen(0, '127.0.0.1', resolve));
  async function client(token, parameters, documentName = 'paper', document) {
    const peer = await connect({ port: server.address.port, documentName, token, parameters, document });
    clients.push(peer);
    return peer;
  }
  const request = (query, init) => fetch(`http://127.0.0.1:${rest.address().port}/documents/paper${query}`,
    { ...init, headers: { authorization: 'Bearer writer', 'content-type': 'application/json' } });
  const current = { schemaRevision: '2' };
  const old = await client('writer');
  const writer = await client('writer', current);
  await Promise.all([old.synced(), writer.synced()]);
  assert.equal(old.status.scope, 'read-write');
  const list = new Y.XmlElement('orderedList');
  writer.document.getXmlFragment('default').push([list]);
  list.setAttribute('listStyleType', 'lower-roman');
  writer.sendUpdate(Y.encodeStateAsUpdate(writer.document));
  await waitFor('initial list on old client', () => old.document.getXmlFragment('default').length === 1);
  const offline = await client('writer');
  await offline.synced();
  await offline.close();
  const offlineList = offline.document.getXmlFragment('default').get(0);
  offlineList.removeAttribute('listStyleType');

  minimum = 2;
  const label = { kind: 'counter', format: 'lower-roman', prefix: 'Section ', suffix: ')' };
  list.setAttribute('listLabel', label);
  writer.sendUpdate(Y.encodeStateAsUpdate(writer.document));
  const oldList = old.document.getXmlFragment('default').get(0);
  await waitFor('old reader receives the label and new scope', () => old.status.scope === 'readonly' && oldList.hasAttribute('listLabel'));
  oldList.removeAttribute('listLabel');
  const stale = Y.encodeStateAsUpdate(old.document);
  old.sendUpdate(stale);
  await waitFor('old update refusal', () => old.status.rejectedUpdates > 0);
  const restore = 'domternal:restore:v1:';
  old.sendStateless(restore + JSON.stringify({ id: 'old-restore' }));
  await waitFor('old restore refusal', () => old.status.stateless.includes(restore + JSON.stringify({ id: 'old-restore', status: 'denied' })));
  const reconnected = await client('writer', undefined, 'paper', offline.document);
  await waitFor('offline sync refusal', () => reconnected.status.scope === 'readonly' && reconnected.status.rejectedUpdates > 0);
  const post = { method: 'POST', body: JSON.stringify({ update: Buffer.from(stale).toString('base64') }) };
  assert.equal((await request('/update', post)).status, 409);
  assert.equal((await request('/update?schemaRevision=1', post)).status, 409);
  const accepted = { ...post, body: JSON.stringify({ update: Buffer.from(Y.encodeStateAsUpdate(writer.document)).toString('base64') }) };
  assert.equal((await request('/update?schemaRevision=2', accepted)).status, 200);
  const reader = await client('viewer', current);
  await reader.synced();
  assert.equal(reader.status.scope, 'readonly');
  assert.deepEqual(reader.document.getXmlFragment('default').get(0).getAttribute('listLabel'), label);
  assert.equal(reader.document.getXmlFragment('default').get(0).getAttribute('listStyleType'), 'lower-roman');
  const stored = await (await request('')).json();
  assert.deepEqual(stored.content.content[0].attrs.listLabel, label);
  const other = await client('writer', undefined, 'another-paper');
  await other.synced();
  assert.equal(other.status.scope, 'read-write');
  const denied = await client('writer', current, 'private');
  await assert.rejects(denied.synced(), /permission-denied/u);
});

test('raising the required revision during a REST document load leaves the transaction read-only', async t => {
  const document = new Y.Doc();
  let minimum = 0;
  let closedContext;
  const collabServer = {
    acceptsSchemaRevision: (_name, revision) => revision >= minimum,
    hocuspocus: { async openDirectConnection(_name, context) {
      minimum = 2;
      return { transact: callback => document.transact(() => callback(document)), disconnect() { closedContext = context; } };
    } },
  };
  const rest = createRestServer({ collabServer, tokens: new Set(['writer']), authorizeDocument: () => true });
  t.after(async () => { await new Promise(resolve => rest.close(resolve)); document.destroy(); });
  await new Promise(resolve => rest.listen(0, '127.0.0.1', resolve));
  const response = await fetch(`http://127.0.0.1:${rest.address().port}/documents/new/update?schemaRevision=1`, {
    method: 'POST', headers: { authorization: 'Bearer writer' },
    body: JSON.stringify({ update: Buffer.from(Y.encodeStateAsUpdate(document)).toString('base64') }),
  });
  assert.equal(response.status, 409);
  assert.deepEqual(closedContext, { rest: true, restRead: true });
  assert.deepEqual([...Y.encodeStateAsUpdate(document)], [0, 0]);
});
