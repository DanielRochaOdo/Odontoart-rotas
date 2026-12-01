import type { Pool, PoolClient } from "pg";

const runTransaction = async <T>(
  database: Pool,
  beginStatement: string,
  failureMessage: string,
  operation: (client: PoolClient) => Promise<T>,
): Promise<T> => {
  const client = await database.connect();
  let transactionOpen = false;

  try {
    await client.query(beginStatement);
    transactionOpen = true;
    const result = await operation(client);
    await client.query("COMMIT");
    transactionOpen = false;
    return result;
  } catch (error) {
    if (transactionOpen) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], `${failureMessage} and its transaction could not be rolled back`);
      }
    }
    throw error;
  } finally {
    client.release();
  }
};

export const withTransaction = <T>(database: Pool, operation: (client: PoolClient) => Promise<T>) =>
  runTransaction(database, "BEGIN", "Database operation failed", operation);

export const withReadOnlySnapshot = <T>(database: Pool, operation: (client: PoolClient) => Promise<T>) =>
  runTransaction(database, "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY", "Read-only database operation failed", operation);

export const withRepeatableReadTransaction = <T>(database: Pool, operation: (client: PoolClient) => Promise<T>) =>
  runTransaction(database, "BEGIN ISOLATION LEVEL REPEATABLE READ", "Database operation failed", operation);
