const MAX_REVISION = 2_147_483_647;

const valid = value => Number.isInteger(value) && value >= 0 && value <= MAX_REVISION;

export function parseSchemaRevision(text) {
  if (typeof text !== 'string' || !/^(?:0|[1-9][0-9]{0,9})$/u.test(text)) return undefined;
  const revision = Number(text);
  return valid(revision) ? revision : undefined;
}

/** Unversioned clients and ambiguous declarations use the legacy schema. */
export function clientSchemaRevision(parameters) {
  const values = parameters?.getAll('schemaRevision');
  return values?.length === 1 ? parseSchemaRevision(values[0]) ?? 0 : 0;
}

/** The application owns this minimum. A failed lookup grants no write access. */
export function schemaRevisionPolicy(minimum) {
  if (typeof minimum !== 'function') {
    if (!valid(minimum)) throw new TypeError('minimumSchemaRevision must be a nonnegative revision or a synchronous lookup.');
    return () => minimum;
  }
  return documentName => {
    try {
      const revision = minimum(documentName);
      return valid(revision) ? revision : Infinity;
    } catch {
      return Infinity;
    }
  };
}
