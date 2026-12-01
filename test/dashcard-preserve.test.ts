/**
 * dashcard-preserve.test.ts
 *
 * Regression: editing a dashboard through MCP blanked text, heading and link
 * cards. dashboards_update_card / dashboards_connect_filter rebuilt dashcards
 * without visualization_settings, and the PUT defaulted it to {} — which is the
 * whole content of a virtual card. Also covers dashcard-level viz overrides,
 * series, action_id and inline_parameters on regular cards, for both the
 * tabless (PUT /cards) and tabbed (PUT /dashboard/:id) write paths.
 */

import { describe, it, expect, beforeAll, afterAll, vi, afterEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/index.js";
import { toDashcardPayload } from "../src/client.js";

// ---------------------------------------------------------------------------
// Seed: real v0.59 dashcard shapes (bi.nvtrp.com dashboard 12)
// ---------------------------------------------------------------------------

const TEXT_VIZ = {
  virtual_card: { name: null, display: "text", visualization_settings: {}, archived: false },
  text: "## Продажи\nИсточник: **ClickHouse**",
};
const HEADING_VIZ = {
  virtual_card: { name: null, display: "heading", visualization_settings: {}, archived: false },
  text: "Раздел 1",
};
const LINK_VIZ = {
  virtual_card: { name: null, display: "link", visualization_settings: {}, archived: false },
  link: { entity: { model: "dashboard", id: 6, name: "Статистика продаж на одном графике", description: null, collection_id: 11, display: null, db_id: null } },
};
const URL_LINK_VIZ = {
  virtual_card: { name: null, display: "link", visualization_settings: {}, archived: false },
  link: { url: "https://nevatrip.ru" },
};
const QUESTION_VIZ = { "card.title": "Выручка за день", "graph.dimensions": ["day"] };

function dashcards(tabId: number | null) {
  const base = { dashboard_id: 22, dashboard_tab_id: tabId, inline_parameters: [], action_id: null, series: [], parameter_mappings: [] };
  return [
    { ...base, id: 101, card_id: null, row: 0, col: 0, size_x: 24, size_y: 1, visualization_settings: HEADING_VIZ },
    { ...base, id: 102, card_id: null, row: 1, col: 0, size_x: 12, size_y: 3, visualization_settings: TEXT_VIZ },
    { ...base, id: 103, card_id: null, row: 1, col: 12, size_x: 6, size_y: 2, visualization_settings: LINK_VIZ },
    { ...base, id: 104, card_id: null, row: 1, col: 18, size_x: 6, size_y: 2, visualization_settings: URL_LINK_VIZ },
    {
      ...base,
      id: 105,
      card_id: 359,
      row: 4,
      col: 0,
      size_x: 12,
      size_y: 6,
      visualization_settings: QUESTION_VIZ,
      series: [{ id: 360, name: "Прибыль сегодня", display: "line" }],
      inline_parameters: ["p_inline"],
      parameter_mappings: [{ parameter_id: "p_date", card_id: 359, target: ["dimension", ["template-tag", "date"]] }],
      card: { id: 359, name: "Прибыль с начала года" },
    },
    { ...base, id: 106, card_id: null, row: 10, col: 0, size_x: 4, size_y: 2, action_id: 7, visualization_settings: { "button.label": "Обновить" } },
  ];
}

const TAB = { id: 31, name: "Обзор", position: 0 };

function dashboard(tabbed: boolean) {
  return {
    id: 22,
    name: "Аналитика спринтов",
    description: null,
    updated_at: "2026-11-16T14:56:22Z",
    parameters: [
      { id: "p_date", name: "Дата", type: "date/all-options", slug: "date" },
      { id: "p_status", name: "Статус", type: "string/=", slug: "status" },
    ],
    tabs: tabbed ? [TAB] : [],
    dashcards: dashcards(tabbed ? TAB.id : null),
  };
}

const NATIVE_CARD_359 = {
  id: 359,
  name: "Прибыль с начала года",
  type: "question",
  database_id: 2,
  dataset_query: {
    "lib/type": "mbql/query",
    database: 2,
    stages: [
      {
        "lib/type": "mbql.stage/native",
        native: "SELECT 1 WHERE {{status}}",
        "template-tags": { status: { id: "status", name: "status", type: "dimension", dimension: ["field", 7208, null], "widget-type": "string/=" } },
      },
    ],
  },
};

// ---------------------------------------------------------------------------
// Route-based fetch mock
// ---------------------------------------------------------------------------

type Route = { status: number; body?: unknown };
type Call = { method: string; path: string; body: unknown };

function mockApi(routes: Record<string, Route | ((body: unknown) => Route)>): { calls: Call[] } {
  const calls: Call[] = [];
  const fn = vi.fn(async (url: string, init: RequestInit = {}) => {
    const u = new URL(url);
    const method = (init.method ?? "GET").toUpperCase();
    const key = `${method} ${u.pathname}`;
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path: u.pathname, body });
    const r = routes[key];
    if (!r) throw new Error(`Unexpected request: ${key}`);
    const route = typeof r === "function" ? r(body) : r;
    const text = route.body === undefined ? "" : JSON.stringify(route.body);
    return {
      ok: route.status >= 200 && route.status < 300,
      status: route.status,
      statusText: String(route.status),
      json: () => Promise.resolve(JSON.parse(text)),
      text: () => Promise.resolve(text),
    } as unknown as Response;
  });
  vi.stubGlobal("fetch", fn);
  return { calls };
}

/** Returns the dashcards array sent by the single write call (either path). */
function sentDashcards(calls: Call[]): Array<Record<string, unknown>> {
  const writes = calls.filter((c) => c.method === "PUT");
  expect(writes).toHaveLength(1);
  const b = writes[0]!.body as { cards?: unknown[]; dashcards?: unknown[] };
  return (b.cards ?? b.dashcards) as Array<Record<string, unknown>>;
}

function expectAllPreserved(sent: Array<Record<string, unknown>>, ignoreId?: number) {
  const byId = new Map(sent.map((d) => [d["id"], d]));
  expect(byId.get(101)!["visualization_settings"]).toEqual(HEADING_VIZ);
  expect(byId.get(102)!["visualization_settings"]).toEqual(TEXT_VIZ);
  expect(byId.get(103)!["visualization_settings"]).toEqual(LINK_VIZ);
  expect(byId.get(104)!["visualization_settings"]).toEqual(URL_LINK_VIZ);
  if (ignoreId !== 105) {
    const q = byId.get(105)!;
    expect(q["visualization_settings"]).toEqual(QUESTION_VIZ);
    expect(q["series"]).toEqual([{ id: 360, name: "Прибыль сегодня", display: "line" }]);
    expect(q["inline_parameters"]).toEqual(["p_inline"]);
  }
  expect(byId.get(106)!["action_id"]).toBe(7);
  expect(byId.get(106)!["visualization_settings"]).toEqual({ "button.label": "Обновить" });
}

const textOf = (res: Awaited<ReturnType<Client["callTool"]>>) =>
  (res.content as Array<{ type: string; text: string }>)[0]!.text;

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

describe("dashboard edits preserve text / heading / link cards", () => {
  let client: Client;

  beforeAll(async () => {
    process.env["METABASE_URL"] = "http://metabase.test";
    process.env["METABASE_API_KEY"] = "test-key-dashcard-preserve";
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = createServer();
    await Promise.all([
      server.connect(serverTransport),
      (async () => {
        client = new Client({ name: "dashcard-preserve-test", version: "0.0.1" });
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

  for (const tabbed of [false, true]) {
    const label = tabbed ? "tabbed (PUT /api/dashboard/:id)" : "tabless (PUT /api/dashboard/:id/cards)";
    const putKey = tabbed ? "PUT /api/dashboard/22" : "PUT /api/dashboard/22/cards";

    describe(label, () => {
      it("dashboards_update_card moving a link card keeps all virtual card content", async () => {
        const { calls } = mockApi({
          "GET /api/dashboard/22": { status: 200, body: dashboard(tabbed) },
          [putKey]: { status: 200, body: dashboard(tabbed) },
        });
        const res = await client.callTool({
          name: "dashboards_update_card",
          arguments: { dashboard_id: 22, dashcard_id: 103, row: 5, col: 0, size_x: 8 },
        });
        expect(res.isError).toBeFalsy();
        const sent = sentDashcards(calls);
        expect(sent).toHaveLength(6);
        expectAllPreserved(sent);
        const moved = sent.find((d) => d["id"] === 103)!;
        expect([moved["row"], moved["col"], moved["size_x"], moved["size_y"]]).toEqual([5, 0, 8, 2]);
        expect(moved["dashboard_tab_id"]).toBe(tabbed ? TAB.id : null);
      });

      it("dashboards_update_card resizing a text card keeps its text", async () => {
        const { calls } = mockApi({
          "GET /api/dashboard/22": { status: 200, body: dashboard(tabbed) },
          [putKey]: { status: 200, body: dashboard(tabbed) },
        });
        await client.callTool({ name: "dashboards_update_card", arguments: { dashboard_id: 22, dashcard_id: 102, size_y: 6 } });
        const sent = sentDashcards(calls);
        expectAllPreserved(sent);
        expect(sent.find((d) => d["id"] === 102)!["size_y"]).toBe(6);
      });

      it("dashboards_connect_filter keeps virtual cards and the target's own settings", async () => {
        const { calls } = mockApi({
          "GET /api/dashboard/22": { status: 200, body: dashboard(tabbed) },
          "GET /api/card/359": { status: 200, body: NATIVE_CARD_359 },
          [putKey]: { status: 200, body: dashboard(tabbed) },
        });
        const res = await client.callTool({
          name: "dashboards_connect_filter",
          arguments: { dashboard_id: 22, dashcard_id: 105, parameter_id: "p_status", tag_name: "status" },
        });
        expect(res.isError).toBeFalsy();
        const sent = sentDashcards(calls);
        expectAllPreserved(sent);
        expect(sent.find((d) => d["id"] === 105)!["parameter_mappings"]).toEqual([
          { parameter_id: "p_date", card_id: 359, target: ["dimension", ["template-tag", "date"]] },
          { parameter_id: "p_status", card_id: 359, target: ["dimension", ["template-tag", "status"]] },
        ]);
      });

      it("dashboards_add_card keeps existing virtual cards", async () => {
        const after = dashboard(tabbed);
        const newDc = { ...after.dashcards[4]!, id: 999, card_id: 360 };
        const { calls } = mockApi({
          "GET /api/dashboard/22": { status: 200, body: dashboard(tabbed) },
          [putKey]: { status: 200, body: tabbed ? { ...after, dashcards: [...after.dashcards, newDc] } : { cards: [...after.dashcards, newDc] } },
        });
        const res = await client.callTool({ name: "dashboards_add_card", arguments: { dashboard_id: 22, card_id: 360 } });
        expect(res.isError).toBeFalsy();
        const sent = sentDashcards(calls);
        expect(sent).toHaveLength(7);
        expectAllPreserved(sent);
      });

      it("dashboards_add_text_card keeps existing virtual cards", async () => {
        const after = dashboard(tabbed);
        const newDc = { ...after.dashcards[1]!, id: 999 };
        const { calls } = mockApi({
          "GET /api/dashboard/22": { status: 200, body: dashboard(tabbed) },
          [putKey]: { status: 200, body: tabbed ? { ...after, dashcards: [...after.dashcards, newDc] } : { cards: [...after.dashcards, newDc] } },
        });
        const res = await client.callTool({ name: "dashboards_add_text_card", arguments: { dashboard_id: 22, text: "Новый блок" } });
        expect(res.isError).toBeFalsy();
        const sent = sentDashcards(calls);
        expectAllPreserved(sent);
        const added = sent.find((d) => d["id"] === -1)!;
        expect((added["visualization_settings"] as { text: string }).text).toBe("Новый блок");
      });

      it("dashboards_remove_card keeps the remaining virtual cards", async () => {
        const { calls } = mockApi({
          "GET /api/dashboard/22": { status: 200, body: dashboard(tabbed) },
          [putKey]: { status: 200, body: dashboard(tabbed) },
        });
        const res = await client.callTool({ name: "dashboards_remove_card", arguments: { dashboard_id: 22, dashcard_id: 105 } });
        expect(res.isError).toBeFalsy();
        const sent = sentDashcards(calls);
        expect(sent.map((d) => d["id"])).toEqual([101, 102, 103, 104, 106]);
        expectAllPreserved(sent, 105);
      });
    });
  }

  it("dashboards_create_tab keeps existing virtual cards", async () => {
    const after = { ...dashboard(true), tabs: [TAB, { id: 32, name: "Новая", position: 1 }] };
    const { calls } = mockApi({
      "GET /api/dashboard/22": { status: 200, body: dashboard(true) },
      "PUT /api/dashboard/22": { status: 200, body: after },
    });
    const res = await client.callTool({ name: "dashboards_create_tab", arguments: { dashboard_id: 22, name: "Новая" } });
    expect(res.isError).toBeFalsy();
    expectAllPreserved(sentDashcards(calls));
  });

  it("dashboards_connect_filter replaces an existing mapping for the same parameter instead of duplicating it", async () => {
    const { calls } = mockApi({
      "GET /api/dashboard/22": { status: 200, body: dashboard(false) },
      "GET /api/card/359": { status: 200, body: NATIVE_CARD_359 },
      "PUT /api/dashboard/22/cards": { status: 200, body: dashboard(false) },
    });
    await client.callTool({
      name: "dashboards_connect_filter",
      arguments: { dashboard_id: 22, dashcard_id: 105, parameter_id: "p_date", tag_name: "status" },
    });
    expect(sentDashcards(calls).find((d) => d["id"] === 105)!["parameter_mappings"]).toEqual([
      { parameter_id: "p_date", card_id: 359, target: ["dimension", ["template-tag", "status"]] },
    ]);
  });

  it("dashboards_connect_filter refuses a virtual card target with a clear error", async () => {
    const { calls } = mockApi({ "GET /api/dashboard/22": { status: 200, body: dashboard(false) } });
    const res = await client.callTool({
      name: "dashboards_connect_filter",
      arguments: { dashboard_id: 22, dashcard_id: 103, parameter_id: "p_status", tag_name: "status" },
    });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain("is a link card with no saved question");
    expect(calls.filter((c) => c.method === "PUT")).toHaveLength(0);
  });

  it("dashboards_get names the kind of each virtual card", async () => {
    mockApi({ "GET /api/dashboard/22": { status: 200, body: dashboard(false) } });
    const text = textOf(await client.callTool({ name: "dashboards_get", arguments: { dashboard_id: 22 } }));
    expect(text).toContain("| 101 | (heading) |");
    expect(text).toContain("| 102 | (text) |");
    expect(text).toContain("| 103 | (link) |");
    expect(text).toContain("| 105 | 359 |");
  });

  describe("toDashcardPayload", () => {
    const pos = { row: 0, col: 0, size_x: 4, size_y: 4 };

    it("never blanks visualization_settings / series of an existing dashcard", () => {
      const out = toDashcardPayload({ id: 5, card_id: null, ...pos }, false);
      expect(out).not.toHaveProperty("visualization_settings");
      expect(out).not.toHaveProperty("series");
    });

    it("defaults new dashcards to empty settings and series", () => {
      const out = toDashcardPayload({ id: -1, card_id: 3, ...pos }, false);
      expect(out["visualization_settings"]).toEqual({});
      expect(out["series"]).toEqual([]);
    });

    it("forces dashboard_tab_id null on the tabless path, keeps it on the tabbed path", () => {
      expect(toDashcardPayload({ id: 5, card_id: 3, ...pos, dashboard_tab_id: 9 }, false)["dashboard_tab_id"]).toBeNull();
      expect(toDashcardPayload({ id: 5, card_id: 3, ...pos, dashboard_tab_id: 9 }, true)["dashboard_tab_id"]).toBe(9);
    });

    it("drops read-only GET fields such as the embedded card object", () => {
      const out = toDashcardPayload({ id: 5, card_id: 3, ...pos, card: { id: 3 }, dashboard_id: 22 } as never, true);
      expect(out).not.toHaveProperty("card");
      expect(out).not.toHaveProperty("dashboard_id");
    });
  });
});
