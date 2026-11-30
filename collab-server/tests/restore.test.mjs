import assert from 'node:assert/strict';
import test from 'node:test';
import * as Y from 'yjs';
import { handleRestore } from '../src/restore.mjs';

const prefix = 'domternal:restore:v1:';

function proposal(doc, id, text) {
  const copy = new Y.Doc();
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
  const vector = Y.encodeStateVector(copy);
  const content = copy.getText('content');
  content.delete(0, content.length);
  content.insert(0, text);
  copy.getMap('dm-version-ops').set('revision', id);
  const base = Buffer.from(Y.encodeSnapshot(Y.snapshot(doc))).toString('base64');
  const update = Buffer.from(Y.encodeStateAsUpdate(copy, vector)).toString('base64');
  copy.destroy();
  return prefix + JSON.stringify({ id, base, update });
}

test('only commits one restore from a common base, then accepts a fresh retry', async () => {
  const document = new Y.Doc();
  document.getText('content').insert(0, 'original');
  const events = [];
  const connection = { readOnly: false, sendStateless: (reply) => events.push(JSON.parse(reply.slice(prefix.length)).status) };
  document.on('update', () => events.push('broadcast'));
  const send = (payload) => handleRestore({ document, connection, payload });
  const a = proposal(document, 'a', 'Alpha');
  const b = proposal(document, 'b', 'Beta');
  await Promise.all([send(a), send(b)]);
  assert.deepEqual(events, ['applied', 'broadcast', 'conflict']);
  assert.equal(document.getText('content').toString(), 'Alpha');
  await send(proposal(document, 'retry', 'Beta'));
  assert.equal(document.getText('content').toString(), 'Beta');
  document.destroy();
});

test('refuses stale delete sets and read-only connections without changing content', async () => {
  const document = new Y.Doc();
  const content = document.getText('content');
  content.insert(0, 'ABC');
  const payload = proposal(document, 'a', 'Alpha');
  content.delete(1, 1);
  const replies = [];
  const connection = { readOnly: false, sendStateless: (reply) => replies.push(JSON.parse(reply.slice(prefix.length)).status) };
  await handleRestore({ document, connection, payload });
  connection.readOnly = true;
  await handleRestore({ document, connection, payload: proposal(document, 'b', 'Beta') });
  assert.deepEqual(replies, ['conflict', 'denied']);
  assert.equal(content.toString(), 'AC');
  document.destroy();
});
