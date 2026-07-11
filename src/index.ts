#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import path from "path";
import { fileURLToPath } from "url";
import { initDb, runQuery } from "./db.js";

/**
 * MHTL Warehouse MCP server.
 *
 * Exposes the local DuckDB warehouse (data/mock.duckdb) — a mock lending
 * warehouse with DMS (loan servicing) and LOS (loan origination) tables — to an
 * MCP client such as Claude Desktop. The headline capability is
 * `customer_insights`, which turns a request like "get the insights of the
 * customer Max" into a structured profile: contracts, delinquency, recent
 * collection notes and loan applications.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");


process.chdir(PROJECT_ROOT);

// Resolve the warehouse. Default sits next to the project (../data relative to
// the compiled dist/ folder); overridable via env for other deployments.
const DB_PATH = process.env.WAREHOUSE_DB_PATH
  ? path.resolve(process.env.WAREHOUSE_DB_PATH)
  : path.resolve(PROJECT_ROOT, "data", "mock.duckdb");

initDb(DB_PATH);

const server = new McpServer({
  name: "mhtl-warehouse",
  version: "1.0.0",
});

// --- Helpers ---------------------------------------------------------------

function jsonContent(data: unknown) {
  return {
    content: [
      { type: "text" as const, text: JSON.stringify(data, null, 2) },
    ],
  };
}

function errorContent(message: string) {
  return {
    isError: true,
    content: [{ type: "text" as const, text: message }],
  };
}

/** Reject anything that is not a single read-only SELECT / WITH statement. */
function assertReadOnly(sql: string): void {
  const cleaned = sql
    .replace(/--[^\n]*/g, " ") // line comments
    .replace(/\/\*[\s\S]*?\*\//g, " ") // block comments
    .trim();
  if (cleaned.length === 0) throw new Error("Empty query.");
  // Disallow multiple statements (allow a single trailing semicolon).
  if (cleaned.replace(/;\s*$/, "").includes(";")) {
    throw new Error("Only a single SQL statement is allowed.");
  }
  const first = cleaned.split(/\s+/)[0].toLowerCase();
  if (first !== "select" && first !== "with") {
    throw new Error(
      "Only read-only SELECT / WITH queries are allowed on this warehouse."
    );
  }
  const forbidden =
    /\b(insert|update|delete|drop|alter|create|attach|copy|install|load|pragma|call|export|import|set|update|truncate)\b/i;
  if (forbidden.test(cleaned)) {
    throw new Error("Query contains a forbidden (non read-only) keyword.");
  }
}

// --- Tool: list_tables -----------------------------------------------------

server.registerTool(
  "list_tables",
  {
    title: "List warehouse tables",
    description:
      "List all tables and views in the warehouse with their row counts. Use this first to discover what data is available.",
    inputSchema: {},
  },
  async () => {
    try {
      const tables = await runQuery(
        `SELECT table_name, table_type
         FROM information_schema.tables
         WHERE table_schema = 'main'
         ORDER BY table_name`
      );
      const withCounts = [];
      for (const t of tables) {
        const name = String(t.table_name);
        const [{ n }] = await runQuery(
          `SELECT COUNT(*) AS n FROM main.${quoteIdent(name)}`
        );
        withCounts.push({ table: name, type: t.table_type, rows: n });
      }
      return jsonContent(withCounts);
    } catch (e) {
      return errorContent(errMsg(e));
    }
  }
);

// --- Tool: describe_table --------------------------------------------------

server.registerTool(
  "describe_table",
  {
    title: "Describe a table",
    description:
      "Return the column names and data types for a given table or view. Use this to learn the schema before writing a query.",
    inputSchema: {
      table: z.string().describe("Table or view name, e.g. 'dms_customer'"),
    },
  },
  async ({ table }) => {
    try {
      const cols = await runQuery(
        `SELECT column_name, data_type, is_nullable
         FROM information_schema.columns
         WHERE table_schema = 'main' AND table_name = ?
         ORDER BY ordinal_position`,
        [table]
      );
      if (cols.length === 0) {
        return errorContent(
          `No table named '${table}'. Use list_tables to see available tables.`
        );
      }
      return jsonContent({ table, columns: cols });
    } catch (e) {
      return errorContent(errMsg(e));
    }
  }
);

// --- Tool: query -----------------------------------------------------------

server.registerTool(
  "query",
  {
    title: "Run a read-only SQL query",
    description:
      "Execute a read-only SELECT/WITH SQL query against the DuckDB warehouse and return the rows. " +
      "Tables live in the 'main' schema (e.g. dms_customer, dms_contract, dms_contact_note, los_loan_app). " +
      "A LIMIT is applied automatically if you omit one. Use ? placeholders with the `params` array for values.",
    inputSchema: {
      sql: z.string().describe("A single read-only SELECT or WITH statement."),
      params: z
        .array(z.union([z.string(), z.number(), z.boolean(), z.null()]))
        .optional()
        .describe("Positional parameters bound to ? placeholders in the SQL."),
      max_rows: z
        .number()
        .int()
        .positive()
        .max(5000)
        .optional()
        .describe("Maximum rows to return (default 200)."),
    },
  },
  async ({ sql, params, max_rows }) => {
    try {
      assertReadOnly(sql);
      const limit = max_rows ?? 200;
      const wrapped = /\blimit\b/i.test(sql)
        ? sql
        : `SELECT * FROM (${sql.replace(/;\s*$/, "")}) AS _q LIMIT ${limit}`;
      const rows = await runQuery(wrapped, params ?? []);
      return jsonContent({ row_count: rows.length, rows });
    } catch (e) {
      return errorContent(errMsg(e));
    }
  }
);

// --- Tool: find_customer ---------------------------------------------------

server.registerTool(
  "find_customer",
  {
    title: "Find a customer by name",
    description:
      "Search customers by (partial) first name, last name, or customer id. Returns matching customers with their internal oid — pass that oid (or the name) to customer_insights.",
    inputSchema: {
      name: z
        .string()
        .describe(
          "Full or partial name, e.g. 'Max', 'Khamla Sengdara', or a customer id like 'C500004'."
        ),
      limit: z.number().int().positive().max(50).optional(),
    },
  },
  async ({ name, limit }) => {
    try {
      const rows = await findCustomers(name, limit ?? 20);
      if (rows.length === 0) {
        return jsonContent({
          matches: [],
          note: `No customer matched '${name}'.`,
        });
      }
      return jsonContent({ match_count: rows.length, matches: rows });
    } catch (e) {
      return errorContent(errMsg(e));
    }
  }
);

// --- Tool: customer_insights ----------------------------------------------

server.registerTool(
  "customer_insights",
  {
    title: "Get insights for a customer",
    description:
      "Given a customer name or id, return a consolidated insight profile: identity, all contracts, " +
      "delinquency/NPL summary, outstanding & overdue balances, recent collection contact notes, and loan applications. " +
      "This is the tool for requests like 'get the insights of the customer Max'.",
    inputSchema: {
      customer: z
        .string()
        .describe(
          "Customer name (full or partial), customer id (e.g. 'C500004'), or numeric oid."
        ),
      notes_limit: z
        .number()
        .int()
        .positive()
        .max(50)
        .optional()
        .describe("How many recent contact notes to include (default 10)."),
    },
  },
  async ({ customer, notes_limit }) => {
    try {
      const matches = await findCustomers(customer, 10);
      if (matches.length === 0) {
        return jsonContent({
          found: false,
          note: `No customer matched '${customer}'. Try find_customer with a different spelling.`,
        });
      }
      if (matches.length > 1) {
        return jsonContent({
          found: true,
          ambiguous: true,
          note: `Multiple customers matched '${customer}'. Specify which one (by oid or customer id) and re-run.`,
          matches,
        });
      }
      const profile = await buildInsights(
        matches[0],
        notes_limit ?? 10
      );
      return jsonContent(profile);
    } catch (e) {
      return errorContent(errMsg(e));
    }
  }
);

// --- Insight building blocks ----------------------------------------------

interface CustomerMatch {
  oid: number;
  customerid: string;
  prefix: unknown;
  firstname: unknown;
  lastname: unknown;
  provincename: unknown;
  telephone1: unknown;
}

async function findCustomers(
  term: string,
  limit: number
): Promise<CustomerMatch[]> {
  const trimmed = term.trim();
  const like = `%${trimmed.toLowerCase()}%`;
  const rows = await runQuery(
    `SELECT oid, customerid, prefix, firstname, lastname, provincename, telephone1
     FROM dms_customer
     WHERE lower(firstname) LIKE ?
        OR lower(lastname) LIKE ?
        OR lower(firstname || ' ' || lastname) LIKE ?
        OR lower(customerid) = ?
        OR CAST(oid AS VARCHAR) = ?
     ORDER BY firstname, lastname
     LIMIT ?`,
    [like, like, like, trimmed.toLowerCase(), trimmed, limit]
  );
  return rows as unknown as CustomerMatch[];
}

async function buildInsights(cust: CustomerMatch, notesLimit: number) {
  const oid = String(cust.oid);

  const contracts = await runQuery(
    `SELECT contractid, branch, productgroup, brand, model,
            contractdate, installment, outstandingamt, overdueamt,
            ondueamt, totaldpd, dpdcode, duestatus, contractstatus,
            billcode, lastpaiddate
     FROM dms_contract
     WHERE customer = ?
     ORDER BY outstandingamt DESC`,
    [oid]
  );

  const contractIds = contracts.map((c) => String(c.contractid));

  // Portfolio summary.
  const summary = await runQuery(
    `SELECT
       COUNT(*)                              AS contracts,
       COALESCE(SUM(outstandingamt), 0)      AS total_outstanding,
       COALESCE(SUM(overdueamt), 0)          AS total_overdue,
       COALESCE(MAX(totaldpd), 0)            AS max_dpd,
       COALESCE(MAX(dpdcode), 0)             AS max_dpd_code,
       SUM(CASE WHEN dpdcode >= 4 THEN 1 ELSE 0 END) AS npl_contracts
     FROM dms_contract
     WHERE customer = ?`,
    [oid]
  );

  // Recent collection notes across all of this customer's contracts.
  let recentNotes: unknown[] = [];
  if (contractIds.length > 0) {
    const placeholders = contractIds.map(() => "?").join(", ");
    recentNotes = await runQuery(
      `SELECT contract, notedate, followstatusname, followsubstatusname,
              amountpaid, appointnewdate, appointamounttopay, note, username
       FROM dms_contact_note
       WHERE contract IN (${placeholders})
       ORDER BY notedate DESC
       LIMIT ?`,
      [...contractIds, notesLimit]
    );
  }

  // Loan applications (LOS). DMS and LOS customer ids share their last 5
  // digits 1:1 (C500123 <-> L100123), so we can link precisely by id suffix.
  const loanApps = await runQuery(
    `SELECT la.seq, la.createdate, la.branddesc, la.modeldes, la.loanamount,
            la.term, la.installment, la.resultname, la.contno
     FROM los_loan_app la
     JOIN los_customer lc ON la.cuscodecust = lc.cuscod
     WHERE right(lc.cuscod, 5) = right(?, 5)
     ORDER BY la.createdate DESC
     LIMIT 20`,
    [cust.customerid]
  );

  const s = summary[0] ?? {};
  return {
    found: true,
    customer: {
      oid: cust.oid,
      customer_id: cust.customerid,
      name: [cust.prefix, cust.firstname, cust.lastname]
        .filter(Boolean)
        .join(" "),
      province: cust.provincename,
      telephone: cust.telephone1,
    },
    portfolio_summary: {
      contracts: s.contracts ?? 0,
      total_outstanding: s.total_outstanding ?? 0,
      total_overdue: s.total_overdue ?? 0,
      max_days_past_due: s.max_dpd ?? 0,
      max_dpd_bucket: s.max_dpd_code ?? 0,
      npl_contracts: s.npl_contracts ?? 0,
      is_npl: Number(s.npl_contracts ?? 0) > 0,
    },
    contracts,
    recent_contact_notes: recentNotes,
    loan_applications: loanApps,
  };
}

// --- Small utils -----------------------------------------------------------

function quoteIdent(name: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new Error(`Unsafe identifier: ${name}`);
  }
  return `"${name}"`;
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

// --- Boot ------------------------------------------------------------------

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // stderr is safe for logging; stdout is reserved for the MCP protocol.
  console.error(`mhtl-warehouse MCP server running (db: ${DB_PATH})`);
}

main().catch((err) => {
  console.error("Fatal error starting MCP server:", err);
  process.exit(1);
});
