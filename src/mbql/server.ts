/**
 * Query-builder (MBQL) tools, registered on the main server as mbql_*.
 *
 * Four tools — describe_schema, run_query, save_query, run_saved_query — that
 * read data and save questions through the query builder only. No SQL, no
 * deletes, no admin endpoints. Every call is written to the audit log.
 */

import { appendFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { loadMbqlConfig, type MbqlConfig } from "./config.js";
import { ToolError, closestNames } from "./errors.js";
import { GatewayError, MetabaseGateway } from "./gateway.js";
import {
  compileQuery,
  parseQueryInput,
  QUERY_EXAMPLE,
  type LegacyMbql,
  type QueryInput,
  type SchemaIndex,
  type SchemaTable,
  type SourceCard,
} from "./translate.js";

// ---------------------------------------------------------------------------
// Metabase response shapes (only what is read)
// ---------------------------------------------------------------------------

interface MbField {
  id: number;
  name: string;
  display_name?: string;
  base_type: string;
  semantic_type?: string | null;
  description?: string | null;
  fk_target_field_id?: number | null;
  visibility_type?: string;
}
interface MbTable {
  id: number;
  name: string;
  schema?: string | null;
  display_name?: string;
  description?: string | null;
  visibility_type?: string | null;
  fields?: MbField[];
}
interface MbMetadata {
  id: number;
  name: string;
  engine?: string;
  tables?: MbTable[];
}
interface MbDatabase {
  id: number;
  name: string;
  engine?: string;
}
interface MbCard {
  id: number;
  name: string;
  type?: string;
  database_id?: number | null;
  collection_id?: number | null;
  dataset_query?: Record<string, unknown>;
  result_metadata?: Array<{ name: string; base_type?: string; display_name?: string }> | null;
  parameters?: Array<{ id: string; slug?: string; name?: string; type?: string; target?: unknown }>;
}
interface MbDataset {
  status?: string;
  error?: string;
  error_type?: string;
  row_count?: number;
  data?: {
    cols?: Array<{ name: string; display_name?: string; base_type?: string }>;
    rows?: unknown[][];
  };
}

const DISPLAYS = ["table", "bar", "line", "area", "pie", "scalar", "row", "combo", "funnel", "progress", "gauge", "map", "scatter", "waterfall", "pivot", "smartscalar"] as const;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** True when a card's stored query is native SQL (legacy or pMBQL stages). */
export function isNativeCard(card: MbCard): boolean {
  const dq = card.dataset_query ?? {};
  if (dq["type"] === "native" || "native" in dq) return true;
  const stages = dq["stages"];
  return Array.isArray(stages) && stages.some((s) => (s as Record<string, unknown>)?.["lib/type"] === "mbql.stage/native");
}

function metabaseMessage(body: unknown): string | undefined {
  if (typeof body === "string") return body.slice(0, 2000) || undefined;
  if (body && typeof body === "object") {
    const b = body as Record<string, unknown>;
    if (typeof b["message"] === "string") return b["message"];
    if (typeof b["error"] === "string") return b["error"];
    if (b["errors"]) return JSON.stringify(b["errors"]).slice(0, 2000);
  }
  return undefined;
}

function isPermissionFailure(text: string | undefined, errorType?: string): boolean {
  return /permission/i.test(errorType ?? "") || /do(es)? not have permissions?|missing.*permission/i.test(text ?? "");
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

export interface MbqlServerOptions {
  baseUrl?: string;
  apiKey?: string;
  sessionToken?: string;
  config?: MbqlConfig;
  /** Overrides for tests. */
  retryDelayMs?: number;
  audit?: (entry: Record<string, unknown>) => void;
}

/** Standalone server with only the MBQL tools (used by tests). */
export function createMbqlServer(options: MbqlServerOptions = {}): McpServer {
  const server = new McpServer({ name: "metabase-mbql", version: "0.1.0" }, { instructions: MBQL_INSTRUCTIONS });
  registerMbqlTools(server, options);
  return server;
}

/**
 * Registers the mbql_* tools on an existing server. They act with the same
 * credentials as the rest of the server (API key or per-user session), so
 * Metabase decides per user what they can query; for users without native
 * permissions these are the tools that work.
 */
export function registerMbqlTools(server: McpServer, options: MbqlServerOptions = {}): void {
  const config = options.config ?? loadMbqlConfig();
  // Built on first use, like MetabaseClient in the other tools: the server can
  // start (and list tools) before credentials are configured.
  let gwInstance: MetabaseGateway | undefined;
  const gw = (): MetabaseGateway => {
    if (!gwInstance) {
      const baseUrl = options.baseUrl ?? process.env["METABASE_URL"];
      if (!baseUrl) throw new Error("METABASE_URL is required");
      const sessionToken = options.sessionToken;
      gwInstance = new MetabaseGateway({
        baseUrl,
        sessionToken,
        apiKey: sessionToken ? undefined : (options.apiKey ?? process.env["METABASE_API_KEY"]),
        timeoutMs: config.timeoutMs,
        retryDelayMs: options.retryDelayMs,
      });
    }
    return gwInstance;
  };
  const redact = (text: string): string => (gwInstance ? gwInstance.redact(text) : text);
  const siteUrl = (config.siteUrl ?? options.baseUrl ?? process.env["METABASE_URL"] ?? "").replace(/\/$/, "");

  const writeAudit =
    options.audit ??
    ((entry: Record<string, unknown>) => {
      const line = redact(JSON.stringify(entry));
      if (config.auditLogPath) {
        try {
          appendFileSync(config.auditLogPath, line + "\n");
          return;
        } catch (err) {
          console.error(`[mbql-audit] cannot write ${config.auditLogPath}: ${(err as Error).message}`);
        }
      }
      console.error(`[mbql-audit] ${line}`);
    });

  // ---- caches ------------------------------------------------------------------

  const schemaCache = new Map<number, { at: number; index: SchemaIndex; name: string; engine?: string }>();
  let dbListCache: { at: number; dbs: MbDatabase[] } | undefined;

  const fresh = (at: number): boolean => Date.now() - at < config.schemaCacheTtlMs;

  async function allowedDatabases(): Promise<MbDatabase[]> {
    if (!dbListCache || !fresh(dbListCache.at)) {
      const raw = await gw().get<{ data?: MbDatabase[] } | MbDatabase[]>("/api/database");
      const list = Array.isArray(raw) ? raw : (raw.data ?? []);
      dbListCache = { at: Date.now(), dbs: list };
    }
    return dbListCache.dbs.filter((d) => dbAllowed(d.id));
  }

  const dbAllowed = (id: number): boolean => config.allowedDatabaseIds.size === 0 || config.allowedDatabaseIds.has(id);

  function forbiddenDb(path: string): ToolError {
    return new ToolError("forbidden", "This database is not available to the tool.", "Call describe_schema without arguments to list available databases.", path);
  }

  async function resolveDatabaseId(ref: string | number, path: string): Promise<number> {
    if (typeof ref === "number" || /^\d+$/.test(ref)) {
      const id = Number(ref);
      if (!dbAllowed(id)) throw forbiddenDb(path);
      return id;
    }
    const dbs = await allowedDatabases();
    const hit = dbs.find((d) => d.name.toLowerCase() === ref.toLowerCase());
    if (hit) return hit.id;
    const suggestions = closestNames(ref, dbs.map((d) => d.name));
    throw new ToolError("invalid_input", `Database "${ref}" not found among databases available to the tool.`, suggestions.length ? `Did you mean: ${suggestions.join(", ")}?` : undefined, path, { suggestions });
  }

  async function loadSchema(dbId: number): Promise<{ index: SchemaIndex; name: string; engine?: string }> {
    const cached = schemaCache.get(dbId);
    if (cached && fresh(cached.at)) return cached;
    const meta = await gw().get<MbMetadata>(`/api/database/${dbId}/metadata`);
    const hidden = config.hiddenFields;
    const tables: SchemaTable[] = (meta.tables ?? [])
      .filter((t) => !t.visibility_type)
      .map((t) => ({
        id: t.id,
        name: t.name,
        schema: t.schema ?? null,
        display_name: t.display_name,
        description: t.description ?? null,
        fields: (t.fields ?? [])
          .filter((f) => f.visibility_type !== "sensitive" && f.visibility_type !== "retired")
          .filter((f) => !hidden.has(`${t.name}.${f.name}`.toLowerCase()))
          .map((f) => ({
            id: f.id,
            name: f.name,
            display_name: f.display_name,
            base_type: f.base_type,
            semantic_type: f.semantic_type ?? null,
            description: f.description ?? null,
            fk_target_field_id: f.fk_target_field_id ?? null,
          })),
      }));
    const entry = { at: Date.now(), index: { databaseId: dbId, tables }, name: meta.name, engine: meta.engine };
    schemaCache.set(dbId, entry);
    return entry;
  }

  async function loadCard(cardId: number, path: string): Promise<MbCard> {
    try {
      return await gw().get<MbCard>(`/api/card/${cardId}`);
    } catch (err) {
      if (err instanceof GatewayError && err.status === 404) {
        throw new ToolError("invalid_input", `Card ${cardId} not found.`, undefined, path);
      }
      throw err;
    }
  }

  async function sourceCardFor(cardId: number, dbId: number): Promise<SourceCard> {
    const card = await loadCard(cardId, "query.source_card");
    if (card.database_id == null || !dbAllowed(card.database_id) || card.database_id !== dbId) {
      throw new ToolError("forbidden", `Card ${cardId} is not available to the tool in this database.`, undefined, "query.source_card");
    }
    const cols = (card.result_metadata ?? []).map((c) => ({ name: c.name, base_type: c.base_type ?? "type/*" }));
    if (cols.length === 0) {
      throw new ToolError("metabase_error", `Card ${cardId} has no column metadata yet.`, "Open/run the card in Metabase once so it gets result metadata.", "query.source_card");
    }
    return { id: cardId, columns: cols };
  }

  /** Validates + compiles agent input into MBQL with the effective limit. */
  async function build(raw: unknown, limit: (q: QueryInput) => number): Promise<{ q: QueryInput; mbql: LegacyMbql }> {
    const q = parseQueryInput(raw);
    const dbId = await resolveDatabaseId(q.database, "query.database");
    const { index } = await loadSchema(dbId);
    const sourceCard = q.source_card !== undefined ? await sourceCardFor(q.source_card, dbId) : undefined;
    const mbql = compileQuery(q, { schema: index, sourceCard, hiddenFields: config.hiddenFields }, limit(q));
    return { q, mbql };
  }

  /** Maps any failure to the {error} object, keeping the MBQL for metabase_error. */
  function toToolError(err: unknown, mbql?: unknown): ToolError {
    if (err instanceof ToolError) return err;
    if (err instanceof GatewayError) {
      switch (err.kind) {
        case "timeout":
          return new ToolError("timeout", err.message, "Narrow the filters or the date range, or reduce the number of groups.");
        case "blocked":
          return new ToolError("unsupported_feature", err.message);
        case "network":
          return new ToolError("metabase_error", "Metabase is unreachable.", "Retry later.");
        case "http": {
          const msg = metabaseMessage(err.body);
          if (err.status === 401) return new ToolError("forbidden", "The tool's credentials were rejected by Metabase.");
          if (err.status === 403 || isPermissionFailure(msg)) {
            return new ToolError("forbidden", "The tool has no permission for this data or action.");
          }
          return new ToolError("metabase_error", msg ? redact(msg) : err.message, "Check field types and operators against describe_schema.", undefined, mbql ? { mbql } : {});
        }
      }
    }
    return new ToolError("metabase_error", redact(err instanceof Error ? err.message : String(err)));
  }

  function failedDataset(res: MbDataset, mbql?: unknown): ToolError | undefined {
    if (res.status === undefined || res.status === "completed") return undefined;
    const msg = res.error ?? `Query finished with status ${res.status}`;
    if (isPermissionFailure(msg, res.error_type)) return new ToolError("forbidden", "The tool has no permission for this data.");
    if (/timeout|timed out/i.test(res.error_type ?? "") || /timed out/i.test(msg)) {
      return new ToolError("timeout", "The query timed out in Metabase.", "Narrow the filters or the date range.");
    }
    return new ToolError("metabase_error", redact(msg), "Check field types and operators against describe_schema.", undefined, mbql ? { mbql } : {});
  }

  function shapeRows(res: MbDataset, maxRows: number, truncatedHint: boolean) {
    const rows = res.data?.rows ?? [];
    const truncated = truncatedHint || rows.length > maxRows;
    return {
      columns: (res.data?.cols ?? []).map((c) => ({ name: c.name, display_name: c.display_name ?? c.name, base_type: c.base_type ?? null })),
      rows: rows.slice(0, maxRows),
      row_count: Math.min(rows.length, maxRows),
      truncated,
    };
  }

  function rowCap(requested: number | undefined): number {
    return Math.min(requested ?? config.maxRows, config.maxRows);
  }

  type Result = { content: Array<{ type: "text"; text: string }>; isError?: boolean };

  /** Runs a tool body, auditing and converting the outcome to MCP content. */
  async function handle(op: string, fn: (audit: Record<string, unknown>) => Promise<unknown>): Promise<Result> {
    const audit: Record<string, unknown> = { ts: new Date().toISOString(), op };
    const started = Date.now();
    try {
      const out = await fn(audit);
      writeAudit({ ...audit, status: "ok", duration_ms: Date.now() - started });
      return { content: [{ type: "text", text: redact(JSON.stringify(out, null, 2)) }] };
    } catch (err) {
      const te = toToolError(err, audit["mbql"]);
      if (!(err instanceof ToolError) && !(err instanceof GatewayError)) {
        console.error(`[mbql] ${op} failed: ${redact(err instanceof Error ? (err.stack ?? err.message) : String(err))}`);
      }
      writeAudit({ ...audit, status: "error", error_code: te.code, duration_ms: Date.now() - started });
      return { content: [{ type: "text", text: redact(JSON.stringify(te.toJSON(), null, 2)) }], isError: true };
    }
  }

  // ---- tools ------------------------------------------------------------------


  server.registerTool(
    "mbql_describe_schema",
    {
      description:
        "Without arguments: databases available to the tool. With database_id: its tables and fields (id, name, type, description, foreign keys). With table_name too: that table only.",
      inputSchema: {
        database_id: z.union([z.number().int().positive(), z.string().min(1)]).optional().describe("Database id or name"),
        table_name: z.string().min(1).optional().describe("Only this table"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ database_id, table_name }) =>
      handle("mbql_describe_schema", async (audit) => {
        if (database_id === undefined) {
          if (table_name !== undefined) throw new ToolError("invalid_input", "table_name needs database_id.", undefined, "database_id");
          const dbs = await allowedDatabases();
          return { databases: dbs.map((d) => ({ id: d.id, name: d.name, engine: d.engine ?? null })) };
        }
        const dbId = await resolveDatabaseId(database_id, "database_id");
        audit["database_id"] = dbId;
        const { index, name, engine } = await loadSchema(dbId);
        const fieldById = new Map(index.tables.flatMap((t) => t.fields.map((f) => [f.id, { t, f }] as const)));
        let tables = index.tables;
        if (table_name !== undefined) {
          const n = table_name.toLowerCase();
          tables = tables.filter((t) => t.name.toLowerCase() === n || (t.schema && `${t.schema}.${t.name}`.toLowerCase() === n));
          if (tables.length === 0) {
            const suggestions = closestNames(table_name, index.tables.map((t) => t.name));
            throw new ToolError("unknown_table", `Table "${table_name}" not found.`, suggestions.length ? `Did you mean: ${suggestions.join(", ")}?` : undefined, "table_name", { suggestions });
          }
        }
        return {
          database: { id: dbId, name, engine: engine ?? null },
          tables: tables.map((t) => ({
            id: t.id,
            name: t.name,
            schema: t.schema ?? null,
            display_name: t.display_name ?? t.name,
            description: t.description ?? null,
            fields: t.fields.map((f) => {
              const target = f.fk_target_field_id != null ? fieldById.get(f.fk_target_field_id) : undefined;
              return {
                id: f.id,
                name: f.name,
                display_name: f.display_name ?? f.name,
                base_type: f.base_type,
                semantic_type: f.semantic_type ?? null,
                description: f.description ?? null,
                ...(f.fk_target_field_id != null
                  ? { fk_target: target ? `${target.t.name}.${target.f.name}` : null, fk_target_field_id: f.fk_target_field_id }
                  : {}),
              };
            }),
          })),
        };
      }),
  );

  server.registerTool(
    "mbql_run_query",
    {
      description: `Runs a query-builder query (not saved) and returns columns, rows and a truncated flag. Query format: see server instructions; example: ${JSON.stringify(QUERY_EXAMPLE)}`,
      inputSchema: {
        query: z.record(z.unknown()).describe("Query in the tool's JSON format (table/joins/filters/aggregations/group_by/having/order_by/limit)"),
        max_rows: z.number().int().positive().optional().describe(`Rows to return (capped at ${config.maxRows})`),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ query, max_rows }) =>
      handle("mbql_run_query", async (audit) => {
        const cap = rowCap(max_rows);
        // Ask for one extra row so truncation is detectable, unless the agent's own limit is smaller.
        const { mbql } = await build(query, (q) => (q.limit !== undefined && q.limit <= cap ? q.limit : cap + 1));
        audit["database_id"] = mbql.database;
        audit["mbql"] = mbql;
        const res = await gw().post<MbDataset>("/api/dataset", mbql);
        const failed = failedDataset(res, mbql);
        if (failed) throw failed;
        const out = shapeRows(res, cap, false);
        audit["rows"] = out.row_count;
        audit["truncated"] = out.truncated;
        return { ...out, mbql };
      }),
  );

  server.registerTool(
    "mbql_save_query",
    {
      description:
        "Saves a query-builder query as a question (card) in an allowed collection. Validates the query first. Never retried automatically: on an unclear failure check Metabase before saving again.",
      inputSchema: {
        query: z.record(z.unknown()).describe("Query in the same format as run_query"),
        name: z.string().min(1).max(254),
        description: z.string().optional(),
        display: z.enum(DISPLAYS).optional().describe("Visualization, default table"),
        collection_id: z.number().int().positive().optional().describe("Target collection; must be allowed by the tool's config"),
      },
    },
    async ({ query, name, description, display, collection_id }) =>
      handle("mbql_save_query", async (audit) => {
        const allowed = [...config.allowedCollectionIds];
        const target = collection_id ?? (allowed.length === 1 ? allowed[0]! : undefined);
        if (target === undefined) {
          throw new ToolError("invalid_input", "collection_id is required.", allowed.length ? `Allowed collections: ${allowed.join(", ")}.` : undefined, "collection_id");
        }
        if (allowed.length > 0 && !config.allowedCollectionIds.has(target)) {
          throw new ToolError("forbidden", `Collection ${target} is not allowed for this tool.`, `Allowed collections: ${allowed.join(", ")}.`, "collection_id");
        }
        const { mbql } = await build(query, (q) => Math.min(q.limit ?? config.maxRows, config.maxRows));
        audit["database_id"] = mbql.database;
        audit["collection_id"] = target;
        audit["mbql"] = mbql;
        const card = await gw().post<MbCard>(
          "/api/card",
          {
            name,
            description: description ?? null,
            type: "question",
            display: display ?? "table",
            visualization_settings: {},
            collection_id: target,
            dataset_query: mbql,
          },
          false,
        );
        audit["card_id"] = card.id;
        return { card_id: card.id, name: card.name, collection_id: card.collection_id ?? target, url: `${siteUrl}/question/${card.id}`, mbql };
      }),
  );

  server.registerTool(
    "mbql_run_saved_query",
    {
      description:
        "Runs a saved query-builder question by id. Native (SQL) questions and questions outside the allowed databases are refused. Parameters match the card's own parameters by id, slug or name.",
      inputSchema: {
        card_id: z.number().int().positive(),
        parameters: z
          .array(
            z.object({
              id: z.string().optional(),
              slug: z.string().optional(),
              name: z.string().optional(),
              value: z.union([z.string(), z.number(), z.boolean(), z.array(z.union([z.string(), z.number(), z.boolean()]))]),
            }),
          )
          .optional(),
        max_rows: z.number().int().positive().optional().describe(`Rows to return (capped at ${config.maxRows})`),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ card_id, parameters, max_rows }) =>
      handle("mbql_run_saved_query", async (audit) => {
        audit["card_id"] = card_id;
        const card = await loadCard(card_id, "card_id");
        if (isNativeCard(card)) {
          throw new ToolError("unsupported_feature", `Card ${card_id} is a native SQL question; only query-builder questions can be run.`, undefined, "card_id");
        }
        if (card.database_id == null || !dbAllowed(card.database_id)) {
          throw new ToolError("forbidden", `Card ${card_id} is not available to the tool.`, undefined, "card_id");
        }
        audit["database_id"] = card.database_id;
        audit["mbql"] = card.dataset_query;
        const cardParams = card.parameters ?? [];
        const wire = (parameters ?? []).map((p, i) => {
          const key = p.id ?? p.slug ?? p.name;
          const hit = cardParams.find((cp) => cp.id === key || cp.slug === key || cp.name === key);
          if (!key || !hit) {
            const names = cardParams.map((cp) => cp.slug ?? cp.id);
            throw new ToolError("invalid_input", `Parameter ${JSON.stringify(key ?? null)} is not defined on card ${card_id}.`, names.length ? `Card parameters: ${names.join(", ")}.` : "This card has no parameters.", `parameters[${i}]`);
          }
          return { id: hit.id, type: hit.type, target: hit.target, value: p.value };
        });
        const cap = rowCap(max_rows);
        const res = await gw().post<MbDataset>(`/api/card/${card_id}/query`, { parameters: wire });
        const failed = failedDataset(res, card.dataset_query);
        if (failed) throw failed;
        const out = shapeRows(res, cap, false);
        audit["rows"] = out.row_count;
        audit["truncated"] = out.truncated;
        return { card_id, name: card.name, ...out };
      }),
  );

}

export const MBQL_INSTRUCTIONS = `
## Query builder tools (mbql_*)

Query data without SQL: these tools build query-builder (MBQL) queries. Use them when the user has no SQL (native) permission or SQL tools answer with a permission error.

Workflow: mbql_describe_schema (no arguments lists databases) → mbql_describe_schema(database_id) → mbql_run_query with the JSON format below → optionally mbql_save_query.

Query format (names, not IDs; the tool resolves them):
${JSON.stringify(QUERY_EXAMPLE, null, 2)}

- Use either "table" or "source_card" (id of a saved question/model).
- Fields of joined tables: "<join alias>.<field>" (alias defaults to the table name). "on" can be omitted when a foreign key links the tables.
- Filter ops: = != < > <= >= between in not_in contains does_not_contain starts_with ends_with is_null not_null is_empty not_empty last next current (last/next: value = N, unit). Combine with {"and": [...]}, {"or": [...]}, {"not": {...}}.
- Aggregations: count sum avg min max distinct median count_where (where) sum_where (field + where). "as" names the column; having and order_by refer to it.
- group_by units: minute hour day week month quarter year.
- expressions: {"name": expr}; expr is a number, a field name, {"value"}, {"op": "+|-|*|/", "args"}, {"case": [{"when": filter, "then": expr}], "else": expr}, {"fn": "coalesce|concat", "args"}.
- Not supported: SQL, window functions, UNION, CTE — the tool answers unsupported_feature.
- Errors come as {"error": {code, message, hint, path}}; fix the input at "path" and retry. Do not retry forbidden.
- Results are capped at ${process.env["MBQL_MAX_ROWS"] ?? "1000"} rows; "truncated": true means more rows exist — aggregate or filter instead of paging.
`.trim();
