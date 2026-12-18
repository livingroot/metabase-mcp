/**
 * Configuration of the mbql_* tools, read from env.
 * The agent cannot change any of it.
 */

export interface MbqlConfig {
  /** Databases the mbql_* tools may touch. Empty = no tool-side limit (Metabase permissions decide). */
  allowedDatabaseIds: Set<number>;
  /** Collections mbql_save_query may write to. Empty = any the user can write to. */
  allowedCollectionIds: Set<number>;
  /** Hard row ceiling; also the default limit. */
  maxRows: number;
  /** Per-request timeout to Metabase, ms. */
  timeoutMs: number;
  /** describe_schema cache lifetime, ms. */
  schemaCacheTtlMs: number;
  /** "table.field" (lowercase) entries hidden from schema and rejected in queries. */
  hiddenFields: Set<string>;
  /** Audit log file (JSON lines). Unset = stderr. */
  auditLogPath?: string;
  /** MBQL dialect sent to Metabase. Only "legacy" (MBQL 4), accepted by v0.59. */
  mbqlFormat: "legacy";
  /** Public base URL for card links (defaults to METABASE_URL). */
  siteUrl?: string;
}

function idSet(raw: string | undefined, name: string): Set<number> {
  const out = new Set<number>();
  for (const part of (raw ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
    const n = Number(part);
    if (!Number.isInteger(n) || n <= 0) throw new Error(`${name}: "${part}" is not a positive integer id`);
    out.add(n);
  }
  return out;
}

function posInt(raw: string | undefined, name: string, def: number): number {
  if (raw === undefined || raw.trim() === "") return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${name}: "${raw}" is not a positive integer`);
  return n;
}

export function loadMbqlConfig(env: NodeJS.ProcessEnv = process.env): MbqlConfig {
  const format = (env["MBQL_FORMAT"] ?? "legacy").trim();
  if (format !== "legacy") {
    throw new Error(`MBQL_FORMAT: "${format}" is not supported; Metabase v0.59 accepts "legacy" (MBQL 4)`);
  }
  return {
    allowedDatabaseIds: idSet(env["MBQL_ALLOWED_DATABASE_IDS"], "MBQL_ALLOWED_DATABASE_IDS"),
    allowedCollectionIds: idSet(env["MBQL_ALLOWED_COLLECTION_IDS"], "MBQL_ALLOWED_COLLECTION_IDS"),
    maxRows: posInt(env["MBQL_MAX_ROWS"], "MBQL_MAX_ROWS", 1000),
    timeoutMs: posInt(env["MBQL_TIMEOUT_MS"], "MBQL_TIMEOUT_MS", 60_000),
    schemaCacheTtlMs: posInt(env["MBQL_SCHEMA_CACHE_TTL_SEC"], "MBQL_SCHEMA_CACHE_TTL_SEC", 300) * 1000,
    hiddenFields: new Set(
      (env["MBQL_HIDDEN_FIELDS"] ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean),
    ),
    auditLogPath: env["MBQL_AUDIT_LOG"] || undefined,
    mbqlFormat: "legacy",
    siteUrl: env["METABASE_SITE_URL"] || env["METABASE_URL"] || undefined,
  };
}
