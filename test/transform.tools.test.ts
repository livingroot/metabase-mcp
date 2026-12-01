/**
 * transform.tools.test.ts
 *
 * Unit tests for transforms, transform jobs (cron) and transform tags tools.
 * Uses InMemoryTransport + a route-based fetch mock (method + path → response)
 * so multi-request tools (read-modify-write, tag name resolution) are
 * order-independent. Seed shapes mirror real Metabase v0.59 responses.
 */

import { describe, it, expect, beforeAll, afterAll, vi, afterEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/index.js";

// ---------------------------------------------------------------------------
// Seed data
// ---------------------------------------------------------------------------

const SEED_TAGS = [
  { id: 1, name: "по часам", built_in_type: "hourly" },
  { id: 5, name: "10 min", built_in_type: null },
];

const SEED_RUN = {
  id: 1000,
  transform_id: 2,
  transform_name: "Прибыль сегодня",
  status: "succeeded",
  run_method: "cron",
  start_time: "2026-12-01T13:40:00Z",
  end_time: "2026-12-01T13:40:11Z",
  message: null,
};

const SEED_TRANSFORM = {
  id: 2,
  name: "Прибыль сегодня",
  description: null,
  source_type: "native",
  source: {
    type: "query",
    query: {
      "lib/type": "mbql/query",
      database: 2,
      "lib/metadata": null,
      stages: [
        {
          "lib/type": "mbql.stage/native",
          native: "SELECT sum(price) FROM {{#353-bilety}} WHERE {{date}}",
          "template-tags": {
            "#353-bilety": { id: "uuid-1", name: "#353-bilety", "display-name": "#353 Bilety", type: "card", "card-id": 353 },
            date: { id: "uuid-2", name: "date", "display-name": "Date", type: "dimension", dimension: ["field", 77, null], "widget-type": "date/all-options" },
          },
        },
      ],
    },
  },
  target: { type: "table", schema: "metabase", name: "revenue_today", database: 2 },
  tag_ids: [5],
  collection_id: null,
  last_run: SEED_RUN,
  created_at: "2026-11-25T15:18:36Z",
  updated_at: "2026-11-25T15:18:36Z",
};

const SEED_PYTHON_TRANSFORM = {
  ...SEED_TRANSFORM,
  id: 9,
  source_type: "python",
  source: { type: "python", body: "def transform(): ..." },
};

const SEED_JOB = {
  id: 5,
  name: "New job",
  description: null,
  schedule: "0 */10 * * * ? *",
  ui_display_type: "cron/raw",
  tag_ids: [5],
  built_in_type: null,
  last_run: { id: 994, job_id: 5, status: "succeeded", run_method: "cron", start_time: "2026-12-01T13:40:00Z", end_time: "2026-12-01T13:40:12Z", message: null },
  next_run: { start_time: "2026-12-01T13:50:00Z" },
  created_at: "2026-11-25T15:22:25Z",
  updated_at: "2026-11-25T15:22:25Z",
};

// ---------------------------------------------------------------------------
// Route-based fetch mock
// ---------------------------------------------------------------------------

type Route = { status: number; body?: unknown };
type Call = { method: string; path: string; body: unknown };

/**
 * routes: { "GET /api/transform/2": {status, body}, ... }. Keys match the
 * path including the query string first, then the path without it.
 * A route without body answers with an empty body (like a 204 / empty 200).
 */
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

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

describe("MCP transform tools", () => {
  let client: Client;

  beforeAll(async () => {
    process.env["METABASE_URL"] = "http://metabase.test";
    process.env["METABASE_API_KEY"] = "test-key-transform-tools";
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = createServer();
    await Promise.all([
      server.connect(serverTransport),
      (async () => {
        client = new Client({ name: "transform-tools-test-client", version: "0.0.1" });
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

  it("registers all 17 transform/job/tag tools", async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    for (const n of [
      "transforms_list", "transforms_get", "transforms_create", "transforms_update", "transforms_delete",
      "transforms_run", "transform_runs_list",
      "transform_jobs_list", "transform_jobs_get", "transform_jobs_create", "transform_jobs_update",
      "transform_jobs_delete", "transform_jobs_run",
      "transform_tags_list", "transform_tags_create", "transform_tags_update", "transform_tags_delete",
    ]) {
      expect(names).toContain(n);
    }
  });

  // ---- transforms ---------------------------------------------------------

  describe("transforms_list", () => {
    it("renders target, tag names and last run; filters by name and tag", async () => {
      mockApi({
        "GET /api/transform": { status: 200, body: [SEED_TRANSFORM, { ...SEED_TRANSFORM, id: 1, name: "Прибыль с начала года", tag_ids: [1], last_run: null }] },
        "GET /api/transform-tag": { status: 200, body: SEED_TAGS },
      });
      const all = textOf(await client.callTool({ name: "transforms_list", arguments: {} }));
      expect(all).toContain("| 2 | Прибыль сегодня | metabase.revenue_today | 10 min (#5) | succeeded 2026-12-01T13:40:11Z |");
      expect(all).toContain("never run");

      const byTag = textOf(await client.callTool({ name: "transforms_list", arguments: { tag_id: 1 } }));
      expect(byTag).toContain("Прибыль с начала года");
      expect(byTag).not.toContain("| 2 |");

      const byName = textOf(await client.callTool({ name: "transforms_list", arguments: { name_filter: "СЕГОДНЯ" } }));
      expect(byName).toContain("| 2 |");
      expect(byName).not.toContain("| 1 |");
    });
  });

  describe("transforms_get", () => {
    it("shows SQL, template tags and target", async () => {
      mockApi({
        "GET /api/transform/2": { status: 200, body: SEED_TRANSFORM },
        "GET /api/transform-tag": { status: 200, body: SEED_TAGS },
      });
      const text = textOf(await client.callTool({ name: "transforms_get", arguments: { transform_id: 2 } }));
      expect(text).toContain("## Transform #2: Прибыль сегодня");
      expect(text).toContain("```sql\nSELECT sum(price) FROM {{#353-bilety}} WHERE {{date}}\n```");
      expect(text).toContain("`#353-bilety`: card → card 353");
      expect(text).toContain("`metabase.revenue_today`");
    });

    it("returns isError on 404", async () => {
      mockApi({
        "GET /api/transform/77": { status: 404, body: { message: "Not found." } },
        "GET /api/transform-tag": { status: 200, body: SEED_TAGS },
      });
      const res = await client.callTool({ name: "transforms_get", arguments: { transform_id: 77 } });
      expect(res.isError).toBe(true);
      expect(textOf(res)).toContain("transforms_get error: Not found.");
    });
  });

  describe("transforms_create", () => {
    it("POSTs an MBQL 5 native source with template tags and a table target", async () => {
      const { calls } = mockApi({
        "POST /api/transform": { status: 200, body: { ...SEED_TRANSFORM, id: 42 } },
        "GET /api/transform-tag": { status: 200, body: SEED_TAGS },
      });
      const res = await client.callTool({
        name: "transforms_create",
        arguments: {
          database_id: 2,
          sql: "SELECT * FROM {{#87-busguide}}",
          name: "t",
          target_schema: "metabase",
          target_table: "t_out",
          tag_ids: [5],
        },
      });
      expect(res.isError).toBeFalsy();
      const post = calls.find((c) => c.method === "POST")!;
      expect(post.path).toBe("/api/transform");
      expect(post.body).toEqual({
        name: "t",
        source: {
          type: "query",
          query: {
            "lib/type": "mbql/query",
            database: 2,
            stages: [
              {
                "lib/type": "mbql.stage/native",
                native: "SELECT * FROM {{#87-busguide}}",
                "template-tags": {
                  "#87-busguide": { id: "#87-busguide", name: "#87-busguide", "display-name": "#87-busguide", type: "card", "card-id": 87 },
                },
              },
            ],
          },
        },
        target: { type: "table", schema: "metabase", name: "t_out", database: 2 },
        tag_ids: [5],
      });
      expect(textOf(res)).toContain("Transform created.");
    });

    it("uses target_database_id when given and never sends undefined optional keys", async () => {
      const { calls } = mockApi({
        "POST /api/transform": { status: 200, body: SEED_TRANSFORM },
        "GET /api/transform-tag": { status: 200, body: SEED_TAGS },
      });
      await client.callTool({
        name: "transforms_create",
        arguments: { database_id: 4, sql: "SELECT 1", name: "t", target_schema: "s", target_table: "x", target_database_id: 2 },
      });
      const body = calls.find((c) => c.method === "POST")!.body as Record<string, unknown>;
      expect((body["target"] as Record<string, unknown>)["database"]).toBe(2);
      expect(Object.keys(body).sort()).toEqual(["name", "source", "target"]);
    });
  });

  describe("transforms_update", () => {
    it("replaces SQL in stage 0, keeps database/other keys and existing tag configs", async () => {
      const { calls } = mockApi({
        "GET /api/transform/2": { status: 200, body: SEED_TRANSFORM },
        "PUT /api/transform/2": { status: 200, body: SEED_TRANSFORM },
        "GET /api/transform-tag": { status: 200, body: SEED_TAGS },
      });
      const res = await client.callTool({
        name: "transforms_update",
        arguments: { transform_id: 2, sql: "SELECT count() FROM {{#353-bilety}} WHERE {{date}} AND x = {{status}}" },
      });
      expect(res.isError).toBeFalsy();
      const put = calls.find((c) => c.method === "PUT")!;
      const body = put.body as { source: { type: string; query: Record<string, unknown> } };
      expect(Object.keys(put.body as object)).toEqual(["source"]);
      expect(body.source.type).toBe("query");
      expect(body.source.query["database"]).toBe(2);
      expect(body.source.query["lib/metadata"]).toBeNull();
      const stages = body.source.query["stages"] as Array<Record<string, unknown>>;
      expect(stages).toHaveLength(1);
      expect(stages[0]!["lib/type"]).toBe("mbql.stage/native");
      expect(stages[0]!["native"]).toContain("{{status}}");
      const tags = stages[0]!["template-tags"] as Record<string, Record<string, unknown>>;
      // existing configs preserved (uuid ids, dimension field filter)
      expect(tags["#353-bilety"]!["id"]).toBe("uuid-1");
      expect(tags["date"]!["type"]).toBe("dimension");
      // new tag built from SQL
      expect(tags["status"]!["type"]).toBe("text");
    });

    it("changes only the target table name and keeps schema/database", async () => {
      const { calls } = mockApi({
        "GET /api/transform/2": { status: 200, body: SEED_TRANSFORM },
        "PUT /api/transform/2": { status: 200, body: SEED_TRANSFORM },
        "GET /api/transform-tag": { status: 200, body: SEED_TAGS },
      });
      await client.callTool({ name: "transforms_update", arguments: { transform_id: 2, target_table: "revenue_today_v2", tag_ids: [] } });
      const put = calls.find((c) => c.method === "PUT")!;
      expect(put.body).toEqual({
        tag_ids: [],
        target: { type: "table", schema: "metabase", name: "revenue_today_v2", database: 2 },
      });
    });

    it("does not GET the transform when only name changes", async () => {
      const { calls } = mockApi({
        "PUT /api/transform/2": { status: 200, body: SEED_TRANSFORM },
        "GET /api/transform-tag": { status: 200, body: SEED_TAGS },
      });
      await client.callTool({ name: "transforms_update", arguments: { transform_id: 2, name: "Новое имя" } });
      expect(calls.some((c) => c.method === "GET" && c.path === "/api/transform/2")).toBe(false);
      expect(calls.find((c) => c.method === "PUT")!.body).toEqual({ name: "Новое имя" });
    });

    it("refuses to set SQL on a non-native (python) transform", async () => {
      const { calls } = mockApi({
        "GET /api/transform/9": { status: 200, body: SEED_PYTHON_TRANSFORM },
      });
      const res = await client.callTool({ name: "transforms_update", arguments: { transform_id: 9, sql: "SELECT 1" } });
      expect(res.isError).toBe(true);
      expect(textOf(res)).toContain("not a native SQL transform");
      expect(calls.some((c) => c.method === "PUT")).toBe(false);
    });

    it("errors when no fields are given", async () => {
      mockApi({});
      const res = await client.callTool({ name: "transforms_update", arguments: { transform_id: 2 } });
      expect(res.isError).toBe(true);
      expect(textOf(res)).toContain("No fields to update");
    });
  });

  describe("transforms_delete", () => {
    it("deletes only the definition by default (empty 204 body)", async () => {
      const { calls } = mockApi({ "DELETE /api/transform/2": { status: 204 } });
      const res = await client.callTool({ name: "transforms_delete", arguments: { transform_id: 2 } });
      expect(res.isError).toBeFalsy();
      expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["DELETE /api/transform/2"]);
      expect(textOf(res)).toContain("output table kept");
    });

    it("drops the target table first when drop_target_table=true", async () => {
      const { calls } = mockApi({
        "DELETE /api/transform/2/table": { status: 200 },
        "DELETE /api/transform/2": { status: 204 },
      });
      const res = await client.callTool({ name: "transforms_delete", arguments: { transform_id: 2, drop_target_table: true } });
      expect(res.isError).toBeFalsy();
      expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["DELETE /api/transform/2/table", "DELETE /api/transform/2"]);
    });
  });

  describe("transforms_run", () => {
    it("POSTs /run and tolerates an empty body", async () => {
      const { calls } = mockApi({ "POST /api/transform/2/run": { status: 202 } });
      const res = await client.callTool({ name: "transforms_run", arguments: { transform_id: 2 } });
      expect(res.isError).toBeFalsy();
      expect(calls[0]!.path).toBe("/api/transform/2/run");
      expect(textOf(res)).toContain("started");
    });

    it("includes the JSON response when Metabase returns one", async () => {
      mockApi({ "POST /api/transform/2/run": { status: 202, body: { message: "Transform run started", run_id: 1001 } } });
      const text = textOf(await client.callTool({ name: "transforms_run", arguments: { transform_id: 2 } }));
      expect(text).toContain('"run_id":1001');
    });
  });

  describe("transform_runs_list", () => {
    it("sends repeated filter params and renders runs", async () => {
      const { calls } = mockApi({
        "GET /api/transform/run": { status: 200, body: { data: [{ ...SEED_RUN, status: "failed", message: "Code: 60. Table | missing" }], total: 1, limit: 10, offset: null } },
      });
      const text = textOf(await client.callTool({
        name: "transform_runs_list",
        arguments: { transform_id: 2, statuses: ["failed", "timeout"], limit: 10 },
      }));
      const qs = new URLSearchParams(calls[0]!.path.split("?")[1]);
      expect(qs.getAll("transform-ids")).toEqual(["2"]);
      expect(qs.getAll("statuses")).toEqual(["failed", "timeout"]);
      expect(qs.get("limit")).toBe("10");
      expect(text).toContain("| 1000 | Прибыль сегодня (#2) | failed | cron |");
      expect(text).toContain("Code: 60. Table \\| missing");
      expect(text).toContain("Showing 1 of 1 runs.");
    });

    it("defaults limit to 25 and rejects unknown statuses", async () => {
      const { calls } = mockApi({ "GET /api/transform/run": { status: 200, body: { data: [], total: 0, limit: 25, offset: null } } });
      await client.callTool({ name: "transform_runs_list", arguments: {} });
      expect(calls[0]!.path).toBe("/api/transform/run?limit=25");

      const bad = await client.callTool({ name: "transform_runs_list", arguments: { statuses: ["exploded"] } });
      expect(bad.isError).toBe(true);
    });
  });

  // ---- jobs ---------------------------------------------------------------

  describe("transform_jobs_list / transform_jobs_get", () => {
    it("lists jobs with schedule, tags, last and next run", async () => {
      mockApi({
        "GET /api/transform-job": { status: 200, body: [SEED_JOB] },
        "GET /api/transform-tag": { status: 200, body: SEED_TAGS },
      });
      const text = textOf(await client.callTool({ name: "transform_jobs_list", arguments: {} }));
      expect(text).toContain("| 5 | New job | `0 */10 * * * ? *` | 10 min (#5) | succeeded 2026-12-01T13:40:12Z | 2026-12-01T13:50:00Z |");
    });

    it("get shows the transforms the job runs", async () => {
      mockApi({
        "GET /api/transform-job/5": { status: 200, body: SEED_JOB },
        "GET /api/transform-job/5/transforms": { status: 200, body: [SEED_TRANSFORM] },
        "GET /api/transform-tag": { status: 200, body: SEED_TAGS },
      });
      const text = textOf(await client.callTool({ name: "transform_jobs_get", arguments: { job_id: 5 } }));
      expect(text).toContain("**Schedule:** `0 */10 * * * ? *`");
      expect(text).toContain("- #2 Прибыль сегодня → metabase.revenue_today");
    });

    it("get warns when no transforms match the job's tags", async () => {
      mockApi({
        "GET /api/transform-job/5": { status: 200, body: SEED_JOB },
        "GET /api/transform-job/5/transforms": { status: 200, body: [] },
        "GET /api/transform-tag": { status: 200, body: SEED_TAGS },
      });
      const text = textOf(await client.callTool({ name: "transform_jobs_get", arguments: { job_id: 5 } }));
      expect(text).toContain("the job does nothing");
    });
  });

  describe("transform_jobs_create / update", () => {
    it("creates a job with cron/raw display type", async () => {
      const { calls } = mockApi({
        "POST /api/transform-job": { status: 200, body: { ...SEED_JOB, id: 6 } },
        "GET /api/transform-tag": { status: 200, body: SEED_TAGS },
      });
      const res = await client.callTool({
        name: "transform_jobs_create",
        arguments: { name: "Nightly", schedule: "  0 0 3 * * ? *  ", tag_ids: [5] },
      });
      expect(res.isError).toBeFalsy();
      expect(calls.find((c) => c.method === "POST")!.body).toEqual({
        name: "Nightly",
        schedule: "0 0 3 * * ? *",
        ui_display_type: "cron/raw",
        tag_ids: [5],
      });
    });

    it("rejects cron expressions with the wrong number of fields", async () => {
      const { calls } = mockApi({});
      const res = await client.callTool({
        name: "transform_jobs_create",
        arguments: { name: "Bad", schedule: "*/10 * * * *", tag_ids: [5] },
      });
      expect(res.isError).toBe(true);
      expect(textOf(res)).toMatch(/Quartz cron/);
      expect(calls).toHaveLength(0);
    });

    it("requires at least one tag on create", async () => {
      mockApi({});
      const res = await client.callTool({
        name: "transform_jobs_create",
        arguments: { name: "x", schedule: "0 0 3 * * ? *", tag_ids: [] },
      });
      expect(res.isError).toBe(true);
    });

    it("update sends only given fields and sets cron/raw with a new schedule", async () => {
      const { calls } = mockApi({
        "PUT /api/transform-job/5": { status: 200, body: SEED_JOB },
        "GET /api/transform-tag": { status: 200, body: SEED_TAGS },
      });
      await client.callTool({ name: "transform_jobs_update", arguments: { job_id: 5, schedule: "0 */5 * * * ? *" } });
      expect(calls.find((c) => c.method === "PUT")!.body).toEqual({ schedule: "0 */5 * * * ? *", ui_display_type: "cron/raw" });

      const second = mockApi({
        "PUT /api/transform-job/5": { status: 200, body: SEED_JOB },
        "GET /api/transform-tag": { status: 200, body: SEED_TAGS },
      });
      await client.callTool({ name: "transform_jobs_update", arguments: { job_id: 5, name: "Renamed" } });
      expect(second.calls.find((c) => c.method === "PUT")!.body).toEqual({ name: "Renamed" });
    });

    it("surfaces Metabase 400 validation errors", async () => {
      mockApi({ "PUT /api/transform-job/5": { status: 400, body: { message: "Invalid cron expression" } } });
      const res = await client.callTool({ name: "transform_jobs_update", arguments: { job_id: 5, schedule: "0 0 3 * * * *" } });
      expect(res.isError).toBe(true);
      expect(textOf(res)).toContain("transform_jobs_update error: Invalid cron expression");
    });
  });

  describe("transform_jobs_delete / run", () => {
    it("deletes a job (204)", async () => {
      const { calls } = mockApi({ "DELETE /api/transform-job/5": { status: 204 } });
      const res = await client.callTool({ name: "transform_jobs_delete", arguments: { job_id: 5 } });
      expect(res.isError).toBeFalsy();
      expect(calls[0]!.method).toBe("DELETE");
    });

    it("runs a job now", async () => {
      const { calls } = mockApi({ "POST /api/transform-job/5/run": { status: 200, body: { message: "Job run started", job_run_id: 7 } } });
      const res = await client.callTool({ name: "transform_jobs_run", arguments: { job_id: 5 } });
      expect(res.isError).toBeFalsy();
      expect(calls[0]!.path).toBe("/api/transform-job/5/run");
    });
  });

  // ---- tags ---------------------------------------------------------------

  describe("transform tags", () => {
    it("lists tags with built-in marker", async () => {
      mockApi({ "GET /api/transform-tag": { status: 200, body: SEED_TAGS } });
      const text = textOf(await client.callTool({ name: "transform_tags_list", arguments: {} }));
      expect(text).toContain("| 1 | по часам | hourly |");
      expect(text).toContain("| 5 | 10 min | — |");
    });

    it("creates, renames and deletes", async () => {
      const { calls } = mockApi({
        "POST /api/transform-tag": { status: 200, body: { id: 9, name: "nightly", built_in_type: null } },
        "PUT /api/transform-tag/9": { status: 200, body: { id: 9, name: "ночью", built_in_type: null } },
        "DELETE /api/transform-tag/9": { status: 204 },
      });
      expect(textOf(await client.callTool({ name: "transform_tags_create", arguments: { name: "nightly" } }))).toContain("#9 nightly");
      expect(textOf(await client.callTool({ name: "transform_tags_update", arguments: { tag_id: 9, name: "ночью" } }))).toContain("#9 ночью");
      const del = await client.callTool({ name: "transform_tags_delete", arguments: { tag_id: 9 } });
      expect(del.isError).toBeFalsy();
      expect(calls.map((c) => [c.method, c.path, c.body])).toEqual([
        ["POST", "/api/transform-tag", { name: "nightly" }],
        ["PUT", "/api/transform-tag/9", { name: "ночью" }],
        ["DELETE", "/api/transform-tag/9", undefined],
      ]);
    });
  });
});
