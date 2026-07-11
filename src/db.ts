import { DuckDBInstance, type DuckDBConnection } from "@duckdb/node-api";

/**
 * Thin, read-only wrapper around the local DuckDB warehouse (data/mock.duckdb).
 *
 * A single connection is opened lazily and reused for the lifetime of the
 * process. The database is opened in READ_ONLY mode so the MCP server can never
 * mutate the warehouse, regardless of what SQL a caller sends.
 */

let connPromise: Promise<DuckDBConnection> | null = null;

export function initDb(dbPath: string): void {
  if (connPromise) return;
  connPromise = (async () => {
    const instance = await DuckDBInstance.create(dbPath, {
      access_mode: "READ_ONLY",
    });
    return instance.connect();
  })();
}

async function getConn(): Promise<DuckDBConnection> {
  if (!connPromise) {
    throw new Error("Database not initialised. Call initDb() first.");
  }
  return connPromise;
}

/** Convert DuckDB values into JSON-serialisable primitives. */
function normalize(value: unknown): unknown {
  if (typeof value === "bigint") {
    // Keep integers precise but JSON-safe.
    return value >= BigInt(Number.MIN_SAFE_INTEGER) &&
      value <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(value)
      : value.toString();
  }
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === "object") {
    // DuckDB temporal values arrive as small structs; render them readably.
    const v = value as Record<string, unknown>;
    if ("micros" in v && typeof v.micros === "bigint") {
      return new Date(Number(v.micros / 1000n)).toISOString();
    }
    if ("days" in v && typeof v.days === "number") {
      return new Date(v.days * 86_400_000).toISOString().slice(0, 10);
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = normalize(v);
    }
    return out;
  }
  return value;
}

export type Row = Record<string, unknown>;

/**
 * Run a query and return normalised row objects. Parameters are bound
 * positionally (DuckDB `?` placeholders) via the driver's prepared-statement
 * path, which safely avoids SQL injection.
 */
export async function runQuery(
  sql: string,
  params: unknown[] = []
): Promise<Row[]> {
  const conn = await getConn();
  const result =
    params.length > 0
      ? await conn.run(sql, params as any)
      : await conn.run(sql);
  const rows = (await result.getRowObjects()) as Row[];
  return rows.map((r) => normalize(r) as Row);
}
