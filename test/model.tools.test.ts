/**
 * model.tools.test.ts
 *
 * Unit tests for models_* tools (cards with type "model").
 * InMemoryTransport + route-based fetch mock (method + path → response).
 * Seed shapes mirror real Metabase v0.59 responses.
 */

import { describe, it, expect, beforeAll, afterAll, vi, afterEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/index.js";

// ---------------------------------------------------------------------------
// Seed data
// ---------------------------------------------------------------------------

const RESULT_METADATA = [
  { name: "id", display_name: "id", base_type: "type/Integer", semantic_type: "type/PK", field_ref: ["field", "id", { "base-type": "type/Integer" }] },
  { name: "currency", display_name: "currency", base_type: "type/Text", semantic_type: "type/Category", field_ref: ["field", "currency", { "base-type": "type/Text" }] },
  { name: "created", display_name: "created", base_type: "type/DateTime", semantic_type: "type/CreationTimestamp", id: 7238, field_ref: ["field", "created", { "base-type": "type/DateTime" }] },
];

const SEED_MODEL = {
  id: 87,
  name: "nevatrip + moskvatrip + busguide",
  description: "All orders",
  type: "model",
  database_id: 2,
  query_type: "native",
  creator_id: 1,
  updated_at: "2026-11-01T00:00:00Z",
  created_at: "2026-01-01T00:00:00Z",
  display: "table",
  archived: false,
  dataset_query: {
    "lib/type": "mbql/query",
    database: 2,
    stages: [{ "lib/type": "mbql.stage/native", native: "SELECT id, currency, created FROM orders", "template-tags": {} }],
  },
  visualization_settings: {},
  result_metadata: RESULT_METADATA,
};

const SEED_QUESTION = { ...SEED_MODEL, id: 5, name: "Revenue chart", type: "question" };

const SEED_CARD_LIST = [
  { ...SEED_MODEL, result_metadata: undefined },
  { ...SEED_QUESTION, result_metadata: undefined },
  { ...SEED_MODEL, id: 98, name: "Moskvatrip - экскурсии", description: null, result_metadata: undefined },
];

// ---------------------------------------------------------------------------
// Route-based fetch mock
// ---------------------------------------------------------------------------

type Route = { status: number; body?: unknown };
type Call = { method: string; path: string; body: unknown };

function mockApi(routes: Record<string, Route>): { calls: Call[] } {
  const calls: Call[] = [];
  const fn = vi.fn(async (url: string, init: RequestInit = {}) => {
    const u = new URL(url);
    const method = (init.method ?? "GET").toUpperCase();
    const full = `${method} ${u.pathname}${u.search}`;
    const bare = `${method} ${u.pathname}`;
    calls.push({ method, path: `${u.pathname}${u.search}`, body: init.body ? JSON.parse(String(init.body)) : undefined });
    const route = routes[full] ?? routes[bare];
    if (!route) throw new Error(`Unexpected request: ${full}`);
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

const textOf = (res: Awaited<ReturnType<Client["callTool"]>>) =>
  (res.content as Array<{ type: string; text: string }>)[0]!.text;
const writes = (calls: Call[]) => calls.filter((c) => c.method !== "GET");

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

describe("MCP model tools", () => {
  let client: Client;

  beforeAll(async () => {
    process.env["METABASE_URL"] = "http://metabase.test";
    process.env["METABASE_API_KEY"] = "test-key-model-tools";
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = createServer();
    await Promise.all([
      server.connect(serverTransport),
      (async () => {
        client = new Client({ name: "model-tools-test-client", version: "0.0.1" });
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

  it("registers all models_* tools", async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    for (const n of ["models_list", "models_get", "models_create", "models_update", "models_update_columns", "models_convert", "models_delete"]) {
      expect(names).toContain(n);
    }
  });

  describe("models_list", () => {
    it("lists only cards with type model", async () => {
      mockApi({ "GET /api/card": { status: 200, body: SEED_CARD_LIST } });
      const text = textOf(await client.callTool({ name: "models_list", arguments: {} }));
      expect(text).toContain("| 87 | nevatrip + moskvatrip + busguide | All orders | 2 | native |");
      expect(text).toContain("| 98 | Moskvatrip - экскурсии | — | 2 | native |");
      expect(text).not.toContain("Revenue chart");
    });

    it("passes name_filter as ?q= and still filters by type", async () => {
      const { calls } = mockApi({ "GET /api/card": { status: 200, body: SEED_CARD_LIST } });
      const text = textOf(await client.callTool({ name: "models_list", arguments: { name_filter: "экскурсии" } }));
      expect(calls[0]!.path).toBe(`/api/card?q=${encodeURIComponent("экскурсии")}`);
      expect(text).toContain("| 98 |");
      expect(text).not.toContain("| 87 |");
    });
  });

  describe("models_get", () => {
    it("renders SQL and the columns table with mapped field IDs", async () => {
      mockApi({ "GET /api/card/87": { status: 200, body: SEED_MODEL } });
      const text = textOf(await client.callTool({ name: "models_get", arguments: { model_id: 87 } }));
      expect(text).toContain("**Type:** model");
      expect(text).toContain("SELECT id, currency, created FROM orders");
      expect(text).toContain("| created | created | type/DateTime | type/CreationTimestamp | 7238 | — | normal | — |");
      expect(text).toContain("| currency | currency | type/Text | type/Category | — |");
    });

    it("refuses a question", async () => {
      mockApi({ "GET /api/card/5": { status: 200, body: SEED_QUESTION } });
      const res = await client.callTool({ name: "models_get", arguments: { model_id: 5 } });
      expect(res.isError).toBe(true);
      expect(textOf(res)).toContain("is a question, not a model");
    });

    it("explains missing column metadata", async () => {
      mockApi({ "GET /api/card/87": { status: 200, body: { ...SEED_MODEL, result_metadata: null } } });
      const text = textOf(await client.callTool({ name: "models_get", arguments: { model_id: 87 } }));
      expect(text).toContain("No column metadata yet");
    });
  });

  describe("models_create", () => {
    it("POSTs a native card with type model", async () => {
      const { calls } = mockApi({ "POST /api/card": { status: 200, body: { ...SEED_MODEL, id: 517 } } });
      const res = await client.callTool({
        name: "models_create",
        arguments: { database_id: 2, sql: "SELECT * FROM {{#87-orders}}", name: "m", description: "d" },
      });
      expect(res.isError).toBeFalsy();
      expect(textOf(res)).toContain("Model ID: 517");
      const body = calls[0]!.body as Record<string, unknown>;
      expect(body["type"]).toBe("model");
      expect(body["name"]).toBe("m");
      expect(body["description"]).toBe("d");
      expect(body["display"]).toBe("table");
      expect(body["dataset_query"]).toEqual({
        database: 2,
        type: "native",
        native: {
          query: "SELECT * FROM {{#87-orders}}",
          "template-tags": {
            "#87-orders": { id: "#87-orders", name: "#87-orders", "display-name": "#87-orders", type: "card", "card-id": 87 },
          },
        },
      });
    });

    it("cards_create still omits type (questions unaffected)", async () => {
      const { calls } = mockApi({ "POST /api/card": { status: 200, body: SEED_QUESTION } });
      await client.callTool({ name: "cards_create", arguments: { database_id: 2, sql: "SELECT 1", name: "q" } });
      expect(Object.keys(calls[0]!.body as object)).not.toContain("type");
    });
  });

  describe("models_update", () => {
    it("renames without touching the query", async () => {
      const { calls } = mockApi({
        "GET /api/card/87": { status: 200, body: SEED_MODEL },
        "PUT /api/card/87": { status: 200, body: { ...SEED_MODEL, name: "New" } },
      });
      const res = await client.callTool({ name: "models_update", arguments: { model_id: 87, name: "New" } });
      expect(res.isError).toBeFalsy();
      expect(writes(calls)).toEqual([{ method: "PUT", path: "/api/card/87", body: { name: "New" } }]);
    });

    it("replaces SQL in the pMBQL stage using the model's own database", async () => {
      const { calls } = mockApi({
        "GET /api/card/87": { status: 200, body: SEED_MODEL },
        "PUT /api/card/87": { status: 200, body: SEED_MODEL },
      });
      await client.callTool({ name: "models_update", arguments: { model_id: 87, sql: "SELECT id FROM orders" } });
      const body = writes(calls)[0]!.body as { dataset_query: { database: number; stages: Array<Record<string, unknown>> } };
      expect(body.dataset_query.database).toBe(2);
      expect(body.dataset_query.stages[0]!["native"]).toBe("SELECT id FROM orders");
    });

    it("refuses a question and does not write", async () => {
      const { calls } = mockApi({ "GET /api/card/5": { status: 200, body: SEED_QUESTION } });
      const res = await client.callTool({ name: "models_update", arguments: { model_id: 5, name: "x" } });
      expect(res.isError).toBe(true);
      expect(writes(calls)).toHaveLength(0);
    });

    it("errors without fields and makes no request", async () => {
      const { calls } = mockApi({});
      const res = await client.callTool({ name: "models_update", arguments: { model_id: 87 } });
      expect(res.isError).toBe(true);
      expect(textOf(res)).toContain("No fields to update");
      expect(calls).toHaveLength(0);
    });
  });

  describe("models_update_columns", () => {
    it("sends the full result_metadata with only the listed columns changed", async () => {
      const { calls } = mockApi({
        "GET /api/card/87": { status: 200, body: SEED_MODEL },
        "PUT /api/card/87": { status: 200, body: SEED_MODEL },
      });
      const res = await client.callTool({
        name: "models_update_columns",
        arguments: {
          model_id: 87,
          columns: {
            currency: { display_name: "Валюта", field_id: 7208, visibility_type: "details-only" },
            created: { field_id: null, semantic_type: null },
          },
        },
      });
      expect(res.isError).toBeFalsy();
      const sent = (writes(calls)[0]!.body as { result_metadata: Array<Record<string, unknown>> }).result_metadata;
      expect(Object.keys(writes(calls)[0]!.body as object)).toEqual(["result_metadata"]);
      expect(sent).toHaveLength(3);
      expect(sent[0]).toEqual(RESULT_METADATA[0]); // untouched column passed through verbatim
      expect(sent[1]).toEqual({ ...RESULT_METADATA[1], display_name: "Валюта", id: 7208, visibility_type: "details-only" });
      expect(sent[2]).not.toHaveProperty("id"); // mapping removed
      expect(sent[2]!["semantic_type"]).toBeNull();
      expect(sent[2]!["field_ref"]).toEqual(RESULT_METADATA[2]!.field_ref);
    });

    it("rejects unknown columns before writing and lists available ones", async () => {
      const { calls } = mockApi({ "GET /api/card/87": { status: 200, body: SEED_MODEL } });
      const res = await client.callTool({
        name: "models_update_columns",
        arguments: { model_id: 87, columns: { nope: { display_name: "x" } } },
      });
      expect(res.isError).toBe(true);
      expect(textOf(res)).toContain("Unknown column(s) for model 87: nope. Available: id, currency, created");
      expect(writes(calls)).toHaveLength(0);
    });

    it("errors when the model has no column metadata yet", async () => {
      const { calls } = mockApi({ "GET /api/card/87": { status: 200, body: { ...SEED_MODEL, result_metadata: [] } } });
      const res = await client.callTool({
        name: "models_update_columns",
        arguments: { model_id: 87, columns: { id: { display_name: "ID" } } },
      });
      expect(res.isError).toBe(true);
      expect(textOf(res)).toContain("no column metadata yet");
      expect(writes(calls)).toHaveLength(0);
    });

    it("rejects an empty columns map and invalid visibility", async () => {
      mockApi({});
      const empty = await client.callTool({ name: "models_update_columns", arguments: { model_id: 87, columns: {} } });
      expect(empty.isError).toBe(true);
      const bad = await client.callTool({
        name: "models_update_columns",
        arguments: { model_id: 87, columns: { id: { visibility_type: "invisible" } } },
      });
      expect(bad.isError).toBe(true);
    });
  });

  describe("models_convert", () => {
    it("PUTs {type} when the type changes", async () => {
      const { calls } = mockApi({
        "GET /api/card/5": { status: 200, body: SEED_QUESTION },
        "PUT /api/card/5": { status: 200, body: { ...SEED_QUESTION, type: "model" } },
      });
      const text = textOf(await client.callTool({ name: "models_convert", arguments: { card_id: 5, to: "model" } }));
      expect(writes(calls)).toEqual([{ method: "PUT", path: "/api/card/5", body: { type: "model" } }]);
      expect(text).toContain("converted from question to model");
    });

    it("is a no-op when already the target type", async () => {
      const { calls } = mockApi({ "GET /api/card/87": { status: 200, body: SEED_MODEL } });
      const text = textOf(await client.callTool({ name: "models_convert", arguments: { card_id: 87, to: "model" } }));
      expect(text).toContain("already a model");
      expect(writes(calls)).toHaveLength(0);
    });
  });

  describe("models_delete", () => {
    it("deletes a model", async () => {
      const { calls } = mockApi({
        "GET /api/card/87": { status: 200, body: SEED_MODEL },
        "DELETE /api/card/87": { status: 204 },
      });
      const res = await client.callTool({ name: "models_delete", arguments: { model_id: 87 } });
      expect(res.isError).toBeFalsy();
      expect(writes(calls)).toEqual([{ method: "DELETE", path: "/api/card/87", body: undefined }]);
    });

    it("refuses to delete a question", async () => {
      const { calls } = mockApi({ "GET /api/card/5": { status: 200, body: SEED_QUESTION } });
      const res = await client.callTool({ name: "models_delete", arguments: { model_id: 5 } });
      expect(res.isError).toBe(true);
      expect(writes(calls)).toHaveLength(0);
    });
  });
});
