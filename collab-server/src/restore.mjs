import * as Y from 'yjs';

const PREFIX = 'domternal:restore:v1:';

/** Handle a conditional document update on the authenticated document's owning server. */
export async function handleRestore({ document, connection, payload }) {
  if (!payload.startsWith(PREFIX)) return;
  let request;
  try {
    request = JSON.parse(payload.slice(PREFIX.length));
  } catch {
    return;
  }
  if (typeof request?.id !== 'string' || request.id.length > 128) return;
  const reply = (status) => connection.sendStateless(PREFIX + JSON.stringify({ id: request.id, status }));
  if (connection.readOnly) return reply('denied');
  if (typeof request.base !== 'string' || typeof request.update !== 'string') return reply('invalid');
  let update;
  const scratch = new Y.Doc();
  try {
    const base = Y.decodeSnapshot(Buffer.from(request.base, 'base64'));
    if (!Y.equalSnapshots(base, Y.snapshot(document))) return reply('conflict');
    update = Buffer.from(request.update, 'base64');
    Y.applyUpdate(scratch, Y.encodeStateAsUpdate(document));
    Y.applyUpdate(scratch, update);
    if (scratch.store.pendingStructs || scratch.store.pendingDs ||
        scratch.getMap('dm-version-ops').get('revision') !== request.id) return reply('invalid');
  } catch {
    return reply('invalid');
  } finally {
    scratch.destroy();
  }
  // The comparison and update share one synchronous turn. Acknowledge before
  // observers broadcast so the initiator can record its own edit for Undo.
  document.transact(() => {
    Y.applyUpdate(document, update);
    reply('applied');
  }, { source: 'connection', connection });
}
