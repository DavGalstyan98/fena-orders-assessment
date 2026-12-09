import pg from 'pg';

/** Finds the PostgreSQL error in a (possibly ORM-wrapped) error chain. */
export function findDatabaseError(error: unknown): pg.DatabaseError | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current instanceof Error; depth++) {
    if (current instanceof pg.DatabaseError) return current;
    current = current.cause;
  }
  return undefined;
}

/** Asserts the promise rejects because of the named constraint (any constraint error code). */
export async function violatedConstraint(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error: unknown) {
    const dbError = findDatabaseError(error);
    if (dbError?.constraint) return dbError.constraint;
    throw error;
  }
  throw new Error('expected a constraint violation, but the operation succeeded');
}
