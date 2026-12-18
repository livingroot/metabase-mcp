/**
 * Deterministic translation of the tool's human JSON query into legacy MBQL
 * (MBQL 4, `type: "query"`), resolving table and field names to Metabase IDs.
 *
 *   table → source-table, joins → joins, expressions → expressions,
 *   filters → filter, aggregations → aggregation, group_by → breakout,
 *   order_by → order-by, limit → limit, having → second stage (source-query).
 *
 * Pure: no I/O. The caller supplies schema metadata and the effective limit.
 */

import { z } from "zod";
import { ToolError, closestNames, formatPath } from "./errors.js";

// ---------------------------------------------------------------------------
// Schema metadata (what the translator resolves names against)
// ---------------------------------------------------------------------------

export interface SchemaField {
  id: number;
  name: string;
  display_name?: string;
  base_type: string;
  semantic_type?: string | null;
  description?: string | null;
  fk_target_field_id?: number | null;
}

export interface SchemaTable {
  id: number;
  name: string;
  schema?: string | null;
  display_name?: string;
  description?: string | null;
  fields: SchemaField[];
}

export interface SchemaIndex {
  databaseId: number;
  tables: SchemaTable[];
}

/** A column of a saved question / model used as source_card. */
export interface CardColumn {
  name: string;
  base_type: string;
}

export interface SourceCard {
  id: number;
  columns: CardColumn[];
}

export interface CompileContext {
  schema: SchemaIndex;
  /** Required when the query uses source_card. */
  sourceCard?: SourceCard;
  /** Lowercase "table.field" entries the agent must not see or use. */
  hiddenFields?: Set<string>;
}

// ---------------------------------------------------------------------------
// Input format
// ---------------------------------------------------------------------------

export const TEMPORAL_UNITS = ["minute", "hour", "day", "week", "month", "quarter", "year"] as const;
const unitSchema = z.enum(TEMPORAL_UNITS);

const fieldItem = z.union([z.string().min(1), z.object({ field: z.string().min(1), unit: unitSchema.optional() }).strict()]);

export const queryInputSchema = z
  .object({
    database: z.union([z.string().min(1), z.number().int().positive()]),
    type: z.literal("query").optional(),
    table: z.string().min(1).optional(),
    source_card: z.number().int().positive().optional(),
    joins: z
      .array(
        z
          .object({
            table: z.string().min(1),
            on: z.tuple([z.string().min(1), z.string().min(1)]).optional(),
            alias: z.string().min(1).optional(),
            type: z.enum(["left", "inner", "right", "full"]).optional(),
          })
          .strict(),
      )
      .optional(),
    expressions: z.record(z.unknown()).optional(),
    filters: z.array(z.unknown()).optional(),
    aggregations: z
      .array(
        z
          .object({
            fn: z.string().min(1),
            field: z.string().min(1).optional(),
            where: z.unknown().optional(),
            as: z.string().min(1).optional(),
          })
          .strict(),
      )
      .optional(),
    group_by: z.array(fieldItem).optional(),
    having: z.array(z.unknown()).optional(),
    order_by: z
      .array(z.union([z.string().min(1), z.object({ field: z.string().min(1), dir: z.enum(["asc", "desc"]).optional() }).strict()]))
      .optional(),
    limit: z.number().int().positive().optional(),
  })
  .strict();

export type QueryInput = z.infer<typeof queryInputSchema>;

export const QUERY_EXAMPLE = {
  database: "main",
  table: "orders",
  joins: [{ table: "customers", on: ["customer_id", "id"] }],
  filters: [
    { field: "created_at", op: "last", value: 30, unit: "day" },
    { field: "status", op: "in", value: ["paid", "shipped"] },
  ],
  aggregations: [
    { fn: "count", as: "orders" },
    { fn: "sum", field: "total", as: "revenue" },
  ],
  group_by: [{ field: "created_at", unit: "month" }],
  having: [{ field: "revenue", op: ">", value: 1000 }],
  order_by: [{ field: "created_at", dir: "asc" }],
  limit: 100,
};

/** Keys that ask for something the tool deliberately does not do. */
const UNSUPPORTED_KEYS: Record<string, string> = {
  native: "Native SQL queries are not allowed; describe the query in the tool's JSON format.",
  sql: "Native SQL queries are not allowed; describe the query in the tool's JSON format.",
  query: "Raw MBQL is not accepted; describe the query in the tool's JSON format.",
  "source-table": "Raw MBQL is not accepted; use `table`.",
  union: "UNION is not supported by the query builder.",
  union_all: "UNION is not supported by the query builder.",
  unions: "UNION is not supported by the query builder.",
  cte: "CTEs (WITH) are not supported; use source_card to build on a saved question or model.",
  ctes: "CTEs (WITH) are not supported; use source_card to build on a saved question or model.",
  with: "CTEs (WITH) are not supported; use source_card to build on a saved question or model.",
  window: "Window functions are not supported.",
  windows: "Window functions are not supported.",
  over: "Window functions are not supported.",
  partition_by: "Window functions are not supported.",
  pivot: "Pivoting is not supported; group_by several fields instead.",
  subquery: "Subqueries are not supported; use source_card or having.",
};

const WINDOW_FNS = new Set([
  "row_number", "rank", "dense_rank", "ntile", "lag", "lead", "first_value", "last_value",
  "cum_sum", "cum_count", "cumsum", "cumulative_sum", "cumulative_count", "running_total", "moving_average",
]);

/**
 * Validates raw agent input. Rejects native SQL / unsupported features with
 * unsupported_feature and malformed JSON with invalid_input (path included).
 */
export function parseQueryInput(raw: unknown): QueryInput {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ToolError("invalid_input", "query must be a JSON object", "See the example in `example`.", "query", {
      example: QUERY_EXAMPLE,
    });
  }
  const obj = raw as Record<string, unknown>;
  if (obj["type"] !== undefined && obj["type"] !== "query") {
    throw new ToolError(
      "unsupported_feature",
      `Query type "${String(obj["type"])}" is not allowed; only query-builder queries (type "query") are accepted.`,
      "Remove `type` or set it to \"query\" and describe the query with table/filters/aggregations.",
      "query.type",
    );
  }
  for (const key of Object.keys(obj)) {
    const reason = UNSUPPORTED_KEYS[key.toLowerCase()];
    if (reason) throw new ToolError("unsupported_feature", reason, undefined, formatPath([key]));
  }
  const parsed = queryInputSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    const message =
      issue.code === "unrecognized_keys" ? `Unknown key(s): ${issue.keys.join(", ")}` : issue.message;
    throw new ToolError("invalid_input", message, "See `example` for the expected format.", formatPath(issue.path), {
      example: QUERY_EXAMPLE,
    });
  }
  const q = parsed.data;
  if ((q.table === undefined) === (q.source_card === undefined)) {
    throw new ToolError("invalid_input", "Give exactly one of `table` or `source_card`.", undefined, "query.table", {
      example: QUERY_EXAMPLE,
    });
  }
  return q;
}

// ---------------------------------------------------------------------------
// Compilation
// ---------------------------------------------------------------------------

type Ref = unknown[];

interface Resolved {
  ref: Ref;
  baseType: string;
  /** Column name this field gets in the stage's result. */
  outName: string;
}

interface JoinScope {
  alias: string;
  table: SchemaTable;
}

export interface LegacyMbql {
  database: number;
  type: "query";
  query: Record<string, unknown>;
}

const FILTER_OPS = [
  "=", "!=", "<", ">", "<=", ">=", "between", "in", "not_in", "contains", "does_not_contain",
  "starts_with", "ends_with", "is_null", "not_null", "is_empty", "not_empty", "last", "next", "current",
] as const;

const AGG_FNS = ["count", "sum", "avg", "min", "max", "distinct", "median", "count_where", "sum_where"] as const;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function isScalar(v: unknown): v is string | number | boolean {
  return typeof v === "string" || typeof v === "number" || typeof v === "boolean";
}

function lc(s: string): string {
  return s.toLowerCase();
}

class Compiler {
  private readonly joins: JoinScope[] = [];
  private readonly expressionTypes = new Map<string, string>();
  private sourceTable?: SchemaTable;

  constructor(private readonly ctx: CompileContext) {}

  // ---- table / field lookup ------------------------------------------------

  findTable(name: string, path: string): SchemaTable {
    const tables = this.ctx.schema.tables;
    const n = lc(name);
    const hit =
      tables.find((t) => lc(t.name) === n) ??
      tables.find((t) => t.schema && lc(`${t.schema}.${t.name}`) === n) ??
      tables.find((t) => t.display_name && lc(t.display_name) === n);
    if (hit) return hit;
    const suggestions = closestNames(name, tables.map((t) => t.name));
    throw new ToolError(
      "unknown_table",
      `Table "${name}" not found in database ${this.ctx.schema.databaseId}.`,
      suggestions.length ? `Did you mean: ${suggestions.join(", ")}?` : "Call describe_schema to list tables.",
      path,
      { suggestions },
    );
  }

  private visibleFields(table: SchemaTable): SchemaField[] {
    const hidden = this.ctx.hiddenFields;
    if (!hidden || hidden.size === 0) return table.fields;
    return table.fields.filter((f) => !hidden.has(lc(`${table.name}.${f.name}`)));
  }

  private fieldIn(table: SchemaTable, name: string): SchemaField | undefined {
    const n = lc(name);
    const fields = this.visibleFields(table);
    return fields.find((f) => lc(f.name) === n) ?? fields.find((f) => f.display_name !== undefined && lc(f.display_name) === n);
  }

  /** Every name the agent could have meant in the current scope (for hints). */
  private candidateNames(): string[] {
    const out: string[] = [...this.expressionTypes.keys()];
    if (this.sourceTable) out.push(...this.visibleFields(this.sourceTable).map((f) => f.name));
    if (this.ctx.sourceCard) out.push(...this.ctx.sourceCard.columns.map((c) => c.name));
    for (const j of this.joins) out.push(...this.visibleFields(j.table).map((f) => `${j.alias}.${f.name}`));
    return out;
  }

  unknownField(name: string, path: string, candidates = this.candidateNames()): ToolError {
    const suggestions = closestNames(name, candidates);
    return new ToolError(
      "unknown_field",
      `Field "${name}" not found.`,
      suggestions.length ? `Did you mean: ${suggestions.join(", ")}?` : "Call describe_schema to list fields.",
      path,
      { suggestions },
    );
  }

  private sourceField(name: string): Resolved | undefined {
    if (this.sourceTable) {
      const f = this.fieldIn(this.sourceTable, name);
      return f ? { ref: ["field", f.id, null], baseType: f.base_type, outName: f.name } : undefined;
    }
    const col = this.ctx.sourceCard?.columns.find((c) => lc(c.name) === lc(name));
    return col ? { ref: ["field", col.name, { "base-type": col.base_type }], baseType: col.base_type, outName: col.name } : undefined;
  }

  private joinField(join: JoinScope, name: string): Resolved | undefined {
    const f = this.fieldIn(join.table, name);
    return f
      ? { ref: ["field", f.id, { "join-alias": join.alias }], baseType: f.base_type, outName: `${join.alias}__${f.name}` }
      : undefined;
  }

  /** Resolves a field name in the stage-1 scope: expression, source column, or "alias.field". */
  resolveField(name: string, path: string): Resolved {
    const exprType = this.expressionTypes.get(name);
    if (exprType !== undefined) return { ref: ["expression", name], baseType: exprType, outName: name };
    const direct = this.sourceField(name);
    if (direct) return direct;
    const dot = name.indexOf(".");
    if (dot > 0) {
      const prefix = lc(name.slice(0, dot));
      const rest = name.slice(dot + 1);
      const join = this.joins.find((j) => lc(j.alias) === prefix);
      if (join) {
        const r = this.joinField(join, rest);
        if (r) return r;
      } else if (this.sourceTable && lc(this.sourceTable.name) === prefix) {
        const r = this.sourceField(rest);
        if (r) return r;
      }
    }
    throw this.unknownField(name, path);
  }

  // ---- joins ---------------------------------------------------------------

  compileJoins(joins: NonNullable<QueryInput["joins"]>): unknown[] {
    return joins.map((j, i) => {
      const path = formatPath(["joins", i]);
      const table = this.findTable(j.table, `${path}.table`);
      const alias = j.alias ?? table.name;
      if (this.joins.some((x) => lc(x.alias) === lc(alias))) {
        throw new ToolError("invalid_input", `Join alias "${alias}" is used twice.`, "Give each join a unique `alias`.", `${path}.alias`);
      }
      const scope: JoinScope = { alias, table };
      let left: Resolved;
      let right: Resolved;
      if (j.on) {
        left = this.resolveField(j.on[0], `${path}.on[0]`);
        const rightName = j.on[1].includes(".") && lc(j.on[1].split(".")[0]!) === lc(alias) ? j.on[1].slice(j.on[1].indexOf(".") + 1) : j.on[1];
        const r = this.joinField(scope, rightName);
        if (!r) throw this.unknownField(j.on[1], `${path}.on[1]`, this.visibleFields(table).map((f) => f.name));
        right = r;
      } else {
        const auto = this.autoJoinCondition(scope);
        if (!auto) {
          throw new ToolError(
            "invalid_input",
            `No foreign key links "${table.name}" to the query; cannot infer the join condition.`,
            'Pass `on: ["<field in source>", "<field in joined table>"]`.',
            `${path}.on`,
          );
        }
        [left, right] = auto;
      }
      this.joins.push(scope);
      return {
        "source-table": table.id,
        alias,
        condition: ["=", left.ref, right.ref],
        fields: "all",
        strategy: `${j.type ?? "left"}-join`,
      };
    });
  }

  /** Finds an FK between the current scope and the joined table, in either direction. */
  private autoJoinCondition(scope: JoinScope): [Resolved, Resolved] | undefined {
    const targetIds = new Map(scope.table.fields.map((f) => [f.id, f]));
    const sides: Array<{ table: SchemaTable; alias?: string }> = [];
    if (this.sourceTable) sides.push({ table: this.sourceTable });
    for (const j of this.joins) sides.push({ table: j.table, alias: j.alias });
    for (const side of sides) {
      for (const f of this.visibleFields(side.table)) {
        const target = f.fk_target_field_id != null ? targetIds.get(f.fk_target_field_id) : undefined;
        if (target) return [this.sideRef(side, f), this.joinField(scope, target.name)!];
      }
      const sideIds = new Map(side.table.fields.map((f) => [f.id, f]));
      for (const f of this.visibleFields(scope.table)) {
        const target = f.fk_target_field_id != null ? sideIds.get(f.fk_target_field_id) : undefined;
        if (target) return [this.sideRef(side, target), this.joinField(scope, f.name)!];
      }
    }
    return undefined;
  }

  private sideRef(side: { table: SchemaTable; alias?: string }, f: SchemaField): Resolved {
    return side.alias
      ? { ref: ["field", f.id, { "join-alias": side.alias }], baseType: f.base_type, outName: `${side.alias}__${f.name}` }
      : { ref: ["field", f.id, null], baseType: f.base_type, outName: f.name };
  }

  // ---- expressions -----------------------------------------------------------

  compileExpressions(exprs: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [name, e] of Object.entries(exprs)) {
      const { value, baseType } = this.compileExpr(e, formatPath(["expressions", name]));
      out[name] = value;
      this.expressionTypes.set(name, baseType);
    }
    return out;
  }

  private compileExpr(e: unknown, path: string): { value: unknown; baseType: string } {
    if (typeof e === "number") return { value: e, baseType: "type/Float" };
    if (typeof e === "string") {
      const r = this.resolveField(e, path);
      return { value: r.ref, baseType: r.baseType };
    }
    if (!isPlainObject(e)) {
      throw new ToolError("invalid_input", "Expression must be a number, a field name, or an object.", 'e.g. {"op": "*", "args": ["price", 1.2]}', path);
    }
    for (const k of ["over", "window", "partition_by", "sql"]) {
      if (k in e) throw new ToolError("unsupported_feature", `"${k}" is not supported in expressions (no window functions or SQL).`, undefined, `${path}.${k}`);
    }
    if ("field" in e) {
      if (typeof e["field"] !== "string") throw new ToolError("invalid_input", "`field` must be a string.", undefined, `${path}.field`);
      const r = this.resolveField(e["field"], `${path}.field`);
      return { value: r.ref, baseType: r.baseType };
    }
    if ("value" in e) {
      const v = e["value"];
      if (!isScalar(v)) throw new ToolError("invalid_input", "`value` must be a string, number or boolean.", undefined, `${path}.value`);
      return { value: v, baseType: typeof v === "string" ? "type/Text" : typeof v === "number" ? "type/Float" : "type/Boolean" };
    }
    if ("case" in e) {
      const branches = e["case"];
      if (!Array.isArray(branches) || branches.length === 0) {
        throw new ToolError("invalid_input", "`case` must be a non-empty array of {when, then}.", undefined, `${path}.case`);
      }
      let baseType = "type/*";
      const compiled = branches.map((b, i) => {
        const bp = `${path}.case[${i}]`;
        if (!isPlainObject(b) || !("when" in b) || !("then" in b)) {
          throw new ToolError("invalid_input", "Each case branch needs `when` (a filter) and `then` (an expression).", undefined, bp);
        }
        const then = this.compileExpr(b["then"], `${bp}.then`);
        baseType = then.baseType;
        return [this.compileFilter(b["when"], `${bp}.when`, (n, p) => this.resolveField(n, p)), then.value];
      });
      const clause: unknown[] = ["case", compiled];
      if ("else" in e) clause.push({ default: this.compileExpr(e["else"], `${path}.else`).value });
      return { value: clause, baseType };
    }
    const args = e["args"];
    const argList = (min: number, key: string): Array<{ value: unknown; baseType: string }> => {
      if (!Array.isArray(args) || args.length < min) {
        throw new ToolError("invalid_input", `\`${key}\` needs \`args\` with at least ${min} items.`, undefined, `${path}.args`);
      }
      return args.map((a, i) => this.compileExpr(a, `${path}.args[${i}]`));
    };
    if ("op" in e) {
      const op = e["op"];
      if (op !== "+" && op !== "-" && op !== "*" && op !== "/") {
        throw new ToolError("unsupported_feature", `Arithmetic operator "${String(op)}" is not supported.`, "Use one of + - * /.", `${path}.op`);
      }
      return { value: [op, ...argList(2, "op").map((a) => a.value)], baseType: "type/Float" };
    }
    if ("fn" in e) {
      const fn = e["fn"];
      if (fn === "coalesce") {
        const a = argList(2, "coalesce");
        return { value: ["coalesce", ...a.map((x) => x.value)], baseType: a[0]!.baseType };
      }
      if (fn === "concat") return { value: ["concat", ...argList(2, "concat").map((x) => x.value)], baseType: "type/Text" };
      throw new ToolError(
        "unsupported_feature",
        `Expression function "${String(fn)}" is not supported.`,
        "Supported: arithmetic {op, args}, {case, else}, {fn: coalesce|concat, args}.",
        `${path}.fn`,
      );
    }
    throw new ToolError(
      "invalid_input",
      "Unrecognised expression.",
      'Use {"field"}, {"value"}, {"op": "+|-|*|/", "args"}, {"case": [{"when", "then"}], "else"}, {"fn": "coalesce|concat", "args"}.',
      path,
    );
  }

  // ---- filters ---------------------------------------------------------------

  compileFilter(f: unknown, path: string, resolve: (name: string, path: string) => Resolved): unknown[] {
    if (!isPlainObject(f)) {
      throw new ToolError("invalid_input", "Filter must be an object.", '{"field": "status", "op": "=", "value": "paid"}', path);
    }
    for (const combinator of ["and", "or"] as const) {
      if (combinator in f) {
        const parts = f[combinator];
        if (!Array.isArray(parts) || parts.length === 0) {
          throw new ToolError("invalid_input", `\`${combinator}\` must be a non-empty array of filters.`, undefined, `${path}.${combinator}`);
        }
        const compiled = parts.map((p, i) => this.compileFilter(p, `${path}.${combinator}[${i}]`, resolve));
        return compiled.length === 1 ? compiled[0]! : [combinator, ...compiled];
      }
    }
    if ("not" in f) return ["not", this.compileFilter(f["not"], `${path}.not`, resolve)];

    const { field, op, value, unit } = f as { field?: unknown; op?: unknown; value?: unknown; unit?: unknown };
    if (typeof field !== "string") throw new ToolError("invalid_input", "Filter needs `field` (string).", undefined, `${path}.field`);
    if (typeof op !== "string" || !(FILTER_OPS as readonly string[]).includes(op)) {
      throw new ToolError(
        typeof op === "string" ? "unsupported_feature" : "invalid_input",
        `Filter operator ${JSON.stringify(op)} is not supported.`,
        `Supported: ${FILTER_OPS.join(", ")}; combine with {and: [...]}, {or: [...]}, {not: {...}}.`,
        `${path}.op`,
      );
    }
    const ref = resolve(field, `${path}.field`).ref;
    const vpath = `${path}.value`;
    const scalar = (): string | number | boolean => {
      if (!isScalar(value)) throw new ToolError("invalid_input", `Operator "${op}" needs a scalar \`value\`.`, undefined, vpath);
      return value;
    };
    const list = (): Array<string | number | boolean> => {
      const arr = Array.isArray(value) ? value : [value];
      if (arr.length === 0 || !arr.every(isScalar)) {
        throw new ToolError("invalid_input", `Operator "${op}" needs \`value\`: a scalar or a non-empty array of scalars.`, undefined, vpath);
      }
      return arr as Array<string | number | boolean>;
    };
    const str = (): string => {
      if (typeof value !== "string") throw new ToolError("invalid_input", `Operator "${op}" needs a string \`value\`.`, undefined, vpath);
      return value;
    };
    const caseOpts = { "case-sensitive": (f as { case_sensitive?: unknown }).case_sensitive === true };
    const timeUnit = (): string => {
      if (typeof unit !== "string" || !(TEMPORAL_UNITS as readonly string[]).includes(unit)) {
        throw new ToolError("invalid_input", `Operator "${op}" needs \`unit\`: one of ${TEMPORAL_UNITS.join(", ")}.`, undefined, `${path}.unit`);
      }
      return unit;
    };
    const count = (): number => {
      if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
        throw new ToolError("invalid_input", `Operator "${op}" needs \`value\`: a positive integer (number of units).`, undefined, vpath);
      }
      return value;
    };

    switch (op) {
      case "=":
      case "in":
        return ["=", ref, ...list()];
      case "!=":
      case "not_in":
        return ["!=", ref, ...list()];
      case "<":
      case ">":
      case "<=":
      case ">=":
        return [op, ref, scalar()];
      case "between": {
        if (!Array.isArray(value) || value.length !== 2 || !value.every(isScalar)) {
          throw new ToolError("invalid_input", 'Operator "between" needs `value`: [from, to].', undefined, vpath);
        }
        return ["between", ref, value[0], value[1]];
      }
      case "contains":
        return ["contains", ref, str(), caseOpts];
      case "does_not_contain":
        return ["does-not-contain", ref, str(), caseOpts];
      case "starts_with":
        return ["starts-with", ref, str(), caseOpts];
      case "ends_with":
        return ["ends-with", ref, str(), caseOpts];
      case "is_null":
        return ["is-null", ref];
      case "not_null":
        return ["not-null", ref];
      case "is_empty":
        return ["is-empty", ref];
      case "not_empty":
        return ["not-empty", ref];
      case "last":
        return ["time-interval", ref, -count(), timeUnit()];
      case "next":
        return ["time-interval", ref, count(), timeUnit()];
      case "current":
        return ["time-interval", ref, "current", timeUnit()];
    }
    throw new ToolError("unsupported_feature", `Filter operator "${op}" is not supported.`, undefined, `${path}.op`);
  }

  // ---- aggregations ----------------------------------------------------------

  compileAggregations(aggs: NonNullable<QueryInput["aggregations"]>): Array<{ clause: unknown[]; name: string; baseType: string }> {
    const seen = new Set<string>();
    return aggs.map((a, i) => {
      const path = formatPath(["aggregations", i]);
      const fn = lc(a.fn);
      if (!(AGG_FNS as readonly string[]).includes(fn)) {
        throw new ToolError(
          "unsupported_feature",
          WINDOW_FNS.has(fn) ? `"${a.fn}" is a window/cumulative function; window functions are not supported.` : `Aggregation "${a.fn}" is not supported.`,
          `Supported: ${AGG_FNS.join(", ")}.`,
          `${path}.fn`,
        );
      }
      const needField = (): Resolved => {
        if (!a.field) throw new ToolError("invalid_input", `Aggregation "${fn}" needs \`field\`.`, undefined, `${path}.field`);
        return this.resolveField(a.field, `${path}.field`);
      };
      const needWhere = (): unknown[] => {
        if (a.where === undefined) throw new ToolError("invalid_input", `Aggregation "${fn}" needs \`where\` (a filter).`, undefined, `${path}.where`);
        return this.compileFilter(a.where, `${path}.where`, (n, p) => this.resolveField(n, p));
      };
      let clause: unknown[];
      let baseType: string;
      switch (fn) {
        case "count":
          clause = a.field ? ["count", needField().ref] : ["count"];
          baseType = "type/BigInteger";
          break;
        case "distinct":
          clause = ["distinct", needField().ref];
          baseType = "type/BigInteger";
          break;
        case "min":
        case "max": {
          const r = needField();
          clause = [fn, r.ref];
          baseType = r.baseType;
          break;
        }
        case "count_where":
          clause = ["count-where", needWhere()];
          baseType = "type/BigInteger";
          break;
        case "sum_where": {
          const r = needField();
          clause = ["sum-where", r.ref, needWhere()];
          baseType = "type/Float";
          break;
        }
        default:
          clause = [fn, needField().ref];
          baseType = "type/Float";
      }
      const name = a.as ?? (a.field ? `${fn}_${a.field.replace(/\W+/g, "_")}` : fn);
      if (seen.has(lc(name))) {
        throw new ToolError("invalid_input", `Aggregation name "${name}" is used twice.`, "Give each aggregation a unique `as`.", `${path}.as`);
      }
      seen.add(lc(name));
      return { clause: ["aggregation-options", clause, { name, "display-name": name }], name, baseType };
    });
  }

  // ---- entry point -------------------------------------------------------------

  compile(q: QueryInput, limit: number): LegacyMbql {
    const stage: Record<string, unknown> = {};
    if (q.table !== undefined) {
      this.sourceTable = this.findTable(q.table, "query.table");
      stage["source-table"] = this.sourceTable.id;
    } else {
      if (!this.ctx.sourceCard || this.ctx.sourceCard.id !== q.source_card) {
        throw new Error(`compile: metadata for source_card ${q.source_card} was not supplied`);
      }
      stage["source-table"] = `card__${q.source_card}`;
    }

    if (q.joins?.length) stage["joins"] = this.compileJoins(q.joins);
    if (q.expressions && Object.keys(q.expressions).length) stage["expressions"] = this.compileExpressions(q.expressions);

    const stageResolve = (n: string, p: string): Resolved => this.resolveField(n, p);
    if (q.filters?.length) {
      const fs = q.filters.map((f, i) => this.compileFilter(f, formatPath(["filters", i]), stageResolve));
      stage["filter"] = fs.length === 1 ? fs[0] : ["and", ...fs];
    }

    const aggs = q.aggregations?.length ? this.compileAggregations(q.aggregations) : [];
    if (aggs.length) stage["aggregation"] = aggs.map((a) => a.clause);

    // Breakouts: keep each input name → its ref, so order_by / having can match it.
    const breakouts: Array<{ input: string; resolved: Resolved }> = [];
    for (const [i, g] of (q.group_by ?? []).entries()) {
      const path = formatPath(["group_by", i]);
      const name = typeof g === "string" ? g : g.field;
      const r = this.resolveField(name, typeof g === "string" ? path : `${path}.field`);
      let ref = r.ref;
      if (typeof g !== "string" && g.unit) {
        if (ref[0] !== "field") {
          throw new ToolError("invalid_input", "`unit` can only be applied to a table or source-card field, not an expression.", undefined, `${path}.unit`);
        }
        ref = ["field", ref[1], { ...((ref[2] as Record<string, unknown> | null) ?? {}), "temporal-unit": g.unit }];
      }
      breakouts.push({ input: name, resolved: { ...r, ref } });
    }
    if (breakouts.length) stage["breakout"] = breakouts.map((b) => b.resolved.ref);

    const findBreakout = (name: string): Resolved | undefined =>
      breakouts.find((b) => lc(b.input) === lc(name) || lc(b.resolved.outName) === lc(name))?.resolved;

    const hasHaving = (q.having?.length ?? 0) > 0;
    if (hasHaving && aggs.length === 0) {
      throw new ToolError("invalid_input", "`having` filters the result of aggregations; add `aggregations`.", undefined, "query.having");
    }

    // Columns produced by stage 1 (for the having stage).
    const outputResolve = (name: string, path: string): Resolved => {
      const agg = aggs.find((a) => lc(a.name) === lc(name));
      if (agg) return { ref: ["field", agg.name, { "base-type": agg.baseType }], baseType: agg.baseType, outName: agg.name };
      const b = findBreakout(name);
      if (b) return { ref: ["field", b.outName, { "base-type": b.baseType }], baseType: b.baseType, outName: b.outName };
      throw this.unknownField(name, path, [...aggs.map((a) => a.name), ...breakouts.map((x) => x.input)]);
    };

    const orderResolve = (name: string, path: string): Ref => {
      if (hasHaving) return outputResolve(name, path).ref;
      const aggIdx = aggs.findIndex((a) => lc(a.name) === lc(name));
      if (aggIdx >= 0) return ["aggregation", aggIdx];
      const b = findBreakout(name);
      if (b) return b.ref;
      if (aggs.length || breakouts.length) {
        throw this.unknownField(name, path, [...aggs.map((a) => a.name), ...breakouts.map((x) => x.input)]);
      }
      return this.resolveField(name, path).ref;
    };
    const orderBy = (q.order_by ?? []).map((o, i) => {
      const path = formatPath(["order_by", i]);
      const name = typeof o === "string" ? o : o.field;
      const dir = typeof o === "string" ? "asc" : (o.dir ?? "asc");
      return [dir, orderResolve(name, typeof o === "string" ? path : `${path}.field`)];
    });

    let query: Record<string, unknown> = stage;
    if (hasHaving) {
      const hs = q.having!.map((h, i) => this.compileFilter(h, formatPath(["having", i]), outputResolve));
      query = { "source-query": stage, filter: hs.length === 1 ? hs[0] : ["and", ...hs] };
    }
    if (orderBy.length) query["order-by"] = orderBy;
    query["limit"] = limit;

    return { database: this.ctx.schema.databaseId, type: "query", query };
  }
}

/**
 * Compiles validated input into legacy MBQL. `limit` is the effective row
 * limit decided by the caller (already capped).
 */
export function compileQuery(q: QueryInput, ctx: CompileContext, limit: number): LegacyMbql {
  return new Compiler(ctx).compile(q, limit);
}
