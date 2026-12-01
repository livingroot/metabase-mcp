/**
 * filters.tools.test.ts
 *
 * Field feedback fixes for filters & parameters:
 *  1. cards_execute sends parameter ids/targets/types taken from the card (v0.59 400 otherwise)
 *     + readable Metabase error messages instead of a bare "400 Bad Request"
 *  2. tag_configs.alias ("Table and field alias") for Field Filters / time grouping over {{#card}}
 *  3. cards_get shows the full tag binding (pMBQL dimension, field label, alias), card parameters,
 *     display + visualization settings
 *  4/5/6. dashboards_remove_filter, dashboards_update_filter, temporal_units
 *  7/9. dashboards_get shows filter settings + connections, card names/display, dashcard settings
 *  13. queries_execute_sql understands {{#87-slug}} card references
 */

import { describe, it, expect, beforeAll, afterAll, vi, afterEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/index.js";
import { buildCardQueryParameters, describeMetabaseError, dimensionFieldId } from "../src/client.js";
import type { MetabaseCard } from "../src/types.js";

// ---------------------------------------------------------------------------
// Seeds (shapes from bi.nvtrp.com cards 89 / 365, v0.59)
// ---------------------------------------------------------------------------

const CARD_365 = {
  id: 365,
  name: "Сумма заказов график по поставщикам",
  type: "question",
  display: "line",
  database_id: 2,
  description: null,
  updated_at: "2026-11-30T00:00:00Z",
  visualization_settings: { "graph.dimensions": ["a_day", "real_partner"], "graph.metrics": ["sum"] },
  dataset_query: {
    "lib/type": "mbql/query",
    database: 2,
    stages: [
      {
        "lib/type": "mbql.stage/native",
        native: "SELECT {{created_at_param}} AS a_day, sum(`sum`) FROM {{#87-orders}} WHERE `currency` = {{currency}} GROUP BY a_day",
        "template-tags": {
          created_at_param: {
            id: "2f16d595",
            name: "created_at_param",
            "display-name": "Created At Param",
            type: "temporal-unit",
            alias: "created",
            dimension: ["field", { "lib/uuid": "6281d1fb" }, 7238],
            default: "day",
          },
          currency: { id: "8d239c7e", name: "currency", "display-name": "Currency", type: "text", default: ["RUB"], required: true },
          "#87-orders": { id: "a5fb", name: "#87-orders", "display-name": "#87", type: "card", "card-id": 87 },
        },
      },
    ],
  },
  parameters: [
    { id: "2f16d595", type: "temporal-unit", slug: "created_at_param", default: "day", target: ["dimension", ["template-tag", "created_at_param"]] },
    {
      id: "8d239c7e",
      type: "string/=",
      slug: "currency",
      default: ["RUB"],
      required: true,
      values_source_type: "card",
      values_source_config: { card_id: 87, value_field: ["field", "currency", { "base-type": "type/Text" }] },
      target: ["variable", ["template-tag", "currency"]],
    },
  ],
};

const FIELD_7238 = {
  id: 7238,
  name: "created",
  display_name: "Created",
  base_type: "type/DateTime",
  semantic_type: "type/CreationTimestamp",
  table_id: 450,
  table: { id: 450, name: "trip_orders", schema: "mysql-nevatrip", db_id: 2 },
};

const DATASET_OK = { data: { cols: [{ name: "x", display_name: "x" }], rows: [[1]] }, row_count: 1, status: "completed" };

function dashboard() {
  return {
    id: 7,
    name: "Главная",
    description: null,
    updated_at: "2026-12-01T00:00:00Z",
    tabs: [],
    parameters: [
      { id: "p_group", name: "Группировка", slug: "group", type: "temporal-unit", sectionId: "temporal-unit", default: "week", temporal_units: ["day", "week", "month"] },
      {
        id: "p_cur",
        name: "Валюта",
        slug: "cur",
        type: "string/=",
        default: ["RUB"],
        required: true,
        values_source_type: "static-list",
        values_source_config: { values: [["RUB"], ["USD"]] },
        filteringParameters: ["p_old"],
      },
      { id: "p_old", name: "Старая группировка", slug: "old", type: "temporal-unit", sectionId: "temporal-unit" },
    ],
    dashcards: [
      {
        id: 11,
        card_id: 365,
        dashboard_id: 7,
        row: 0,
        col: 0,
        size_x: 12,
        size_y: 6,
        dashboard_tab_id: null,
        series: [],
        action_id: null,
        inline_parameters: ["p_old"],
        visualization_settings: { "card.title": "Выручка" },
        card: { id: 365, name: "Сумма заказов график по поставщикам", display: "line" },
        parameter_mappings: [
          { parameter_id: "p_group", card_id: 365, target: ["dimension", ["template-tag", "created_at_param"]] },
          { parameter_id: "p_old", card_id: 365, target: ["dimension", ["template-tag", "created_at_param"]] },
        ],
      },
      {
        id: 12,
        card_id: 400,
        dashboard_id: 7,
        row: 0,
        col: 12,
        size_x: 6,
        size_y: 3,
        dashboard_tab_id: null,
        series: [],
        action_id: null,
        visualization_settings: {},
        card: { id: 400, name: "Покрытие", display: "progress" },
        parameter_mappings: [{ parameter_id: "p_old", card_id: 400, target: ["dimension", ["template-tag", "g"]] }],
      },
      {
        id: 13,
        card_id: null,
        dashboard_id: 7,
        row: 6,
        col: 0,
        size_x: 24,
        size_y: 1,
        dashboard_tab_id: null,
        series: [],
        action_id: null,
        parameter_mappings: [],
        visualization_settings: { virtual_card: { display: "heading", visualization_settings: {}, name: null, archived: false }, text: "Раздел" },
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// Route-based fetch mock
// ---------------------------------------------------------------------------

type Route = { status: number; body?: unknown };
type Call = { method: string; path: string; body: unknown };

function mockApi(routes: Record<string, Route>): { calls: Call[] } {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const u = new URL(url);
      const method = (init.method ?? "GET").toUpperCase();
      const key = `${method} ${u.pathname}`;
      calls.push({ method, path: u.pathname, body: init.body ? JSON.parse(String(init.body)) : undefined });
      const route = routes[key];
      if (!route) throw new Error(`Unexpected request: ${key}`);
      const text = route.body === undefined ? "" : JSON.stringify(route.body);
      return {
        ok: route.status >= 200 && route.status < 300,
        status: route.status,
        statusText: route.status === 400 ? "Bad Request" : String(route.status),
        json: () => Promise.resolve(JSON.parse(text)),
        text: () => Promise.resolve(text),
      } as unknown as Response;
    }),
  );
  return { calls };
}

const textOf = (res: Awaited<ReturnType<Client["callTool"]>>) =>
  (res.content as Array<{ type: string; text: string }>)[0]!.text;
const writes = (calls: Call[]) => calls.filter((c) => c.method !== "GET");

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

describe("client helpers", () => {
  it("dimensionFieldId reads both legacy and pMBQL field refs", () => {
    expect(dimensionFieldId(["field", 7238, null])).toBe(7238);
    expect(dimensionFieldId(["field", { "lib/uuid": "x" }, 7238])).toBe(7238);
    expect(dimensionFieldId(["expression", "x"])).toBeUndefined();
    expect(dimensionFieldId(undefined)).toBeUndefined();
  });

  it("buildCardQueryParameters takes id / type / target from the card", () => {
    const params = buildCardQueryParameters(CARD_365 as unknown as MetabaseCard, [
      { name: "currency", value: ["USD"] },
      { name: "created_at_param", value: "month" },
    ]);
    expect(params).toEqual([
      { id: "8d239c7e", type: "string/=", value: ["USD"], target: ["variable", ["template-tag", "currency"]] },
      { id: "2f16d595", type: "temporal-unit", value: "month", target: ["dimension", ["template-tag", "created_at_param"]] },
    ]);
  });

  it("buildCardQueryParameters falls back to the template tag when card.parameters is empty", () => {
    const card = { ...CARD_365, parameters: [] } as unknown as MetabaseCard;
    expect(buildCardQueryParameters(card, [{ name: "created_at_param", value: "week" }])[0]).toEqual({
      id: "2f16d595",
      type: "temporal-unit",
      value: "week",
      target: ["dimension", ["template-tag", "created_at_param"]],
    });
  });

  it("buildCardQueryParameters rejects unknown names and lists the available ones", () => {
    expect(() => buildCardQueryParameters(CARD_365 as unknown as MetabaseCard, [{ name: "date_from", value: "2026-01-01" }])).toThrow(
      'Card 365 has no parameter "date_from". Available: created_at_param, currency',
    );
  });

  it("describeMetabaseError surfaces errors / specific-errors / error", () => {
    expect(
      describeMetabaseError(
        { "specific-errors": { parameters: [{ id: ["missing required key"] }] }, errors: { parameters: { id: "Schema for a string that cannot be blank." } } },
        400,
        "Bad Request",
      ),
    ).toBe(
      'Metabase API error 400: errors: {"parameters":{"id":"Schema for a string that cannot be blank."}}; specific-errors: {"parameters":[{"id":["missing required key"]}]}',
    );
    expect(describeMetabaseError({ status: "failed", error: "Code: 47. Unknown identifier" }, 400, "Bad Request")).toBe("Code: 47. Unknown identifier");
    expect(describeMetabaseError("oops", 500, "Server Error")).toBe("Metabase API error 500: Server Error");
  });
});

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

describe("filter & parameter tools", () => {
  let client: Client;

  beforeAll(async () => {
    process.env["METABASE_URL"] = "http://metabase.test";
    process.env["METABASE_API_KEY"] = "test-key-filters";
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = createServer();
    await Promise.all([
      server.connect(serverTransport),
      (async () => {
        client = new Client({ name: "filters-test", version: "0.0.1" });
        await client.connect(clientTransport);
      })(),
    ]);
  });

  afterAll(async () => {
    await client?.close?.();
    delete process.env["METABASE_URL"];
    delete process.env["METABASE_API_KEY"];
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // ---- 1. cards_execute ------------------------------------------------------

  describe("cards_execute", () => {
    it("sends parameters with the card's ids and targets", async () => {
      const { calls } = mockApi({
        "GET /api/card/365": { status: 200, body: CARD_365 },
        "POST /api/card/365/query": { status: 202, body: DATASET_OK },
      });
      const res = await client.callTool({
        name: "cards_execute",
        arguments: { card_id: 365, parameters: [{ name: "created_at_param", value: "week" }, { name: "currency", value: ["USD", "EUR"] }] },
      });
      expect(res.isError).toBeFalsy();
      const body = calls.find((c) => c.method === "POST")!.body as { parameters: unknown[] };
      expect(body.parameters).toEqual([
        { id: "2f16d595", type: "temporal-unit", value: "week", target: ["dimension", ["template-tag", "created_at_param"]] },
        { id: "8d239c7e", type: "string/=", value: ["USD", "EUR"], target: ["variable", ["template-tag", "currency"]] },
      ]);
    });

    it("does not fetch the card when no parameters are passed", async () => {
      const { calls } = mockApi({ "POST /api/card/365/query": { status: 202, body: DATASET_OK } });
      await client.callTool({ name: "cards_execute", arguments: { card_id: 365 } });
      expect(calls.map((c) => c.method)).toEqual(["POST"]);
      expect(calls[0]!.body).toEqual({ parameters: [] });
    });

    it("returns Metabase's validation message instead of a bare 400", async () => {
      mockApi({
        "GET /api/card/365": { status: 200, body: CARD_365 },
        "POST /api/card/365/query": { status: 400, body: { errors: { parameters: { value: "bad" } } } },
      });
      const res = await client.callTool({ name: "cards_execute", arguments: { card_id: 365, parameters: [{ name: "currency", value: "X" }] } });
      expect(res.isError).toBe(true);
      expect(textOf(res)).toContain('errors: {"parameters":{"value":"bad"}}');
    });

    it("rejects an unknown parameter name before running", async () => {
      const { calls } = mockApi({ "GET /api/card/365": { status: 200, body: CARD_365 } });
      const res = await client.callTool({ name: "cards_execute", arguments: { card_id: 365, parameters: [{ name: "nope", value: "1" }] } });
      expect(res.isError).toBe(true);
      expect(textOf(res)).toContain('no parameter "nope"');
      expect(calls.some((c) => c.method === "POST")).toBe(false);
    });
  });

  // ---- 13 + 2. queries_execute_sql ---------------------------------------------

  describe("queries_execute_sql", () => {
    it("builds card-reference template tags for {{#87-slug}}", async () => {
      const { calls } = mockApi({ "POST /api/dataset": { status: 202, body: DATASET_OK } });
      const res = await client.callTool({
        name: "queries_execute_sql",
        arguments: { database_id: 2, sql: "SELECT count() FROM {{#87-orders}}" },
      });
      expect(res.isError).toBeFalsy();
      const body = calls[0]!.body as { native: { query: string; "template-tags": Record<string, unknown> } };
      expect(body.native["template-tags"]["#87-orders"]).toEqual({
        id: "#87-orders",
        name: "#87-orders",
        "display-name": "#87-orders",
        type: "card",
        "card-id": 87,
      });
    });

    it("turns a tag into a Field Filter with alias via tag_configs and targets it as dimension", async () => {
      const { calls } = mockApi({
        "GET /api/field/7238": { status: 200, body: FIELD_7238 },
        "POST /api/dataset": { status: 202, body: DATASET_OK },
      });
      const res = await client.callTool({
        name: "queries_execute_sql",
        arguments: {
          database_id: 2,
          sql: "SELECT count() FROM {{#87-orders}} WHERE {{d}}",
          tag_configs: { d: { type: "dimension", field_id: 7238, widget_type: "date/all-options", alias: "created" } },
          parameters: [{ name: "d", value: "past30days" }],
        },
      });
      expect(res.isError).toBeFalsy();
      const body = calls.find((c) => c.path === "/api/dataset")!.body as {
        native: { "template-tags": Record<string, Record<string, unknown>> };
        parameters: unknown[];
      };
      expect(body.native["template-tags"]["d"]).toMatchObject({
        type: "dimension",
        dimension: ["field", 7238, null],
        "widget-type": "date/all-options",
        alias: "created",
      });
      expect(body.parameters).toEqual([{ id: "d", type: "date/all-options", value: "past30days", target: ["dimension", ["template-tag", "d"]] }]);
    });

    it("infers number/date tag types from parameter types", async () => {
      const { calls } = mockApi({ "POST /api/dataset": { status: 202, body: DATASET_OK } });
      await client.callTool({
        name: "queries_execute_sql",
        arguments: {
          database_id: 2,
          sql: "SELECT {{n}}, {{d}}",
          parameters: [
            { name: "n", value: 5, type: "number/=" },
            { name: "d", value: "2026-01-01", type: "date/single" },
          ],
        },
      });
      const tags = (calls[0]!.body as { native: { "template-tags": Record<string, { type: string }> } }).native["template-tags"];
      expect(tags["n"]!.type).toBe("number");
      expect(tags["d"]!.type).toBe("date");
    });

    it("reports a failed query's Metabase error text (HTTP 400 status:failed)", async () => {
      mockApi({ "POST /api/dataset": { status: 400, body: { status: "failed", error: "Code: 47. DB::Exception: Unknown identifier `x`" } } });
      const res = await client.callTool({ name: "queries_execute_sql", arguments: { database_id: 2, sql: "SELECT x" } });
      expect(res.isError).toBe(true);
      expect(textOf(res)).toContain("Code: 47. DB::Exception: Unknown identifier");
    });

    it("errors when a parameter has no placeholder", async () => {
      const { calls } = mockApi({});
      const res = await client.callTool({
        name: "queries_execute_sql",
        arguments: { database_id: 2, sql: "SELECT 1", parameters: [{ name: "ghost", value: "1" }] },
      });
      expect(res.isError).toBe(true);
      expect(textOf(res)).toContain('Parameter "ghost" has no matching {{ghost}} placeholder');
      expect(calls).toHaveLength(0);
    });
  });

  // ---- 2. alias validation on cards ----------------------------------------------

  describe("tag_configs.alias on cards", () => {
    it("cards_create writes alias on a temporal-unit tag", async () => {
      const { calls } = mockApi({
        "GET /api/field/7238": { status: 200, body: FIELD_7238 },
        "POST /api/card": { status: 200, body: { ...CARD_365, id: 900 } },
      });
      const res = await client.callTool({
        name: "cards_create",
        arguments: {
          database_id: 2,
          name: "g",
          sql: "SELECT {{unit}} AS p, count() FROM {{#87-orders}} GROUP BY p",
          tag_configs: { unit: { type: "temporal-unit", field_id: 7238, alias: "created", default: "week" } },
        },
      });
      expect(res.isError).toBeFalsy();
      const tags = (calls.find((c) => c.method === "POST")!.body as { dataset_query: { native: { "template-tags": Record<string, unknown> } } })
        .dataset_query.native["template-tags"];
      expect(tags["unit"]).toMatchObject({ type: "temporal-unit", dimension: ["field", 7238, null], alias: "created", default: "week" });
    });

    it("rejects alias on a plain variable and alias without field_id", async () => {
      mockApi({});
      const onText = await client.callTool({
        name: "cards_create",
        arguments: { database_id: 2, name: "x", sql: "SELECT {{a}}", tag_configs: { a: { type: "text", alias: "a" } } },
      });
      expect(onText.isError).toBe(true);
      expect(textOf(onText)).toContain("alias is only supported for type \"dimension\"");
      const noField = await client.callTool({
        name: "cards_create",
        arguments: { database_id: 2, name: "x", sql: "SELECT {{a}}", tag_configs: { a: { type: "dimension", alias: "a" } } },
      });
      expect(noField.isError).toBe(true);
      expect(textOf(noField)).toContain("alias requires field_id");
    });
  });

  // ---- 3/9. cards_get -------------------------------------------------------------

  describe("cards_get", () => {
    it("shows the full tag binding, card parameters, display and visualization settings", async () => {
      mockApi({
        "GET /api/card/365": { status: 200, body: CARD_365 },
        "GET /api/field/7238": { status: 200, body: FIELD_7238 },
      });
      const text = textOf(await client.callTool({ name: "cards_get", arguments: { card_id: 365 } }));
      expect(text).toContain("**Display:** line");
      expect(text).toContain('"field_id": 7238');
      expect(text).toContain('"field": "mysql-nevatrip.trip_orders.created"');
      expect(text).toContain('"alias": "created"');
      expect(text).toContain("**Parameters (filter widgets on the card):**");
      expect(text).toContain('"values_source_type": "card"');
      expect(text).toContain("**Visualization settings:**");
      expect(text).toContain('"graph.metrics"');
    });

    it("still works when the field lookup fails", async () => {
      mockApi({
        "GET /api/card/365": { status: 200, body: CARD_365 },
        "GET /api/field/7238": { status: 403, body: { message: "no" } },
      });
      const res = await client.callTool({ name: "cards_get", arguments: { card_id: 365 } });
      expect(res.isError).toBeFalsy();
      expect(textOf(res)).toContain('"field_id": 7238');
    });
  });

  // ---- 7/9. dashboards_get ----------------------------------------------------------

  describe("dashboards_get", () => {
    it("shows filter defaults, values source, options and connections", async () => {
      mockApi({ "GET /api/dashboard/7": { status: 200, body: dashboard() } });
      const text = textOf(await client.callTool({ name: "dashboards_get", arguments: { dashboard_id: 7 } }));
      expect(text).toContain(
        '| p_group | Группировка | temporal-unit | group | "week" | — | units: day/week/month | 11 → dimension {{created_at_param}} |',
      );
      expect(text).toContain('| p_cur | Валюта | string/= | cur | ["RUB"] | static list (2): RUB, USD | required, linked to: p_old | NOT CONNECTED |');
      expect(text).toContain("| 11 | 365 | Сумма заказов график по поставщикам | line |");
      expect(text).toContain("| 12 | 400 | Покрытие | progress |");
      expect(text).toContain("| 13 | (heading) | — | heading |");
      expect(text).toContain('- dashcard 11 card 365: `{"card.title":"Выручка"}`');
      expect(text).toContain('- dashcard 13 (heading): `{"text":"Раздел"}`');
    });
  });

  // ---- 6. dashboards_add_filter ------------------------------------------------------

  describe("dashboards_add_filter", () => {
    it("saves temporal_units and validates the default against them", async () => {
      const { calls } = mockApi({
        "GET /api/dashboard/7": { status: 200, body: dashboard() },
        "PUT /api/dashboard/7": { status: 200, body: dashboard() },
      });
      const ok = await client.callTool({
        name: "dashboards_add_filter",
        arguments: { dashboard_id: 7, parameter_id: "p_new", name: "Период", type: "temporal-unit", default: "month", temporal_units: ["week", "month"] },
      });
      expect(ok.isError).toBeFalsy();
      const params = (writes(calls)[0]!.body as { parameters: Array<Record<string, unknown>> }).parameters;
      expect(params.find((p) => p["id"] === "p_new")).toEqual({
        id: "p_new",
        name: "Период",
        type: "temporal-unit",
        slug: "p_new",
        sectionId: "temporal-unit",
        default: "month",
        temporal_units: ["week", "month"],
      });

      const bad = await client.callTool({
        name: "dashboards_add_filter",
        arguments: { dashboard_id: 7, parameter_id: "p_new", name: "Период", type: "temporal-unit", default: "day", temporal_units: ["week", "month"] },
      });
      expect(bad.isError).toBe(true);
      expect(textOf(bad)).toContain('default "day" is not one of temporal_units [week, month]');
    });

    it("rejects temporal_units on a non-time-grouping filter", async () => {
      mockApi({ "GET /api/dashboard/7": { status: 200, body: dashboard() } });
      const res = await client.callTool({
        name: "dashboards_add_filter",
        arguments: { dashboard_id: 7, parameter_id: "p_x", name: "X", type: "string/=", temporal_units: ["day"] },
      });
      expect(res.isError).toBe(true);
      expect(textOf(res)).toContain("temporal_units is only valid for type 'temporal-unit'");
    });
  });

  // ---- 5. dashboards_update_filter ---------------------------------------------------

  describe("dashboards_update_filter", () => {
    it("changes only the given fields and keeps the others", async () => {
      const { calls } = mockApi({
        "GET /api/dashboard/7": { status: 200, body: dashboard() },
        "PUT /api/dashboard/7": { status: 200, body: dashboard() },
      });
      const res = await client.callTool({
        name: "dashboards_update_filter",
        arguments: { dashboard_id: 7, parameter_id: "p_group", default: "month", temporal_units: ["week", "month"] },
      });
      expect(res.isError).toBeFalsy();
      const params = (writes(calls)[0]!.body as { parameters: Array<Record<string, unknown>> }).parameters;
      expect(params).toHaveLength(3);
      expect(params[0]).toEqual({
        id: "p_group",
        name: "Группировка",
        slug: "group",
        type: "temporal-unit",
        sectionId: "temporal-unit",
        default: "month",
        temporal_units: ["week", "month"],
      });
      expect(params[1]).toEqual(dashboard().parameters[1]);
    });

    it("null clears default; 'fields' clears the values source; required without default is rejected", async () => {
      const { calls } = mockApi({
        "GET /api/dashboard/7": { status: 200, body: dashboard() },
        "PUT /api/dashboard/7": { status: 200, body: dashboard() },
      });
      await client.callTool({
        name: "dashboards_update_filter",
        arguments: { dashboard_id: 7, parameter_id: "p_cur", values_source_type: "fields", required: false, default: null },
      });
      const cur = (writes(calls)[0]!.body as { parameters: Array<Record<string, unknown>> }).parameters[1]!;
      expect(cur).not.toHaveProperty("values_source_type");
      expect(cur).not.toHaveProperty("values_source_config");
      expect(cur).not.toHaveProperty("default");
      expect(cur["required"]).toBe(false);

      const bad = await client.callTool({ name: "dashboards_update_filter", arguments: { dashboard_id: 7, parameter_id: "p_cur", default: null } });
      expect(bad.isError).toBe(true);
      expect(textOf(bad)).toContain("required filters need a default value");
    });

    it("errors on unknown parameter_id and on a slug taken by another filter", async () => {
      const { calls } = mockApi({ "GET /api/dashboard/7": { status: 200, body: dashboard() } });
      const missing = await client.callTool({ name: "dashboards_update_filter", arguments: { dashboard_id: 7, parameter_id: "nope", name: "x" } });
      expect(textOf(missing)).toContain("parameter_id 'nope' not found on dashboard 7. Existing: p_group, p_cur, p_old");
      const slug = await client.callTool({ name: "dashboards_update_filter", arguments: { dashboard_id: 7, parameter_id: "p_group", slug: "cur" } });
      expect(slug.isError).toBe(true);
      expect(writes(calls)).toHaveLength(0);
    });
  });

  // ---- 4. dashboards_remove_filter ---------------------------------------------------

  describe("dashboards_remove_filter", () => {
    it("removes the filter, its card connections, inline placement and linked-filter references", async () => {
      const { calls } = mockApi({
        "GET /api/dashboard/7": { status: 200, body: dashboard() },
        "PUT /api/dashboard/7/cards": { status: 200, body: {} },
        "PUT /api/dashboard/7": { status: 200, body: dashboard() },
      });
      const res = await client.callTool({ name: "dashboards_remove_filter", arguments: { dashboard_id: 7, parameter_id: "p_old" } });
      expect(res.isError).toBeFalsy();
      expect(textOf(res)).toContain("2 card connection(s) removed");
      const [cardsPut, dashPut] = writes(calls);
      expect(cardsPut!.path).toBe("/api/dashboard/7/cards");
      const cards = (cardsPut!.body as { cards: Array<Record<string, unknown>> }).cards;
      expect(cards.find((c) => c["id"] === 11)!["parameter_mappings"]).toEqual([
        { parameter_id: "p_group", card_id: 365, target: ["dimension", ["template-tag", "created_at_param"]] },
      ]);
      expect(cards.find((c) => c["id"] === 11)!["inline_parameters"]).toEqual([]);
      expect(cards.find((c) => c["id"] === 12)!["parameter_mappings"]).toEqual([]);
      // virtual card content survives
      expect(cards.find((c) => c["id"] === 13)!["visualization_settings"]).toEqual(dashboard().dashcards[2]!.visualization_settings);
      const params = (dashPut!.body as { parameters: Array<Record<string, unknown>> }).parameters;
      expect(params.map((p) => p["id"])).toEqual(["p_group", "p_cur"]);
      expect(params[1]!["filteringParameters"]).toEqual([]);
    });

    it("skips the cards write when nothing is connected", async () => {
      const d = dashboard();
      d.parameters.push({ id: "p_lonely", name: "Одинокий", slug: "lonely", type: "string/=" } as never);
      const { calls } = mockApi({
        "GET /api/dashboard/7": { status: 200, body: d },
        "PUT /api/dashboard/7": { status: 200, body: d },
      });
      const res = await client.callTool({ name: "dashboards_remove_filter", arguments: { dashboard_id: 7, parameter_id: "p_lonely" } });
      expect(res.isError).toBeFalsy();
      expect(writes(calls).map((c) => c.path)).toEqual(["/api/dashboard/7"]);
    });

    it("errors on an unknown filter without writing", async () => {
      const { calls } = mockApi({ "GET /api/dashboard/7": { status: 200, body: dashboard() } });
      const res = await client.callTool({ name: "dashboards_remove_filter", arguments: { dashboard_id: 7, parameter_id: "nope" } });
      expect(res.isError).toBe(true);
      expect(writes(calls)).toHaveLength(0);
    });
  });

  // ---- 9. dashboards_update_card visualization_settings -------------------------------

  describe("dashboards_update_card visualization_settings", () => {
    it("shallow-merges, null removes a key, other dashcards untouched", async () => {
      const { calls } = mockApi({
        "GET /api/dashboard/7": { status: 200, body: dashboard() },
        "PUT /api/dashboard/7/cards": { status: 200, body: {} },
      });
      await client.callTool({
        name: "dashboards_update_card",
        arguments: { dashboard_id: 7, dashcard_id: 11, visualization_settings: { "card.title": null, "progress.goal": 1000000 } },
      });
      const cards = (writes(calls)[0]!.body as { cards: Array<Record<string, unknown>> }).cards;
      expect(cards.find((c) => c["id"] === 11)!["visualization_settings"]).toEqual({ "progress.goal": 1000000 });
      expect(cards.find((c) => c["id"] === 13)!["visualization_settings"]).toEqual(dashboard().dashcards[2]!.visualization_settings);
    });

    it("can change a heading's text while keeping virtual_card", async () => {
      const { calls } = mockApi({
        "GET /api/dashboard/7": { status: 200, body: dashboard() },
        "PUT /api/dashboard/7/cards": { status: 200, body: {} },
      });
      await client.callTool({ name: "dashboards_update_card", arguments: { dashboard_id: 7, dashcard_id: 13, visualization_settings: { text: "Новый раздел" } } });
      const vs = (writes(calls)[0]!.body as { cards: Array<Record<string, unknown>> }).cards.find((c) => c["id"] === 13)!["visualization_settings"] as Record<string, unknown>;
      expect(vs["text"]).toBe("Новый раздел");
      expect((vs["virtual_card"] as { display: string }).display).toBe("heading");
    });
  });
});
