/**
 * index.ts
 *
 * D-01: Owns the MCP server setup and all tool registrations.
 * D-02: All tool handlers registered inline here — no src/tools/ directory.
 * D-03: Compiled entry point is dist/index.js.
 * D-09: Logging via console.error() only — console.log() is forbidden (stdout = JSON-RPC channel).
 * D-10: Tool naming follows resource_verb convention (e.g. server_ping).
 *
 * Exports createServer() so tests can instantiate the server without
 * auto-connecting a StdioServerTransport (test isolation).
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomUUID, createHash } from "node:crypto";
import { z } from "zod";
import { MetabaseClient, MetabaseApiError, createMetabaseSession, cardTemplateTags, dimensionFieldId, type MetabaseClientOptions } from "./client.js";
import { WIDGET_TYPE_MATRIX_DOC } from "./widget-types.js";
import { registerMbqlTools, MBQL_INSTRUCTIONS } from "./mbql/server.js";
import type { MetabaseDashboardParameter, MetabaseDatabase, MetabaseDatabaseMetadata, MetabaseTableQueryMetadata, MetabaseField, MetabaseFieldValues, MetabaseDatasetResponse, MetabaseCard, MetabaseTransform, MetabaseTransformJob, MetabaseResultColumn } from "./types.js";

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

/**
 * Template-tag configuration shared by cards_create / cards_update / ad-hoc SQL tools.
 */
const tagConfigSchema = z.object({
  type: z
    .string()
    .describe(
      "Tag type: 'text' | 'date' | 'number' | 'dimension' (Field Filter, needs field_id) | 'temporal-unit' (time grouping, needs field_id; use the tag in both SELECT and GROUP BY)",
    ),
  field_id: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Field ID for 'dimension' / 'temporal-unit' tags — the column the filter or grouping is bound to"),
  widget_type: z
    .string()
    .optional()
    .describe(`Widget type for the dimension filter. Optional — when omitted it is auto-detected from the target field's type; when provided it is validated against the field before saving. Supported per field type: ${WIDGET_TYPE_MATRIX_DOC}. Requires field_id.`),
  alias: z
    .string()
    .optional()
    .describe(
      "'Table and field alias' for 'dimension' / 'temporal-unit' tags: the identifier Metabase writes into the SQL instead of the fully qualified column (`db`.`table`.`col`). REQUIRED when the column comes from a subquery such as FROM {{#87-slug}} or a CTE — e.g. alias 'created' (or 't.created'). '' removes it. Requires field_id.",
    ),
  display_name: z.string().optional().describe("Override the display name shown in the filter UI"),
  default: z
    .unknown()
    .optional()
    .describe(
      "Default value, e.g. \"week\" for a temporal-unit tag, \"past30days\" / \"thismonth\" / \"2026-01-01~2026-03-31\" for a date/all-options Field Filter, \"2026-01-01\" for a date tag, [\"RUB\"] for a text/dimension tag",
    ),
  required: z.boolean().optional().describe("Whether the parameter must have a value (requires a default)"),
});

/** A value bound to a query parameter: scalar, or a list for multi-select / IN filters. */
const parameterValueSchema = z
  .union([
    z.string(),
    z.number(),
    z.boolean(),
    z.array(z.union([z.string(), z.number(), z.boolean()])),
  ])
  .describe(
    "Value to bind. Lists for multi-select / IN (e.g. [\"RUB\",\"USD\"]); a unit for time grouping (\"week\"); relative or range strings for date Field Filters (\"past30days\", \"2026-01-01~2026-03-31\").",
  );

/** Escapes characters that break Markdown table cells: pipes and newlines. */
function escapeMd(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/[\n\r]/g, " ");
}

/**
 * Extracts a card's template-tags in structured form (FIX-04).
 * Reads both the legacy (dataset_query.native["template-tags"]) and v0.59+
 * pMBQL (stages[i]["template-tags"]) locations. Metabase's hyphenated keys
 * are normalized to snake_case, and dimension ["field", <id>, <options>] is
 * unpacked to a plain field_id. Undefined fields are omitted.
 */
/**
 * Builds a dashboard parameter slug. Metabase uses slugs as URL query keys, so
 * they must be non-empty and unique per dashboard. Names without Latin letters
 * or digits (e.g. Cyrillic) used to collapse to "_" and collide with each other.
 */
export function resolveParameterSlug(
  explicit: string | undefined,
  name: string,
  parameterId: string,
  existingSlugs: Array<string | undefined>,
): string {
  const normalize = (v: string) => v.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  let base = explicit ?? normalize(name);
  if (!base) base = normalize(parameterId);
  if (!base) base = "filter";
  const taken = new Set(existingSlugs.filter(Boolean));
  let slug = base;
  for (let i = 2; taken.has(slug); i++) slug = `${base}_${i}`;
  return slug;
}

function extractTemplateTags(
  card: MetabaseCard,
  fieldLabels?: Map<number, string>,
): Record<string, Record<string, unknown>> {
  const result: Record<string, Record<string, unknown>> = {};
  for (const [name, tag] of Object.entries(cardTemplateTags(card))) {
    const entry: Record<string, unknown> = { name: tag.name ?? name, type: tag.type };
    if (tag["display-name"] !== undefined) entry.display_name = tag["display-name"];
    // Both the legacy ["field", id, opts] and the v0.59 UI's ["field", {opts}, id] forms
    const fieldId = dimensionFieldId(tag.dimension);
    if (fieldId !== undefined) {
      entry.field_id = fieldId;
      const label = fieldLabels?.get(fieldId);
      if (label !== undefined) entry.field = label;
    }
    if (tag.alias !== undefined) entry.alias = tag.alias;
    if (tag["widget-type"] !== undefined) entry.widget_type = tag["widget-type"];
    if (tag.default !== undefined) entry.default = tag.default;
    if (tag.required !== undefined) entry.required = tag.required;
    if (tag["card-id"] !== undefined) entry.card_id = tag["card-id"];
    if (tag["snippet-name"] !== undefined) entry.snippet_name = tag["snippet-name"];
    result[name] = entry;
  }
  return result;
}

/**
 * Resolves "schema.table.column" labels for every field a card's template tags
 * are bound to, so cards_get shows what a Field Filter / time grouping points at.
 * Lookup failures are ignored (the numeric field_id is still shown).
 */
async function resolveTagFieldLabels(client: MetabaseClient, card: MetabaseCard): Promise<Map<number, string>> {
  const ids = new Set<number>();
  for (const tag of Object.values(cardTemplateTags(card))) {
    const id = dimensionFieldId(tag.dimension);
    if (id !== undefined) ids.add(id);
  }
  const labels = new Map<number, string>();
  await Promise.all(
    [...ids].map(async (id) => {
      try {
        const field = await client.getField(id);
        const table = field.table ? `${field.table.schema ? `${field.table.schema}.` : ""}${field.table.name}.` : "";
        labels.set(id, `${table}${field.name}`);
      } catch {
        /* keep numeric id only */
      }
    }),
  );
  return labels;
}

/**
 * Formats a MetabaseDatabaseMetadata object as a hierarchical Markdown string.
 *
 * Output structure:
 *   ## Database: {name} (id={id}, engine={engine})
 *
 *   ### Table: {name} (id={id}, schema={schema}, ~N rows)
 *   | Column | Display Name | Type | Semantic Type | Required |
 *   |--------|-------------|------|---------------|---------|
 *   | col    | Col          | type/X | type/PK     | yes     |
 *
 * null estimated_row_count is rendered as "row count unknown" (Pitfall 2).
 * Simple template-literal joins — no padding library (Don't Hand-Roll).
 */
function formatDatabaseSchema(db: MetabaseDatabaseMetadata): string {
  const lines: string[] = [
    `## Database: ${escapeMd(db.name)} (id=${db.id}, engine=${escapeMd(db.engine)})`,
    "",
  ];

  for (const table of db.tables) {
    const rowCount =
      table.estimated_row_count != null
        ? `~${table.estimated_row_count.toLocaleString()} rows`
        : "row count unknown";
    lines.push(
      `### Table: ${escapeMd(table.name)} (id=${table.id}, schema=${escapeMd(table.schema ?? "default")}, ${rowCount})`,
    );
    lines.push("| Field ID | Column | Display Name | Type | Semantic Type | Required |");
    lines.push("|----------|--------|-------------|------|---------------|---------|");
    for (const field of table.fields) {
      lines.push(
        `| ${field.id} | ${escapeMd(field.name)} | ${escapeMd(field.display_name)} | ${escapeMd(field.base_type)} | ${escapeMd(field.semantic_type ?? "—")} | ${field.database_required ? "yes" : "no"} |`,
      );
    }
    lines.push("");
  }

  return lines.join("\n");
}

/**
 * Formats a MetabaseDatasetResponse as a Markdown table with truncation signals.
 *
 * Truncation detection order (Pitfall 3 — check UNSLICED array first):
 *   1. metabaseCap: allRows.length === 2000 — Metabase's undocumented hard limit.
 *      Emits D-01 Metabase cap warning BEFORE the table.
 *   2. agentCap: allRows.length > maxRows (only when metabaseCap is false).
 *      Emits D-01 agent cap warning BEFORE the table; table shows first maxRows rows.
 *   3. No truncation: appends *(N rows)* footer AFTER the table.
 *
 * D-04: Zero-row input renders header + separator + empty body + *(0 rows)* footer.
 * T-03-03: escapeMd() applied to every column header and cell value.
 */
function formatQueryResult(response: MetabaseDatasetResponse, maxRows: number): string {
  const cols = response.data?.cols ?? [];
  const allRows = response.data?.rows ?? [];

  // Detect Metabase cap on the UNSLICED array (Pitfall 3)
  const metabaseCap = allRows.length === 2000;
  const agentCap = !metabaseCap && allRows.length > maxRows;
  const displayRows = agentCap ? allRows.slice(0, maxRows) : allRows;

  const lines: string[] = [];

  // Truncation notice BEFORE the table (D-02)
  if (metabaseCap) {
    lines.push(
      `⚠ Metabase returned exactly 2,000 rows — its silent limit.\nAdd a SQL LIMIT clause to refine the result set.`,
    );
    lines.push(""); // blank line before table
  } else if (agentCap) {
    lines.push(
      `⚠ Results capped at ${maxRows} rows (your max_rows limit).\nPass max_rows=${allRows.length + 1} to see more.`,
    );
    lines.push(""); // blank line before table
  }

  // Header row and separator
  lines.push(`| ${cols.map((c) => escapeMd(c.display_name)).join(" | ")} |`);
  lines.push(`| ${cols.map(() => "---").join(" | ")} |`);

  // Data rows (D-04: zero rows — loop adds nothing, header/sep still rendered)
  for (const row of displayRows) {
    lines.push(
      `| ${(row as unknown[]).map((v) => escapeMd(v == null ? "" : String(v))).join(" | ")} |`,
    );
  }

  // Row count footer when no truncation (D-03)
  if (!metabaseCap && !agentCap) {
    lines.push("");
    lines.push(`*(${displayRows.length} rows)*`);
  }

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Server factory
// ---------------------------------------------------------------------------

/**
 * Creates and returns a configured McpServer instance with all tools registered.
 * Does NOT connect the server to any transport — callers (including tests)
 * are responsible for connecting (e.g. server.connect(transport)).
 */
/**
 * Renders a card (question or model) header, SQL and template tags as Markdown lines.
 * Shared by cards_get and models_get.
 */
function formatCardDetail(card: MetabaseCard, fieldLabels?: Map<number, string>): string[] {
  const lines: string[] = [
    `## ${escapeMd(card.name)} (id=${card.id})`,
    `**Type:** ${escapeMd(card.type ?? "question")}`,
    `**Display:** ${escapeMd(card.display ?? "table")}`,
    `**Description:** ${escapeMd(card.description ?? "—")}`,
    `**Database ID:** ${card.database_id ?? "—"}`,
    `**Updated:** ${escapeMd(card.updated_at)}`,
    "",
  ];

  // SQL extraction — support both legacy format (dataset_query.type === "native")
  // and Metabase v0.59+ pMBQL format (stages[i]["lib/type"] === "mbql.stage/native")
  const nativeStage = card.dataset_query.stages?.find(
    (s) => s["lib/type"] === "mbql.stage/native",
  );
  const isNative =
    card.dataset_query.type === "native" || nativeStage !== undefined;

  if (isNative) {
    // v0.59+ pMBQL: SQL is stages[i].native (string); legacy: native.query
    const sql =
      nativeStage?.native ??
      card.dataset_query.native?.query ??
      "(empty)";
    // Escape triple-backtick sequences so they cannot break the fenced block
    const safeSql = sql.replace(/```/g, "\\`\\`\\`");
    lines.push("**Query (SQL):**");
    lines.push("```sql");
    lines.push(safeSql);
    lines.push("```");
    // FIX-04: surface the full template-tags configuration so agents can
    // see filter bindings (field_id, widget_type, defaults) without
    // reverse-engineering them from the SQL placeholders.
    const tags = extractTemplateTags(card, fieldLabels);
    if (Object.keys(tags).length > 0) {
      const safeTags = JSON.stringify(tags, null, 2).replace(/```/g, "\\`\\`\\`");
      lines.push("");
      lines.push("**Template tags:**");
      lines.push("```json");
      lines.push(safeTags);
      lines.push("```");
    }
  } else {
    const queryType = card.dataset_query.type ?? card.dataset_query["lib/type"] ?? "unknown";
    lines.push(
      `(Non-native card — dataset_query type: ${escapeMd(queryType)}. SQL not available; this server creates only native SQL cards.)`,
    );
  }
  // Card-level parameters: widget type, defaults, dropdown values source, multi-select.
  if ((card.parameters ?? []).length > 0) {
    lines.push("");
    lines.push("**Parameters (filter widgets on the card):**");
    lines.push("```json");
    lines.push(JSON.stringify(card.parameters, null, 2).replace(/```/g, "\\`\\`\\`"));
    lines.push("```");
  }
  const viz = card.visualization_settings ?? {};
  if (Object.keys(viz).length > 0) {
    lines.push("");
    lines.push("**Visualization settings:**");
    lines.push("```json");
    lines.push(JSON.stringify(viz, null, 2).replace(/```/g, "\\`\\`\\`"));
    lines.push("```");
  }
  return lines;
}

/**
 * Renders a model's result_metadata as a Markdown table of its columns:
 * name, display name, base type, semantic type, mapped DB field, FK target,
 * visibility, description.
 */
function formatModelColumns(card: MetabaseCard): string {
  const cols = (card.result_metadata ?? []) as MetabaseResultColumn[];
  if (cols.length === 0) {
    return "_No column metadata yet — Metabase fills it in after the model's query runs once (e.g. cards_execute)._";
  }
  const header =
    "| Column | Display name | Base type | Semantic type | Mapped field ID | FK target | Visibility | Description |\n" +
    "|--------|--------------|-----------|---------------|-----------------|-----------|------------|-------------|";
  const rows = cols.map(
    (c) =>
      `| ${escapeMd(c.name)} | ${escapeMd(c.display_name ?? "—")} | ${escapeMd(c.base_type ?? "—")} | ${escapeMd(c.semantic_type ?? "—")} | ${typeof c.id === "number" ? c.id : "—"} | ${c.fk_target_field_id ?? "—"} | ${escapeMd(c.visibility_type ?? "normal")} | ${escapeMd(c.description ?? "—")} |`,
  );
  return `${header}\n${rows.join("\n")}`;
}

// ---------------------------------------------------------------------------
// Dashboard filter helpers
// ---------------------------------------------------------------------------

/** Units the "Time grouping" (temporal-unit) dashboard filter can offer. */
const TEMPORAL_UNITS = [
  "minute", "hour", "day", "week", "month", "quarter", "year",
  "minute-of-hour", "hour-of-day", "day-of-week", "day-of-month", "day-of-year",
  "week-of-year", "month-of-year", "quarter-of-year",
] as const;

/** One-line summary of where a filter's dropdown values come from. */
function describeValuesSource(p: MetabaseDashboardParameter): string {
  // Time grouping and date filters have no dropdown values
  if (p.type === "temporal-unit" || p.type.startsWith("date/")) return "—";
  const cfg = (p.values_source_config ?? {}) as Record<string, unknown>;
  if (p.values_source_type === "static-list") {
    const values = Array.isArray(cfg["values"]) ? (cfg["values"] as unknown[]) : [];
    const shown = values.slice(0, 8).map((v) => (Array.isArray(v) ? (v.length > 1 ? `${v[0]}=${v[1]}` : String(v[0])) : String(v)));
    return `static list (${values.length}): ${shown.join(", ")}${values.length > 8 ? ", …" : ""}`;
  }
  if (p.values_source_type === "card") {
    const vf = Array.isArray(cfg["value_field"]) ? (cfg["value_field"] as unknown[]) : [];
    return `card ${String(cfg["card_id"] ?? "?")} · column ${vf.length > 1 ? String(vf[1]) : "?"}`;
  }
  return "connected fields";
}

/** Human-readable parameter_mapping target: template tag / field. */
function describeMappingTarget(target: unknown): string {
  if (!Array.isArray(target)) return JSON.stringify(target);
  const [kind, ref] = target as [string, unknown];
  if (Array.isArray(ref) && ref[0] === "template-tag") return `${kind} {{${String(ref[1])}}}`;
  return `${kind} ${JSON.stringify(ref)}`;
}

/** Fields an agent may set on a dashboard filter (add / update). */
interface FilterFieldInput {
  name?: string;
  type?: string;
  slug?: string;
  default?: unknown;
  values_source_type?: "card" | "static-list" | "fields" | null;
  values_source_config?: Record<string, unknown> | null;
  temporal_units?: string[] | null;
  required?: boolean;
  is_multi_select?: boolean;
}

/**
 * Applies add/update input onto a dashboard parameter (mutates and returns it).
 * null clears default / values source / temporal_units. Validates the
 * Time-grouping rules Metabase's UI enforces: temporal_units only on
 * temporal-unit filters, default must be one of the allowed units, and
 * required needs a default.
 */
function applyFilterFields(param: Record<string, unknown>, input: FilterFieldInput): Record<string, unknown> {
  if (input.name !== undefined) param["name"] = input.name;
  if (input.type !== undefined) param["type"] = input.type;
  if (input.slug !== undefined) param["slug"] = input.slug;
  if (param["type"] === "temporal-unit") {
    param["sectionId"] = "temporal-unit";
  } else if (param["sectionId"] === "temporal-unit") {
    delete param["sectionId"];
  }
  if (input.default === null) delete param["default"];
  else if (input.default !== undefined) param["default"] = input.default;
  if (input.values_source_type === null || input.values_source_type === "fields") {
    // "fields" = derive from the connected field: Metabase wants the keys absent (sending "fields" → 400)
    delete param["values_source_type"];
    delete param["values_source_config"];
  } else if (input.values_source_type !== undefined) {
    param["values_source_type"] = input.values_source_type;
  }
  if (input.values_source_config === null) delete param["values_source_config"];
  else if (input.values_source_config !== undefined) param["values_source_config"] = input.values_source_config;
  if (input.temporal_units === null) delete param["temporal_units"];
  else if (input.temporal_units !== undefined) param["temporal_units"] = input.temporal_units;
  if (input.required !== undefined) param["required"] = input.required;
  if (input.is_multi_select !== undefined) param["isMultiSelect"] = input.is_multi_select;

  if (param["type"] !== "temporal-unit" && param["temporal_units"] !== undefined) {
    throw new Error("temporal_units is only valid for type 'temporal-unit' (Time grouping) filters");
  }
  const units = param["temporal_units"] as string[] | undefined;
  if (units !== undefined) {
    if (units.length === 0) throw new Error("temporal_units must list at least one unit (pass null to allow all)");
    if (param["default"] !== undefined && !units.includes(String(param["default"]))) {
      throw new Error(`default "${String(param["default"])}" is not one of temporal_units [${units.join(", ")}]`);
    }
  }
  if (param["required"] === true && param["default"] === undefined) {
    throw new Error("required filters need a default value");
  }
  return param;
}

/** Shallow merge where a null value deletes the key. */
function mergeSettings(base: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const out = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete out[k];
    else out[k] = v;
  }
  return out;
}

/** zod fields shared by dashboards_add_filter and dashboards_update_filter. */
const filterSettingsSchema = {
  temporal_units: z
    .array(z.enum(TEMPORAL_UNITS))
    .nullable()
    .optional()
    .describe("Time grouping filters only: the units offered in the widget, e.g. [\"day\",\"week\",\"month\"]. The default must be one of them. null (update only) = allow all units."),
  required: z.boolean().optional().describe("Always require a value (needs a default)."),
  is_multi_select: z.boolean().optional().describe("Allow selecting several values (category/string filters). Default true in Metabase."),
};

export function createServer(credentials: MetabaseClientOptions = {}): McpServer {
  const server = new McpServer(
    { name: "metabase-mcp", version: "0.1.3" },
    {
      instructions: `
You are working with a Metabase instance via its REST API.

## Hard rules

- NEVER make direct HTTP requests to Metabase. All interactions must go through the MCP tools provided by this server.
- If a capability is not implemented as an MCP tool, stop and tell the user you cannot do it. Do not attempt workarounds or direct API calls.

## Dashboard & card building tips

- To create a filter with a dropdown list, use a Field Filter parameter on the card (SQL variable type "Field Filter", tag_config with field_id), not a plain Text/Number parameter. Field Filters let Metabase render a native dropdown populated from the field values.
- \`values_source_type: card\` on a dashboard filter only works if the connected card uses a \`type: dimension\` (Field Filter) template tag. For plain \`text\`/\`number\`/\`date\` variables, Metabase silently ignores the card source and falls back to a plain text input.
- A Field Filter (and a time-grouping tag) is bound to one physical column (field_id). Metabase writes it into the SQL as the fully qualified \`db\`.\`table\`.\`column\`, which FAILS when the query reads from a subquery — \`FROM {{#87-slug}}\`, a CTE or a derived table ("Unknown identifier"). Fix: set tag_config \`alias\` to the column name as visible in your query (e.g. \`alias: "created"\`), the UI's "Table and field alias". Do not work around it by aliasing the subquery with the full table name.
- A Field Filter cannot point at a computed expression; filter on a real column (with alias) or expose the expression as a model column.
- \`dashboards_connect_filter\` auto-detects whether to use \`target_type='dimension'\` or \`'variable'\` by reading the card's template tag. You do not need to pass \`target_type\` explicitly unless you want to override this detection.
- Always link dashboard filter widgets to card parameters after adding them; an unlinked filter has no effect.
- Use "question" cards (GUI-based) for simple aggregations and "native" cards for complex SQL. Mixing both on one dashboard is fine.
- After creating or updating a card, always re-fetch its metadata before embedding it in a dashboard to get the correct parameter mappings.

## Time grouping & date filters (native SQL)

- \`{{mb.time_grouping("unit", "table.column")}}\` does NOT work on this instance (v0.59 + ClickHouse): cards using it fail with HTTP 400. Do not use it.
- Time grouping that works: a \`{{unit}}\` tag with tag_config \`{type: "temporal-unit", field_id: <date column>, default: "week"}\` (+ \`alias\` when selecting from \`{{#card}}\`), used as \`SELECT {{unit}} AS period … GROUP BY period\`. On the card page it shows as a text input; the dashboard widget is the real switch.
- Connect it with a dashboard filter of \`type: "temporal-unit"\` ("Time grouping" widget); \`dashboards_connect_filter\` maps it as \`dimension\` automatically. With no value selected Metabase groups by raw (untruncated) timestamps — set a \`default\` (e.g. "week"). Limit the offered units with \`temporal_units: ["day","week","month"]\` (the default must be one of them).
- For a date range use ONE Field Filter (\`type: dimension\`, field_id of the date column, widget_type \`date/all-options\`, + \`alias\` over \`{{#card}}\`) used as \`WHERE {{date}}\`, not two plain \`date\` variables. Relative defaults work there: \`"past30days"\`, \`"thismonth"\`, \`"past3months~"\`, ranges \`"2026-01-01~2026-03-31"\` — on the tag default and on the dashboard filter default. Plain \`date\` variables only take a fixed date. Field Filters need the table synced into Metabase metadata — a freshly created table has no field_id until Admin → Databases → Sync.
- Test filters before saving: \`queries_execute_sql\` accepts \`{{#card}}\` references, parameters and the same tag_configs; \`cards_execute\` takes parameters by template-tag name.
- Charts over a time grouping: set visualization_settings \`graph.dimensions\` [period, series], \`graph.metrics\`, and \`graph.x_axis.scale: "timeseries"\` so the X axis is temporal, not categorical.
- Dashboard filter slugs must be unique per dashboard. Names without Latin letters (e.g. Cyrillic) get their slug from parameter_id; pass \`slug\` explicitly if you need a specific URL key.
- Dashboard filters: \`dashboards_add_filter\` (re-adding an existing parameter_id replaces it), \`dashboards_update_filter\` (partial change: default, values source, time-grouping units…), \`dashboards_remove_filter\` (also removes its card connections), \`dashboards_get\` shows every filter's default, values source and connections. Re-connecting a filter to the same card replaces its mapping. This server cannot delete tabs.
- Dashcard display settings: \`dashboards_get\` lists per-dashcard overrides and text/link content; change them with \`dashboards_update_card\` visualization_settings. The question's own chart settings are in \`cards_get\` / \`cards_update\`.

## ClickHouse SQL gotchas

- \`multiIf\`/\`if\` conditions must be UInt8: \`0 + (x = 'a')\` is UInt16 and fails — use \`0 OR (x = 'a')\`.
- \`multiIf\` branches must share a type: mixing \`toStartOfDay\` (DateTime) and \`toStartOfMonth\` (Date) fails — wrap all in \`toDate(...)\`.
- Tables on ReplacingMergeTree need \`FINAL\` (or argMax) to hide not-yet-merged duplicates.

## Models

- A model is a card with type "model": a curated dataset other SQL uses as a table via \`{{#<id>-<slug>}}\`. Use \`models_*\` tools for them; \`models_convert\` switches a card between question and model (same ID).
- Model column metadata (\`models_update_columns\`) is what makes a model useful: friendly display names, semantic types, and \`field_id\` mapping of SQL columns to real DB fields (enables field filters and drill-through on the model's columns).
- A brand-new native model may have no column metadata until its query runs once (\`cards_execute\`).

## Transforms & jobs

- A transform materialises a native SQL query into a warehouse table (\`transforms_*\`). A job (\`transform_jobs_*\`) is a cron schedule that runs every transform carrying one of the job's tags (\`transform_tags_*\`). Tags are the ONLY link between jobs and transforms: to schedule a transform, give it a tag that a job uses (or create a tag + job).
- Job schedules are Quartz cron with 7 fields: \`second minute hour day-of-month month day-of-week year\`, exactly one of day-of-month/day-of-week is \`?\` (e.g. \`0 */10 * * * ? *\`, \`0 0 3 * * ? *\`). They run in the Metabase system timezone.
- Transform SQL supports \`{{#<card_id>-<slug>}}\` references to saved questions/models, like cards.
- The output table appears only after the first successful run (\`transforms_run\`, then poll \`transform_runs_list\`). To use it in a Field Filter, Metabase must sync it first.
- Runs are asynchronous; failures and their error text show up in \`transform_runs_list\` (filter \`statuses: ["failed"]\`).
- Do not delete built-in tags/jobs (\`built_in_type\` hourly/daily/weekly/monthly) unless the user explicitly asks.

## Query & schema exploration

- Use \`database_list\` then \`database_schema\` to discover tables before writing queries.
- Prefer \`dataset_query\` for ad-hoc data exploration; save results as cards only when the query will be reused on a dashboard.
- The \`{{#card_id-slug}}\` syntax (referencing another card/model) is supported in SQL. The server builds the correct \`type: card\` template tag automatically — do not inline the referenced card's SQL unless you specifically cannot use a card reference.

## Error handling

- If a card update fails with a 400, inspect the "errors" field in the response — it usually names the exact parameter that is malformed.
- Metabase v0.59 does not support OpenAPI; do not attempt to fetch a schema spec.

${MBQL_INSTRUCTIONS}
`.trim(),
    },
  );

  // -------------------------------------------------------------------------
  // Tool: server_ping (D-10 resource_verb naming)
  // -------------------------------------------------------------------------
  // Stub tool for the walking skeleton. Validates that the MCP server is
  // reachable and returns a JSON status object.
  // Wrapped in try/catch per ARCHITECTURE: unhandled handler exceptions are
  // invisible to the LLM; always return isError:true on error (T-01-07).

  server.registerTool(
    "server_ping",
    { description: "Ping the MCP server to verify it is running and reachable." },
    async () => {
      try {
        const payload = JSON.stringify({
          ok: true,
          server: "metabase-mcp",
          version: "0.1.3",
        });
        return {
          content: [{ type: "text", text: payload }],
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [{ type: "text", text: `server_ping error: ${msg}` }],
        };
      }
    },
  );

  // -------------------------------------------------------------------------
  // Tool: databases_list (SCHEMA-01)
  // -------------------------------------------------------------------------
  // Lists all databases connected to this Metabase instance.
  // Handles both plain-array and { data: [] } envelope response shapes (Pitfall 1).
  // Per-handler MetabaseClient instantiation (Pitfall 4): env vars read at call time.

  server.registerTool(
    "databases_list",
    { description: "List all databases connected to this Metabase instance. Returns ID, name, engine type, and sync status as a Markdown table." },
    async () => {
      try {
        const client = new MetabaseClient(credentials);
        const result = await client.listDatabases();
        // Normalise both response shapes: bare array or { data: MetabaseDatabase[] } envelope
        const dbs: MetabaseDatabase[] = Array.isArray(result)
          ? (result as MetabaseDatabase[])
          : ((result as { data: MetabaseDatabase[] }).data ?? []);

        const header = "| ID | Name | Engine | Full Sync |\n|----|------|--------|-----------|";
        const rows = dbs
          .map(
            (db) =>
              `| ${db.id} | ${escapeMd(db.name)} | ${escapeMd(db.engine)} | ${db.is_full_sync ? "yes" : "no"} |`,
          )
          .join("\n");
        const text = rows.length > 0 ? `${header}\n${rows}` : `${header}`;
        return { content: [{ type: "text", text }] };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [{ type: "text", text: `databases_list error: ${msg}` }],
        };
      }
    },
  );

  // -------------------------------------------------------------------------
  // Tool: databases_get_schema (SCHEMA-02)
  // -------------------------------------------------------------------------
  // Returns the full DB → tables → fields schema tree for a database.
  // Validates database_id with z.number() (T-02-01: path injection prevention).
  // Renders null estimated_row_count as "row count unknown" (Pitfall 2).
  // Per-handler MetabaseClient instantiation (Pitfall 4).

  server.registerTool(
    "databases_get_schema",
    {
      description: "Retrieve the full schema tree for a database: all tables with columns, data types, and display labels. A single call returns the complete DB → tables → fields metadata.",
      inputSchema: { database_id: z.number().int().positive().describe("Metabase database ID") },
    },
    async ({ database_id }) => {
      try {
        const client = new MetabaseClient(credentials);
        const db = await client.getDatabaseMetadata(database_id);
        const text = formatDatabaseSchema(db);
        return { content: [{ type: "text", text }] };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // T-02-02: never echo METABASE_API_KEY or full request URL
        return {
          isError: true,
          content: [{ type: "text", text: `databases_get_schema error: ${msg}` }],
        };
      }
    },
  );

  // -------------------------------------------------------------------------
  // Tool: tables_list (SCHEMA-03)
  // -------------------------------------------------------------------------
  // Lists all tables in a database as a flat Markdown table.
  // Reuses getDatabaseMetadata — no N+1 calls, no per-table GET /api/table.
  // Renders only table-level summary: ID, Name, Schema, Est. Rows.
  // null estimated_row_count → "—" (Pitfall 2, T-02-SC).
  // Validates database_id with z.number() (T-02-04: path injection prevention).
  // Per-handler MetabaseClient instantiation (Pitfall 4).

  server.registerTool(
    "tables_list",
    {
      description: "List all tables in a database. Returns ID, name, schema name, and estimated row count as a flat Markdown table. Does not include column-level detail.",
      inputSchema: { database_id: z.number().int().positive().describe("Metabase database ID") },
    },
    async ({ database_id }) => {
      try {
        const client = new MetabaseClient(credentials);
        const db = await client.getDatabaseMetadata(database_id);
        const header = "| ID | Name | Schema | Est. Rows |\n|----|------|--------|-----------|\n";
        const rows = db.tables
          .map((t) => {
            const rowCount =
              t.estimated_row_count != null
                ? t.estimated_row_count.toLocaleString()
                : "—";
            return `| ${t.id} | ${escapeMd(t.name)} | ${escapeMd(t.schema ?? "default")} | ${rowCount} |`;
          })
          .join("\n");
        const text = rows.length > 0 ? `${header}${rows}` : header;
        return { content: [{ type: "text", text }] };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // T-02-05: never echo METABASE_API_KEY
        return {
          isError: true,
          content: [{ type: "text", text: `tables_list error: ${msg}` }],
        };
      }
    },
  );

  // -------------------------------------------------------------------------
  // Tool: tables_get (SCHEMA-04)
  // -------------------------------------------------------------------------
  // Returns column-level metadata for a single table.
  // Calls GET /api/table/:id/query_metadata via getTableQueryMetadata.
  // Renders a Markdown table: Column, Display Name, Type, Semantic Type, Required, Visibility.
  // database_required → Required column (NOT NULL proxy; true → "yes", false → "no").
  // null estimated_row_count → "—" in the table heading (Pitfall 2).
  // Validates table_id with z.number() (T-02-04: path injection prevention).
  // Per-handler MetabaseClient instantiation (Pitfall 4).

  server.registerTool(
    "tables_get",
    {
      description: "Retrieve column-level metadata for a specific table: column names, data types, semantic types, display names, and nullable/required flags.",
      inputSchema: { table_id: z.number().int().positive().describe("Metabase table ID") },
    },
    async ({ table_id }) => {
      try {
        const client = new MetabaseClient(credentials);
        const table: MetabaseTableQueryMetadata = await client.getTableQueryMetadata(table_id);
        const rowCount =
          table.estimated_row_count != null
            ? `~${table.estimated_row_count.toLocaleString()} rows`
            : "row count unknown";
        const heading = `## Table: ${escapeMd(table.name)} (id=${table.id}, schema=${escapeMd(table.schema ?? "default")}, ${rowCount})\n`;
        const header =
          "| Field ID | Column | Display Name | Type | Semantic Type | Required | Visibility |\n" +
          "|----------|--------|--------------|------|---------------|----------|------------|\n";
        const rows = table.fields
          .map(
            (f) =>
              `| ${f.id} | ${escapeMd(f.name)} | ${escapeMd(f.display_name)} | ${escapeMd(f.base_type)} | ${escapeMd(f.semantic_type ?? "—")} | ${f.database_required ? "yes" : "no"} | ${escapeMd(f.visibility_type)} |`,
          )
          .join("\n");
        const text = `${heading}${header}${rows}`;
        return { content: [{ type: "text", text }] };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // T-02-05: never echo METABASE_API_KEY
        return {
          isError: true,
          content: [{ type: "text", text: `tables_get error: ${msg}` }],
        };
      }
    },
  );

  // -------------------------------------------------------------------------
  // Tool: fields_get (SCHEMA-05)
  // -------------------------------------------------------------------------
  // Returns metadata for a single field plus its enumerated valid values when
  // the field is low-cardinality (has_field_values === "list").
  //
  // Two-call pattern (SCHEMA-05 implementation steps 1-3, Pitfall 3):
  //   1. Call getField(field_id) for metadata.
  //   2. If has_field_values === "list", call getFieldValues(field_id) inside
  //      its own try/catch — a failure degrades to a "not available" note rather
  //      than failing the whole tool (Pitfall 3 graceful degradation).
  //   3. For any other has_field_values value (search, none, null): skip the
  //      second call entirely; render a not-applicable marker.
  //
  // Validates field_id with z.number() (T-02-06: path injection prevention).
  // Per-handler MetabaseClient instantiation (Pitfall 4).
  // Optionally logs has_field_values to stderr (A3 from 02-RESEARCH.md).

  server.registerTool(
    "fields_get",
    {
      description: "Retrieve metadata and valid values for a specific field (column): data type, display name, semantic type, and enumerated valid values for low-cardinality fields.",
      inputSchema: { field_id: z.number().int().positive().describe("Metabase field ID") },
    },
    async ({ field_id }) => {
      try {
        const client = new MetabaseClient(credentials);
        const field: MetabaseField = await client.getField(field_id);

        // Log the observed has_field_values sentinel to stderr for debugging (A3).
        console.error(
          `[metabase-mcp] fields_get: field_id=${field_id} has_field_values=${String(field.has_field_values ?? "null")}`,
        );

        const lines: string[] = [
          `**Field:** ${escapeMd(field.name)} (id=${field.id})`,
          `**Display Name:** ${escapeMd(field.display_name)}`,
          `**Type:** ${escapeMd(field.base_type)}`,
          `**Semantic Type:** ${escapeMd(field.semantic_type ?? "—")}`,
          `**Required:** ${field.database_required ? "yes" : "no"}`,
          "",
        ];

        if (field.has_field_values === "list") {
          // Fetch valid values — degrade gracefully on failure (Pitfall 3).
          try {
            const fieldValues: MetabaseFieldValues = await client.getFieldValues(field_id);
            // Flatten inner arrays: [["pending"], ["shipped"]] → "pending, shipped"
            const valueList = fieldValues.values
              .map((innerArr) => escapeMd(String(innerArr[0] ?? "")))
              .filter((v) => v.length > 0)
              .join(", ");
            lines.push("**Valid Values:**");
            lines.push(valueList.length > 0 ? valueList : "(none)");
          } catch (valErr) {
            // Values call failed — return metadata only (graceful degradation).
            const valMsg = valErr instanceof Error ? valErr.message : String(valErr);
            console.error(`[metabase-mcp] fields_get: values call failed — ${valMsg}`);
            lines.push("**Valid Values:** (not available — values fetch failed)");
          }
        } else {
          // High-cardinality or non-enumerable field — skip /values call.
          // has_field_values is "search", "none", or null.
          lines.push("**Valid Values:** N/A (high cardinality or search-type field)");
        }

        const text = lines.join("\n");
        return { content: [{ type: "text", text }] };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // T-02-08: never echo METABASE_API_KEY
        return {
          isError: true,
          content: [{ type: "text", text: `fields_get error: ${msg}` }],
        };
      }
    },
  );

  // -------------------------------------------------------------------------
  // Tool: queries_execute_sql (QUERY-01, QUERY-02, QUERY-05)
  // -------------------------------------------------------------------------
  // Executes raw SQL against a Metabase database and returns results as a
  // Markdown table with truncation-aware messaging.
  //
  // Truncation signals (D-01 from 03-CONTEXT.md):
  //   - Agent cap (max_rows hit): ⚠ Results capped at N rows... (before table)
  //   - Metabase cap (exactly 2000 rows): ⚠ Metabase returned exactly 2,000 rows... (before table)
  //   - No truncation: *(N rows)* footer after table
  //
  // T-03-01: database_id validated with z.number().int().positive()
  // T-03-02: error messages never include METABASE_API_KEY or request URL
  // T-03-03: escapeMd() applied to all column headers and cell values (in formatQueryResult)
  // D-12: per-handler MetabaseClient instantiation

  server.registerTool(
    "queries_execute_sql",
    {
      description: "Execute raw SQL against a database and return results as a Markdown table. Defaults to 50 rows; pass max_rows to adjust. Use queries_export for result sets exceeding 2,000 rows. Supports {{#<card_id>-<slug>}} references to saved questions/models (as a subquery), {{variables}} bound via parameters, and Field Filters / time grouping via tag_configs.",
      inputSchema: {
        database_id: z.number().int().positive().describe("Metabase database ID"),
        sql: z.string().describe("SQL query to execute"),
        max_rows: z
          .number()
          .int()
          .positive()
          .optional()
          .default(50)
          .describe("Maximum rows to return (default 50)"),
        parameters: z
          .array(
            z.object({
              name: z
                .string()
                .describe("Template tag name matching {{name}} in SQL"),
              value: parameterValueSchema,
              type: z
                .string()
                .optional()
                .describe(
                  "Metabase param type, e.g. 'category', 'date/single', 'number/=', 'date/all-options', 'temporal-unit'. Usually omit it: it is inferred from the tag (and, for saved cards, from the card's own parameter).",
                ),
            }),
          )
          .optional()
          .describe("Filter parameters for {{template_tag}} placeholders in SQL"),
        tag_configs: z
          .record(z.string(), tagConfigSchema)
          .optional()
          .describe(
            "Optional template-tag configuration, same as cards_create — e.g. turn {{date}} into a Field Filter {type:'dimension', field_id, widget_type:'date/all-options', alias:'created'} or {{unit}} into a time grouping {type:'temporal-unit', field_id, alias}. Lets you test a filter before saving it on a card.",
          ),
      },
    },
    async ({ database_id, sql, max_rows, parameters, tag_configs }) => {
      try {
        const client = new MetabaseClient(credentials);
        const response = await client.executeSQL(database_id, sql, parameters, tag_configs);
        // Guard for Metabase query failures (bad SQL, missing table, permission denied)
        if (response.status === "failed") {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `queries_execute_sql error: Query failed — ${response.error ?? "unknown error"}`,
              },
            ],
          };
        }
        const text = formatQueryResult(response, max_rows);
        return { content: [{ type: "text", text }] };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // T-03-02: never echo METABASE_API_KEY or raw request URL
        return {
          isError: true,
          content: [{ type: "text", text: `queries_execute_sql error: ${msg}` }],
        };
      }
    },
  );

  // -------------------------------------------------------------------------
  // Tool: cards_execute (QUERY-03)
  // -------------------------------------------------------------------------
  // Runs a saved Metabase question (card) by ID and returns results in the
  // same Markdown format as queries_execute_sql (D-14 from 03-CONTEXT.md).
  //
  // T-03-05: card_id validated with z.number().int().positive() — prevents
  //          string/float/negative values from being interpolated into URL path.
  // T-03-06: missing response.data.cols guard — MBQL cards may return a
  //          different envelope; return a typed isError message instead of throwing.
  // T-03-02: error messages never include METABASE_API_KEY or request URL.
  // D-12: per-handler MetabaseClient instantiation.
  // D-14: NO card-metadata header — output is identical in shape to queries_execute_sql.

  server.registerTool(
    "cards_execute",
    {
      description: "Run a saved Metabase question (card) by ID and return results as a Markdown table. Defaults to 50 rows; pass max_rows to adjust. Pass parameters by template-tag name (see cards_get); id, type and target (variable vs dimension) are taken from the card, and tags you omit use their saved defaults. Only native SQL cards are fully supported.",
      inputSchema: {
        card_id: z.number().int().positive().describe("Metabase saved question (card) ID"),
        max_rows: z
          .number()
          .int()
          .positive()
          .optional()
          .default(50)
          .describe("Maximum rows to return (default 50)"),
        parameters: z
          .array(
            z.object({
              name: z
                .string()
                .describe("Template tag name matching {{name}} in the saved question SQL"),
              value: parameterValueSchema,
              type: z
                .string()
                .optional()
                .describe(
                  "Metabase param type, e.g. 'category', 'date/single', 'number/=', 'date/all-options', 'temporal-unit'. Usually omit it: it is inferred from the tag (and, for saved cards, from the card's own parameter).",
                ),
            }),
          )
          .optional()
          .describe("Filter parameters for {{template_tag}} placeholders in the saved question"),
      },
    },
    async ({ card_id, max_rows, parameters }) => {
      try {
        const client = new MetabaseClient(credentials);
        const response = await client.executeCard(card_id, parameters);
        // T-03-06: Guard for MBQL / unsupported card types where data.cols may be absent
        if (response.data?.cols === undefined) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: "cards_execute error: Unsupported card type — only native SQL cards are fully supported.",
              },
            ],
          };
        }
        // Guard for Metabase query failures (bad SQL, missing table, permission denied)
        if (response.status === "failed") {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `cards_execute error: Query failed — ${response.error ?? "unknown error"}`,
              },
            ],
          };
        }
        const text = formatQueryResult(response, max_rows);
        return { content: [{ type: "text", text }] };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // T-03-02: never echo METABASE_API_KEY or raw request URL
        return {
          isError: true,
          content: [{ type: "text", text: `cards_execute error: ${msg}` }],
        };
      }
    },
  );

  // -------------------------------------------------------------------------
  // Tool: queries_export (QUERY-04)
  // -------------------------------------------------------------------------
  // Exports a full query result set as raw CSV text by calling the
  // /api/dataset/csv endpoint, which bypasses Metabase's silent 2,000-row
  // JSON cap that queries_execute_sql hits.
  //
  // No max_rows parameter — CSV export returns the full result set (D-08).
  // Returns raw CSV as a single text content item with no Markdown formatting (D-08).
  //
  // T-03-07: database_id validated with z.number().int().positive()
  // T-03-08: error messages never include METABASE_API_KEY or request URL
  // D-12: per-handler MetabaseClient instantiation

  server.registerTool(
    "queries_export",
    {
      description: "Export a full query result set as raw CSV text via /api/dataset/csv. Bypasses the 2,000-row JSON cap that queries_execute_sql hits. Returns the complete result set with no row limit.",
      inputSchema: {
        database_id: z.number().int().positive().describe("Metabase database ID"),
        sql: z.string().describe("SQL query to export"),
        parameters: z
          .array(
            z.object({
              name: z
                .string()
                .describe("Template tag name matching {{name}} in SQL"),
              value: parameterValueSchema,
              type: z
                .string()
                .optional()
                .describe(
                  "Metabase param type, e.g. 'category', 'date/single', 'number/=', 'date/all-options', 'temporal-unit'. Usually omit it: it is inferred from the tag (and, for saved cards, from the card's own parameter).",
                ),
            }),
          )
          .optional()
          .describe("Filter parameters for {{template_tag}} placeholders in SQL"),
        tag_configs: z
          .record(z.string(), tagConfigSchema)
          .optional()
          .describe(
            "Optional template-tag configuration, same as cards_create — e.g. turn {{date}} into a Field Filter {type:'dimension', field_id, widget_type:'date/all-options', alias:'created'} or {{unit}} into a time grouping {type:'temporal-unit', field_id, alias}. Lets you test a filter before saving it on a card.",
          ),
      },
    },
    async ({ database_id, sql, parameters, tag_configs }) => {
      try {
        const client = new MetabaseClient(credentials);
        const csv = await client.exportCSV(database_id, sql, parameters, tag_configs);
        return { content: [{ type: "text", text: csv }] };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // T-03-08: never echo METABASE_API_KEY or raw request URL
        return {
          isError: true,
          content: [{ type: "text", text: `queries_export error: ${msg}` }],
        };
      }
    },
  );

  // -------------------------------------------------------------------------
  // Tool: cards_list (CARDS-01, CARDS-02)
  // -------------------------------------------------------------------------
  // Lists saved questions with optional name substring filter.
  // Returns a Markdown table with ID, name, description, database ID, creator,
  // and last-updated date.
  //
  // T-04-02: error messages never include METABASE_API_KEY or raw URL
  // T-04-03: encodeURIComponent applied to name_filter in GET /api/card?q=
  // T-04-05: escapeMd() applied to all name/description/creator cells
  // D-12: per-handler MetabaseClient instantiation

  server.registerTool(
    "cards_list",
    {
      description: "List saved questions (cards). Optionally filter by name substring. Returns ID, name, description, database ID, creator, and last-updated date as a Markdown table.",
      inputSchema: {
        name_filter: z
          .string()
          .optional()
          .describe("Optional case-insensitive substring to filter card names"),
      },
    },
    async ({ name_filter }) => {
      try {
        const client = new MetabaseClient(credentials);
        const cards = await client.listCards(name_filter);
        const header =
          "| ID | Name | Description | Database ID | Creator | Updated |\n" +
          "|----|------|-------------|-------------|---------|---------|";
        const rows = cards
          .map(
            (c) =>
              `| ${c.id} | ${escapeMd(c.name)} | ${escapeMd(c.description ?? "—")} | ${c.database_id ?? "—"} | ${escapeMd(c.creator?.common_name ?? String(c.creator_id))} | ${escapeMd(c.updated_at)} |`,
          )
          .join("\n");
        const text = rows.length > 0 ? `${header}\n${rows}` : header;
        return { content: [{ type: "text", text }] };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // T-04-02: never echo METABASE_API_KEY or raw request URL
        return {
          isError: true,
          content: [{ type: "text", text: `cards_list error: ${msg}` }],
        };
      }
    },
  );

  // -------------------------------------------------------------------------
  // Tool: cards_find (CARDS-02b)
  // -------------------------------------------------------------------------
  // Searches saved questions by name substring and returns full SQL for each
  // match. One call replaces cards_list + N×cards_get when the agent needs to
  // locate a card by name and inspect its query.
  // Results capped at 10 to avoid large responses.

  server.registerTool(
    "cards_find",
    {
      description: "Find saved questions by name and return their SQL. Use this when you know (part of) the card name. Returns ID, name, and SQL for each match — no need to call cards_get separately.",
      inputSchema: {
        name: z.string().min(1).describe("Name substring to search for (case-insensitive)"),
      },
    },
    async ({ name }) => {
      try {
        const client = new MetabaseClient(credentials);
        const cards = await client.listCards(name);
        if (cards.length === 0) {
          return { content: [{ type: "text", text: `No cards found matching "${name}".` }] };
        }
        const capped = cards.slice(0, 10);
        const lines: string[] = [
          `Found ${cards.length} card(s) matching "${name}"${cards.length > 10 ? " (showing first 10)" : ""}:`,
          "",
        ];
        for (const item of capped) {
          try {
            const card = await client.getCard(item.id);
            const nativeStage = card.dataset_query.stages?.find(
              (s) => s["lib/type"] === "mbql.stage/native",
            );
            const sql = nativeStage?.native ?? card.dataset_query.native?.query;
            lines.push(`### ${escapeMd(card.name)} (id=${card.id})`);
            if (sql) {
              lines.push("```sql");
              lines.push(sql.replace(/```/g, "\\`\\`\\`"));
              lines.push("```");
            } else {
              lines.push("*(non-native card — SQL not available)*");
            }
            lines.push("");
          } catch {
            lines.push(`### ${escapeMd(item.name)} (id=${item.id})`);
            lines.push("*(could not load details)*");
            lines.push("");
          }
        }
        return { content: [{ type: "text", text: lines.join("\n") }] };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { isError: true, content: [{ type: "text", text: `cards_find error: ${msg}` }] };
      }
    },
  );

  // -------------------------------------------------------------------------
  // Tool: cards_get (CARDS-03)
  // -------------------------------------------------------------------------
  // Returns the full saved question including its SQL query definition,
  // visualization settings presence, and metadata.
  //
  // T-04-01: card_id validated with z.number().int().positive() — prevents
  //          string/path injection into /api/card/:id
  // T-04-02: error messages never include METABASE_API_KEY or raw URL
  // T-04-05: escapeMd() applied to text metadata fields
  // Pitfall 4: MBQL cards have no native.query — guard with type === "native" check
  // D-12: per-handler MetabaseClient instantiation

  server.registerTool(
    "cards_get",
    {
      description: "Retrieve the full saved question: SQL, template tags (type, bound field_id + 'schema.table.column', alias, widget_type, default, required), card parameters (dropdown values source, defaults, multi-select), display type and visualization settings.",
      inputSchema: {
        card_id: z
          .number()
          .int()
          .positive()
          .describe("Metabase saved question (card) ID"),
      },
    },
    async ({ card_id }) => {
      try {
        const client = new MetabaseClient(credentials);
        const card: MetabaseCard = await client.getCard(card_id);
        const text = formatCardDetail(card, await resolveTagFieldLabels(client, card)).join("\n");
        return { content: [{ type: "text", text }] };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // T-04-02: never echo METABASE_API_KEY or raw request URL
        return {
          isError: true,
          content: [{ type: "text", text: `cards_get error: ${msg}` }],
        };
      }
    },
  );

  // -------------------------------------------------------------------------
  // Tool: cards_create (CARDS-04)
  // -------------------------------------------------------------------------
  // Creates a native SQL saved question in Metabase and returns the new card ID.
  //
  // T-04-01: database_id validated with z.number().int().positive() — prevents
  //          string/path injection into the POST body
  // T-04-02: error messages never include METABASE_API_KEY or raw URL
  // T-04-08: createCard sends only defined fields — never null
  // D-12: per-handler MetabaseClient instantiation

  server.registerTool(
    "cards_create",
    {
      description: "Create a native SQL saved question in Metabase from a database ID, SQL query, and display name. Returns the new card ID. Field Filter widget_type is auto-detected from the target field's type when omitted and validated against it before saving.",
      inputSchema: {
        database_id: z
          .number()
          .int()
          .positive()
          .describe("Metabase database ID the SQL runs against"),
        sql: z.string().min(1).describe("Native SQL query body"),
        name: z.string().min(1).describe("Display name for the saved question"),
        description: z.string().optional().describe("Optional description"),
        display: z
          .string()
          .optional()
          .describe(
            "Visualization type (default 'table'). Common values: 'table' | 'line' | 'bar' | 'area' | 'pie' | 'scalar' | 'smartscalar' | 'row' | 'combo' | 'scatter' | 'funnel' | 'waterfall' | 'gauge' | 'progress' | 'map' | 'pivot'.",
          ),
        tag_types: z
          .record(z.string(), z.string())
          .optional()
          .describe(
            "Override the Metabase type for specific {{template_tag}} variables. Map of tag name to type: 'text' | 'date' | 'number' | 'dimension'. Example: {\"start_date\": \"date\", \"amount\": \"number\"}",
          ),
        tag_configs: z
          .record(
            z.string(),
            tagConfigSchema,
          )
          .optional()
          .describe(
            "Full tag configuration for {{template_tag}} variables. Supersedes tag_types. Use for dimension tags: set type='dimension', field_id=<id> to create a working dashboard filter; widget_type is auto-detected from the field's type when omitted and validated against it before saving. Example: {\"sprint_name\": {\"type\": \"dimension\", \"field_id\": 12694}}",
          ),
        collection_id: z
          .number()
          .int()
          .positive()
          .nullable()
          .optional()
          .describe("Collection (folder) ID to put it in; null = root collection ('Our analytics'). See collections_list."),
        dashboard_id: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Save the card inside this dashboard (a 'dashboard question' that lives only in that dashboard) instead of a collection. Mutually exclusive with collection_id."),
      },
    },
    async ({ database_id, sql, name, description, display, tag_types, tag_configs, collection_id, dashboard_id }) => {
      try {
        if (collection_id !== undefined && dashboard_id !== undefined) {
          throw new Error("pass either collection_id or dashboard_id, not both");
        }
        const client = new MetabaseClient(credentials);
        const created = await client.createCard(database_id, sql, name, description, tag_types, tag_configs, display, undefined, { collectionId: collection_id, dashboardId: dashboard_id });
        return {
          content: [{ type: "text", text: `Card created successfully. Card ID: ${created.id}` }],
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // T-04-02: never echo METABASE_API_KEY or raw request URL
        return {
          isError: true,
          content: [{ type: "text", text: `cards_create error: ${msg}` }],
        };
      }
    },
  );

  // -------------------------------------------------------------------------
  // Tool: cards_update (CARDS-05)
  // -------------------------------------------------------------------------
  // Updates a card's name, description, or SQL. Only provided fields are sent
  // in the PUT body — undefined fields are never sent (T-04-08).
  //
  // When updating SQL, database_id is required because Metabase's PUT /api/card/:id
  // requires a complete dataset_query envelope when changing the query (Pitfall 3).
  //
  // T-04-01: card_id validated with z.number().int().positive()
  // T-04-02: error messages never include METABASE_API_KEY or raw URL
  // T-04-08: updateCard only includes keys whose value is defined; never sends null
  // D-12: per-handler MetabaseClient instantiation

  server.registerTool(
    "cards_update",
    {
      description: "Update a saved question's name, description, SQL, or location (collection_id moves it to a folder, dashboard_id saves it inside a dashboard). Only the provided fields are changed. Requires database_id when updating sql. Pass ref_card_id to copy template-tag types from another card (fixes broken filter types). Field Filter widget_type is auto-detected from the target field's type when omitted and validated against it before saving.",
      inputSchema: {
        card_id: z
          .number()
          .int()
          .positive()
          .describe("Card ID to update"),
        name: z.string().min(1).optional().describe("New display name"),
        description: z.string().optional().describe("New description"),
        sql: z.string().min(1).optional().describe("New SQL query body"),
        database_id: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Required when updating sql — the database the SQL runs against"),
        ref_card_id: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Card ID to copy template-tag types from. Use this to restore broken filter types by providing a reference card with correct types."),
        tag_types: z
          .record(z.string(), z.string())
          .optional()
          .describe(
            "Override the Metabase type for specific {{template_tag}} variables when updating SQL. Map of tag name to type: 'text' | 'date' | 'number' | 'dimension'. Takes priority over source-card types. Example: {\"start_date\": \"date\"}",
          ),
        tag_configs: z
          .record(
            z.string(),
            tagConfigSchema,
          )
          .optional()
          .describe(
            "Full tag configuration for {{template_tag}} variables. Supersedes tag_types. Use for dimension tags: set type='dimension', field_id=<id> to create a working dashboard filter; widget_type is auto-detected from the field's type when omitted and validated against it before saving. Example: {\"sprint_name\": {\"type\": \"dimension\", \"field_id\": 12694}}",
          ),
        display: z
          .string()
          .optional()
          .describe(
            "Visualization type. Common values: 'table' | 'line' | 'bar' | 'area' | 'pie' | 'scalar' | 'smartscalar' | 'row' | 'combo' | 'scatter' | 'funnel' | 'waterfall' | 'gauge' | 'progress' | 'map' | 'pivot'. Example: 'bar'",
          ),
        visualization_settings: z
          .record(z.string(), z.unknown())
          .optional()
          .describe(
            "Visualization settings object. For bar/line charts use graph.dimensions and graph.metrics to set axes. Example: {\"graph.dimensions\": [\"День\"], \"graph.metrics\": [\"Общая сумма\"]}",
          ),
        collection_id: z
          .number()
          .int()
          .positive()
          .nullable()
          .optional()
          .describe("Collection (folder) ID to move the card to; null = root collection ('Our analytics'). See collections_list."),
        dashboard_id: z
          .number()
          .int()
          .positive()
          .nullable()
          .optional()
          .describe("Move the card inside this dashboard (dashboard question). null = take it out of the dashboard (combine with collection_id to choose the folder)."),
      },
    },
    async ({ card_id, name, description, sql, database_id, ref_card_id, tag_types, tag_configs, display, visualization_settings, collection_id, dashboard_id }) => {
      // Pitfall 3: dataset_query.database is mandatory when changing SQL
      if (sql !== undefined && database_id === undefined) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "cards_update error: database_id is required when updating sql",
            },
          ],
        };
      }
      try {
        const client = new MetabaseClient(credentials);
        await client.updateCard(card_id, { name, description, sql, databaseId: database_id, refCardId: ref_card_id, tagTypes: tag_types, tagConfigs: tag_configs, display, visualizationSettings: visualization_settings, collectionId: collection_id, dashboardId: dashboard_id });
        return {
          content: [{ type: "text", text: "Card updated successfully." }],
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // T-04-02: never echo METABASE_API_KEY or raw request URL
        return {
          isError: true,
          content: [{ type: "text", text: `cards_update error: ${msg}` }],
        };
      }
    },
  );

  // -------------------------------------------------------------------------
  // Tool: cards_delete (CARDS-06)
  // -------------------------------------------------------------------------
  // Deletes a saved question by ID. Uses the v0.59 DELETE /api/card/:id endpoint
  // (hard delete — card is removed permanently).
  //
  // T-04-01: card_id validated with z.number().int().positive() — prevents
  //          string/path injection into the DELETE /api/card/:id URL path
  // T-04-02: error messages never include METABASE_API_KEY or raw URL
  // D-12: per-handler MetabaseClient instantiation

  server.registerTool(
    "cards_delete",
    {
      description: "Delete a saved question by ID. Permanently removes the card from Metabase.",
      inputSchema: {
        card_id: z
          .number()
          .int()
          .positive()
          .describe("Card ID to delete"),
      },
    },
    async ({ card_id }) => {
      try {
        const client = new MetabaseClient(credentials);
        await client.deleteCard(card_id);
        return {
          content: [{ type: "text", text: "Card deleted successfully." }],
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // T-04-02: never echo METABASE_API_KEY or raw request URL
        return {
          isError: true,
          content: [{ type: "text", text: `cards_delete error: ${msg}` }],
        };
      }
    },
  );

  // -------------------------------------------------------------------------
  // Tool: dashboards_list (DASH-01, DASH-02)
  // -------------------------------------------------------------------------
  // Lists dashboards with optional name substring filter (client-side only —
  // GET /api/dashboard has no ?q= param unlike GET /api/card).
  // Returns a Markdown table with ID, name, description, card count, updated date.
  //
  // Card count computed defensively: (d.dashcards ?? d.ordered_cards ?? []).length
  // (Pitfall 6 — list items may carry dashcards OR ordered_cards or neither).
  //
  // T-5-02: error messages never include METABASE_API_KEY or raw URL
  // T-5-05: escapeMd() applied to all name/description cells
  // D-12: per-handler MetabaseClient instantiation

  // -------------------------------------------------------------------------
  // Collections (folders) for cards, models and dashboards
  // -------------------------------------------------------------------------
  const collectionRef = z
    .union([z.number().int().positive(), z.literal("root")])
    .describe("Collection ID, or 'root' for the root collection ('Our analytics')");

  server.registerTool(
    "collections_list",
    {
      description: "List collections (folders) as a Markdown table: ID, name, parent ID, location path. Use the ID as collection_id in cards_create/update, dashboards_create/update and collections_create.",
      inputSchema: {
        name_filter: z.string().optional().describe("Optional case-insensitive substring to filter collection names"),
      },
    },
    async ({ name_filter }) => {
      try {
        const client = new MetabaseClient(credentials);
        let cols = (await client.listCollections()).filter((c) => !c.archived && c.personal_owner_id == null);
        if (name_filter) {
          const lower = name_filter.toLowerCase();
          cols = cols.filter((c) => c.name.toLowerCase().includes(lower));
        }
        const header = "| ID | Name | Parent ID | Location |\n|----|------|-----------|----------|";
        const rows = cols.map(
          (c) => `| ${c.id} | ${escapeMd(c.name)} | ${c.parent_id ?? (c.id === "root" ? "—" : "root")} | ${escapeMd(c.location ?? "—")} |`,
        );
        return { content: [{ type: "text", text: rows.length > 0 ? `${header}\n${rows.join("\n")}` : header }] };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { isError: true, content: [{ type: "text", text: `collections_list error: ${msg}` }] };
      }
    },
  );

  server.registerTool(
    "collections_get",
    {
      description: "Show a collection (folder) and its contents: sub-collections, cards (questions), models and dashboards.",
      inputSchema: { collection_id: collectionRef },
    },
    async ({ collection_id }) => {
      try {
        const client = new MetabaseClient(credentials);
        const [col, items] = await Promise.all([
          client.getCollection(collection_id),
          client.getCollectionItems(collection_id),
        ]);
        const header = "| Type | ID | Name | Display |\n|------|----|------|---------|";
        const rows = items.map(
          (i) => `| ${escapeMd(i.model)} | ${i.id} | ${escapeMd(i.name)} | ${escapeMd(i.display ?? "—")} |`,
        );
        const text = [
          `**Collection ${col.id}: ${escapeMd(col.name)}**`,
          col.description ? `Description: ${escapeMd(col.description)}` : "",
          "",
          rows.length > 0 ? `${header}\n${rows.join("\n")}` : "(empty)",
        ].join("\n");
        return { content: [{ type: "text", text }] };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { isError: true, content: [{ type: "text", text: `collections_get error: ${msg}` }] };
      }
    },
  );

  server.registerTool(
    "collections_create",
    {
      description: "Create a collection (folder). Omit parent_id to create it at the root. Returns the new collection ID.",
      inputSchema: {
        name: z.string().min(1).describe("Collection name"),
        description: z.string().optional().describe("Optional description"),
        parent_id: z.number().int().positive().optional().describe("Parent collection ID; omit for root"),
      },
    },
    async ({ name, description, parent_id }) => {
      try {
        const client = new MetabaseClient(credentials);
        const created = await client.createCollection(name, description, parent_id);
        return { content: [{ type: "text", text: `Collection created successfully. Collection ID: ${created.id}` }] };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { isError: true, content: [{ type: "text", text: `collections_create error: ${msg}` }] };
      }
    },
  );

  server.registerTool(
    "collections_update",
    {
      description: "Rename, re-describe, move (parent_id; null = root) or archive a collection. Archiving moves it and its contents to Trash.",
      inputSchema: {
        collection_id: z.number().int().positive().describe("Collection ID to update"),
        name: z.string().min(1).optional().describe("New name"),
        description: z.string().optional().describe("New description"),
        parent_id: z.number().int().positive().nullable().optional().describe("New parent collection ID; null = move to root"),
        archived: z.boolean().optional().describe("true = move to Trash, false = restore"),
      },
    },
    async ({ collection_id, name, description, parent_id, archived }) => {
      try {
        const client = new MetabaseClient(credentials);
        await client.updateCollection(collection_id, { name, description, parentId: parent_id, archived });
        return { content: [{ type: "text", text: "Collection updated successfully." }] };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { isError: true, content: [{ type: "text", text: `collections_update error: ${msg}` }] };
      }
    },
  );

  server.registerTool(
    "dashboards_list",
    {
      description: "List dashboards. Optionally filter by name substring. Returns ID, name, description, card count, and last-updated date as a Markdown table.",
      inputSchema: {
        name_filter: z
          .string()
          .optional()
          .describe("Optional case-insensitive substring to filter dashboard names"),
      },
    },
    async ({ name_filter }) => {
      try {
        const client = new MetabaseClient(credentials);
        const dashboards = await client.listDashboards(name_filter);
        // Metabase v0.59 list items do not include dashcard_count or dashcards — card
        // counts require a detail fetch per dashboard. Fetch in parallel (up to 20) so
        // the list stays responsive; dashboards beyond 20 show "?" in the Cards column.
        const DETAIL_FETCH_LIMIT = 20;
        const toFetch = dashboards.slice(0, DETAIL_FETCH_LIMIT);
        const details = await Promise.all(
          toFetch.map((d) =>
            client.getDashboard(d.id).then((detail) => ({
              id: d.id,
              count: (detail.dashcards ?? []).length,
            })).catch(() => ({ id: d.id, count: 0 }))
          )
        );
        const countMap = new Map(details.map((r) => [r.id, r.count]));
        const header =
          "| ID | Name | Description | Cards | Updated |\n" +
          "|----|------|-------------|-------|---------|";
        const rows = dashboards
          .map((d) => {
            const cards = countMap.has(d.id) ? countMap.get(d.id) : "?";
            return `| ${d.id} | ${escapeMd(d.name)} | ${escapeMd(d.description ?? "—")} | ${cards} | ${escapeMd(d.updated_at)} |`;
          })
          .join("\n");
        const text = rows.length > 0 ? `${header}\n${rows}` : header;
        return { content: [{ type: "text", text }] };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // T-5-02: never echo METABASE_API_KEY or raw request URL
        return {
          isError: true,
          content: [{ type: "text", text: `dashboards_list error: ${msg}` }],
        };
      }
    },
  );

  // -------------------------------------------------------------------------
  // Tool: dashboards_get (DASH-03)
  // -------------------------------------------------------------------------
  // Returns full dashboard details: name, description, filter parameter
  // definitions, and all placed cards with positions and two-tier IDs.
  //
  // The "Dashcard ID" column is the placement id the agent must use for
  // remove/update/connect operations (Pitfall 1 — two-tier ID model).
  //
  // T-5-path: dashboard_id validated with z.number().int().positive() — prevents
  //           string/path injection into /api/dashboard/:id
  // T-5-02: error messages never include METABASE_API_KEY or raw URL
  // T-5-05: escapeMd() applied to all name/description/parameter cells
  // D-12: per-handler MetabaseClient instantiation

  server.registerTool(
    "dashboards_get",
    {
      description: "Retrieve full dashboard details: name, description, filter parameter definitions, and all placed cards with their positions, sizes, and dashcard IDs.",
      inputSchema: {
        dashboard_id: z
          .number()
          .int()
          .positive()
          .describe("Metabase dashboard ID"),
      },
    },
    async ({ dashboard_id }) => {
      try {
        const client = new MetabaseClient(credentials);
        const dashboard = await client.getDashboard(dashboard_id);

        const lines: string[] = [
          `## ${escapeMd(dashboard.name)} (id=${dashboard.id})`,
          `**Description:** ${escapeMd(dashboard.description ?? "—")}`,
          `**Updated:** ${escapeMd(dashboard.updated_at)}`,
        ];
        const tabs = dashboard.tabs ?? [];
        if (tabs.length > 0) {
          lines.push(`**Tabs:** ${tabs.map((tb) => `${tb.id} "${escapeMd(tb.name)}"`).join(", ")}`);
        }
        lines.push("", "### Filter Parameters");

        if (dashboard.parameters.length === 0) {
          lines.push("(none)");
        } else {
          // Which dashcards each filter is wired to, and through which tag/field
          const connections = new Map<string, string[]>();
          for (const dc of dashboard.dashcards) {
            for (const m of dc.parameter_mappings ?? []) {
              const list = connections.get(m.parameter_id) ?? [];
              list.push(`${dc.id} → ${describeMappingTarget(m.target)}`);
              connections.set(m.parameter_id, list);
            }
          }
          lines.push("| Parameter ID | Name | Type | Slug | Default | Values source | Options | Connected dashcards |");
          lines.push("|-------------|------|------|------|---------|---------------|---------|---------------------|");
          for (const p of dashboard.parameters) {
            const options: string[] = [];
            if (p.required) options.push("required");
            if (p.isMultiSelect === false) options.push("single-select");
            if (p.temporal_units) options.push(`units: ${p.temporal_units.join("/")}`);
            if ((p.filteringParameters ?? []).length > 0) options.push(`linked to: ${p.filteringParameters!.join(", ")}`);
            const connected = connections.get(p.id) ?? [];
            lines.push(
              `| ${escapeMd(p.id)} | ${escapeMd(p.name)} | ${escapeMd(p.type)} | ${escapeMd(p.slug)} | ${escapeMd(p.default === undefined ? "—" : JSON.stringify(p.default))} | ${escapeMd(describeValuesSource(p))} | ${escapeMd(options.join(", ") || "—")} | ${escapeMd(connected.length > 0 ? connected.join("; ") : "NOT CONNECTED")} |`,
            );
          }
        }

        lines.push("");
        lines.push("### Cards");

        if (dashboard.dashcards.length === 0) {
          lines.push("(none)");
        } else {
          // "Dashcard ID" = placement id; "Card ID" = saved question id (Pitfall 1)
          // card_id is null for virtual cards (text, heading, link, iframe) — show their kind
          lines.push("| Dashcard ID | Card ID | Card | Display | Tab ID | Row | Col | Width | Height |");
          lines.push("|------------|---------|------|---------|--------|-----|-----|-------|--------|");
          for (const dc of dashboard.dashcards) {
            const virtualDisplay = (dc.visualization_settings?.["virtual_card"] as { display?: string } | undefined)?.display;
            const cardCell = dc.card_id ?? `(${virtualDisplay ?? "empty virtual card"})`;
            const display = dc.card_id === null ? (virtualDisplay ?? "—") : (dc.card?.display ?? "—");
            lines.push(
              `| ${dc.id} | ${cardCell} | ${escapeMd(dc.card?.name ?? "—")} | ${escapeMd(display)} | ${dc.dashboard_tab_id ?? "—"} | ${dc.row} | ${dc.col} | ${dc.size_x} | ${dc.size_y} |`,
            );
          }

          // Dashcard-level visualization settings: text/link content of virtual
          // cards and per-dashboard overrides (title, colors, goal…) of questions.
          const withSettings = dashboard.dashcards.filter(
            (dc) => dc.card_id === null || Object.keys(dc.visualization_settings ?? {}).length > 0,
          );
          if (withSettings.length > 0) {
            lines.push("", "### Dashcard visualization settings");
            lines.push("Per-dashboard overrides (for questions) and content (for text/heading/link cards). The question's own settings are in cards_get.");
            for (const dc of withSettings) {
              const vs = { ...(dc.visualization_settings ?? {}) };
              delete vs["virtual_card"];
              const label = dc.card_id === null ? `(${(dc.visualization_settings?.["virtual_card"] as { display?: string } | undefined)?.display ?? "empty virtual card"})` : `card ${dc.card_id}`;
              lines.push(`- dashcard ${dc.id} ${label}: \`${JSON.stringify(vs)}\``);
            }
          }
        }

        const text = lines.join("\n");
        return { content: [{ type: "text", text }] };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // T-5-02: never echo METABASE_API_KEY or raw request URL
        return {
          isError: true,
          content: [{ type: "text", text: `dashboards_get error: ${msg}` }],
        };
      }
    },
  );

  // -------------------------------------------------------------------------
  // Tool: dashboards_create (DASH-04)
  // -------------------------------------------------------------------------
  // Creates a new empty dashboard and returns the new dashboard ID.
  // parameters:[] (empty array) is always sent — never parameters:null
  // (null causes Metabase validation errors — Anti-Pattern).
  //
  // T-5-val: name validated with z.string().min(1) — rejects empty/missing name
  // T-5-02: error messages never include METABASE_API_KEY or raw URL
  // D-12: per-handler MetabaseClient instantiation

  server.registerTool(
    "dashboards_create",
    {
      description: "Create a new empty dashboard. Requires a name; description is optional. Returns the new dashboard ID.",
      inputSchema: {
        name: z.string().min(1).describe("Display name for the dashboard"),
        description: z.string().optional().describe("Optional dashboard description"),
        collection_id: z
          .number()
          .int()
          .positive()
          .nullable()
          .optional()
          .describe("Collection (folder) ID to put it in; null = root collection ('Our analytics'). See collections_list."),
      },
    },
    async ({ name, description, collection_id }) => {
      try {
        const client = new MetabaseClient(credentials);
        const created = await client.createDashboard(name, description, collection_id);
        return {
          content: [{ type: "text", text: `Dashboard created successfully. Dashboard ID: ${created.id}` }],
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // T-5-02: never echo METABASE_API_KEY or raw request URL
        return {
          isError: true,
          content: [{ type: "text", text: `dashboards_create error: ${msg}` }],
        };
      }
    },
  );

  // -------------------------------------------------------------------------
  // Tool: dashboards_update (DASH-05)
  // -------------------------------------------------------------------------
  // Renames a dashboard or changes its description. Only provided fields are
  // sent in the PUT body — undefined fields are never sent (T-5-null).
  //
  // Note: parameters management is handled by dashboards_add_filter in Plan 03;
  // this tool covers DASH-05 rename/description only.
  //
  // T-5-path: dashboard_id validated with z.number().int().positive() — prevents
  //           string/path injection into /api/dashboard/:id
  // T-5-02: error messages never include METABASE_API_KEY or raw URL
  // T-5-null: updateDashboard only sends keys whose value is defined; never null
  // D-12: per-handler MetabaseClient instantiation

  server.registerTool(
    "dashboards_update",
    {
      description: "Update a dashboard's metadata. Only the provided fields are changed. Preserves parameters, tabs, and all other dashboard fields via read-modify-write.",
      inputSchema: {
        dashboard_id: z.number().int().positive().describe("Dashboard ID to update"),
        name: z.string().min(1).optional().describe("New display name"),
        description: z.string().optional().describe("New description"),
        auto_apply_filters: z.boolean().optional().describe("When true, filters are applied automatically as the user types. When false, a button must be clicked to apply."),
        width: z.enum(["full", "fixed"]).optional().describe("Dashboard layout width: 'full' stretches to the browser viewport; 'fixed' uses a fixed-width container."),
        collection_id: z
          .number()
          .int()
          .positive()
          .nullable()
          .optional()
          .describe("Collection (folder) ID to move the dashboard to; null = root collection ('Our analytics'). See collections_list."),
      },
    },
    async ({ dashboard_id, name, description, auto_apply_filters, width, collection_id }) => {
      try {
        const client = new MetabaseClient(credentials);
        const current = await client.getDashboard(dashboard_id);
        await client.updateDashboard(dashboard_id, {
          name,
          description,
          parameters: current.parameters,
          tabs: current.tabs,
          auto_apply_filters,
          width,
          collectionId: collection_id,
        });
        return {
          content: [{ type: "text", text: "Dashboard updated successfully." }],
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [{ type: "text", text: `dashboards_update error: ${msg}` }],
        };
      }
    },
  );

  // -------------------------------------------------------------------------
  // Tool: dashboards_delete (DASH-06)
  // -------------------------------------------------------------------------
  // Deletes a dashboard by ID. Uses the v0.59 DELETE /api/dashboard/:id endpoint
  // (hard delete — dashboard is removed permanently). The soft-delete alternative
  // PUT /api/dashboard/:id {archived:true} is equally valid for DASH-06 purposes
  // since archived dashboards are excluded from the default GET /api/dashboard list.
  //
  // T-5-path: dashboard_id validated with z.number().int().positive() — prevents
  //           string/path injection into the DELETE URL path
  // T-5-02: error messages never include METABASE_API_KEY or raw URL
  // D-12: per-handler MetabaseClient instantiation

  server.registerTool(
    "dashboards_delete",
    {
      description: "Delete a dashboard by ID. Permanently removes the dashboard from Metabase.",
      inputSchema: {
        dashboard_id: z.number().int().positive().describe("Dashboard ID to delete"),
      },
    },
    async ({ dashboard_id }) => {
      try {
        const client = new MetabaseClient(credentials);
        await client.deleteDashboard(dashboard_id);
        return {
          content: [{ type: "text", text: "Dashboard deleted successfully." }],
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // T-5-02: never echo METABASE_API_KEY or raw request URL
        return {
          isError: true,
          content: [{ type: "text", text: `dashboards_delete error: ${msg}` }],
        };
      }
    },
  );

  // -------------------------------------------------------------------------
  // Tool: dashboards_create_tab
  // -------------------------------------------------------------------------
  // Creates a new tab on an existing dashboard.
  // Uses PUT /api/dashboard/:id with tabs array containing a new entry with id: -1.
  // Returns the new tab ID — required for dashboards_add_card tab_id parameter.
  //
  // T-5-path: dashboard_id validated with z.number().int().positive()
  // T-5-02: error messages never include METABASE_API_KEY or raw URL
  // D-12: per-handler MetabaseClient instantiation

  server.registerTool(
    "dashboards_create_tab",
    {
      description: "Create a new tab on a dashboard. Returns the new tab ID — use it in dashboards_add_card's tab_id parameter to place cards on this tab.",
      inputSchema: {
        dashboard_id: z.number().int().positive().describe("Dashboard ID"),
        name: z.string().min(1).describe("Tab name, e.g. 'Overview' or 'Details'"),
      },
    },
    async ({ dashboard_id, name }) => {
      try {
        const client = new MetabaseClient(credentials);
        const tab = await client.addDashboardTab(dashboard_id, name);
        return {
          content: [
            {
              type: "text",
              text: `Tab '${name}' created. Tab ID: ${tab.id} (use this tab_id in dashboards_add_card or dashboards_add_text_card to place cards on this tab).`,
            },
          ],
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [{ type: "text", text: `dashboards_create_tab error: ${msg}` }],
        };
      }
    },
  );

  // -------------------------------------------------------------------------
  // Tool: dashboards_add_card (DASH-07)
  // -------------------------------------------------------------------------
  // Adds an existing saved question (card) to a dashboard at an optional grid
  // position. Returns the dashcard placement ID — agents must store this value;
  // it is required for remove/reposition/connect-filter operations and is
  // distinct from the saved question's card_id (Pitfall 1 — two-tier IDs).
  //
  // Under the hood: POST /api/dashboard/:id/cards with camelCase cardId in body
  // (Pitfall 3), then PUT /api/dashboard/:id/cards to set the grid position.
  //
  // T-5-path: dashboard_id / card_id validated with z.number().int().positive()
  // T-5-02: error messages never include METABASE_API_KEY or raw URL
  // D-12: per-handler MetabaseClient instantiation

  server.registerTool(
    "dashboards_add_card",
    {
      description: "Add an existing saved question to a dashboard at an optional grid position. Returns the dashcard ID — capture it; it is the placement ID needed for remove/reposition/filter-connect operations (it is NOT the card ID). Pass tab_id to place the card on a specific tab.",
      inputSchema: {
        dashboard_id: z.number().int().positive().describe("Dashboard ID"),
        card_id: z.number().int().positive().describe("Saved question (card) ID to place"),
        row: z.number().int().min(0).optional().describe("Row position, 0-indexed (default 0)"),
        col: z.number().int().min(0).optional().describe("Column position, 0-indexed (default 0)"),
        size_x: z.number().int().min(1).max(24).optional().describe("Width in grid units (default 12)"),
        size_y: z.number().int().min(1).optional().describe("Height in grid units (default 8)"),
        tab_id: z.number().int().positive().optional().describe("Tab ID to place the card on. Only relevant when the dashboard has tabs; defaults to the first tab if omitted."),
      },
    },
    async ({ dashboard_id, card_id, row, col, size_x, size_y, tab_id }) => {
      try {
        const client = new MetabaseClient(credentials);
        const dashcard = await client.addDashboardCard(dashboard_id, card_id, {
          row: row ?? 0,
          col: col ?? 0,
          size_x: size_x ?? 12,
          size_y: size_y ?? 8,
          tab_id,
        });
        return {
          content: [
            {
              type: "text",
              text: `Card added to dashboard. Dashcard ID: ${dashcard.id} (use this dashcard_id — not the card_id — for remove/reposition/connect-filter).`,
            },
          ],
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // T-5-02: never echo METABASE_API_KEY or raw request URL
        return {
          isError: true,
          content: [{ type: "text", text: `dashboards_add_card error: ${msg}` }],
        };
      }
    },
  );

  // -------------------------------------------------------------------------
  // Tool: dashboards_remove_card (DASH-08)
  // -------------------------------------------------------------------------
  // Removes a single card from a dashboard using its dashcard placement ID
  // (the id returned by dashboards_add_card or shown by dashboards_get).
  //
  // IMPORTANT: dashcard_id is the placement id, NOT the saved question's card_id
  // (Pitfall 1 — two-tier IDs). Using card_id here will 404 or remove the wrong card.
  //
  // Under the hood: DELETE /api/dashboard/:id/cards?dashcardId=<dashcard_id>
  //
  // T-5-path: dashboard_id / dashcard_id validated with z.number().int().positive()
  // T-5-02: error messages never include METABASE_API_KEY or raw URL
  // D-12: per-handler MetabaseClient instantiation

  server.registerTool(
    "dashboards_remove_card",
    {
      description: "Remove a single card from a dashboard using its dashcard placement ID (the ID returned by dashboards_add_card or shown in dashboards_get — NOT the card ID).",
      inputSchema: {
        dashboard_id: z.number().int().positive().describe("Dashboard ID"),
        dashcard_id: z.number().int().positive().describe("Dashcard placement ID to remove (NOT the card_id)"),
      },
    },
    async ({ dashboard_id, dashcard_id }) => {
      try {
        const client = new MetabaseClient(credentials);
        await client.removeDashboardCard(dashboard_id, dashcard_id);
        return {
          content: [{ type: "text", text: "Card removed from dashboard." }],
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // T-5-02: never echo METABASE_API_KEY or raw request URL
        return {
          isError: true,
          content: [{ type: "text", text: `dashboards_remove_card error: ${msg}` }],
        };
      }
    },
  );

  // -------------------------------------------------------------------------
  // Tool: dashboards_add_text_card
  // -------------------------------------------------------------------------
  // Adds a virtual card (markdown text block or heading) to a dashboard.
  // Virtual cards have no saved question — they display static text/markdown.
  // Uses the same PUT endpoint paths as dashboards_add_card.
  //
  // T-5-path: dashboard_id validated with z.number().int().positive()
  // T-5-02: error messages never include METABASE_API_KEY or raw URL
  // D-12: per-handler MetabaseClient instantiation

  server.registerTool(
    "dashboards_add_text_card",
    {
      description: "Add a markdown text block or heading to a dashboard. Use 'text' for multi-line markdown content (supports headers, lists, bold, etc.) and 'heading' for a single-line section title. Returns the dashcard ID.",
      inputSchema: {
        dashboard_id: z.number().int().positive().describe("Dashboard ID"),
        text: z.string().min(1).describe("Markdown content for 'text' cards, or plain text for 'heading' cards. Example: '## My Section\\nSome description here.'"),
        display: z
          .enum(["text", "heading"])
          .default("text")
          .describe("Card type: 'text' for a markdown block, 'heading' for a single-line section title."),
        row: z.number().int().min(0).optional().describe("Row position, 0-indexed (default 0)"),
        col: z.number().int().min(0).optional().describe("Column position, 0-indexed (default 0)"),
        size_x: z.number().int().min(1).max(24).optional().describe("Width in grid units (default 12)"),
        size_y: z.number().int().min(1).optional().describe("Height in grid units (default 2 for text, 1 for heading)"),
        tab_id: z.number().int().positive().optional().describe("Tab ID to place the card on. Only relevant when the dashboard has tabs; defaults to the first tab if omitted."),
      },
    },
    async ({ dashboard_id, text, display, row, col, size_x, size_y, tab_id }) => {
      try {
        const client = new MetabaseClient(credentials);
        const dashcard = await client.addDashboardTextCard(dashboard_id, text, display, {
          row: row ?? 0,
          col: col ?? 0,
          size_x: size_x ?? 12,
          size_y: size_y ?? (display === "heading" ? 1 : 2),
          tab_id,
        });
        return {
          content: [
            {
              type: "text",
              text: `Text card added to dashboard. Dashcard ID: ${dashcard.id} (use this dashcard_id for remove/reposition operations).`,
            },
          ],
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [{ type: "text", text: `dashboards_add_text_card error: ${msg}` }],
        };
      }
    },
  );

  // -------------------------------------------------------------------------
  // Tool: dashboards_update_card (DASH-09)
  // -------------------------------------------------------------------------
  // Repositions or resizes a single card on a dashboard by its dashcard placement
  // ID. Other cards on the dashboard are preserved (read-modify-write pattern).
  //
  // Read-modify-write (Pitfall 2):
  //   1. GET /api/dashboard/:id — fetch current dashcards array
  //   2. Modify the target dashcard's position fields
  //   3. PUT /api/dashboard/:id/cards — send ALL dashcards (omitting one removes it)
  //
  // T-5-path: dashboard_id / dashcard_id validated with z.number().int().positive()
  // T-5-rmw: preservation test asserts PUT body.cards includes all existing dashcards
  // T-5-02: error messages never include METABASE_API_KEY or raw URL
  // D-12: per-handler MetabaseClient instantiation

  server.registerTool(
    "dashboards_update_card",
    {
      description: "Reposition, resize, or move a card between tabs on a dashboard, and/or change its dashcard-level visualization settings. Identified by its dashcard placement ID. Other cards on the dashboard are preserved.",
      inputSchema: {
        dashboard_id: z.number().int().positive().describe("Dashboard ID"),
        dashcard_id: z.number().int().positive().describe("Dashcard placement ID to reposition/resize (NOT the card_id)"),
        row: z.number().int().min(0).optional().describe("New row position"),
        col: z.number().int().min(0).optional().describe("New column position"),
        size_x: z.number().int().min(1).max(24).optional().describe("New width in grid units"),
        size_y: z.number().int().min(1).optional().describe("New height in grid units"),
        tab_id: z.number().int().positive().optional().describe("Move the card to this tab ID. Only relevant when the dashboard has tabs."),
        visualization_settings: z
          .record(z.string(), z.unknown())
          .optional()
          .describe("Shallow-merged into this dashcard's own visualization settings (current values: dashboards_get). For questions these override the card's settings on this dashboard only, e.g. {\"card.title\": \"Выручка\", \"progress.goal\": 1000000}. For text/heading cards: {\"text\": \"new markdown\"}; link cards: {\"link\": {\"url\": \"https://…\"}}. A key set to null is removed. To change the question itself use cards_update."),
      },
    },
    async ({ dashboard_id, dashcard_id, row, col, size_x, size_y, tab_id, visualization_settings }) => {
      try {
        const client = new MetabaseClient(credentials);
        // Step 1: fetch current dashboard state (read-modify-write — Pitfall 2)
        const dashboard = await client.getDashboard(dashboard_id);
        // Step 2: locate the target dashcard
        const target = dashboard.dashcards.find((dc) => dc.id === dashcard_id);
        if (!target) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `dashboards_update_card error: dashcard ${dashcard_id} not found on dashboard ${dashboard_id}`,
              },
            ],
          };
        }
        // Step 3: build the FULL cards array — every dashcard must be included
        // (omitting any dashcard removes it from the dashboard — Pitfall 2)
        // Spread the original dashcard so visualization_settings (the whole content
        // of text/heading/link cards), series, action_id and inline_parameters survive.
        const fullCardsArray = dashboard.dashcards.map((dc) =>
          dc.id === dashcard_id
            ? {
                ...dc,
                row: row ?? dc.row,
                col: col ?? dc.col,
                size_x: size_x ?? dc.size_x,
                size_y: size_y ?? dc.size_y,
                dashboard_tab_id: tab_id !== undefined ? tab_id : (dc.dashboard_tab_id ?? null),
                ...(visualization_settings !== undefined
                  ? { visualization_settings: mergeSettings(dc.visualization_settings ?? {}, visualization_settings) }
                  : {}),
              }
            : dc,
        );
        // Step 4: PUT full replacement — preserve tabs (ordered_tabs must include current tabs)
        await client.updateDashboardCards(dashboard_id, fullCardsArray, dashboard.tabs ?? []);
        return {
          content: [{ type: "text", text: visualization_settings !== undefined ? "Dashcard updated." : "Card repositioned." }],
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // T-5-02: never echo METABASE_API_KEY or raw request URL
        return {
          isError: true,
          content: [{ type: "text", text: `dashboards_update_card error: ${msg}` }],
        };
      }
    },
  );

  // -------------------------------------------------------------------------
  // Tool: dashboards_add_filter (DASH-10)
  // -------------------------------------------------------------------------

  server.registerTool(
    "dashboards_add_filter",
    {
      description: "Add a filter parameter to a dashboard. Provide a unique parameter_id string; reuse the same parameter_id in dashboards_connect_filter to wire it to a card. Use values_source_type to control the dropdown source: 'static-list' for a fixed list, 'card' for values from a saved question, 'fields' for values from connected fields (requires a dimension tag_config on the card). If parameter_id already exists the filter is REPLACED entirely (its connections stay) — to change only some settings use dashboards_update_filter.",
      inputSchema: {
        dashboard_id: z.number().int().positive().describe("Dashboard ID"),
        parameter_id: z
          .string()
          .min(1)
          .describe(
            "Unique string ID for this parameter (reuse it verbatim in dashboards_connect_filter)",
          ),
        name: z.string().min(1).describe("Display name for the filter, e.g. 'Status'"),
        type: z
          .enum([
            "category",
            "id",
            "date/single",
            "date/range",
            "date/relative",
            "date/month-year",
            "date/quarter-year",
            "date/all-options",
            "number/=",
            "number/!=",
            "number/between",
            "number/>=",
            "number/<=",
            "string/=",
            "string/!=",
            "string/contains",
            "string/does-not-contain",
            "string/starts-with",
            "string/ends-with",
            "location/city",
            "location/state",
            "location/zip_code",
            "location/country",
            "temporal-unit",
          ])
          .describe("Filter type. 'temporal-unit' is the 'Time grouping' widget: connect it to a card's 'temporal-unit' template tag (native SQL) to switch day/week/month/etc."),
        slug: z
          .string()
          .regex(/^[a-z0-9_]+$/)
          .optional()
          .describe("URL slug for the filter. Optional — derived from name; falls back to parameter_id when the name has no Latin letters/digits (e.g. Cyrillic)."),
        default: z
          .unknown()
          .optional()
          .describe("Default value, e.g. \"week\" for a temporal-unit filter or \"2026-01-01~2026-12-31\" for date/range."),
        values_source_type: z
          .enum(["card", "static-list", "fields"])
          .optional()
          .describe(
            "Where dropdown values come from. 'static-list': fixed list (provide values_source_config.values). 'card': from a saved question (provide values_source_config.card_id + value_field). 'fields': auto-derive from connected dimension field — equivalent to omitting this parameter (Metabase does not accept 'fields' as an API value; the server omits it automatically). Omit to let Metabase derive values from the connected field.",
          ),
        values_source_config: z
          .record(z.string(), z.unknown())
          .optional()
          .describe(
            "Config for the values source. For 'static-list': {\"values\": [[\"opt1\"], [\"opt2\"]]}. For 'card': {\"card_id\": 123, \"value_field\": [\"field\", <field_id>, null]}. For 'fields': {} or omit.",
          ),
        ...filterSettingsSchema,
      },
    },
    async ({ dashboard_id, parameter_id, name, type, slug: slugInput, default: defaultValue, values_source_type, values_source_config, temporal_units, required, is_multi_select }) => {
      try {
        const client = new MetabaseClient(credentials);
        // Step 1: fetch current dashboard state (read-modify-write pattern)
        const dashboard = await client.getDashboard(dashboard_id);
        // Step 2: build the new parameter
        const slug = resolveParameterSlug(
          slugInput,
          name,
          parameter_id,
          dashboard.parameters.filter((p) => p.id !== parameter_id).map((p) => p.slug),
        );
        // "fields" (derive values from the connected field) is expressed by OMITTING
        // values_source_type — sending "fields" causes a 400 in Metabase v0.59.
        const newParam = applyFilterFields(
          { id: parameter_id, name, type, slug },
          {
            default: defaultValue,
            values_source_type,
            values_source_config,
            temporal_units: temporal_units ?? undefined,
            required,
            is_multi_select,
          },
        );
        // Step 3: PUT with existing parameters preserved, replacing any existing entry
        // with the same parameter_id (upsert semantics). This supports editing a filter:
        // calling dashboards_add_filter again with the same parameter_id updates it
        // instead of creating a duplicate (which would corrupt the dashboard).
        // Send tabs too — Metabase v0.59 may wipe them if omitted from the PUT body.
        const existingOtherParams = dashboard.parameters.filter((p) => p.id !== parameter_id);
        await client.updateDashboard(dashboard_id, {
          parameters: [...existingOtherParams, newParam as unknown as import("./types.js").MetabaseDashboardParameter],
          tabs: dashboard.tabs,
        });
        const sourceNote = values_source_type
          ? ` Values source: ${values_source_type}.`
          : "";
        return {
          content: [
            {
              type: "text",
              text: `Filter '${name}' added (parameter_id=${parameter_id}).${sourceNote} Use dashboards_connect_filter with this parameter_id to wire it to a card.`,
            },
          ],
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [{ type: "text", text: `dashboards_add_filter error: ${msg}` }],
        };
      }
    },
  );

  // -------------------------------------------------------------------------
  // Tool: dashboards_update_filter
  // -------------------------------------------------------------------------
  // Partial update of an existing dashboard filter. Connections (parameter_mappings)
  // are untouched — use dashboards_connect_filter / dashboards_remove_filter for those.

  server.registerTool(
    "dashboards_update_filter",
    {
      description: "Change settings of an existing dashboard filter: name, type, slug, default, dropdown values source, time-grouping units, required, multi-select. Only the fields you pass change; null clears default / values_source_type / values_source_config / temporal_units. Connections to cards are kept.",
      inputSchema: {
        dashboard_id: z.number().int().positive().describe("Dashboard ID"),
        parameter_id: z.string().min(1).describe("ID of the filter to change (see dashboards_get)"),
        name: z.string().min(1).optional().describe("New display name"),
        type: z.string().min(1).optional().describe("New filter type, e.g. 'string/=', 'date/all-options', 'temporal-unit' (same values as dashboards_add_filter)"),
        slug: z.string().regex(/^[a-z0-9_]+$/).optional().describe("New URL slug (must stay unique on the dashboard)"),
        default: z.unknown().optional().describe("New default value (e.g. \"week\", \"past30days\", [\"RUB\"]); null removes the default"),
        values_source_type: z.enum(["card", "static-list", "fields"]).nullable().optional().describe("Dropdown values source; 'fields' or null = derive from the connected field"),
        values_source_config: z.record(z.string(), z.unknown()).nullable().optional().describe("Config for the values source (see dashboards_add_filter)"),
        ...filterSettingsSchema,
      },
    },
    async ({ dashboard_id, parameter_id, name, type, slug, default: defaultValue, values_source_type, values_source_config, temporal_units, required, is_multi_select }) => {
      try {
        const client = new MetabaseClient(credentials);
        const dashboard = await client.getDashboard(dashboard_id);
        const existing = dashboard.parameters.find((p) => p.id === parameter_id);
        if (!existing) {
          throw new Error(`parameter_id '${parameter_id}' not found on dashboard ${dashboard_id}. Existing: ${dashboard.parameters.map((p) => p.id).join(", ") || "(none)"}`);
        }
        if (slug !== undefined && dashboard.parameters.some((p) => p.id !== parameter_id && p.slug === slug)) {
          throw new Error(`slug '${slug}' is already used by another filter on dashboard ${dashboard_id}`);
        }
        const updated = applyFilterFields(
          { ...existing },
          { name, type, slug, default: defaultValue, values_source_type, values_source_config, temporal_units, required, is_multi_select },
        );
        await client.updateDashboard(dashboard_id, {
          parameters: dashboard.parameters.map((p) =>
            p.id === parameter_id ? (updated as unknown as MetabaseDashboardParameter) : p,
          ),
          tabs: dashboard.tabs,
        });
        return {
          content: [{ type: "text", text: `Filter '${parameter_id}' updated: ${JSON.stringify(updated)}` }],
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { isError: true, content: [{ type: "text", text: `dashboards_update_filter error: ${msg}` }] };
      }
    },
  );

  // -------------------------------------------------------------------------
  // Tool: dashboards_remove_filter
  // -------------------------------------------------------------------------
  // Removes a dashboard filter together with every dashcard parameter_mapping
  // that points at it and any linked-filter reference (filteringParameters).
  // Mappings are stripped first so no dashcard is ever left pointing at a
  // filter that no longer exists.

  server.registerTool(
    "dashboards_remove_filter",
    {
      description: "Delete a filter from a dashboard, including its connections to all cards and references from linked filters. Cards and other filters are untouched.",
      inputSchema: {
        dashboard_id: z.number().int().positive().describe("Dashboard ID"),
        parameter_id: z.string().min(1).describe("ID of the filter to delete (see dashboards_get)"),
      },
    },
    async ({ dashboard_id, parameter_id }) => {
      try {
        const client = new MetabaseClient(credentials);
        const dashboard = await client.getDashboard(dashboard_id);
        const target = dashboard.parameters.find((p) => p.id === parameter_id);
        if (!target) {
          throw new Error(`parameter_id '${parameter_id}' not found on dashboard ${dashboard_id}. Existing: ${dashboard.parameters.map((p) => p.id).join(", ") || "(none)"}`);
        }
        // 1. strip mappings (only when some dashcard references the filter)
        let removedMappings = 0;
        const dashcards = dashboard.dashcards.map((dc) => {
          const kept = (dc.parameter_mappings ?? []).filter((m) => m.parameter_id !== parameter_id);
          removedMappings += (dc.parameter_mappings ?? []).length - kept.length;
          const inline = dc.inline_parameters?.filter((id) => id !== parameter_id);
          return { ...dc, parameter_mappings: kept, ...(dc.inline_parameters ? { inline_parameters: inline } : {}) };
        });
        const inlineChanged = dashboard.dashcards.some((dc) => (dc.inline_parameters ?? []).includes(parameter_id));
        if (removedMappings > 0 || inlineChanged) {
          await client.updateDashboardCards(dashboard_id, dashcards, dashboard.tabs ?? []);
        }
        // 2. drop the parameter and references from linked filters
        const remaining = dashboard.parameters
          .filter((p) => p.id !== parameter_id)
          .map((p) =>
            (p.filteringParameters ?? []).includes(parameter_id)
              ? { ...p, filteringParameters: p.filteringParameters!.filter((id) => id !== parameter_id) }
              : p,
          );
        await client.updateDashboard(dashboard_id, { parameters: remaining, tabs: dashboard.tabs });
        return {
          content: [
            {
              type: "text",
              text: `Filter '${parameter_id}' ("${target.name}") removed from dashboard ${dashboard_id}; ${removedMappings} card connection(s) removed.`,
            },
          ],
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { isError: true, content: [{ type: "text", text: `dashboards_remove_filter error: ${msg}` }] };
      }
    },
  );

  // -------------------------------------------------------------------------
  // Tool: dashboards_connect_filter (DASH-11)
  // -------------------------------------------------------------------------

  server.registerTool(
    "dashboards_connect_filter",
    {
      description: "Wire a dashboard filter parameter to a native SQL card's template tag so the filter affects that card's results. The parameter_id must match one added via dashboards_add_filter; tag_name is the {{tag_name}} variable in the card's SQL. For text/date/number tags (type='text'|'date'|'number'), use target_type='variable' (default). For dimension tags created with tag_config field_id, and for 'temporal-unit' (time grouping) tags, use target_type='dimension'.",
      inputSchema: {
        dashboard_id: z.number().int().positive().describe("Dashboard ID"),
        dashcard_id: z
          .number()
          .int()
          .positive()
          .describe("Dashcard placement ID of the card to wire (NOT the card_id)"),
        parameter_id: z
          .string()
          .min(1)
          .describe(
            "The dashboard parameter_id to connect (must match one from dashboards_add_filter)",
          ),
        tag_name: z
          .string()
          .min(1)
          .describe(
            "The SQL template-tag variable name (the {{tag_name}} in the card's native SQL)",
          ),
        target_type: z
          .enum(["variable", "dimension"])
          .optional()
          .describe(
            "Target mapping type. Omit to auto-detect: the tool reads the card's template tag and picks 'dimension' for Field Filter tags, 'variable' for text/date/number tags. Pass explicitly only to override auto-detection.",
          ),
      },
    },
    async ({ dashboard_id, dashcard_id, parameter_id, tag_name, target_type }) => {
      try {
        const client = new MetabaseClient(credentials);
        // Step 1: fetch current dashboard state (read-modify-write pattern)
        const dashboard = await client.getDashboard(dashboard_id);
        // Step 2: verify the parameter_id exists (Pitfall 4 — fail loudly instead of silent no-op)
        if (!dashboard.parameters.some((p) => p.id === parameter_id)) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `dashboards_connect_filter error: parameter_id '${parameter_id}' not found on dashboard ${dashboard_id} — add it first with dashboards_add_filter`,
              },
            ],
          };
        }
        // Step 3: locate the target dashcard
        const target = dashboard.dashcards.find((dc) => dc.id === dashcard_id);
        if (!target) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `dashboards_connect_filter error: dashcard ${dashcard_id} not found on dashboard ${dashboard_id}`,
              },
            ],
          };
        }
        if (target.card_id === null) {
          const display = (target.visualization_settings?.["virtual_card"] as { display?: string } | undefined)?.display ?? "virtual";
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `dashboards_connect_filter error: dashcard ${dashcard_id} is a ${display} card with no saved question — only question/model cards have template tags to connect`,
              },
            ],
          };
        }
        // Step 4: auto-detect target_type from the card's template tag when not provided
        let resolvedTargetType = target_type ?? "variable";
        if (target_type === undefined) {
          try {
            const card = await client.getCard(target.card_id!);
            // FIX-04 drive-by: extractTemplateTags also reads the v0.59+ pMBQL
            // location — the old legacy-only lookup missed dimension tags there.
            const nativeTags = extractTemplateTags(card);
            const tagType = nativeTags[tag_name]?.["type"];
            if (tagType === "dimension" || tagType === "temporal-unit") {
              resolvedTargetType = "dimension";
            }
          } catch {
            // fall back to "variable" if card fetch fails
          }
        }
        // Step 5: build the FULL cards array preserving ALL dashcards (Pitfall 2)
        // Spread the original dashcards so visualization_settings (the whole content
        // of text/heading/link cards), series, action_id and inline_parameters survive.
        const fullCardsArray = dashboard.dashcards.map((dc) =>
          dc.id === dashcard_id
            ? {
                ...dc,
                // Re-connecting the same parameter replaces its mapping instead of
                // stacking a duplicate.
                parameter_mappings: [
                  ...(target.parameter_mappings ?? []).filter((m) => m.parameter_id !== parameter_id),
                  {
                    parameter_id,
                    card_id: target.card_id,
                    target: [resolvedTargetType, ["template-tag", tag_name]],
                  },
                ],
              }
            : dc,
        );
        // Step 6: PUT the full cards array — preserve tabs
        await client.updateDashboardCards(dashboard_id, fullCardsArray, dashboard.tabs ?? []);
        return {
          content: [
            {
              type: "text",
              text: `Filter '${parameter_id}' connected to dashcard ${dashcard_id} via template tag '${tag_name}' (target_type=${resolvedTargetType}${target_type === undefined ? ", auto-detected" : ""}).`,
            },
          ],
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [{ type: "text", text: `dashboards_connect_filter error: ${msg}` }],
        };
      }
    },
  );

  // =========================================================================
  // Models (cards with type "model")
  // =========================================================================
  // Models share /api/card with questions. Model tools refuse to operate on
  // questions (getModel type guard) so an agent cannot edit or delete a
  // question by passing the wrong ID; models_convert is the explicit switch.

  const modelColumnUpdateSchema = z.object({
    display_name: z.string().min(1).optional().describe("Friendly column name shown in Metabase"),
    description: z.string().optional().describe("Column description"),
    semantic_type: z
      .string()
      .nullable()
      .optional()
      .describe("Metabase semantic type, e.g. 'type/PK', 'type/FK', 'type/Name', 'type/Category', 'type/Currency', 'type/CreationTimestamp', 'type/Email', 'type/URL'. null clears it."),
    field_id: z
      .number()
      .int()
      .positive()
      .nullable()
      .optional()
      .describe("Map this column to a real database field (\"Database column this maps to\"); enables field filters/drill-through as on the table column. Find IDs with tables_get. null removes the mapping."),
    fk_target_field_id: z
      .number()
      .int()
      .positive()
      .nullable()
      .optional()
      .describe("For semantic_type 'type/FK': the field ID this column points to"),
    visibility_type: z
      .enum(["normal", "details-only", "hidden"])
      .optional()
      .describe("'normal' (shown), 'details-only' (only in detail view), 'hidden'"),
  });

  server.registerTool(
    "models_list",
    {
      description: "List models (curated datasets saved as cards with type 'model'). Optionally filter by name substring. Returns ID, name, description, database ID, query type, and last-updated date.",
      inputSchema: {
        name_filter: z.string().optional().describe("Optional case-insensitive substring to filter model names"),
      },
    },
    async ({ name_filter }) => {
      try {
        const client = new MetabaseClient(credentials);
        const models = await client.listModels(name_filter);
        const header =
          "| ID | Name | Description | Database ID | Query | Updated |\n" +
          "|----|------|-------------|-------------|-------|---------|";
        const rows = models.map(
          (m) =>
            `| ${m.id} | ${escapeMd(m.name)} | ${escapeMd(m.description ?? "—")} | ${m.database_id ?? "—"} | ${escapeMd(String((m as { query_type?: string }).query_type ?? "—"))} | ${escapeMd(m.updated_at)} |`,
        );
        return { content: [{ type: "text", text: rows.length > 0 ? `${header}\n${rows.join("\n")}` : header }] };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { isError: true, content: [{ type: "text", text: `models_list error: ${msg}` }] };
      }
    },
  );

  server.registerTool(
    "models_get",
    {
      description: "Retrieve a model: SQL, template tags, and its column metadata (display names, semantic types, mapped database field IDs, FK targets, visibility, descriptions). Reference a model in SQL as {{#<id>-<slug>}}.",
      inputSchema: { model_id: z.number().int().positive().describe("Model (card) ID") },
    },
    async ({ model_id }) => {
      try {
        const client = new MetabaseClient(credentials);
        const model = await client.getModel(model_id);
        const text = [...formatCardDetail(model, await resolveTagFieldLabels(client, model)), "", "**Columns:**", "", formatModelColumns(model)].join("\n");
        return { content: [{ type: "text", text }] };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { isError: true, content: [{ type: "text", text: `models_get error: ${msg}` }] };
      }
    },
  );

  server.registerTool(
    "models_create",
    {
      description: "Create a native SQL model. Other SQL (cards, transforms) can then use it as a table via {{#<id>-<slug>}}. After creating, review/curate columns with models_get and models_update_columns.",
      inputSchema: {
        database_id: z.number().int().positive().describe("Metabase database ID the SQL runs against"),
        sql: z.string().min(1).describe("Native SQL query defining the model"),
        name: z.string().min(1).describe("Model name"),
        description: z.string().optional().describe("Optional description"),
      },
    },
    async ({ database_id, sql, name, description }) => {
      try {
        const client = new MetabaseClient(credentials);
        const created = await client.createCard(database_id, sql, name, description, undefined, undefined, "table", "model");
        const text = [`Model created. Model ID: ${created.id}`, "", ...formatCardDetail(created), "", "**Columns:**", "", formatModelColumns(created)].join("\n");
        return { content: [{ type: "text", text }] };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { isError: true, content: [{ type: "text", text: `models_create error: ${msg}` }] };
      }
    },
  );

  server.registerTool(
    "models_update",
    {
      description: "Update a model's name, description, or SQL. Only provided fields change. After changing SQL, re-check columns with models_get — renamed/removed columns lose their curated metadata. Refuses to edit questions (use cards_update).",
      inputSchema: {
        model_id: z.number().int().positive().describe("Model (card) ID"),
        name: z.string().min(1).optional().describe("New name"),
        description: z.string().optional().describe("New description"),
        sql: z.string().min(1).optional().describe("New native SQL (keeps the model's database)"),
      },
    },
    async ({ model_id, name, description, sql }) => {
      try {
        if (name === undefined && description === undefined && sql === undefined) {
          throw new Error("No fields to update: pass at least one of name, description, sql.");
        }
        const client = new MetabaseClient(credentials);
        const model = await client.getModel(model_id);
        const databaseId = model.database_id ?? model.dataset_query.database;
        const updated = await client.updateCard(model_id, { name, description, sql, databaseId: sql !== undefined ? databaseId : undefined });
        const text = [`Model updated.`, "", ...formatCardDetail(updated), "", "**Columns:**", "", formatModelColumns(updated)].join("\n");
        return { content: [{ type: "text", text }] };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { isError: true, content: [{ type: "text", text: `models_update error: ${msg}` }] };
      }
    },
  );

  server.registerTool(
    "models_update_columns",
    {
      description: "Edit a model's column metadata: display name, description, semantic type, mapping to a database field (field_id), FK target, visibility. Only listed columns and fields change. Column names must match models_get output.",
      inputSchema: {
        model_id: z.number().int().positive().describe("Model (card) ID"),
        columns: z
          .record(z.string(), modelColumnUpdateSchema)
          .refine((r) => Object.keys(r).length > 0, "columns must contain at least one column")
          .describe("Map of column name → changes. Example: {\"trip_date\": {\"display_name\": \"Дата поездки\", \"field_id\": 1234}, \"cps_email\": {\"semantic_type\": \"type/Email\"}}"),
      },
    },
    async ({ model_id, columns }) => {
      try {
        const client = new MetabaseClient(credentials);
        const updated = await client.updateModelColumns(model_id, columns);
        return {
          content: [{ type: "text", text: `Model ${model_id} columns updated: ${Object.keys(columns).join(", ")}.\n\n${formatModelColumns(updated)}` }],
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { isError: true, content: [{ type: "text", text: `models_update_columns error: ${msg}` }] };
      }
    },
  );

  server.registerTool(
    "models_convert",
    {
      description: "Convert a saved question into a model (to='model') or a model back into a question (to='question'). The card ID stays the same, so dashboards and {{#id}} references keep working.",
      inputSchema: {
        card_id: z.number().int().positive().describe("Card ID"),
        to: z.enum(["model", "question"]).describe("Target type"),
      },
    },
    async ({ card_id, to }) => {
      try {
        const client = new MetabaseClient(credentials);
        const card = await client.getCard(card_id);
        if ((card.type ?? "question") === to) {
          return { content: [{ type: "text", text: `Card ${card_id} ("${card.name}") is already a ${to}; nothing changed.` }] };
        }
        const updated = await client.setCardType(card_id, to);
        return { content: [{ type: "text", text: `Card ${card_id} ("${updated.name}") converted from ${card.type ?? "question"} to ${updated.type ?? to}.` }] };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { isError: true, content: [{ type: "text", text: `models_convert error: ${msg}` }] };
      }
    },
  );

  server.registerTool(
    "models_delete",
    {
      description: "Permanently delete a model. Questions, transforms and models that reference it via {{#<id>-…}} will break — check before deleting. Refuses to delete questions (use cards_delete).",
      inputSchema: { model_id: z.number().int().positive().describe("Model (card) ID") },
    },
    async ({ model_id }) => {
      try {
        const client = new MetabaseClient(credentials);
        const model = await client.getModel(model_id);
        await client.deleteCard(model_id);
        return { content: [{ type: "text", text: `Model ${model_id} ("${model.name}") deleted.` }] };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { isError: true, content: [{ type: "text", text: `models_delete error: ${msg}` }] };
      }
    },
  );

  // =========================================================================
  // Transforms, transform jobs (cron) and transform tags
  // =========================================================================
  // A transform materialises a native SQL query into a warehouse table.
  // A job runs, on a Quartz cron schedule, every transform carrying one of its
  // tags — tags are the only link between jobs and transforms.
  //
  // All ids validated with z.number().int().positive() (path injection guard).
  // Errors never echo METABASE_API_KEY or raw URLs. escapeMd() on table cells.

  const transformTextResult = (text: string) => ({ content: [{ type: "text" as const, text }] });
  const transformToolError = (tool: string, err: unknown) => ({
    isError: true,
    content: [{ type: "text" as const, text: `${tool} error: ${err instanceof Error ? err.message : String(err)}` }],
  });

  const cronSchema = z
    .string()
    .trim()
    .refine((s) => {
      const n = s.split(/\s+/).length;
      return n === 6 || n === 7;
    }, "schedule must be a Quartz cron expression with 6 or 7 space-separated fields: second minute hour day-of-month month day-of-week [year]")
    .describe(
      "Quartz cron (Metabase format): 'second minute hour day-of-month month day-of-week [year]'. " +
      "Exactly one of day-of-month / day-of-week must be '?'. Examples: '0 */10 * * * ? *' (every 10 min), " +
      "'0 0 * * * ? *' (hourly), '0 0 3 * * ? *' (daily 03:00), '0 0 0 ? * 1 *' (weekly, Sunday), '0 0 0 1 * ? *' (monthly). " +
      "Runs in the Metabase system timezone.",
    );

  const RUN_STATUSES = ["started", "succeeded", "failed", "timeout", "canceling", "canceled"] as const;

  const formatRun = (run: { status: string; start_time: string | null; end_time: string | null } | null | undefined): string =>
    run ? `${run.status} ${run.end_time ?? run.start_time ?? ""}`.trim() : "never run";

  const tagNameMap = async (client: MetabaseClient): Promise<Map<number, string>> => {
    const tags = await client.listTransformTags();
    return new Map(tags.map((t) => [t.id, t.name]));
  };

  const formatTagList = (ids: number[] | undefined, names: Map<number, string>): string =>
    (ids ?? []).length === 0 ? "—" : (ids ?? []).map((id) => `${names.get(id) ?? "?"} (#${id})`).join(", ");

  const formatTransformDetail = (t: MetabaseTransform, names: Map<number, string>): string => {
    const stage = t.source?.query?.stages?.[0];
    const lines = [
      `## Transform #${t.id}: ${t.name}`,
      "",
      `- **Description:** ${t.description ?? "—"}`,
      `- **Source:** ${t.source_type ?? t.source?.type ?? "unknown"}, database ${t.source?.query?.database ?? "?"}`,
      `- **Target:** ${t.target?.type ?? "table"} \`${t.target?.schema ?? ""}${t.target?.schema ? "." : ""}${t.target?.name ?? "?"}\` (database ${t.target?.database ?? "?"})`,
      `- **Tags:** ${formatTagList(t.tag_ids, names)}`,
      `- **Last run:** ${formatRun(t.last_run)}${t.last_run?.message ? ` — ${t.last_run.message}` : ""}`,
    ];
    if (typeof stage?.native === "string") {
      lines.push("", "### SQL", "", "```sql", stage.native, "```");
      const tags = Object.values((stage["template-tags"] ?? {}) as Record<string, Record<string, unknown>>);
      if (tags.length > 0) {
        lines.push("", "### Template tags", "");
        for (const tag of tags) {
          const extra = tag["card-id"] !== undefined ? ` → card ${String(tag["card-id"])}` : "";
          lines.push(`- \`${String(tag["name"])}\`: ${String(tag["type"])}${extra}`);
        }
      }
    }
    return lines.join("\n");
  };

  const formatJobDetail = (j: MetabaseTransformJob, names: Map<number, string>): string =>
    [
      `## Transform job #${j.id}: ${j.name}`,
      "",
      `- **Description:** ${j.description ?? "—"}`,
      `- **Schedule:** \`${j.schedule}\`${j.built_in_type ? ` (built-in: ${j.built_in_type})` : ""}`,
      `- **Tags:** ${formatTagList(j.tag_ids, names)}`,
      `- **Last run:** ${formatRun(j.last_run)}${j.last_run?.message ? ` — ${j.last_run.message}` : ""}`,
      `- **Next run:** ${j.next_run?.start_time ?? "—"}`,
    ].join("\n");

  // ---- Transforms ---------------------------------------------------------

  server.registerTool(
    "transforms_list",
    {
      description: "List transforms (SQL queries materialised into warehouse tables). Returns ID, name, target table, tags, and last run status as a Markdown table.",
      inputSchema: {
        name_filter: z.string().optional().describe("Optional case-insensitive substring to filter transform names"),
        tag_id: z.number().int().positive().optional().describe("Only transforms carrying this transform tag ID"),
      },
    },
    async ({ name_filter, tag_id }) => {
      try {
        const client = new MetabaseClient(credentials);
        const [transforms, names] = await Promise.all([client.listTransforms(), tagNameMap(client)]);
        const lower = name_filter?.toLowerCase();
        const filtered = transforms.filter(
          (t) => (!lower || t.name.toLowerCase().includes(lower)) && (tag_id === undefined || (t.tag_ids ?? []).includes(tag_id)),
        );
        const header = "| ID | Name | Target | Tags | Last run |\n|----|------|--------|------|----------|";
        const rows = filtered.map((t) => {
          const target = `${t.target?.schema ? `${t.target.schema}.` : ""}${t.target?.name ?? "?"}`;
          return `| ${t.id} | ${escapeMd(t.name)} | ${escapeMd(target)} | ${escapeMd(formatTagList(t.tag_ids, names))} | ${escapeMd(formatRun(t.last_run))} |`;
        });
        return transformTextResult(rows.length > 0 ? `${header}\n${rows.join("\n")}` : header);
      } catch (err) {
        return transformToolError("transforms_list", err);
      }
    },
  );

  server.registerTool(
    "transforms_get",
    {
      description: "Retrieve a transform: description, source database, full SQL, template tags, target table, tags, and last run (with error message if it failed).",
      inputSchema: { transform_id: z.number().int().positive().describe("Transform ID") },
    },
    async ({ transform_id }) => {
      try {
        const client = new MetabaseClient(credentials);
        const [t, names] = await Promise.all([client.getTransform(transform_id), tagNameMap(client)]);
        return transformTextResult(formatTransformDetail(t, names));
      } catch (err) {
        return transformToolError("transforms_get", err);
      }
    },
  );

  server.registerTool(
    "transforms_create",
    {
      description:
        "Create a native SQL transform that writes its result into a warehouse table. The table is (re)created on each run — the first run happens only when a job with a matching tag fires or transforms_run is called. " +
        "SQL may reference saved questions/models with {{#<card_id>-<slug>}}. Attach tag_ids to schedule it via a transform job.",
      inputSchema: {
        database_id: z.number().int().positive().describe("Source database ID the SQL runs against"),
        sql: z.string().min(1).describe("Native SQL query"),
        name: z.string().min(1).describe("Transform name"),
        target_schema: z.string().min(1).describe("Schema for the output table (e.g. 'metabase')"),
        target_table: z.string().min(1).describe("Output table name"),
        target_database_id: z.number().int().positive().optional().describe("Database for the output table; defaults to database_id"),
        description: z.string().optional().describe("Optional description"),
        tag_ids: z.array(z.number().int().positive()).optional().describe("Transform tag IDs (see transform_tags_list); jobs run transforms by tag"),
        collection_id: z.number().int().positive().optional().describe("Optional transforms collection ID"),
      },
    },
    async ({ database_id, sql, name, target_schema, target_table, target_database_id, description, tag_ids, collection_id }) => {
      try {
        const client = new MetabaseClient(credentials);
        const created = await client.createTransform({
          databaseId: database_id,
          sql,
          name,
          targetSchema: target_schema,
          targetTable: target_table,
          targetDatabaseId: target_database_id,
          description,
          tagIds: tag_ids,
          collectionId: collection_id,
        });
        const names = await tagNameMap(client);
        return transformTextResult(`Transform created.\n\n${formatTransformDetail(created, names)}`);
      } catch (err) {
        return transformToolError("transforms_create", err);
      }
    },
  );

  server.registerTool(
    "transforms_update",
    {
      description:
        "Update a transform. Only provided fields change. Passing sql replaces the native query (keeps the source database; existing template-tag configs are kept for tags still in the SQL). " +
        "tag_ids replaces the whole tag list. Changing the target does not move or drop the old table.",
      inputSchema: {
        transform_id: z.number().int().positive().describe("Transform ID"),
        name: z.string().min(1).optional().describe("New name"),
        description: z.string().optional().describe("New description"),
        sql: z.string().min(1).optional().describe("New native SQL"),
        target_schema: z.string().min(1).optional().describe("New output schema"),
        target_table: z.string().min(1).optional().describe("New output table name"),
        tag_ids: z.array(z.number().int().positive()).optional().describe("Full replacement list of tag IDs ([] removes all tags)"),
      },
    },
    async ({ transform_id, name, description, sql, target_schema, target_table, tag_ids }) => {
      try {
        const client = new MetabaseClient(credentials);
        const updated = await client.updateTransform(transform_id, {
          name,
          description,
          sql,
          targetSchema: target_schema,
          targetTable: target_table,
          tagIds: tag_ids,
        });
        const names = await tagNameMap(client);
        return transformTextResult(`Transform updated.\n\n${formatTransformDetail(updated, names)}`);
      } catch (err) {
        return transformToolError("transforms_update", err);
      }
    },
  );

  server.registerTool(
    "transforms_delete",
    {
      description: "Delete a transform. By default the output table stays in the warehouse; set drop_target_table=true to drop it first.",
      inputSchema: {
        transform_id: z.number().int().positive().describe("Transform ID"),
        drop_target_table: z.boolean().optional().describe("Also drop the transform's output table (default false)"),
      },
    },
    async ({ transform_id, drop_target_table }) => {
      try {
        const client = new MetabaseClient(credentials);
        if (drop_target_table) {
          await client.deleteTransformTable(transform_id);
        }
        await client.deleteTransform(transform_id);
        return transformTextResult(
          `Transform ${transform_id} deleted${drop_target_table ? " and its output table dropped" : " (output table kept)"}.`,
        );
      } catch (err) {
        return transformToolError("transforms_delete", err);
      }
    },
  );

  server.registerTool(
    "transforms_run",
    {
      description: "Start a manual run of one transform. The run is asynchronous — poll transform_runs_list with transform_id to see when it finishes and whether it failed.",
      inputSchema: { transform_id: z.number().int().positive().describe("Transform ID") },
    },
    async ({ transform_id }) => {
      try {
        const client = new MetabaseClient(credentials);
        const result = await client.runTransform(transform_id);
        const detail = result === undefined ? "" : `\n\nResponse: ${JSON.stringify(result)}`;
        return transformTextResult(`Run of transform ${transform_id} started. Check progress with transform_runs_list.${detail}`);
      } catch (err) {
        return transformToolError("transforms_run", err);
      }
    },
  );

  server.registerTool(
    "transform_runs_list",
    {
      description: "List transform run history, newest first: run ID, transform, status, method (manual/cron), start/end time, and error message. Use it to find failed runs.",
      inputSchema: {
        transform_id: z.number().int().positive().optional().describe("Only runs of this transform"),
        statuses: z.array(z.enum(RUN_STATUSES)).optional().describe("Only runs with these statuses, e.g. ['failed']"),
        limit: z.number().int().min(1).max(200).optional().describe("Max runs to return (default 25)"),
      },
    },
    async ({ transform_id, statuses, limit }) => {
      try {
        const client = new MetabaseClient(credentials);
        const page = await client.listTransformRuns({
          transformIds: transform_id !== undefined ? [transform_id] : undefined,
          statuses,
          limit: limit ?? 25,
        });
        const runs = page.data ?? [];
        const header =
          "| Run ID | Transform | Status | Method | Start | End | Message |\n" +
          "|--------|-----------|--------|--------|-------|-----|---------|";
        const rows = runs.map(
          (r) =>
            `| ${r.id} | ${escapeMd(`${r.transform_name ?? "?"} (#${r.transform_id})`)} | ${escapeMd(r.status)} | ${escapeMd(r.run_method)} | ${escapeMd(r.start_time ?? "—")} | ${escapeMd(r.end_time ?? "—")} | ${escapeMd(r.message ?? "—")} |`,
        );
        const footer = `\n\nShowing ${runs.length} of ${page.total ?? runs.length} runs.`;
        return transformTextResult((rows.length > 0 ? `${header}\n${rows.join("\n")}` : header) + footer);
      } catch (err) {
        return transformToolError("transform_runs_list", err);
      }
    },
  );

  // ---- Transform jobs (cron) ----------------------------------------------

  server.registerTool(
    "transform_jobs_list",
    {
      description: "List transform jobs (cron schedules). Each job runs every transform carrying one of its tags. Returns ID, name, schedule, tags, last and next run.",
    },
    async () => {
      try {
        const client = new MetabaseClient(credentials);
        const [jobs, names] = await Promise.all([client.listTransformJobs(), tagNameMap(client)]);
        const header =
          "| ID | Name | Schedule | Tags | Last run | Next run |\n" +
          "|----|------|----------|------|----------|----------|";
        const rows = jobs.map(
          (j) =>
            `| ${j.id} | ${escapeMd(j.name)} | \`${escapeMd(j.schedule)}\` | ${escapeMd(formatTagList(j.tag_ids, names))} | ${escapeMd(formatRun(j.last_run))} | ${escapeMd(j.next_run?.start_time ?? "—")} |`,
        );
        return transformTextResult(rows.length > 0 ? `${header}\n${rows.join("\n")}` : header);
      } catch (err) {
        return transformToolError("transform_jobs_list", err);
      }
    },
  );

  server.registerTool(
    "transform_jobs_get",
    {
      description: "Retrieve a transform job: schedule, tags, last/next run, and the transforms it will run (matched by tag).",
      inputSchema: { job_id: z.number().int().positive().describe("Transform job ID") },
    },
    async ({ job_id }) => {
      try {
        const client = new MetabaseClient(credentials);
        const [job, transforms, names] = await Promise.all([
          client.getTransformJob(job_id),
          client.listTransformJobTransforms(job_id),
          tagNameMap(client),
        ]);
        const list =
          transforms.length === 0
            ? "_No transforms carry this job's tags — the job does nothing._"
            : transforms.map((t) => `- #${t.id} ${t.name} → ${t.target?.schema ? `${t.target.schema}.` : ""}${t.target?.name ?? "?"}`).join("\n");
        return transformTextResult(`${formatJobDetail(job, names)}\n\n### Transforms run by this job\n\n${list}`);
      } catch (err) {
        return transformToolError("transform_jobs_get", err);
      }
    },
  );

  server.registerTool(
    "transform_jobs_create",
    {
      description: "Create a transform job: a cron schedule that runs every transform carrying one of tag_ids.",
      inputSchema: {
        name: z.string().min(1).describe("Job name"),
        schedule: cronSchema,
        tag_ids: z.array(z.number().int().positive()).min(1).describe("Transform tag IDs whose transforms this job runs"),
        description: z.string().optional().describe("Optional description"),
      },
    },
    async ({ name, schedule, tag_ids, description }) => {
      try {
        const client = new MetabaseClient(credentials);
        const job = await client.createTransformJob({ name, schedule, tagIds: tag_ids, description });
        const names = await tagNameMap(client);
        return transformTextResult(`Transform job created.\n\n${formatJobDetail(job, names)}`);
      } catch (err) {
        return transformToolError("transform_jobs_create", err);
      }
    },
  );

  server.registerTool(
    "transform_jobs_update",
    {
      description: "Update a transform job's name, description, cron schedule, or tags. Only provided fields change; tag_ids replaces the whole list.",
      inputSchema: {
        job_id: z.number().int().positive().describe("Transform job ID"),
        name: z.string().min(1).optional().describe("New name"),
        description: z.string().optional().describe("New description"),
        schedule: cronSchema.optional(),
        tag_ids: z.array(z.number().int().positive()).optional().describe("Full replacement list of tag IDs"),
      },
    },
    async ({ job_id, name, description, schedule, tag_ids }) => {
      try {
        const client = new MetabaseClient(credentials);
        const job = await client.updateTransformJob(job_id, { name, description, schedule, tagIds: tag_ids });
        const names = await tagNameMap(client);
        return transformTextResult(`Transform job updated.\n\n${formatJobDetail(job, names)}`);
      } catch (err) {
        return transformToolError("transform_jobs_update", err);
      }
    },
  );

  server.registerTool(
    "transform_jobs_delete",
    {
      description: "Delete a transform job (schedule). Transforms and tags are not affected.",
      inputSchema: { job_id: z.number().int().positive().describe("Transform job ID") },
    },
    async ({ job_id }) => {
      try {
        const client = new MetabaseClient(credentials);
        await client.deleteTransformJob(job_id);
        return transformTextResult(`Transform job ${job_id} deleted.`);
      } catch (err) {
        return transformToolError("transform_jobs_delete", err);
      }
    },
  );

  server.registerTool(
    "transform_jobs_run",
    {
      description: "Run a transform job now (all transforms with its tags), outside its schedule. Asynchronous — check transform_runs_list.",
      inputSchema: { job_id: z.number().int().positive().describe("Transform job ID") },
    },
    async ({ job_id }) => {
      try {
        const client = new MetabaseClient(credentials);
        const result = await client.runTransformJob(job_id);
        const detail = result === undefined ? "" : `\n\nResponse: ${JSON.stringify(result)}`;
        return transformTextResult(`Transform job ${job_id} started. Check progress with transform_runs_list.${detail}`);
      } catch (err) {
        return transformToolError("transform_jobs_run", err);
      }
    },
  );

  // ---- Transform tags -----------------------------------------------------

  server.registerTool(
    "transform_tags_list",
    { description: "List transform tags. Tags link transforms to jobs: a job runs every transform that has one of its tags." },
    async () => {
      try {
        const client = new MetabaseClient(credentials);
        const tags = await client.listTransformTags();
        const header = "| ID | Name | Built-in |\n|----|------|----------|";
        const rows = tags.map((t) => `| ${t.id} | ${escapeMd(t.name)} | ${escapeMd(t.built_in_type ?? "—")} |`);
        return transformTextResult(rows.length > 0 ? `${header}\n${rows.join("\n")}` : header);
      } catch (err) {
        return transformToolError("transform_tags_list", err);
      }
    },
  );

  server.registerTool(
    "transform_tags_create",
    {
      description: "Create a transform tag.",
      inputSchema: { name: z.string().min(1).describe("Tag name (must be unique)") },
    },
    async ({ name }) => {
      try {
        const client = new MetabaseClient(credentials);
        const tag = await client.createTransformTag(name);
        return transformTextResult(`Transform tag created: #${tag.id} ${tag.name}`);
      } catch (err) {
        return transformToolError("transform_tags_create", err);
      }
    },
  );

  server.registerTool(
    "transform_tags_update",
    {
      description: "Rename a transform tag.",
      inputSchema: {
        tag_id: z.number().int().positive().describe("Transform tag ID"),
        name: z.string().min(1).describe("New tag name"),
      },
    },
    async ({ tag_id, name }) => {
      try {
        const client = new MetabaseClient(credentials);
        const tag = await client.updateTransformTag(tag_id, name);
        return transformTextResult(`Transform tag updated: #${tag.id} ${tag.name}`);
      } catch (err) {
        return transformToolError("transform_tags_update", err);
      }
    },
  );

  server.registerTool(
    "transform_tags_delete",
    {
      description: "Delete a transform tag. Transforms and jobs lose the tag, so a job may stop running transforms that were linked only by it.",
      inputSchema: { tag_id: z.number().int().positive().describe("Transform tag ID") },
    },
    async ({ tag_id }) => {
      try {
        const client = new MetabaseClient(credentials);
        await client.deleteTransformTag(tag_id);
        return transformTextResult(`Transform tag ${tag_id} deleted.`);
      } catch (err) {
        return transformToolError("transform_tags_delete", err);
      }
    },
  );


  // Query-builder (MBQL) tools: same credentials, so they work for users
  // whose Metabase group has query-builder rights but no native SQL.
  registerMbqlTools(server, credentials);
  return server;
}

// ---------------------------------------------------------------------------
// HTTP transport helpers
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// OAuth Authorization Code store (in-memory, single-process)
// ---------------------------------------------------------------------------

/** Prefix marking an OAuth access token that carries a Metabase session id (vs. an API key). */
const SESSION_TOKEN_PREFIX = "mbs_";
/** Metabase default MAX_SESSION_AGE is 14 days. */
const SESSION_TTL_SECONDS = 14 * 24 * 60 * 60;

interface AuthCode {
  /** Access token to hand out: API key, or SESSION_TOKEN_PREFIX + session id. */
  apiKey: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  redirectUri: string;
  expiresAt: number;
}

const authCodes = new Map<string, AuthCode>();

function escHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

async function readRawBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString();
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const raw = await readRawBody(req);
  if (!raw) return undefined;
  const ct = req.headers["content-type"] ?? "";
  if (ct.includes("application/x-www-form-urlencoded")) return raw;
  return JSON.parse(raw);
}

async function startHttpServer(port: number, host: string): Promise<void> {
  const transports = new Map<string, StreamableHTTPServerTransport>();

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const origin = `${req.headers["x-forwarded-proto"] ?? "http"}://${req.headers["x-forwarded-host"] ?? req.headers.host ?? `${host}:${port}`}`;
    const parsedUrl = new URL(req.url ?? "/", origin);
    const { pathname } = parsedUrl;

    // ------------------------------------------------------------------
    // OAuth 2.0 Authorization Code + PKCE (required by Claude Desktop)
    // Flow: GET /authorize → HTML form (user enters Metabase API key)
    //       POST /authorize → store code, redirect to claude.ai callback
    //       POST /oauth/token → validate PKCE, return access_token = API key
    // ------------------------------------------------------------------

    if (pathname === "/.well-known/oauth-protected-resource") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        resource: `${origin}/mcp`,
        authorization_servers: [origin],
      }));
      return;
    }

    if (pathname === "/.well-known/oauth-authorization-server") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        issuer: origin,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/oauth/token`,
        registration_endpoint: `${origin}/oauth/register`,
        grant_types_supported: ["authorization_code"],
        code_challenge_methods_supported: ["S256"],
        response_types_supported: ["code"],
        token_endpoint_auth_methods_supported: ["none"],
      }));
      return;
    }

    // Dynamic Client Registration (RFC 7591) — allows clients without a pre-configured client_id
    if (pathname === "/oauth/register" && req.method === "POST") {
      const body = await readBody(req) as Record<string, unknown>;
      res.writeHead(201, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        client_id: randomUUID(),
        client_id_issued_at: Math.floor(Date.now() / 1000),
        redirect_uris: body?.redirect_uris ?? [],
        client_name: body?.client_name ?? "MCP Client",
        grant_types: ["authorization_code"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }));
      return;
    }

    // Authorization endpoint — GET: show API key form; POST: issue code
    if (pathname === "/authorize") {
      const renderForm = (q: URLSearchParams, error?: string): string => {
        const errorHtml = error ? `<p class="err">${escHtml(error)}</p>` : "";
        const hidden = (name: string, fallback = "") =>
          `<input type="hidden" name="${name}" value="${escHtml(q.get(name) ?? fallback)}">`;
        return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>Metabase MCP — Authorize</title>
<style>body{font-family:system-ui,sans-serif;max-width:420px;margin:80px auto;padding:0 20px}
input{width:100%;padding:8px;margin:8px 0;box-sizing:border-box;font-size:14px}
button{padding:10px 20px;background:#509ee3;color:#fff;border:none;border-radius:4px;cursor:pointer;font-size:14px}
button:hover{background:#2d7fe3}.hint{color:#666;font-size:13px;margin-top:8px}.err{color:#c62828}</style>
</head>
<body>
<h2>Metabase MCP</h2>
<p>Sign in with your <strong>Metabase</strong> account to authorize Claude.</p>
<form method="POST" action="/authorize">
  ${hidden("state")}
  ${hidden("client_id")}
  ${hidden("redirect_uri")}
  ${hidden("code_challenge")}
  ${hidden("code_challenge_method", "S256")}
  ${errorHtml}
  <label>Email<br>
    <input type="text" name="username" autocomplete="username" value="${escHtml(q.get("username") ?? "")}" autofocus>
  </label>
  <label>Password<br>
    <input type="password" name="password" autocomplete="current-password">
  </label>
  <details><summary class="hint">Use an API key instead</summary>
    <input type="password" name="api_key" placeholder="mb_...">
    <p class="hint">Admin → Settings → Authentication → API Keys</p>
  </details>
  <br>
  <button type="submit">Authorize</button>
</form>
</body></html>`;
      };

      if (req.method === "GET") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(renderForm(parsedUrl.searchParams));
        return;
      }

      if (req.method === "POST") {
        const raw = await readBody(req) as string;
        const params = new URLSearchParams(typeof raw === "string" ? raw : "");
        const apiKey = params.get("api_key")?.trim();
        const username = params.get("username")?.trim();
        const password = params.get("password") ?? "";
        const redirectUri = params.get("redirect_uri");
        const state = params.get("state");
        const codeChallenge = params.get("code_challenge");
        const codeChallengeMethod = params.get("code_challenge_method") ?? "S256";

        if (!redirectUri) {
          res.writeHead(400, { "Content-Type": "text/plain" });
          res.end("Missing redirect_uri");
          return;
        }

        // Never echo the password back into the form.
        params.delete("password");
        params.delete("api_key");

        let accessToken: string;
        if (apiKey) {
          accessToken = apiKey;
        } else if (username && password) {
          try {
            const sessionId = await createMetabaseSession(username, password);
            accessToken = SESSION_TOKEN_PREFIX + sessionId;
          } catch (err) {
            const status = err instanceof MetabaseApiError ? err.status : 0;
            const msg = status === 400 || status === 401
              ? "Invalid email or password."
              : "Could not reach Metabase. Try again later.";
            res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
            res.end(renderForm(params, msg));
            return;
          }
        } else {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(renderForm(params, "Enter email and password (or an API key)."));
          return;
        }

        const code = randomUUID();
        authCodes.set(code, {
          apiKey: accessToken,
          codeChallenge: codeChallenge ?? "",
          codeChallengeMethod,
          redirectUri,
          expiresAt: Date.now() + 10 * 60 * 1000,
        });

        const callbackUrl = new URL(redirectUri);
        callbackUrl.searchParams.set("code", code);
        if (state) callbackUrl.searchParams.set("state", state);

        res.writeHead(302, { Location: callbackUrl.toString() });
        res.end();
        return;
      }
    }

    if (pathname === "/oauth/token" && req.method === "POST") {
      const raw = await readBody(req) as string | Record<string, string>;
      const p = typeof raw === "string" ? new URLSearchParams(raw) : null;
      const get = (k: string) => (p ? p.get(k) : (raw as Record<string, string>)[k]) ?? null;

      const grantType = get("grant_type");
      const code = get("code");
      const codeVerifier = get("code_verifier");

      if (grantType !== "authorization_code" || !code || !codeVerifier) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_request" }));
        return;
      }

      const stored = authCodes.get(code);
      if (!stored || Date.now() > stored.expiresAt) {
        authCodes.delete(code);
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_grant", error_description: "Code expired or not found" }));
        return;
      }

      // Validate PKCE S256: BASE64URL(SHA256(code_verifier)) === code_challenge
      const digest = createHash("sha256").update(codeVerifier).digest("base64url");
      if (stored.codeChallenge && digest !== stored.codeChallenge) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_grant", error_description: "PKCE validation failed" }));
        return;
      }

      authCodes.delete(code); // single-use
      res.writeHead(200, { "Content-Type": "application/json" });
      const expiresIn = stored.apiKey.startsWith(SESSION_TOKEN_PREFIX) ? SESSION_TTL_SECONDS : 86400;
      res.end(JSON.stringify({ access_token: stored.apiKey, token_type: "Bearer", expires_in: expiresIn }));
      return;
    }

    // ------------------------------------------------------------------
    // MCP Streamable HTTP endpoint
    // ------------------------------------------------------------------

    if (pathname !== "/mcp") {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
      return;
    }

    const sessionId = req.headers["mcp-session-id"] as string | undefined;

    if (req.method === "POST" && !sessionId) {
      // Extract Metabase API key from Authorization: Bearer <token>.
      // METABASE_API_KEY env var is not used in HTTP mode.
      const authHeader = req.headers["authorization"];
      const apiKey = authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : null;
      if (!apiKey) {
        res.writeHead(401, {
          "Content-Type": "application/json",
          "WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
        });
        res.end(JSON.stringify({ error: "Unauthorized", error_description: "Bearer token required. Use OAuth Client Credentials to obtain one." }));
        return;
      }

      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => { transports.set(id, transport); },
        onsessionclosed: (id) => { transports.delete(id); },
      });

      // Bearer token is either a Metabase API key or SESSION_TOKEN_PREFIX + session id
      // (per-user login). For sessions, verify it is still alive so an expired
      // session triggers re-authorization in the client instead of tool errors.
      let credentials: MetabaseClientOptions;
      if (apiKey.startsWith(SESSION_TOKEN_PREFIX)) {
        credentials = { sessionToken: apiKey.slice(SESSION_TOKEN_PREFIX.length) };
        try {
          await new MetabaseClient(credentials).getUser();
        } catch (err) {
          if (err instanceof MetabaseApiError && err.status === 401) {
            res.writeHead(401, {
              "Content-Type": "application/json",
              "WWW-Authenticate": `Bearer error="invalid_token", resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
            });
            res.end(JSON.stringify({ error: "invalid_token", error_description: "Metabase session expired. Sign in again." }));
            return;
          }
          // Other errors (Metabase down etc.) surface later as tool errors.
        }
      } else {
        credentials = { apiKey };
      }

      const mcpServer = createServer(credentials);
      await mcpServer.connect(transport);

      const body = await readBody(req);
      await transport.handleRequest(req, res, body);

    } else if (sessionId) {
      const transport = transports.get(sessionId);
      if (!transport) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Session not found" }));
        return;
      }
      const body = req.method === "POST" ? await readBody(req) : undefined;
      await transport.handleRequest(req, res, body);

    } else {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Missing mcp-session-id header" }));
    }
  }

  const httpServer = createHttpServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      console.error("[metabase-mcp] HTTP request error:", err);
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Internal server error" }));
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(port, host, () => {
      console.error(`[metabase-mcp] Server running on HTTP transport at http://${host}:${port}/mcp`);
      console.error(`[metabase-mcp] OAuth token endpoint: http://${host}:${port}/oauth/token`);
      console.error(`[metabase-mcp] Use Metabase API key as OAuth Client Secret (client_credentials grant)`);
      resolve();
    });
  });
}

// ---------------------------------------------------------------------------
// Stdio/HTTP bootstrap
// ---------------------------------------------------------------------------

/**
 * main() starts the server on stdio or HTTP transport based on TRANSPORT env var.
 * Guarded by the import.meta check so it does NOT run when imported by tests.
 *
 * On startup, attempts to validate the API key by calling GET /api/user/current.
 * Logs the authenticated user identity (or any auth failure) to stderr.
 * Auth check is skipped for HTTP mode (credentials are per-session, not known at startup).
 */
async function main(): Promise<void> {
  const transportMode = process.env["TRANSPORT"] ?? "stdio";

  if (transportMode === "http") {
    // HTTP mode: credentials are per-session (apiKey from URL param).
    // No shared API key at startup — skip auth check.
    const port = parseInt(process.env["PORT"] ?? "3000", 10);
    const httpHost = process.env["HOST"] ?? "0.0.0.0";
    await startHttpServer(port, httpHost);
    return;
  }

  // Stdio mode: validate API key on startup when env vars are present (T-01-05 mitigation).
  // Auth failure is logged but does NOT prevent the server from starting —
  // the LLM will receive a MetabaseApiError when it attempts a real tool call.
  if (process.env["METABASE_URL"] && process.env["METABASE_API_KEY"]) {
    try {
      const client = new MetabaseClient({});
      const user = await client.getUser();
      console.error(
        `[metabase-mcp] Authenticated as ${user.common_name} <${user.email}> (id=${user.id})`,
      );
    } catch (err) {
      if (err instanceof MetabaseApiError) {
        console.error(
          `[metabase-mcp] WARNING: Metabase auth validation failed — status ${err.status}: ${err.message}`,
        );
        console.error(`[metabase-mcp] Check METABASE_URL and METABASE_API_KEY.`);
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[metabase-mcp] WARNING: Could not reach Metabase: ${msg}`);
      }
    }
  } else {
    console.error(
      `[metabase-mcp] METABASE_URL or METABASE_API_KEY not set — skipping startup auth check.`,
    );
  }

  const server = createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`[metabase-mcp] Server running on stdio transport.`);
}

// Run only when this module is the entry point (not when imported by tests).
const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  main().catch((err) => {
    console.error("[metabase-mcp] Fatal error:", err);
    process.exit(1);
  });
}
