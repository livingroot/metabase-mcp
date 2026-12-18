/**
 * Acceptance run of the MBQL profile against a live Metabase (Sample Database).
 *
 * Setup (admin session): a dedicated group whose API key may use the query
 * builder on ORDERS / PEOPLE / PRODUCTS only (REVIEWS: no access), one
 * collection it may save to, and "All Users" stripped of access to the sample
 * DB for the duration of the run (restored afterwards). Because it changes
 * instance-wide permissions it runs alone:
 *
 *   npm run test:mbql-integration
 *
 * Env: METABASE_URL (default http://localhost:3000), MB_ADMIN_EMAIL,
 * MB_ADMIN_PASSWORD (defaults match test/globalSetup.integration.ts).
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMbqlServer } from "../src/mbql/server.js";
import { createServer } from "../src/index.js";
import { loadMbqlConfig } from "../src/mbql/config.js";

const RUN = process.env["MBQL_INTEGRATION"] === "true";
const URL_ = (process.env["METABASE_URL"] ?? "http://localhost:3000").replace(/\/$/, "");
const EMAIL = process.env["MB_ADMIN_EMAIL"] ?? "admin@test.example";
const PASSWORD = process.env["MB_ADMIN_PASSWORD"] ?? "TestPassword1!";

let session = "";
async function admin<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${URL_}${path}`, {
    method,
    headers: { "Content-Type": "application/json", "X-Metabase-Session": session },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status}: ${text.slice(0, 500)}`);
  return (text ? JSON.parse(text) : undefined) as T;
}

let dbId = 0;
let tableIds: Record<string, number> = {};
let toolKey = "";
let allowedCollection = 0;
let otherCollection = 0;
let modelId = 0;
let originalAllUsers: unknown;
const createdCards: number[] = [];
const audit: Array<Record<string, unknown>> = [];
let client: Client;

async function call(name: string, args: Record<string, unknown>) {
  const res = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
  const text = res.content[0]!.text;
  expect(text).not.toContain(toolKey);
  return JSON.parse(text) as Record<string, any>;
}

async function referenceSql(sql: string): Promise<unknown[][]> {
  const res = await admin<any>("POST", "/api/dataset", { database: dbId, type: "native", native: { query: sql } });
  if (res.status !== "completed") throw new Error(`reference SQL failed: ${res.error}`);
  return res.data.rows;
}

beforeAll(async () => {
  if (!RUN) return;
  const s = await fetch(`${URL_}/api/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: EMAIL, password: PASSWORD }),
  });
  if (!s.ok) throw new Error(`admin login failed: ${s.status}`);
  session = ((await s.json()) as { id: string }).id;

  const dbs = await admin<any>("GET", "/api/database");
  let sample = (dbs.data ?? dbs).find((d: any) => d.is_sample || d.name === "Sample Database");
  if (!sample) sample = await admin("POST", "/api/database/sample_database");
  dbId = sample.id;
  for (let i = 0; i < 40; i++) {
    const meta = await admin<any>("GET", `/api/database/${dbId}/metadata`);
    tableIds = Object.fromEntries((meta.tables ?? []).map((t: any) => [t.name, t.id]));
    const orders = meta.tables?.find((t: any) => t.name === "ORDERS");
    if (orders?.fields?.some((f: any) => f.fk_target_field_id)) break;
    await new Promise((r) => setTimeout(r, 3000));
  }

  const groups = await admin<any[]>("GET", "/api/permissions/group");
  const allUsers = groups.find((g) => g.name === "All Users")!;
  const group = groups.find((g) => g.name === "mbql-tool") ?? (await admin("POST", "/api/permissions/group", { name: "mbql-tool" }));

  const graph = await admin<any>("GET", "/api/permissions/graph");
  originalAllUsers = graph.groups[allUsers.id]?.[dbId];
  const qb = Object.fromEntries(["ORDERS", "PEOPLE", "PRODUCTS"].map((t) => [tableIds[t], "query-builder"]));
  qb[tableIds["REVIEWS"]!] = "no";
  await admin("PUT", "/api/permissions/graph", {
    revision: graph.revision,
    groups: {
      [allUsers.id]: { [dbId]: { "view-data": "unrestricted", "create-queries": "no" } },
      [group.id]: { [dbId]: { "view-data": "unrestricted", "create-queries": { PUBLIC: qb } } },
    },
  });

  const stamp = Date.now();
  allowedCollection = (await admin("POST", "/api/collection", { name: `mbql-allowed-${stamp}` })).id;
  otherCollection = (await admin("POST", "/api/collection", { name: `mbql-other-${stamp}` })).id;
  const cgraph = await admin<any>("GET", "/api/collection/graph");
  await admin("PUT", "/api/collection/graph", { revision: cgraph.revision, groups: { [group.id]: { [allowedCollection]: "write" } } });

  const key = await admin<any>("POST", "/api/api-key", { name: `mbql-tool-${stamp}`, group_id: group.id });
  toolKey = key.unmasked_key;

  const model = await admin<any>("POST", "/api/card", {
    name: `mbql-model-${stamp}`,
    type: "model",
    display: "table",
    visualization_settings: {},
    collection_id: allowedCollection,
    dataset_query: { database: dbId, type: "query", query: { "source-table": tableIds["ORDERS"] } },
  });
  modelId = model.id;
  createdCards.push(modelId);
  await admin("POST", `/api/card/${modelId}/query`, { parameters: [] });

  const config = loadMbqlConfig({
    MBQL_ALLOWED_DATABASE_IDS: String(dbId),
    MBQL_ALLOWED_COLLECTION_IDS: String(allowedCollection),
    MBQL_MAX_ROWS: "1000",
  });
  const server = createMbqlServer({ baseUrl: URL_, apiKey: toolKey, config, audit: (e) => audit.push(e) });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  client = new Client({ name: "it", version: "1" });
  await client.connect(ct);
}, 180_000);

afterAll(async () => {
  if (!session) return;
  const graph = await admin<any>("GET", "/api/permissions/graph");
  const groups = await admin<any[]>("GET", "/api/permissions/group");
  const allUsers = groups.find((g) => g.name === "All Users")!;
  if (originalAllUsers) {
    await admin("PUT", "/api/permissions/graph", { revision: graph.revision, groups: { [allUsers.id]: { [dbId]: originalAllUsers } } });
  }
  for (const id of createdCards) await admin("PUT", `/api/card/${id}`, { archived: true }).catch(() => undefined);
  for (const id of [allowedCollection, otherCollection]) {
    if (id) await admin("PUT", `/api/collection/${id}`, { archived: true }).catch(() => undefined);
  }
});

describe.skipIf(!RUN)("MBQL profile — acceptance on a live Metabase", () => {
  it("describe_schema returns only tables the key's group can query", async () => {
    const r = await call("mbql_describe_schema", { database_id: dbId });
    const names = r.tables.map((t: any) => t.name);
    expect(names).toEqual(expect.arrayContaining(["ORDERS", "PEOPLE", "PRODUCTS"]));
    expect(names).not.toContain("REVIEWS");
  });

  it("filter + month grouping + two aggregations match reference SQL", async () => {
    const r = await call("mbql_run_query", {
      query: {
        database: dbId,
        table: "ORDERS",
        filters: [{ field: "TOTAL", op: ">", value: 50 }],
        aggregations: [{ fn: "count", as: "orders" }, { fn: "sum", field: "TOTAL", as: "revenue" }],
        group_by: [{ field: "CREATED_AT", unit: "month" }],
        order_by: [{ field: "CREATED_AT", dir: "asc" }],
      },
    });
    expect(r.error).toBeUndefined();
    const ref = await referenceSql(
      "SELECT FORMATDATETIME(CREATED_AT, 'yyyy-MM') AS M, COUNT(*) AS C, SUM(TOTAL) AS S FROM PUBLIC.ORDERS WHERE TOTAL > 50 GROUP BY M ORDER BY M",
    );
    expect(r.rows.length).toBe(ref.length);
    r.rows.forEach((row: any[], i: number) => {
      expect(String(row[0]).slice(0, 7)).toBe(ref[i]![0]);
      expect(row[1]).toBe(ref[i]![1]);
      expect(row[2]).toBeCloseTo(Number(ref[i]![2]), 4);
    });
  });

  it("join by FK + having works", async () => {
    const r = await call("mbql_run_query", {
      query: {
        database: dbId,
        table: "ORDERS",
        joins: [{ table: "PEOPLE", alias: "p" }],
        aggregations: [{ fn: "sum", field: "TOTAL", as: "revenue" }],
        group_by: ["p.STATE"],
        having: [{ field: "revenue", op: ">", value: 20000 }],
        order_by: [{ field: "revenue", dir: "desc" }],
      },
    });
    expect(r.error).toBeUndefined();
    const ref = await referenceSql(
      "SELECT P.STATE, SUM(O.TOTAL) R FROM PUBLIC.ORDERS O LEFT JOIN PUBLIC.PEOPLE P ON O.USER_ID = P.ID GROUP BY P.STATE HAVING SUM(O.TOTAL) > 20000 ORDER BY R DESC",
    );
    expect(r.rows.length).toBe(ref.length);
    expect(r.rows[0][0]).toBe(ref[0]![0]);
    expect(r.rows[0][1]).toBeCloseTo(Number(ref[0]![1]), 4);
  });

  it("query over a model (source_card) works", async () => {
    const r = await call("mbql_run_query", { query: { database: dbId, source_card: modelId, aggregations: [{ fn: "count", as: "n" }] } });
    expect(r.error).toBeUndefined();
    const ref = await referenceSql("SELECT COUNT(*) FROM PUBLIC.ORDERS");
    expect(r.rows[0][0]).toBe(ref[0]![0]);
  });

  it("results above max_rows are cut and flagged truncated", async () => {
    const r = await call("mbql_run_query", { query: { database: dbId, table: "ORDERS" }, max_rows: 10 });
    expect(r.rows).toHaveLength(10);
    expect(r.truncated).toBe(true);
  });

  it("a table without permission yields no data", async () => {
    const viaTool = await call("mbql_run_query", { query: { database: dbId, table: "REVIEWS" } });
    expect(["unknown_table", "forbidden"]).toContain(viaTool.error.code);
    expect(viaTool.rows).toBeUndefined();
    // Bypassing the tool's schema check: Metabase itself refuses.
    const res = await fetch(`${URL_}/api/dataset`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Api-Key": toolKey },
      body: JSON.stringify({ database: dbId, type: "query", query: { "source-table": tableIds["REVIEWS"], limit: 1 } }),
    });
    const body = (await res.json().catch(() => ({}))) as any;
    expect(res.status === 403 || body.status === "failed").toBe(true);
    expect(body.data?.rows?.length ?? 0).toBe(0);
  });

  it("native is refused by the tool, and by Metabase when the tool is bypassed", async () => {
    const viaTool = await call("mbql_run_query", { query: { database: dbId, type: "native", native: { query: "SELECT 1" } } });
    expect(viaTool.error.code).toBe("unsupported_feature");
    const res = await fetch(`${URL_}/api/dataset`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Api-Key": toolKey },
      body: JSON.stringify({ database: dbId, type: "native", native: { query: "SELECT 1" } }),
    });
    const body = (await res.json().catch(() => ({}))) as any;
    expect(res.status === 403 || body.status === "failed").toBe(true);
  });

  it("save_query saves only into the allowed collection", async () => {
    const ok = await call("mbql_save_query", { query: { database: dbId, table: "ORDERS", aggregations: [{ fn: "count" }] }, name: "mbql it", display: "scalar" });
    expect(ok.error).toBeUndefined();
    createdCards.push(ok.card_id);
    const card = await admin<any>("GET", `/api/card/${ok.card_id}`);
    expect(card.collection_id).toBe(allowedCollection);

    const denied = await call("mbql_save_query", { query: { database: dbId, table: "ORDERS" }, name: "nope", collection_id: otherCollection });
    expect(denied.error.code).toBe("forbidden");

    const rerun = await call("mbql_run_saved_query", { card_id: ok.card_id });
    expect(rerun.error).toBeUndefined();
    expect(rerun.rows[0][0]).toBeGreaterThan(0);
  });

  it("a wrong field name gives unknown_field with a hint", async () => {
    const r = await call("mbql_run_query", { query: { database: dbId, table: "ORDERS", filters: [{ field: "TOTL", op: ">", value: 1 }] } });
    expect(r.error.code).toBe("unknown_field");
    expect(r.error.suggestions).toContain("TOTAL");
  });

  it("full server: SQL tools fail for this user, mbql_* tools work", async () => {
    const full = createServer({ baseUrl: URL_, apiKey: toolKey });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await full.connect(st);
    const c = new Client({ name: "it-full", version: "1" });
    await c.connect(ct);
    const names = (await c.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["queries_execute_sql", "mbql_run_query"]));
    const sql = (await c.callTool({ name: "queries_execute_sql", arguments: { database_id: dbId, sql: "SELECT COUNT(*) FROM PUBLIC.ORDERS" } })) as any;
    expect(sql.isError).toBe(true);
    const mbql = (await c.callTool({ name: "mbql_run_query", arguments: { query: { database: dbId, table: "ORDERS", aggregations: [{ fn: "count" }] } } })) as any;
    expect(mbql.isError).toBeFalsy();
    expect(JSON.parse(mbql.content[0].text).rows[0][0]).toBeGreaterThan(0);
  });

  it("the key never appears in the audit log", () => {
    expect(audit.length).toBeGreaterThan(0);
    expect(JSON.stringify(audit)).not.toContain(toolKey);
  });
});
