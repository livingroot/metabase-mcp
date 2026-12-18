/**
 * MBQL profile tools against a mocked Metabase: permissions, limits, errors,
 * endpoint whitelist, audit and key redaction.
 */

import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMbqlServer } from "../src/mbql/server.js";
import { loadMbqlConfig } from "../src/mbql/config.js";
import { MetabaseGateway, GatewayError } from "../src/mbql/gateway.js";

const KEY = "mb_SECRET_KEY_123456";

const METADATA = {
  id: 1,
  name: "main",
  engine: "postgres",
  tables: [
    {
      id: 10,
      name: "orders",
      fields: [
        { id: 101, name: "customer_id", base_type: "type/Integer", fk_target_field_id: 200 },
        { id: 102, name: "created_at", base_type: "type/DateTime" },
        { id: 104, name: "total", base_type: "type/Float" },
        { id: 106, name: "secret", base_type: "type/Text", visibility_type: "sensitive" },
      ],
    },
    { id: 20, name: "customers", fields: [{ id: 200, name: "id", base_type: "type/Integer" }, { id: 202, name: "email", base_type: "type/Text" }] },
  ],
};

type Handler = (method: string, path: string, body: unknown) => { status: number; body: unknown } | Promise<never>;

let calls: Array<{ method: string; path: string; body: unknown; headers: Record<string, string> }>;
let audit: Array<Record<string, unknown>>;

function mockFetch(handler: Handler) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname;
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method: init.method ?? "GET", path, body, headers: init.headers as Record<string, string> });
      const r = await handler(init.method ?? "GET", path, body);
      return new Response(JSON.stringify(r.body), { status: r.status, headers: { "Content-Type": "application/json" } });
    }),
  );
}

const defaultHandler: Handler = (method, path) => {
  if (path === "/api/database") return { status: 200, body: { data: [{ id: 1, name: "main" }, { id: 2, name: "hr" }] } };
  if (path === "/api/database/1/metadata") return { status: 200, body: METADATA };
  if (method === "POST" && path === "/api/dataset") {
    return { status: 202, body: { status: "completed", data: { cols: [{ name: "n" }], rows: Array.from({ length: 6 }, (_, i) => [i]) } } };
  }
  return { status: 404, body: "Not found" };
};

async function connect(env: Record<string, string> = {}) {
  const config = loadMbqlConfig({ MBQL_ALLOWED_DATABASE_IDS: "1", MBQL_ALLOWED_COLLECTION_IDS: "7", MBQL_MAX_ROWS: "5", MBQL_HIDDEN_FIELDS: "customers.email", ...env });
  const server = createMbqlServer({ baseUrl: "http://mb.test", apiKey: KEY, config, retryDelayMs: 1, audit: (e) => audit.push(e) });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "t", version: "1" });
  await client.connect(ct);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown>) {
  const res = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
  const text = res.content[0]!.text;
  expect(text).not.toContain(KEY);
  return { json: JSON.parse(text) as Record<string, any>, isError: !!res.isError };
}

beforeEach(() => {
  calls = [];
  audit = [];
  mockFetch(defaultHandler);
});
afterEach(() => vi.unstubAllGlobals());

describe("MBQL profile tools", () => {
  it("registers the four mbql_* operations", async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["mbql_describe_schema", "mbql_run_query", "mbql_run_saved_query", "mbql_save_query"]);
  });

  it("describe_schema lists only allowed databases and hides sensitive/configured fields", async () => {
    const client = await connect();
    expect((await call(client, "mbql_describe_schema", {})).json).toEqual({ databases: [{ id: 1, name: "main", engine: null }] });
    const { json } = await call(client, "mbql_describe_schema", { database_id: "main" });
    const orders = json.tables.find((t: any) => t.name === "orders");
    expect(orders.fields.map((f: any) => f.name)).toEqual(["customer_id", "created_at", "total"]);
    expect(orders.fields[0].fk_target).toBe("customers.id");
    expect(json.tables.find((t: any) => t.name === "customers").fields.map((f: any) => f.name)).toEqual(["id"]);
  });

  it("describe_schema is cached", async () => {
    const client = await connect();
    await call(client, "mbql_describe_schema", { database_id: 1 });
    await call(client, "mbql_describe_schema", { database_id: 1, table_name: "orders" });
    expect(calls.filter((c) => c.path === "/api/database/1/metadata")).toHaveLength(1);
  });

  it("a database outside the allowlist is forbidden without a request", async () => {
    const client = await connect();
    const { json, isError } = await call(client, "mbql_run_query", { query: { database: 2, table: "x" } });
    expect(isError).toBe(true);
    expect(json.error.code).toBe("forbidden");
    expect(calls.some((c) => c.path.startsWith("/api/database/2"))).toBe(false);
  });

  it("run_query caps rows, requests one extra and flags truncated", async () => {
    const client = await connect();
    const { json } = await call(client, "mbql_run_query", { query: { database: "main", table: "orders" } });
    const sent = calls.find((c) => c.path === "/api/dataset")!.body as any;
    expect(sent.type).toBe("query");
    expect(sent.query.limit).toBe(6);
    expect(json.rows).toHaveLength(5);
    expect(json.truncated).toBe(true);
    expect(audit.at(-1)).toMatchObject({ op: "mbql_run_query", status: "ok", rows: 5, truncated: true });
    expect(audit.at(-1)!["mbql"]).toEqual(sent);
  });

  it("native input never reaches Metabase", async () => {
    const client = await connect();
    const { json } = await call(client, "mbql_run_query", { query: { database: 1, type: "native", native: { query: "select 1" } } });
    expect(json.error.code).toBe("unsupported_feature");
    expect(calls.some((c) => c.path === "/api/dataset")).toBe(false);
  });

  it("gateway refuses non-whitelisted endpoints and native bodies", async () => {
    const gw = new MetabaseGateway({ baseUrl: "http://mb.test", apiKey: KEY, timeoutMs: 1000 });
    await expect(gw.get("/api/user")).rejects.toMatchObject({ kind: "blocked" });
    await expect(gw.post("/api/card/1/delete", {})).rejects.toMatchObject({ kind: "blocked" });
    await expect(gw.post("/api/dataset", { database: 1, type: "native", native: { query: "select 1" } })).rejects.toBeInstanceOf(GatewayError);
    expect(calls).toHaveLength(0);
  });

  it("Metabase 403 becomes forbidden without details", async () => {
    mockFetch((m, p, b) => (p === "/api/dataset" ? { status: 403, body: { message: "You do not have permissions on table orders" } } : defaultHandler(m, p, b)));
    const client = await connect();
    const { json } = await call(client, "mbql_run_query", { query: { database: 1, table: "orders" } });
    expect(json.error.code).toBe("forbidden");
    expect(JSON.stringify(json)).not.toContain("orders");
  });

  it("a failed dataset (202) becomes metabase_error with the MBQL", async () => {
    mockFetch((m, p, b) => (p === "/api/dataset" ? { status: 202, body: { status: "failed", error: "Column total is not numeric" } } : defaultHandler(m, p, b)));
    const client = await connect();
    const { json } = await call(client, "mbql_run_query", { query: { database: 1, table: "orders" } });
    expect(json.error).toMatchObject({ code: "metabase_error", message: "Column total is not numeric" });
    expect(json.error.mbql.query["source-table"]).toBe(10);
  });

  it("5xx is retried twice, 400 is not", async () => {
    mockFetch((m, p, b) => (p === "/api/dataset" ? { status: 503, body: "busy" } : defaultHandler(m, p, b)));
    let client = await connect();
    await call(client, "mbql_run_query", { query: { database: 1, table: "orders" } });
    expect(calls.filter((c) => c.path === "/api/dataset")).toHaveLength(3);

    calls = [];
    mockFetch((m, p, b) => (p === "/api/dataset" ? { status: 400, body: { message: "bad" } } : defaultHandler(m, p, b)));
    client = await connect();
    await call(client, "mbql_run_query", { query: { database: 1, table: "orders" } });
    expect(calls.filter((c) => c.path === "/api/dataset")).toHaveLength(1);
  });

  it("timeout is reported as timeout", async () => {
    mockFetch((m, p, b) => {
      if (p === "/api/dataset") return Promise.reject(Object.assign(new Error("t"), { name: "TimeoutError" }));
      return defaultHandler(m, p, b);
    });
    const client = await connect();
    const { json } = await call(client, "mbql_run_query", { query: { database: 1, table: "orders" } });
    expect(json.error.code).toBe("timeout");
    expect(calls.filter((c) => c.path === "/api/dataset")).toHaveLength(1);
  });

  it("save_query writes only to allowed collections and is never retried", async () => {
    mockFetch((m, p, b) => (m === "POST" && p === "/api/card" ? { status: 500, body: "boom" } : defaultHandler(m, p, b)));
    const client = await connect();
    const denied = await call(client, "mbql_save_query", { query: { database: 1, table: "orders" }, name: "x", collection_id: 8 });
    expect(denied.json.error.code).toBe("forbidden");
    await call(client, "mbql_save_query", { query: { database: 1, table: "orders" }, name: "x" });
    const posts = calls.filter((c) => c.method === "POST" && c.path === "/api/card");
    expect(posts).toHaveLength(1);
    expect((posts[0]!.body as any).collection_id).toBe(7);
    expect((posts[0]!.body as any).dataset_query.type).toBe("query");
  });

  it("save_query returns card id and link", async () => {
    mockFetch((m, p, b) => (m === "POST" && p === "/api/card" ? { status: 200, body: { id: 55, name: "x", collection_id: 7 } } : defaultHandler(m, p, b)));
    const client = await connect();
    const { json } = await call(client, "mbql_save_query", { query: { database: 1, table: "orders" }, name: "x", display: "bar" });
    expect(json).toMatchObject({ card_id: 55, url: "http://mb.test/question/55" });
  });

  it("run_saved_query refuses native cards and runs MBQL cards with truncation", async () => {
    mockFetch((m, p, b) => {
      if (p === "/api/card/3") return { status: 200, body: { id: 3, name: "sql", database_id: 1, dataset_query: { type: "native", native: { query: "select 1" } } } };
      if (p === "/api/card/4") return { status: 200, body: { id: 4, name: "ok", database_id: 1, dataset_query: { type: "query", query: { "source-table": 10 } } } };
      if (p === "/api/card/4/query") return { status: 202, body: { status: "completed", data: { cols: [{ name: "a" }], rows: Array.from({ length: 9 }, () => [1]) } } };
      return defaultHandler(m, p, b);
    });
    const client = await connect();
    expect((await call(client, "mbql_run_saved_query", { card_id: 3 })).json.error.code).toBe("unsupported_feature");
    expect(calls.some((c) => c.path === "/api/card/3/query")).toBe(false);
    const { json } = await call(client, "mbql_run_saved_query", { card_id: 4, max_rows: 2 });
    expect(json).toMatchObject({ card_id: 4, row_count: 2, truncated: true });
  });

  it("the API key is only sent as a header and never audited", async () => {
    const client = await connect();
    await call(client, "mbql_run_query", { query: { database: 1, table: "orders" } });
    expect(calls.every((c) => c.headers["X-Api-Key"] === KEY)).toBe(true);
    expect(JSON.stringify(audit)).not.toContain(KEY);
  });

  it("unknown field reaches the agent with suggestions", async () => {
    const client = await connect();
    const { json } = await call(client, "mbql_run_query", { query: { database: 1, table: "orders", filters: [{ field: "totl", op: ">", value: 1 }] } });
    expect(json.error).toMatchObject({ code: "unknown_field", path: "query.filters[0].field" });
    expect(json.error.suggestions).toContain("total");
  });
});
