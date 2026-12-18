/**
 * Translation of the tool's JSON query format into legacy MBQL (src/mbql/translate.ts).
 */

import { describe, it, expect } from "vitest";
import { compileQuery, parseQueryInput, type CompileContext, type SchemaIndex } from "../src/mbql/translate.js";
import { ToolError } from "../src/mbql/errors.js";

const SCHEMA: SchemaIndex = {
  databaseId: 1,
  tables: [
    {
      id: 10,
      name: "orders",
      schema: "public",
      fields: [
        { id: 100, name: "id", base_type: "type/Integer", semantic_type: "type/PK" },
        { id: 101, name: "customer_id", base_type: "type/Integer", semantic_type: "type/FK", fk_target_field_id: 200 },
        { id: 102, name: "created_at", base_type: "type/DateTime" },
        { id: 103, name: "status", base_type: "type/Text" },
        { id: 104, name: "total", base_type: "type/Float" },
        { id: 105, name: "discount", base_type: "type/Float" },
      ],
    },
    {
      id: 20,
      name: "customers",
      schema: "public",
      fields: [
        { id: 200, name: "id", base_type: "type/Integer", semantic_type: "type/PK" },
        { id: 201, name: "name", base_type: "type/Text" },
        { id: 202, name: "email", base_type: "type/Text" },
        { id: 203, name: "city", base_type: "type/Text" },
      ],
    },
    { id: 30, name: "products", schema: "public", fields: [{ id: 300, name: "id", base_type: "type/Integer" }] },
  ],
};

const CTX: CompileContext = { schema: SCHEMA };

function compile(raw: unknown, ctx: CompileContext = CTX, limit = 1000) {
  return compileQuery(parseQueryInput(raw), ctx, limit);
}

function errorOf(fn: () => unknown): ToolError {
  try {
    fn();
  } catch (e) {
    if (e instanceof ToolError) return e;
    throw e;
  }
  throw new Error("expected a ToolError");
}

const agg = (clause: unknown[], name: string) => ["aggregation-options", clause, { name, "display-name": name }];

describe("JSON → MBQL translation", () => {
  it("1. plain table with automatic limit", () => {
    expect(compile({ database: 1, table: "orders" }, CTX, 500)).toEqual({
      database: 1,
      type: "query",
      query: { "source-table": 10, limit: 500 },
    });
  });

  it("2. table names are case-insensitive and accept schema.table", () => {
    expect(compile({ database: 1, table: "public.ORDERS" }).query["source-table"]).toBe(10);
  });

  it("3. single equality filter", () => {
    const m = compile({ database: 1, table: "orders", filters: [{ field: "status", op: "=", value: "paid" }] });
    expect(m.query["filter"]).toEqual(["=", ["field", 103, null], "paid"]);
  });

  it("4. several filters are AND-ed; in / != / between", () => {
    const m = compile({
      database: 1,
      table: "orders",
      filters: [
        { field: "status", op: "in", value: ["paid", "shipped"] },
        { field: "status", op: "!=", value: "void" },
        { field: "total", op: "between", value: [10, 20] },
      ],
    });
    expect(m.query["filter"]).toEqual([
      "and",
      ["=", ["field", 103, null], "paid", "shipped"],
      ["!=", ["field", 103, null], "void"],
      ["between", ["field", 104, null], 10, 20],
    ]);
  });

  it("5. relative dates: last / current", () => {
    const m = compile({
      database: 1,
      table: "orders",
      filters: [{ or: [{ field: "created_at", op: "last", value: 30, unit: "day" }, { field: "created_at", op: "current", unit: "month" }] }],
    });
    expect(m.query["filter"]).toEqual([
      "or",
      ["time-interval", ["field", 102, null], -30, "day"],
      ["time-interval", ["field", 102, null], "current", "month"],
    ]);
  });

  it("6. not / contains / is_null", () => {
    const m = compile({
      database: 1,
      table: "orders",
      filters: [{ not: { field: "status", op: "contains", value: "test" } }, { field: "discount", op: "is_null" }],
    });
    expect(m.query["filter"]).toEqual([
      "and",
      ["not", ["contains", ["field", 103, null], "test", { "case-sensitive": false }]],
      ["is-null", ["field", 105, null]],
    ]);
  });

  it("7. count + sum grouped by month (acceptance scenario shape)", () => {
    const m = compile({
      database: 1,
      table: "orders",
      aggregations: [{ fn: "count", as: "orders" }, { fn: "sum", field: "total", as: "revenue" }],
      group_by: [{ field: "created_at", unit: "month" }],
      order_by: [{ field: "created_at", dir: "asc" }],
    });
    expect(m.query).toEqual({
      "source-table": 10,
      aggregation: [agg(["count"], "orders"), agg(["sum", ["field", 104, null]], "revenue")],
      breakout: [["field", 102, { "temporal-unit": "month" }]],
      "order-by": [["asc", ["field", 102, { "temporal-unit": "month" }]]],
      limit: 1000,
    });
  });

  it("8. all aggregation functions", () => {
    const m = compile({
      database: 1,
      table: "orders",
      aggregations: [
        { fn: "avg", field: "total" },
        { fn: "min", field: "total" },
        { fn: "max", field: "total" },
        { fn: "distinct", field: "customer_id" },
        { fn: "median", field: "total" },
        { fn: "count_where", where: { field: "status", op: "=", value: "paid" }, as: "paid" },
        { fn: "sum_where", field: "total", where: { field: "status", op: "=", value: "paid" }, as: "paid_sum" },
      ],
    });
    const f = (id: number) => ["field", id, null];
    expect(m.query["aggregation"]).toEqual([
      agg(["avg", f(104)], "avg_total"),
      agg(["min", f(104)], "min_total"),
      agg(["max", f(104)], "max_total"),
      agg(["distinct", f(101)], "distinct_customer_id"),
      agg(["median", f(104)], "median_total"),
      agg(["count-where", ["=", f(103), "paid"]], "paid"),
      agg(["sum-where", f(104), ["=", f(103), "paid"]], "paid_sum"),
    ]);
  });

  it("9. order by aggregation uses its index", () => {
    const m = compile({
      database: 1,
      table: "orders",
      aggregations: [{ fn: "count", as: "n" }],
      group_by: ["status"],
      order_by: [{ field: "n", dir: "desc" }],
    });
    expect(m.query["order-by"]).toEqual([["desc", ["aggregation", 0]]]);
  });

  it("10. join with explicit on and joined field in breakout", () => {
    const m = compile({
      database: 1,
      table: "orders",
      joins: [{ table: "customers", on: ["customer_id", "id"] }],
      aggregations: [{ fn: "count" }],
      group_by: ["customers.city"],
    });
    expect(m.query["joins"]).toEqual([
      {
        "source-table": 20,
        alias: "customers",
        condition: ["=", ["field", 101, null], ["field", 200, { "join-alias": "customers" }]],
        fields: "all",
        strategy: "left-join",
      },
    ]);
    expect(m.query["breakout"]).toEqual([["field", 203, { "join-alias": "customers" }]]);
  });

  it("11. join condition inferred from FK, custom alias and inner strategy", () => {
    const m = compile({ database: 1, table: "orders", joins: [{ table: "customers", alias: "c", type: "inner" }], filters: [{ field: "c.city", op: "=", value: "Paris" }] });
    const join = (m.query["joins"] as Array<Record<string, unknown>>)[0]!;
    expect(join["condition"]).toEqual(["=", ["field", 101, null], ["field", 200, { "join-alias": "c" }]]);
    expect(join["strategy"]).toBe("inner-join");
    expect(m.query["filter"]).toEqual(["=", ["field", 203, { "join-alias": "c" }], "Paris"]);
  });

  it("12. having becomes a second stage with order and limit outside", () => {
    const m = compile({
      database: 1,
      table: "orders",
      joins: [{ table: "customers" }],
      aggregations: [{ fn: "sum", field: "total", as: "revenue" }],
      group_by: ["customers.name"],
      having: [{ field: "revenue", op: ">", value: 1000 }],
      order_by: [{ field: "revenue", dir: "desc" }],
      limit: 10,
    }, CTX, 10);
    expect(m.query["source-query"]).toMatchObject({ "source-table": 10, breakout: [["field", 201, { "join-alias": "customers" }]] });
    expect(m.query["source-query"]).not.toHaveProperty("limit");
    expect(m.query["filter"]).toEqual([">", ["field", "revenue", { "base-type": "type/Float" }], 1000]);
    expect(m.query["order-by"]).toEqual([["desc", ["field", "revenue", { "base-type": "type/Float" }]]]);
    expect(m.query["limit"]).toBe(10);
  });

  it("13. having on a breakout column uses its output name", () => {
    const m = compile({
      database: 1,
      table: "orders",
      aggregations: [{ fn: "count", as: "n" }],
      group_by: ["status"],
      having: [{ field: "n", op: ">=", value: 5 }, { field: "status", op: "!=", value: "void" }],
    });
    expect(m.query["filter"]).toEqual([
      "and",
      [">=", ["field", "n", { "base-type": "type/BigInteger" }], 5],
      ["!=", ["field", "status", { "base-type": "type/Text" }], "void"],
    ]);
  });

  it("14. source_card uses card__id and name-based refs", () => {
    const ctx: CompileContext = {
      schema: SCHEMA,
      sourceCard: { id: 42, columns: [{ name: "city", base_type: "type/Text" }, { name: "day", base_type: "type/Date" }] },
    };
    const m = compile({ database: 1, source_card: 42, aggregations: [{ fn: "count" }], group_by: [{ field: "day", unit: "week" }, "city"] }, ctx);
    expect(m.query["source-table"]).toBe("card__42");
    expect(m.query["breakout"]).toEqual([
      ["field", "day", { "base-type": "type/Date", "temporal-unit": "week" }],
      ["field", "city", { "base-type": "type/Text" }],
    ]);
  });

  it("15. expressions: arithmetic, case, coalesce, concat, referenced later", () => {
    const m = compile({
      database: 1,
      table: "orders",
      joins: [{ table: "customers" }],
      expressions: {
        net: { op: "-", args: ["total", { fn: "coalesce", args: ["discount", 0] }] },
        size: { case: [{ when: { field: "total", op: ">", value: 100 }, then: { value: "big" } }], else: { value: "small" } },
        label: { fn: "concat", args: ["customers.name", { value: " / " }, "customers.city"] },
      },
      aggregations: [{ fn: "sum", field: "net", as: "net_revenue" }],
      group_by: ["size"],
    });
    expect(m.query["expressions"]).toEqual({
      net: ["-", ["field", 104, null], ["coalesce", ["field", 105, null], 0]],
      size: ["case", [[[">", ["field", 104, null], 100], "big"]], { default: "small" }],
      label: ["concat", ["field", 201, { "join-alias": "customers" }], " / ", ["field", 203, { "join-alias": "customers" }]],
    });
    expect(m.query["aggregation"]).toEqual([agg(["sum", ["expression", "net"]], "net_revenue")]);
    expect(m.query["breakout"]).toEqual([["expression", "size"]]);
  });

  it("16. unknown field gives unknown_field with suggestions and path", () => {
    const e = errorOf(() => compile({ database: 1, table: "orders", filters: [{ field: "stauts", op: "=", value: "x" }] }));
    expect(e.code).toBe("unknown_field");
    expect(e.path).toBe("query.filters[0].field");
    expect(e.extra["suggestions"]).toContain("status");
    expect((e.extra["suggestions"] as string[]).length).toBeLessThanOrEqual(3);
  });

  it("17. unknown table gives unknown_table with suggestions", () => {
    const e = errorOf(() => compile({ database: 1, table: "order" }));
    expect(e.code).toBe("unknown_table");
    expect(e.extra["suggestions"]).toContain("orders");
  });

  it("18. native / SQL input is rejected as unsupported_feature", () => {
    expect(errorOf(() => parseQueryInput({ database: 1, type: "native", native: { query: "select 1" } })).code).toBe("unsupported_feature");
    expect(errorOf(() => parseQueryInput({ database: 1, sql: "select 1" })).code).toBe("unsupported_feature");
  });

  it("19. window functions, UNION and CTE are unsupported_feature", () => {
    expect(errorOf(() => compile({ database: 1, table: "orders", aggregations: [{ fn: "row_number" }] })).code).toBe("unsupported_feature");
    expect(errorOf(() => parseQueryInput({ database: 1, table: "orders", union: [] })).code).toBe("unsupported_feature");
    expect(errorOf(() => parseQueryInput({ database: 1, table: "orders", with: {} })).code).toBe("unsupported_feature");
  });

  it("20. malformed input gives invalid_input with path and example", () => {
    const e = errorOf(() => parseQueryInput({ database: 1, table: "orders", limit: "ten" }));
    expect(e.code).toBe("invalid_input");
    expect(e.path).toBe("query.limit");
    expect(e.extra["example"]).toBeDefined();
    expect(errorOf(() => parseQueryInput({ database: 1, table: "orders", source_card: 3 })).code).toBe("invalid_input");
    expect(errorOf(() => compile({ database: 1, table: "orders", filters: [{ field: "total", op: "between", value: 5 }] })).path).toBe(
      "query.filters[0].value",
    );
  });

  it("21. hidden (PII) fields are neither usable nor suggested", () => {
    const ctx: CompileContext = { schema: SCHEMA, hiddenFields: new Set(["customers.email"]) };
    const e = errorOf(() => compile({ database: 1, table: "customers", filters: [{ field: "email", op: "=", value: "a" }] }, ctx));
    expect(e.code).toBe("unknown_field");
    expect(e.extra["suggestions"]).not.toContain("email");
  });

  it("22. having without aggregations is invalid", () => {
    expect(errorOf(() => compile({ database: 1, table: "orders", having: [{ field: "x", op: ">", value: 1 }] })).code).toBe("invalid_input");
  });
});
