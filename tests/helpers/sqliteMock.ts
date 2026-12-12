import { DatabaseSync } from "node:sqlite";
import type { SqlCursorLike, SqlStorageLike, SqlValue } from "../../src/do/workspaceStore";

export function createNodeSqliteStorage(): SqlStorageLike {
  const db = new DatabaseSync(":memory:");
  return {
    exec<T extends Record<string, SqlValue> = Record<string, SqlValue>>(
      query: string,
      ...bindings: SqlValue[]
    ): SqlCursorLike<T> {
      const trimmed = query.trim();
      if (bindings.length === 0 && !/^(?:SELECT|INSERT\s+.*\s+RETURNING)\b/i.test(trimmed)) {
        db.exec(trimmed);
        return { toArray: () => [] };
      }
      const stmt = db.prepare(trimmed);
      const safeParams = bindings.map((b) =>
        b instanceof ArrayBuffer ? new Uint8Array(b) : b
      );
      if (/^\s*SELECT\b/i.test(trimmed) || /\bRETURNING\b/i.test(trimmed)) {
        const rows = stmt.all(...safeParams) as unknown as T[];
        return { toArray: () => rows };
      }
      stmt.run(...safeParams);
      return { toArray: () => [] };
    },
  };
}
