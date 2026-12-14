/**
 * client.ts
 *
 * D-01: Owns MetabaseClient and MetabaseApiError.
 * D-05: Auth via X-Api-Key header; credentials from METABASE_URL + METABASE_API_KEY env vars.
 * D-06: Native fetch only — no got, axios, or other HTTP clients.
 * D-09: All logging via console.error() — console.log() is forbidden (stdout = JSON-RPC channel).
 *
 * MetabaseApiError: typed error thrown on any non-2xx response.
 * MetabaseClient:   HTTP client scoped to a single Metabase instance.
 */

import type { MetabaseUser, MetabaseDatabaseMetadata, MetabaseDatabaseListResponse, MetabaseTableQueryMetadata, MetabaseField, MetabaseFieldValues, MetabaseDatasetResponse, MetabaseQueryParameter, MetabaseCardListItem, MetabaseCard, MetabaseDashboardListItem, MetabaseDashboard, MetabaseDashboardParameter, MetabaseDashboardTab, MetabaseDashcard, MetabaseParameterMapping, MetabaseTemplateTag, MetabaseTransform, MetabaseTransformNativeQuery, MetabaseTransformRunList, MetabaseTransformJob, MetabaseTransformTag, MetabaseResultColumn, MetabaseModelColumnUpdate, MetabaseCollection, MetabaseCollectionItem } from "./types.js";
import { allowedWidgetTypes, defaultWidgetType } from "./widget-types.js";

// ---------------------------------------------------------------------------
// MetabaseApiError
// ---------------------------------------------------------------------------

/**
 * Thrown by MetabaseClient when Metabase returns a non-2xx HTTP response.
 * Carries the HTTP status code and the API-provided error message (or a
 * fallback status-line string when the response body is not valid JSON).
 */
export class MetabaseApiError extends Error {
  readonly status: number;
  readonly body: unknown;

  constructor(message: string, status: number, body?: unknown) {
    super(message);
    this.name = "MetabaseApiError";
    this.status = status;
    this.body = body;
    // Restore correct prototype chain (required in TypeScript when extending Error)
    Object.setPrototypeOf(this, MetabaseApiError.prototype);
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export interface TagConfig {
  type: string;
  field_id?: number;
  widget_type?: string;
  display_name?: string;
  default?: unknown;
  required?: boolean;
  /**
   * "Table and field alias" for dimension / temporal-unit tags: the identifier
   * Metabase writes into the SQL instead of the fully qualified column
   * (`db`.`table`.`col`). Needed when the column comes from a subquery
   * ({{#87-slug}}, CTE). "" removes an existing alias.
   */
  alias?: string;
}

/**
 * Applies tagConfigs overrides to an already-built template-tags map.
 * When field_id is set, also writes the dimension and widget-type fields
 * required for a working Metabase dashboard dimension filter.
 */
function applyTagConfigs(tags: Record<string, unknown>, tagConfigs: Record<string, TagConfig>): void {
  for (const [tagName, config] of Object.entries(tagConfigs)) {
    if (tags[tagName] === undefined) continue;
    const tag = tags[tagName] as Record<string, unknown>;
    tag["type"] = config.type;
    if (config.field_id !== undefined) {
      tag["dimension"] = ["field", config.field_id, null];
      // widget_type is guaranteed by resolveWidgetTypes() before this runs
      if (config.widget_type !== undefined) {
        tag["widget-type"] = config.widget_type;
      }
    }
    if (config.display_name !== undefined) {
      tag["display-name"] = config.display_name;
    }
    if (config.default !== undefined) {
      tag["default"] = config.default;
    }
    if (config.required !== undefined) {
      tag["required"] = config.required;
    }
    if (config.alias !== undefined) {
      if (config.alias === "") {
        delete tag["alias"];
      } else {
        tag["alias"] = config.alias;
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Template tags & query parameters
// ---------------------------------------------------------------------------

/**
 * Field id from a template-tag dimension in either format:
 *   legacy  ["field", 7238, null]
 *   pMBQL   ["field", {"lib/uuid": "…"}, 7238]   (what the v0.59 UI saves)
 */
export function dimensionFieldId(dimension: unknown): number | undefined {
  if (!Array.isArray(dimension) || dimension[0] !== "field") return undefined;
  if (typeof dimension[1] === "number") return dimension[1];
  if (typeof dimension[2] === "number") return dimension[2];
  return undefined;
}

/** A card's native template tags from the pMBQL stage or the legacy native object. */
export function cardTemplateTags(card: MetabaseCard): Record<string, MetabaseTemplateTag> {
  const nativeStage = card.dataset_query.stages?.find((st) => st["lib/type"] === "mbql.stage/native");
  return (nativeStage?.["template-tags"] ?? card.dataset_query.native?.["template-tags"] ?? {}) as Record<
    string,
    MetabaseTemplateTag
  >;
}

/** Template-tag name a parameter target points at: ["variable"|"dimension", ["template-tag", name]]. */
function targetTagName(target: unknown): string | undefined {
  if (!Array.isArray(target) || !Array.isArray(target[1])) return undefined;
  const ref = target[1] as unknown[];
  return ref[0] === "template-tag" && typeof ref[1] === "string" ? ref[1] : undefined;
}

/** Parameter type Metabase expects for a tag when the caller gives none. */
function defaultParameterType(tag: MetabaseTemplateTag | undefined): string {
  switch (tag?.type) {
    case "number":
      return "number/=";
    case "date":
      return "date/single";
    case "temporal-unit":
      return "temporal-unit";
    case "dimension":
      return tag["widget-type"] ?? "category";
    default:
      return "category";
  }
}

const isFilterTag = (tag: MetabaseTemplateTag | undefined) => tag?.type === "dimension" || tag?.type === "temporal-unit";

/**
 * Builds the parameters array for POST /api/card/:id/query.
 *
 * Metabase v0.59 rejects parameters without an `id` (400 "missing required key").
 * The id must be the card's parameter id (= template tag id), and Field Filter /
 * time-grouping tags need a ["dimension", …] target instead of ["variable", …].
 * Callers refer to a parameter by template-tag name (or by the card parameter's
 * slug); everything else is resolved from the card.
 */
export function buildCardQueryParameters(
  card: MetabaseCard,
  parameters: MetabaseQueryParameter[],
): Array<Record<string, unknown>> {
  const tags = cardTemplateTags(card);
  const cardParams = card.parameters ?? [];
  return parameters.map((p) => {
    const cardParam =
      cardParams.find((cp) => targetTagName(cp.target) === p.name) ?? cardParams.find((cp) => cp.slug === p.name);
    const tagName = (cardParam && targetTagName(cardParam.target)) ?? p.name;
    const tag = tags[tagName];
    if (!tag && !cardParam) {
      const available = Object.values(tags)
        .filter((t) => t.type !== "card" && t.type !== "snippet")
        .map((t) => t.name);
      throw new Error(
        `Card ${card.id} has no parameter "${p.name}". Available: ${available.length > 0 ? available.join(", ") : "(none)"}`,
      );
    }
    return {
      id: cardParam?.id ?? tag?.id ?? tagName,
      type: p.type ?? cardParam?.type ?? defaultParameterType(tag),
      value: p.value,
      target: cardParam?.target ?? [isFilterTag(tag) ? "dimension" : "variable", ["template-tag", tagName]],
    };
  });
}

/**
 * Builds the POST /api/dataset (and /api/dataset/csv) body for ad-hoc native SQL.
 *
 * Template tags are derived from the SQL exactly as for saved cards, so
 * {{#87-slug}} card/model references work. Plain variables get their type from
 * the bound parameter's type (number/… → number, date/single → date), and
 * tagConfigs can turn a tag into a Field Filter or time grouping (field_id,
 * alias, widget_type). Every parameter gets id = tag name.
 */
export function buildAdHocNativeQuery(
  databaseId: number,
  sql: string,
  parameters: MetabaseQueryParameter[] = [],
  tagConfigs?: Record<string, TagConfig>,
): Record<string, unknown> {
  const tagTypes: Record<string, string> = {};
  for (const p of parameters) {
    if (p.type?.startsWith("number/")) tagTypes[p.name] = "number";
    else if (p.type === "date/single") tagTypes[p.name] = "date";
  }
  const tags = buildTemplateTags(sql, tagTypes);
  if (tagConfigs) applyTagConfigs(tags, tagConfigs);
  const typedTags = tags as Record<string, MetabaseTemplateTag>;
  for (const p of parameters) {
    if (typedTags[p.name] === undefined) {
      throw new Error(`Parameter "${p.name}" has no matching {{${p.name}}} placeholder in the SQL`);
    }
  }
  return {
    database: databaseId,
    type: "native",
    native: { query: sql, "template-tags": tags },
    parameters: parameters.map((p) => {
      const tag = typedTags[p.name];
      return {
        id: p.name,
        type: p.type ?? defaultParameterType(tag),
        value: p.value,
        target: [isFilterTag(tag) ? "dimension" : "variable", ["template-tag", p.name]],
      };
    }),
  };
}

/**
 * Turns a Metabase error body into a readable message. Metabase uses several
 * shapes: {message}, {error} (failed queries), {errors, specific-errors}
 * (request validation). A bare "400 Bad Request" hides the actual cause.
 */
export function describeMetabaseError(body: unknown, status: number, statusText: string): string {
  if (body && typeof body === "object") {
    const b = body as Record<string, unknown>;
    if (typeof b["message"] === "string" && b["message"]) return b["message"];
    if (typeof b["error"] === "string" && b["error"]) return b["error"];
    const parts: string[] = [];
    if (b["errors"] !== undefined) parts.push(`errors: ${JSON.stringify(b["errors"])}`);
    if (b["specific-errors"] !== undefined) parts.push(`specific-errors: ${JSON.stringify(b["specific-errors"])}`);
    if (parts.length > 0) return `Metabase API error ${status}: ${parts.join("; ")}`;
  }
  return `Metabase API error ${status}: ${statusText}`;
}

/**
 * Parses {{tag_name}} placeholders from native SQL and returns a Metabase
 * template-tags object. Each tag gets type "text" by default unless overridden
 * via tagTypes (e.g. {"start_date": "date", "amount": "number"}).
 *
 * The id field intentionally uses the tag name (not a random UUID) so that
 * cards created with the same SQL produce identical, deterministic tag objects.
 * Metabase accepts any unique string as a tag id.
 */
function buildTemplateTags(sql: string, tagTypes?: Record<string, string>): Record<string, unknown> {
  const tags: Record<string, unknown> = {};
  const seen = new Set<string>();
  // Native time grouping: {{mb.time_grouping("unit", "table.column")}} declares a
  // "temporal-unit" tag named by the first argument (Metabase 0.55+).
  for (const [, name] of sql.matchAll(/\{\{\s*mb\.time_grouping\(\s*["']([^"']+)["']/g)) {
    if (seen.has(name)) continue;
    seen.add(name);
    tags[name] = {
      id: name,
      name,
      "display-name": name.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()),
      type: "temporal-unit",
      required: false,
    };
  }
  for (const [, name] of sql.matchAll(/\{\{\s*([^\s}]+)\s*\}\}/g)) {
    if (name.startsWith("mb.")) continue;
    if (seen.has(name)) continue;
    seen.add(name);
    if (name.startsWith("#")) {
      // Card/model reference: {{#87-slug}} → type: "card" tag required by Metabase
      const cardId = parseInt(name.slice(1), 10);
      if (!isNaN(cardId)) {
        tags[name] = { id: name, name, "display-name": name, type: "card", "card-id": cardId };
      }
      continue;
    }
    tags[name] = {
      id: name,
      name,
      "display-name": name.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()),
      type: tagTypes?.[name] ?? "text",
      required: false,
    };
  }
  return tags;
}

// ---------------------------------------------------------------------------
// Dashcard serialization
// ---------------------------------------------------------------------------

/**
 * A dashcard as sent in a dashboard PUT. Existing dashcards should be passed
 * as the object read from GET /api/dashboard/:id (spread + override the fields
 * being changed) so that every writable field survives the round-trip.
 */
export type DashcardWrite = Pick<
  MetabaseDashcard,
  "id" | "card_id" | "row" | "col" | "size_x" | "size_y"
> &
  Partial<
    Pick<
      MetabaseDashcard,
      "parameter_mappings" | "visualization_settings" | "series" | "dashboard_tab_id" | "action_id" | "inline_parameters"
    >
  >;

/**
 * Serializes a dashcard for PUT /api/dashboard/:id (tabbed) or
 * PUT /api/dashboard/:id/cards (tabless). Both endpoints REPLACE the stored
 * dashcards, so any writable field left out is lost.
 *
 * Copies every writable field verbatim. In particular visualization_settings
 * must never be defaulted to {} for an existing dashcard: for virtual cards
 * (text, heading, link, iframe) it is the card's entire content, and for
 * regular cards it holds dashcard-level title/column overrides. When an
 * existing dashcard arrives without it (caller passed a partial object), the
 * key is omitted rather than blanked. New dashcards (negative id) get {}.
 */
export function toDashcardPayload(dc: DashcardWrite, tabbed: boolean): Record<string, unknown> {
  const isNew = dc.id < 0;
  const out: Record<string, unknown> = {
    id: dc.id,
    card_id: dc.card_id,
    row: dc.row,
    col: dc.col,
    size_x: dc.size_x,
    size_y: dc.size_y,
    parameter_mappings: dc.parameter_mappings ?? [],
    dashboard_tab_id: tabbed ? (dc.dashboard_tab_id ?? null) : null,
    action_id: dc.action_id ?? null,
  };
  if (dc.visualization_settings !== undefined) {
    out["visualization_settings"] = dc.visualization_settings;
  } else if (isNew) {
    out["visualization_settings"] = {};
  }
  if (dc.series !== undefined) {
    out["series"] = dc.series;
  } else if (isNew) {
    out["series"] = [];
  }
  if (dc.inline_parameters !== undefined) {
    out["inline_parameters"] = dc.inline_parameters;
  }
  return out;
}

// ---------------------------------------------------------------------------
// MetabaseClient options
// ---------------------------------------------------------------------------

export interface MetabaseClientOptions {
  /** Base URL of the Metabase instance, e.g. "http://localhost:3000". */
  baseUrl?: string;
  /** Metabase API key created in Admin > Settings > Authentication > API Keys. */
  apiKey?: string;
  /**
   * Metabase session token (from POST /api/session). When set, it is sent as
   * X-Metabase-Session instead of X-Api-Key, so requests run as that user.
   */
  sessionToken?: string;
}

/**
 * Log in to Metabase with username + password via POST /api/session and
 * return the session token. The password is never stored.
 * Throws MetabaseApiError on bad credentials (message never includes the password).
 */
export async function createMetabaseSession(
  username: string,
  password: string,
  baseUrlOpt?: string,
): Promise<string> {
  const baseUrl = (baseUrlOpt ?? process.env["METABASE_URL"] ?? "").replace(/\/$/, "");
  if (!baseUrl) {
    throw new Error("createMetabaseSession: METABASE_URL is required");
  }
  const response = await fetch(`${baseUrl}/api/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ username, password }),
  });
  if (!response.ok) {
    throw new MetabaseApiError(`Metabase login failed (HTTP ${response.status})`, response.status);
  }
  const data = (await response.json()) as { id?: string };
  if (!data.id) {
    throw new MetabaseApiError("Metabase login returned no session id", 500);
  }
  return data.id;
}

// ---------------------------------------------------------------------------
// MetabaseClient
// ---------------------------------------------------------------------------

/**
 * HTTP client for the Metabase REST API.
 *
 * Injects the X-Api-Key header on every request and throws a typed
 * MetabaseApiError on any non-2xx response.
 *
 * Usage:
 *   const client = new MetabaseClient({ baseUrl, apiKey });
 *   // or rely on METABASE_URL + METABASE_API_KEY env vars:
 *   const client = new MetabaseClient({});
 */
export class MetabaseClient {
  private readonly baseUrl: string;
  private readonly authHeader: Record<string, string>;

  constructor(options: MetabaseClientOptions) {
    const baseUrl = options.baseUrl ?? process.env["METABASE_URL"];
    const sessionToken = options.sessionToken;
    const apiKey = sessionToken ? undefined : (options.apiKey ?? process.env["METABASE_API_KEY"]);

    if (!baseUrl) {
      throw new Error(
        "MetabaseClient: METABASE_URL is required (pass options.baseUrl or set the METABASE_URL env var)",
      );
    }
    if (!apiKey && !sessionToken) {
      throw new Error(
        "MetabaseClient: METABASE_API_KEY is required (pass options.apiKey / options.sessionToken or set the METABASE_API_KEY env var)",
      );
    }

    this.baseUrl = baseUrl.replace(/\/$/, ""); // strip trailing slash
    this.authHeader = sessionToken
      ? { "X-Metabase-Session": sessionToken }
      : { "X-Api-Key": apiKey as string };
  }

  // -------------------------------------------------------------------------
  // Private request helper
  // -------------------------------------------------------------------------

  /**
   * Makes an authenticated HTTP request to the Metabase API.
   *
   * Prepends baseUrl, injects X-Api-Key + Accept: application/json headers,
   * and on a non-2xx response reads the body and throws MetabaseApiError.
   */
  private async request<T>(path: string, init: RequestInit = {}, allowEmpty = false): Promise<T> {
    const url = `${this.baseUrl}${path}`;

    const mergedHeaders: Record<string, string> = {
      ...this.authHeader,
      Accept: "application/json",
      // Allow callers to override Content-Type etc.
      ...(init.headers as Record<string, string> | undefined),
    };

    const response = await fetch(url, {
      ...init,
      headers: mergedHeaders,
    });

    if (!response.ok) {
      // Attempt to extract the API-provided error message from the JSON body.
      // Fall back to plain text, then a status-line string — never throw from
      // error handling itself (T-01-08: untrusted Metabase JSON response).
      let errorMessage: string;
      let rawBody: unknown;
      try {
        // Read body once as text — calling .json() then .text() on the same
        // undici ReadableStream throws "body used already" in Node.js 18+.
        const text = await response.text();
        try {
          rawBody = JSON.parse(text);
          errorMessage = describeMetabaseError(rawBody, response.status, response.statusText);
        } catch {
          rawBody = text;
          errorMessage = text.length > 0
            ? `Metabase API error ${response.status}: ${text}`
            : `Metabase API error ${response.status}: ${response.statusText}`;
        }
      } catch {
        rawBody = undefined;
        errorMessage = `Metabase API error ${response.status}: ${response.statusText}`;
      }

      throw new MetabaseApiError(errorMessage, response.status, rawBody);
    }

    // 204 No Content (DELETE, some POST actions) has no body to parse.
    if (response.status === 204) {
      return undefined as T;
    }
    // allowEmpty: endpoints that may answer 200/202 with an empty body
    // (transform DELETE / run). Read as text so an empty body is not a JSON error.
    if (allowEmpty) {
      const text = await response.text();
      return (text.trim().length > 0 ? JSON.parse(text) : undefined) as T;
    }

    return response.json() as Promise<T>;
  }

  // -------------------------------------------------------------------------
  // API methods
  // -------------------------------------------------------------------------

  /**
   * Returns the currently authenticated user.
   * Calls GET /api/user/current.
   *
   * Validates the API key on startup — a 401 response means the key is
   * invalid or belongs to a user without sufficient permissions (INFRA-02).
   */
  async getUser(): Promise<MetabaseUser> {
    return this.request<MetabaseUser>("/api/user/current");
  }

  /**
   * Returns the list of databases connected to this Metabase instance.
   * Calls GET /api/database.
   *
   * Returns the raw response (either a plain array or a { data, total } envelope).
   * The tool handler in src/index.ts normalises the shape with an Array.isArray guard
   * (Pitfall 1 from 02-RESEARCH.md).
   */
  async listDatabases(): Promise<MetabaseDatabaseListResponse | unknown[]> {
    return this.request<MetabaseDatabaseListResponse | unknown[]>("/api/database");
  }

  /**
   * Returns the full schema tree for a database: all tables with their fields.
   * Calls GET /api/database/:id/metadata.
   *
   * A single call returns the complete DB → tables → fields tree (SCHEMA-02).
   * Throws MetabaseApiError on non-2xx responses (e.g. 404 for unknown database_id).
   */
  async getDatabaseMetadata(databaseId: number): Promise<MetabaseDatabaseMetadata> {
    return this.request<MetabaseDatabaseMetadata>(`/api/database/${databaseId}/metadata`);
  }

  /**
   * Returns column-level metadata for a single table.
   * Calls GET /api/table/:id/query_metadata.
   *
   * Returns the table with its full fields array — each field carries base_type,
   * semantic_type, visibility_type, and database_required (NOT NULL proxy).
   * Throws MetabaseApiError on non-2xx responses (e.g. 404 for unknown table_id).
   */
  async getTableQueryMetadata(tableId: number): Promise<MetabaseTableQueryMetadata> {
    return this.request<MetabaseTableQueryMetadata>(`/api/table/${tableId}/query_metadata`);
  }

  /**
   * Returns metadata for a single field (column).
   * Calls GET /api/field/:id.
   *
   * Returns a MetabaseField object including base_type, semantic_type,
   * has_field_values, and display_name.
   * Throws MetabaseApiError on non-2xx responses (e.g. 404 for unknown field_id).
   */
  async getField(fieldId: number): Promise<MetabaseField> {
    return this.request<MetabaseField>(`/api/field/${fieldId}`);
  }

  /**
   * Returns the enumerated valid values for a low-cardinality field.
   * Calls GET /api/field/:id/values.
   *
   * Should only be called when MetabaseField.has_field_values === "list"
   * (Pitfall 3 from 02-RESEARCH.md: skip for "search", "none", and null).
   * Returns values as an array of arrays (e.g. [["pending"], ["shipped"]]).
   * Throws MetabaseApiError on non-2xx responses.
   */
  async getFieldValues(fieldId: number): Promise<MetabaseFieldValues> {
    return this.request<MetabaseFieldValues>(`/api/field/${fieldId}/values`);
  }

  // -------------------------------------------------------------------------
  // Phase 3: Query Execution methods
  // -------------------------------------------------------------------------

  /**
   * Executes a saved Metabase question (card) by ID.
   * Calls POST /api/card/:id/query with Content-Type: application/json.
   *
   * Maps each parameter from simplified {name, value, type?} to Metabase's
   * internal wire format: {type, value, target: ["variable", ["template-tag", name]]}.
   * type defaults to "category" when omitted (D-05 from 03-CONTEXT.md).
   *
   * The request body contains only parameters — no database/native fields
   * because the card carries its own stored query (D-14 from 03-CONTEXT.md).
   *
   * Throws MetabaseApiError on non-2xx responses.
   */
  async executeCard(
    cardId: number,
    parameters: MetabaseQueryParameter[] = [],
  ): Promise<MetabaseDatasetResponse> {
    // v0.59 requires each parameter's id (and the right target/type), which
    // live on the card — fetch it only when parameters are actually passed.
    const wireParams = parameters.length > 0 ? buildCardQueryParameters(await this.getCard(cardId), parameters) : [];
    return this.request<MetabaseDatasetResponse>(`/api/card/${cardId}/query`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ parameters: wireParams }),
    });
  }

  /**
   * Executes raw SQL against a Metabase database.
   * Calls POST /api/dataset with Content-Type: application/json.
   *
   * Maps each parameter from simplified {name, value, type?} to Metabase's
   * internal wire format: {type, value, target: ["variable", ["template-tag", name]]}.
   * type defaults to "category" when omitted (D-05 from 03-CONTEXT.md).
   *
   * Throws MetabaseApiError on non-2xx responses.
   */
  async executeSQL(
    databaseId: number,
    sql: string,
    parameters: MetabaseQueryParameter[] = [],
    tagConfigs?: Record<string, TagConfig>,
  ): Promise<MetabaseDatasetResponse> {
    const resolved = tagConfigs ? await this.resolveWidgetTypes(tagConfigs) : undefined;
    return this.request<MetabaseDatasetResponse>("/api/dataset", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(buildAdHocNativeQuery(databaseId, sql, parameters, resolved)),
    });
  }

  // -------------------------------------------------------------------------
  // Phase 4: Card CRUD methods
  // -------------------------------------------------------------------------

  /**
   * Returns the list of saved questions (cards) from this Metabase instance.
   * Calls GET /api/card or GET /api/card?q=<nameFilter> when a filter is provided.
   *
   * GET /api/card returns a bare array — NOT a {data, total} envelope (Pitfall 1).
   * When nameFilter is provided:
   *   1. Appends ?q=<nameFilter> for server-side filtering (CARDS-02).
   *   2. Applies client-side .filter() as a safety net in case server q param
   *      semantics differ (Open Question 1 from 04-RESEARCH.md).
   *
   * Throws MetabaseApiError on non-2xx responses.
   */
  async listCards(nameFilter?: string): Promise<MetabaseCardListItem[]> {
    const path = nameFilter
      ? `/api/card?q=${encodeURIComponent(nameFilter)}`
      : "/api/card";
    const result = await this.request<MetabaseCardListItem[]>(path);
    // Client-side filter as safety net — cheap and correct (Open Question 1)
    if (nameFilter) {
      const lower = nameFilter.toLowerCase();
      return result.filter((c) => c.name.toLowerCase().includes(lower));
    }
    return result;
  }

  /**
   * Returns the full saved question (card) including its query definition.
   * Calls GET /api/card/:id.
   *
   * The response includes dataset_query (with native.query for SQL cards),
   * visualization_settings, and result_metadata (CARDS-03).
   *
   * Throws MetabaseApiError on non-2xx responses.
   */
  async getCard(cardId: number): Promise<MetabaseCard> {
    return this.request<MetabaseCard>(`/api/card/${cardId}`);
  }

  /**
   * Resolves and validates widget_type for every tag config (FIX-02).
   *
   * For each config with a field_id, fetches the field's metadata (one GET per
   * distinct field_id) and either fills in the field-type-appropriate default
   * widget_type or rejects a provided widget_type that Metabase would not
   * accept for that field — before anything is saved. A widget_type without a
   * field_id is also rejected (previously it was silently ignored).
   *
   * Returns a new tagConfigs object; the caller's input is never mutated.
   */
  private async resolveWidgetTypes(tagConfigs: Record<string, TagConfig>): Promise<Record<string, TagConfig>> {
    const fieldCache = new Map<number, Promise<MetabaseField>>();
    const getFieldCached = (fieldId: number): Promise<MetabaseField> => {
      let cached = fieldCache.get(fieldId);
      if (cached === undefined) {
        cached = this.getField(fieldId);
        fieldCache.set(fieldId, cached);
      }
      return cached;
    };

    const resolved: Record<string, TagConfig> = {};
    for (const [tagName, config] of Object.entries(tagConfigs)) {
      if (config.alias !== undefined && config.alias !== "") {
        if (config.type !== "dimension" && config.type !== "temporal-unit") {
          throw new Error(
            `tag_configs.${tagName}: alias is only supported for type "dimension" (Field Filter) and "temporal-unit" (time grouping)`,
          );
        }
        if (config.field_id === undefined) {
          throw new Error(`tag_configs.${tagName}: alias requires field_id — the alias replaces the name of that field in the SQL`);
        }
      }
      // Time grouping tags ("temporal-unit") bind to a date/time column but have
      // no widget-type: the dashboard "Time grouping" widget picks the unit.
      if (config.type === "temporal-unit") {
        if (config.widget_type !== undefined) {
          throw new Error(`tag_configs.${tagName}: widget_type is not supported for type "temporal-unit"`);
        }
        resolved[tagName] = config;
        continue;
      }
      if (config.field_id === undefined) {
        if (config.widget_type !== undefined) {
          throw new Error(
            `tag_configs.${tagName}: widget_type requires field_id — a Field Filter widget is bound to a physical column`,
          );
        }
        resolved[tagName] = config;
        continue;
      }
      const field = await getFieldCached(config.field_id);
      if (config.widget_type === undefined) {
        resolved[tagName] = { ...config, widget_type: defaultWidgetType(field) };
      } else {
        const allowed = allowedWidgetTypes(field);
        if (!allowed.includes(config.widget_type)) {
          throw new Error(
            `tag_configs.${tagName}: widget_type "${config.widget_type}" is not valid for field ${field.id} ` +
              `("${field.name}", base_type ${field.base_type}, semantic_type ${field.semantic_type}) — ` +
              `supported for this field: ${allowed.join(", ")}`,
          );
        }
        resolved[tagName] = config;
      }
    }
    return resolved;
  }

  /**
   * Creates a native SQL saved question (card) in Metabase.
   * Calls POST /api/card with Content-Type: application/json.
   *
   * Builds the minimal valid body for a native SQL card:
   *   - name, display: "table", visualization_settings: {} (all required by the API)
   *   - dataset_query.native uses the hyphenated "template-tags" key (Pitfall 2 —
   *     NOT the underscore form used by the /api/dataset execution endpoint)
   *
   * Only sends description when it is provided (never sends null to avoid clearing).
   * Returns the created MetabaseCard including its new id.
   * Throws MetabaseApiError on non-2xx responses.
   */
  async createCard(
    databaseId: number,
    sql: string,
    name: string,
    description?: string,
    tagTypes?: Record<string, string>,
    tagConfigs?: Record<string, TagConfig>,
    display?: string,
    cardType?: "question" | "model",
    placement?: { collectionId?: number | null; dashboardId?: number },
  ): Promise<MetabaseCard> {
    const templateTags = buildTemplateTags(sql, tagTypes);
    if (tagConfigs) {
      applyTagConfigs(templateTags, await this.resolveWidgetTypes(tagConfigs));
    }
    const body: Record<string, unknown> = {
      name,
      display: display ?? "table",
      visualization_settings: {},
      dataset_query: {
        database: databaseId,
        type: "native",
        native: {
          query: sql,
          "template-tags": templateTags,
        },
      },
    };
    if (description !== undefined) {
      body["description"] = description;
    }
    if (cardType !== undefined) {
      body["type"] = cardType;
    }
    if (placement?.collectionId !== undefined) body["collection_id"] = placement.collectionId;
    if (placement?.dashboardId !== undefined) body["dashboard_id"] = placement.dashboardId;
    return this.request<MetabaseCard>("/api/card", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  /**
   * Updates an existing saved question (card) with partial changes.
   * Calls PUT /api/card/:id with Content-Type: application/json.
   *
   * Only includes keys whose value is defined in updates — never sends null
   * to avoid accidentally clearing stored fields (T-04-08 / Anti-Pattern).
   * When updating SQL, the full dataset_query envelope is required including
   * the database ID (Pitfall 3).
   *
   * Returns the updated MetabaseCard.
   * Throws MetabaseApiError on non-2xx responses.
   */
  async updateCard(
    cardId: number,
    updates: {
      name?: string;
      description?: string;
      sql?: string;
      databaseId?: number;
      refCardId?: number;
      tagTypes?: Record<string, string>;
      tagConfigs?: Record<string, TagConfig>;
      display?: string;
      visualizationSettings?: Record<string, unknown>;
      /** Target collection; null = root collection ("Our analytics"). */
      collectionId?: number | null;
      /** Save the card inside a dashboard (dashboard question); null = detach. */
      dashboardId?: number | null;
    },
  ): Promise<MetabaseCard> {
    // FIX-02: validate widget_type/field-type combinations up front so invalid
    // input fails fast with zero reads or writes against Metabase.
    const resolvedTagConfigs = updates.tagConfigs
      ? await this.resolveWidgetTypes(updates.tagConfigs)
      : undefined;
    const body: Record<string, unknown> = {};
    if (updates.name !== undefined) {
      body["name"] = updates.name;
    }
    if (updates.description !== undefined) {
      body["description"] = updates.description;
    }
    if (updates.display !== undefined) {
      body["display"] = updates.display;
    }
    if (updates.visualizationSettings !== undefined) {
      body["visualization_settings"] = updates.visualizationSettings;
    }
    if (updates.collectionId !== undefined) body["collection_id"] = updates.collectionId;
    if (updates.dashboardId !== undefined) body["dashboard_id"] = updates.dashboardId;
    if (updates.sql !== undefined) {
      if (updates.databaseId === undefined) {
        throw new Error("updateCard: databaseId is required when updating sql");
      }
      // When refCardId is provided, copy template-tags AND format from that card.
      // Otherwise fetch the card's own dataset_query to preserve format and tags.
      const sourceCardId = updates.refCardId ?? cardId;
      const sourceCard = await this.getCard(sourceCardId);

      // Detect pMBQL (v0.59+) vs legacy native format
      const nativeStageIdx = sourceCard.dataset_query.stages?.findIndex(
        (s) => s["lib/type"] === "mbql.stage/native",
      ) ?? -1;
      const nativeStage = nativeStageIdx >= 0
        ? sourceCard.dataset_query.stages![nativeStageIdx]
        : undefined;

      const sourceTags = (
        nativeStage?.["template-tags"] ??
        sourceCard.dataset_query.native?.["template-tags"] ??
        {}
      ) as Record<string, unknown>;

      // Merge template-tags: prefer source card config over generated text defaults
      const newTags = buildTemplateTags(updates.sql);
      const mergedTags: Record<string, unknown> = {};
      for (const name of Object.keys(newTags)) {
        mergedTags[name] = sourceTags[name] ?? newTags[name];
      }
      // Also carry card/model reference tags ({{#id-slug}}) from source
      for (const [, refName] of updates.sql.matchAll(/\{\{\s*(#[^\s}]+)\s*\}\}/g)) {
        if (sourceTags[refName] !== undefined) {
          mergedTags[refName] = sourceTags[refName];
        }
      }
      // tagTypes overrides take highest priority — applied after the merge so they
      // win over both the source card's stored types and the generated defaults.
      if (updates.tagTypes) {
        for (const [tagName, tagType] of Object.entries(updates.tagTypes)) {
          if (mergedTags[tagName] !== undefined) {
            (mergedTags[tagName] as Record<string, unknown>)["type"] = tagType;
          }
        }
      }
      // tagConfigs takes highest priority and also writes dimension/widget-type
      // fields required for dimension filter tags to work on dashboards.
      if (resolvedTagConfigs) {
        applyTagConfigs(mergedTags, resolvedTagConfigs);
      }

      // Build dataset_query in the SAME FORMAT as the source card so Metabase
      // does not silently discard the update (v0.59 rejects legacy format for
      // cards that were stored in pMBQL format, returning 200 but saving {}).
      if (nativeStage !== undefined && sourceCard.dataset_query.stages) {
        // pMBQL format: clone stages array, replace the native stage
        const stages = [...sourceCard.dataset_query.stages];
        stages[nativeStageIdx] = {
          ...nativeStage,
          native: updates.sql,
          // Values originate from the source card's stored tags or
          // buildTemplateTags — both conform to MetabaseTemplateTag at runtime.
          "template-tags": mergedTags as Record<string, MetabaseTemplateTag>,
        };
        body["dataset_query"] = {
          ...sourceCard.dataset_query,
          database: updates.databaseId,
          stages,
        };
      } else {
        // Legacy native format (or source card dataset_query is {} — fall back to legacy)
        body["dataset_query"] = {
          database: updates.databaseId,
          type: "native",
          native: {
            query: updates.sql,
            "template-tags": mergedTags,
          },
        };
      }
    }
    return this.request<MetabaseCard>(`/api/card/${cardId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  /**
   * Deletes a saved question (card) by ID.
   * Calls DELETE /api/card/:id.
   *
   * DELETE returns 204 No Content with no JSON body. This method does NOT use
   * this.request<T>() because that helper always calls response.json() and would
   * throw on an empty response body.
   *
   * Note: DELETE is the v0.59 hard-delete path. The soft-delete alternative is
   * PUT /api/card/:id with {archived:true} — archived cards are excluded from
   * the default GET /api/card response and satisfy CARDS-06 equally (Pitfall 5).
   *
   * Throws MetabaseApiError on non-2xx responses without including the API key
   * or raw URL in the message (T-04-02 — mirrors the exportCSV error pattern).
   */
  async deleteCard(cardId: number): Promise<void> {
    const url = `${this.baseUrl}/api/card/${cardId}`;
    const response = await fetch(url, {
      method: "DELETE",
      headers: {
        ...this.authHeader,
      },
    });

    if (!response.ok) {
      // T-04-02: error message must not include apiKey or raw url
      let text: string;
      try {
        text = await response.text();
      } catch {
        text = response.statusText;
      }
      throw new MetabaseApiError(
        `Metabase API error ${response.status}: ${text}`,
        response.status,
        text,
      );
    }
    // 204 No Content — return void
  }

  // -------------------------------------------------------------------------
  // Models (cards with type "model")
  // -------------------------------------------------------------------------
  //
  // A model is a card whose top-level `type` is "model". It shares all of
  // /api/card with questions; what is model-specific is its user-editable
  // column metadata in result_metadata (display names, semantic types and,
  // for native SQL models, the mapping of each column to a real DB field).

  /**
   * Lists models. GET /api/card has no working type filter in v0.59
   * (?f=model / ?f=models → 400), so models are filtered client-side.
   */
  async listModels(nameFilter?: string): Promise<MetabaseCardListItem[]> {
    const cards = await this.listCards(nameFilter);
    return cards.filter((c) => c.type === "model");
  }

  /** Fetches a card and asserts it is a model (avoids editing questions by mistake). */
  async getModel(modelId: number): Promise<MetabaseCard> {
    const card = await this.getCard(modelId);
    if (card.type !== "model") {
      throw new Error(
        `Card ${modelId} ("${card.name}") is a ${card.type ?? "question"}, not a model. Use the cards_* tools, or models_convert to turn it into a model.`,
      );
    }
    return card;
  }

  /** PUT /api/card/:id {type} — converts a question to a model or back. */
  async setCardType(cardId: number, cardType: "question" | "model"): Promise<MetabaseCard> {
    return this.request<MetabaseCard>(`/api/card/${cardId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: cardType }),
    });
  }

  /**
   * Edits model column metadata (read-modify-write of result_metadata).
   *
   * Metabase stores the whole result_metadata array, so the full array is sent
   * back with only the requested columns changed. Unknown column names are
   * rejected before any write. field_id maps the column to a database field
   * (stored as the column's `id`); null removes the mapping.
   */
  async updateModelColumns(
    modelId: number,
    columns: Record<string, MetabaseModelColumnUpdate>,
  ): Promise<MetabaseCard> {
    const model = await this.getModel(modelId);
    const current = (model.result_metadata ?? []) as MetabaseResultColumn[];
    if (current.length === 0) {
      throw new Error(
        `Model ${modelId} has no column metadata yet — run it once (cards_execute) so Metabase computes its columns, then retry.`,
      );
    }
    const known = new Set(current.map((c) => c.name));
    const unknown = Object.keys(columns).filter((n) => !known.has(n));
    if (unknown.length > 0) {
      throw new Error(
        `Unknown column(s) for model ${modelId}: ${unknown.join(", ")}. Available: ${[...known].join(", ")}`,
      );
    }

    const updated = current.map((col) => {
      const u = columns[col.name];
      if (!u) return col;
      const next: MetabaseResultColumn = { ...col };
      if (u.display_name !== undefined) next.display_name = u.display_name;
      if (u.description !== undefined) next.description = u.description;
      if (u.semantic_type !== undefined) next.semantic_type = u.semantic_type;
      if (u.fk_target_field_id !== undefined) next.fk_target_field_id = u.fk_target_field_id;
      if (u.visibility_type !== undefined) next.visibility_type = u.visibility_type;
      if (u.field_id !== undefined) {
        if (u.field_id === null) {
          delete next.id;
        } else {
          next.id = u.field_id;
        }
      }
      return next;
    });

    return this.request<MetabaseCard>(`/api/card/${modelId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ result_metadata: updated }),
    });
  }

  // -------------------------------------------------------------------------
  // Phase 5: Dashboard methods
  // -------------------------------------------------------------------------

  /**
   * Returns the list of dashboards from this Metabase instance.
   * Calls GET /api/dashboard.
   *
   * NOTE: GET /api/dashboard has NO server-side name filter parameter (unlike
   * GET /api/card which supports ?q=). Client-side .filter() is the only
   * substring-search approach for dashboard names (A2 from 05-RESEARCH.md).
   *
   * When nameFilter is provided, applies a case-insensitive client-side filter.
   * Returns a bare array — NOT a {data, total} envelope (A1).
   *
   * Throws MetabaseApiError on non-2xx responses.
   */
  async listDashboards(nameFilter?: string): Promise<MetabaseDashboardListItem[]> {
    const result = await this.request<MetabaseDashboardListItem[]>("/api/dashboard");
    if (nameFilter) {
      const lower = nameFilter.toLowerCase();
      return result.filter((d) => d.name.toLowerCase().includes(lower));
    }
    return result;
  }

  /**
   * Returns the full dashboard including filter parameters and all placed cards.
   * Calls GET /api/dashboard/:id.
   *
   * Returns MetabaseDashboard with parameters[] and dashcards[] (DASH-03).
   * This method is reused by the read-modify-write tools in Plan 03:
   * dashboards_update_card, dashboards_add_filter, and dashboards_connect_filter
   * all call getDashboard() first to fetch current state before mutating.
   *
   * Throws MetabaseApiError on non-2xx responses.
   */
  async getDashboard(dashboardId: number): Promise<MetabaseDashboard> {
    return this.request<MetabaseDashboard>(`/api/dashboard/${dashboardId}`);
  }

  /**
   * Creates a new empty dashboard in Metabase.
   * Calls POST /api/dashboard with Content-Type: application/json.
   *
   * Only name is required. parameters: [] is the correct empty value for the
   * parameters array — NEVER send parameters: null (null causes validation
   * errors — Anti-Pattern from 05-RESEARCH.md Pattern 2).
   *
   * Only adds description to the body when it is defined (never sends null,
   * mirroring createCard). Returns the created MetabaseDashboard including its
   * new id (DASH-04).
   *
   * Throws MetabaseApiError on non-2xx responses.
   */
  async createDashboard(name: string, description?: string, collectionId?: number | null): Promise<MetabaseDashboard> {
    const body: Record<string, unknown> = { name, parameters: [] };
    if (description !== undefined) {
      body["description"] = description;
    }
    if (collectionId !== undefined) body["collection_id"] = collectionId;
    return this.request<MetabaseDashboard>("/api/dashboard", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  /**
   * Updates an existing dashboard with partial changes.
   * Calls PUT /api/dashboard/:id with Content-Type: application/json.
   *
   * Only includes keys whose value is defined in updates — never sends null
   * to avoid accidentally clearing stored fields (T-5-null — Anti-Pattern).
   *
   * The optional parameters branch is used by dashboards_add_filter in Plan 03,
   * which performs a read-modify-write of the full parameters array. Although
   * no Plan 02 tool passes parameters, implementing the branch now avoids
   * Plan 03 having to re-edit this method (DASH-05).
   *
   * Returns the updated MetabaseDashboard.
   * Throws MetabaseApiError on non-2xx responses.
   */
  async updateDashboard(
    dashboardId: number,
    updates: {
      name?: string;
      description?: string;
      parameters?: MetabaseDashboardParameter[];
      tabs?: MetabaseDashboardTab[];
      auto_apply_filters?: boolean;
      width?: string;
      collectionId?: number | null;
    },
  ): Promise<MetabaseDashboard> {
    const body: Record<string, unknown> = {};
    if (updates.name !== undefined) body["name"] = updates.name;
    if (updates.description !== undefined) body["description"] = updates.description;
    if (updates.parameters !== undefined) body["parameters"] = updates.parameters;
    if (updates.tabs !== undefined) body["tabs"] = updates.tabs;
    if (updates.auto_apply_filters !== undefined) body["auto_apply_filters"] = updates.auto_apply_filters;
    if (updates.width !== undefined) body["width"] = updates.width;
    if (updates.collectionId !== undefined) body["collection_id"] = updates.collectionId;
    return this.request<MetabaseDashboard>(`/api/dashboard/${dashboardId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  // -------------------------------------------------------------------------
  // Collections (folders)
  // -------------------------------------------------------------------------

  /** GET /api/collection — all non-archived collections the key can see. */
  async listCollections(): Promise<MetabaseCollection[]> {
    return this.request<MetabaseCollection[]>("/api/collection");
  }

  /** GET /api/collection/:id ("root" for the root collection). */
  async getCollection(collectionId: number | "root"): Promise<MetabaseCollection> {
    return this.request<MetabaseCollection>(`/api/collection/${collectionId}`);
  }

  /** GET /api/collection/:id/items — returns the data array (v0.59 wraps it in {data}). */
  async getCollectionItems(collectionId: number | "root"): Promise<MetabaseCollectionItem[]> {
    const res = await this.request<{ data: MetabaseCollectionItem[] } | MetabaseCollectionItem[]>(
      `/api/collection/${collectionId}/items`,
    );
    return Array.isArray(res) ? res : res.data ?? [];
  }

  /** POST /api/collection. parentId null/undefined = root. */
  async createCollection(name: string, description?: string, parentId?: number | null): Promise<MetabaseCollection> {
    const body: Record<string, unknown> = { name };
    if (description !== undefined) body["description"] = description;
    if (parentId !== undefined && parentId !== null) body["parent_id"] = parentId;
    return this.request<MetabaseCollection>("/api/collection", this.jsonInit("POST", body));
  }

  /** PUT /api/collection/:id — rename, re-describe, move (parent_id null = root) or archive. */
  async updateCollection(
    collectionId: number,
    updates: { name?: string; description?: string; parentId?: number | null; archived?: boolean },
  ): Promise<MetabaseCollection> {
    const body: Record<string, unknown> = {};
    if (updates.name !== undefined) body["name"] = updates.name;
    if (updates.description !== undefined) body["description"] = updates.description;
    if (updates.parentId !== undefined) body["parent_id"] = updates.parentId;
    if (updates.archived !== undefined) body["archived"] = updates.archived;
    return this.request<MetabaseCollection>(`/api/collection/${collectionId}`, this.jsonInit("PUT", body));
  }

  /**
   * Creates a new tab on a dashboard.
   * Uses PUT /api/dashboard/:id with tabs array containing existing tabs + a new entry with id: -1.
   * Returns the newly created tab (found by comparing before/after IDs).
   */
  async addDashboardTab(dashboardId: number, name: string): Promise<MetabaseDashboardTab> {
    const dashboard = await this.getDashboard(dashboardId);
    const existingIds = new Set((dashboard.tabs ?? []).map((t) => t.id));
    const response = await this.request<MetabaseDashboard>(`/api/dashboard/${dashboardId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tabs: [
          ...(dashboard.tabs ?? []).map((t) => ({ id: t.id, name: t.name })),
          { id: -1, name },
        ],
        dashcards: dashboard.dashcards.map((dc) => toDashcardPayload(dc, true)),
      }),
    });
    const newTab = (response.tabs ?? []).find((t) => !existingIds.has(t.id));
    if (!newTab) {
      throw new Error(`addDashboardTab: new tab not found in PUT response`);
    }
    return newTab;
  }

  /**
   * Deletes a dashboard by ID.
   * Calls DELETE /api/dashboard/:id.
   *
   * DELETE returns 204 No Content with no JSON body. This method does NOT use
   * this.request<T>() because that helper always calls response.json() and would
   * throw on an empty response body (Pitfall 7 from 05-RESEARCH.md — identical
   * to deleteCard's established pattern).
   *
   * Note: DELETE is the v0.59 hard-delete path. The soft-delete alternative is
   * PUT /api/dashboard/:id with {archived:true} — archived dashboards are excluded
   * from the default GET /api/dashboard response and satisfy DASH-06 equally.
   *
   * Throws MetabaseApiError on non-2xx responses without including the API key
   * or raw URL in the message (T-5-02).
   */
  async deleteDashboard(dashboardId: number): Promise<void> {
    const url = `${this.baseUrl}/api/dashboard/${dashboardId}`;
    const response = await fetch(url, {
      method: "DELETE",
      headers: {
        ...this.authHeader,
      },
    });

    if (!response.ok) {
      // T-5-02: error message must not include apiKey or raw url
      let text: string;
      try {
        text = await response.text();
      } catch {
        text = response.statusText;
      }
      throw new MetabaseApiError(
        `Metabase API error ${response.status}: ${text}`,
        response.status,
        text,
      );
    }
    // 204 No Content — return void
  }

  /**
   * Replaces the full set of dashcards on a dashboard.
   *
   * Two paths depending on whether the dashboard has tabs:
   *
   * TABBED (orderedTabs.length > 0):
   *   Uses PUT /api/dashboard/:id with existing positive tab IDs and dashcard IDs.
   *   This endpoint preserves both tab IDs and dashcard IDs in place — safe for
   *   parameter_mappings updates, repositions, and removal. Avoids PUT /cards which
   *   wipes tabs and DELETE+re-INSERTs all dashcards (causing ID churn and FK
   *   violations when tab IDs are referenced).
   *
   * TABLESS (orderedTabs.length === 0):
   *   Uses PUT /api/dashboard/:id/cards which is an upsert-by-ID when no tabs
   *   exist. dashboard_tab_id must be null (no tabs to reference).
   *
   * IMPORTANT — FULL REPLACEMENT in both paths: ALL existing dashcards must be
   * included in the `cards` array. Omitting a dashcard removes it silently (Pitfall 2).
   *
   * Returns void. Throws MetabaseApiError on non-2xx.
   */
  async updateDashboardCards(
    dashboardId: number,
    cards: DashcardWrite[],
    orderedTabs: MetabaseDashboardTab[] = [],
  ): Promise<void> {
    if (orderedTabs.length > 0) {
      await this.request<unknown>(`/api/dashboard/${dashboardId}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          tabs: orderedTabs.map((t) => ({ id: t.id, name: t.name })),
          dashcards: cards.map((c) => toDashcardPayload(c, true)),
        }),
      });
    } else {
      await this.request<unknown>(`/api/dashboard/${dashboardId}/cards`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          cards: cards.map((c) => toDashcardPayload(c, false)),
          ordered_tabs: [],
        }),
      });
    }
  }

  /**
   * Adds an existing saved question to a dashboard.
   *
   * Two paths depending on whether the dashboard has tabs:
   *
   * TABBED: Uses PUT /api/dashboard/:id with existing positive tab IDs. This
   *   preserves all tab IDs and dashcard IDs. The new card uses id: -1 as a
   *   server-side placeholder and gets a fresh positive ID. Existing dashcards
   *   keep their IDs throughout.
   *
   * TABLESS: Uses PUT /api/dashboard/:id/cards. The new card uses id: -1.
   *   Existing dashcards keep their IDs (PUT /cards is an upsert when no tabs).
   *
   * Returns the created MetabaseDashcard containing the dashcard placement
   * `id` — different from the saved question's `card_id` (Pitfall 1).
   *
   * Throws MetabaseApiError on non-2xx responses.
   */
  async addDashboardCard(
    dashboardId: number,
    cardId: number,
    position?: { row: number; col: number; size_x: number; size_y: number; tab_id?: number },
  ): Promise<MetabaseDashcard> {
    const dashboard = await this.getDashboard(dashboardId);
    const existingIds = new Set(dashboard.dashcards.map((dc) => dc.id));
    const tabs = dashboard.tabs ?? [];

    const row = position?.row ?? 0;
    const col = position?.col ?? 0;
    const size_x = position?.size_x ?? 4;
    const size_y = position?.size_y ?? 4;
    const tabId = tabs.length > 0 ? (position?.tab_id ?? tabs[0].id) : null;

    let newDashcard: MetabaseDashcard | undefined;

    if (tabs.length > 0) {
      const response = await this.request<MetabaseDashboard>(`/api/dashboard/${dashboardId}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          tabs: tabs.map((t) => ({ id: t.id, name: t.name })),
          dashcards: [
            ...dashboard.dashcards.map((dc) => toDashcardPayload(dc, true)),
            {
              id: -1,
              card_id: cardId,
              row,
              col,
              size_x,
              size_y,
              parameter_mappings: [],
              visualization_settings: {},
              series: [],
              dashboard_tab_id: tabId,
            },
          ],
        }),
      });
      newDashcard = response.dashcards.find((dc) => !existingIds.has(dc.id));
    } else {
      const allCards = [
        ...dashboard.dashcards.map((dc) => toDashcardPayload(dc, false)),
        {
          id: -1,
          card_id: cardId,
          row,
          col,
          size_x,
          size_y,
          parameter_mappings: [] as MetabaseParameterMapping[],
          visualization_settings: {},
          series: [],
          dashboard_tab_id: null,
          action_id: null,
        },
      ];
      const response = await this.request<{ cards: MetabaseDashcard[] }>(
        `/api/dashboard/${dashboardId}/cards`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ cards: allCards, ordered_tabs: [] }),
        },
      );
      newDashcard = response.cards.find((dc) => !existingIds.has(dc.id));
    }

    if (!newDashcard) {
      throw new Error(
        `dashboards_add_card: new dashcard for card_id=${cardId} not found in PUT response`,
      );
    }
    return newDashcard;
  }

  /**
   * Removes a single card from a dashboard by its dashcard placement ID.
   *
   * Metabase v0.59 removed DELETE /api/dashboard/:id/cards?dashcardId=. The
   * only write path is PUT /api/dashboard/:id/cards with a full replacement
   * array. Omitting a dashcard from the array removes it (Pitfall 2). This
   * method:
   *   1. GETs the current dashboard to collect existing dashcards.
   *   2. Filters out the target dashcard by its placement ID.
   *   3. PUTs the remaining dashcards as the new full set.
   *
   * Throws MetabaseApiError on non-2xx responses.
   */
  async removeDashboardCard(dashboardId: number, dashcardId: number): Promise<void> {
    const dashboard = await this.getDashboard(dashboardId);
    const remaining = dashboard.dashcards.filter((dc) => dc.id !== dashcardId);
    await this.updateDashboardCards(dashboardId, remaining, dashboard.tabs ?? []);
  }

  /**
   * Adds a virtual card (text block or heading) to a dashboard.
   * Virtual cards have card_id: null and carry their content in visualization_settings.
   * Uses the same PUT paths as addDashboardCard (tabbed vs tabless).
   */
  async addDashboardTextCard(
    dashboardId: number,
    text: string,
    display: "text" | "heading",
    position?: { row: number; col: number; size_x: number; size_y: number; tab_id?: number },
  ): Promise<MetabaseDashcard> {
    const dashboard = await this.getDashboard(dashboardId);
    const existingIds = new Set(dashboard.dashcards.map((dc) => dc.id));
    const tabs = dashboard.tabs ?? [];

    const row = position?.row ?? 0;
    const col = position?.col ?? 0;
    const size_x = position?.size_x ?? 12;
    const size_y = position?.size_y ?? (display === "heading" ? 1 : 2);
    const tabId = tabs.length > 0 ? (position?.tab_id ?? tabs[0].id) : null;

    const virtualCard = {
      id: -1,
      card_id: null,
      row,
      col,
      size_x,
      size_y,
      visualization_settings: {
        virtual_card: {
          name: "",
          display,
          visualization_settings: {},
          dataset_query: {},
        },
        text,
      },
      parameter_mappings: [] as MetabaseParameterMapping[],
      dashboard_tab_id: tabId,
    };

    let newDashcard: MetabaseDashcard | undefined;

    if (tabs.length > 0) {
      const response = await this.request<MetabaseDashboard>(`/api/dashboard/${dashboardId}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          tabs: tabs.map((t) => ({ id: t.id, name: t.name })),
          dashcards: [
            ...dashboard.dashcards.map((dc) => toDashcardPayload(dc, true)),
            virtualCard,
          ],
        }),
      });
      newDashcard = response.dashcards.find((dc) => !existingIds.has(dc.id));
    } else {
      const response = await this.request<{ cards: MetabaseDashcard[] }>(
        `/api/dashboard/${dashboardId}/cards`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            cards: [
              ...dashboard.dashcards.map((dc) => toDashcardPayload(dc, false)),
              { ...virtualCard, action_id: null },
            ],
            ordered_tabs: [],
          }),
        },
      );
      newDashcard = response.cards.find((dc) => !existingIds.has(dc.id));
    }

    if (!newDashcard) {
      throw new Error(`addDashboardTextCard: new dashcard not found in PUT response`);
    }
    return newDashcard;
  }

  /**
   * Exports a full query result set as raw CSV, bypassing Metabase's silent
   * 2,000-row JSON cap by using the /api/dataset/csv endpoint.
   *
   * IMPORTANT: This method does NOT use this.request<T>() because that helper
   * always calls response.json(), which would throw on raw CSV text (Pitfall 2).
   *
   * The endpoint requires application/x-www-form-urlencoded encoding with a
   * single `query` field containing the URL-encoded JSON query body (Pitfall 1 —
   * sending application/json causes a 400 error).
   *
   * Maps each parameter from simplified {name, value, type?} to Metabase's
   * internal wire format, identical to executeSQL (D-05 from 03-CONTEXT.md).
   *
   * Returns the raw CSV text on success (D-08 from 03-CONTEXT.md).
   * Throws MetabaseApiError on non-2xx responses without including the API key
   * or raw URL (T-03-08).
   */
  async exportCSV(
    databaseId: number,
    sql: string,
    parameters: MetabaseQueryParameter[] = [],
    tagConfigs?: Record<string, TagConfig>,
  ): Promise<string> {
    const resolved = tagConfigs ? await this.resolveWidgetTypes(tagConfigs) : undefined;
    const queryBody = buildAdHocNativeQuery(databaseId, sql, parameters, resolved);

    const url = `${this.baseUrl}/api/dataset/csv`;
    const body = `query=${encodeURIComponent(JSON.stringify(queryBody))}`;

    const response = await fetch(url, {
      method: "POST",
      headers: {
        ...this.authHeader,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body,
    });

    if (!response.ok) {
      // Read error body as text — never call .json() on error responses either.
      // T-03-08: error message must not include apiKey or raw url.
      let text: string;
      try {
        text = await response.text();
      } catch {
        text = response.statusText;
      }
      throw new MetabaseApiError(
        `Metabase API error ${response.status}: ${text}`,
        response.status,
        text,
      );
    }

    return response.text();
  }

  // -------------------------------------------------------------------------
  // Transforms, transform jobs (cron) and transform tags
  // -------------------------------------------------------------------------
  //
  // Endpoints (v0.59, no /api/ee prefix):
  //   /api/transform[/:id[/run|/table]], /api/transform/run (run history)
  //   /api/transform-job[/:id[/run|/transforms]]
  //   /api/transform-tag[/:id]
  //
  // A job runs every transform that carries at least one of the job's tag_ids.
  // Transform sources use the MBQL 5 "stages" format, not dataset_query.native.

  private jsonInit(method: string, body: unknown): RequestInit {
    return {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    };
  }

  /** GET /api/transform — bare array of all transforms. */
  async listTransforms(): Promise<MetabaseTransform[]> {
    return this.request<MetabaseTransform[]>("/api/transform");
  }

  /** GET /api/transform/:id */
  async getTransform(transformId: number): Promise<MetabaseTransform> {
    return this.request<MetabaseTransform>(`/api/transform/${transformId}`);
  }

  /**
   * POST /api/transform — creates a native-SQL transform writing to a table.
   * Template tags (incl. {{#87-slug}} card references) are derived from the SQL
   * by buildTemplateTags(), exactly as for cards.
   */
  async createTransform(input: {
    databaseId: number;
    sql: string;
    name: string;
    targetSchema: string;
    targetTable: string;
    targetDatabaseId?: number;
    description?: string;
    tagIds?: number[];
    collectionId?: number;
  }): Promise<MetabaseTransform> {
    const body: Record<string, unknown> = {
      name: input.name,
      source: {
        type: "query",
        query: buildNativeTransformQuery(input.databaseId, input.sql),
      },
      target: {
        type: "table",
        schema: input.targetSchema,
        name: input.targetTable,
        database: input.targetDatabaseId ?? input.databaseId,
      },
    };
    if (input.description !== undefined) body["description"] = input.description;
    if (input.tagIds !== undefined) body["tag_ids"] = input.tagIds;
    if (input.collectionId !== undefined) body["collection_id"] = input.collectionId;
    return this.request<MetabaseTransform>("/api/transform", this.jsonInit("POST", body));
  }

  /**
   * PUT /api/transform/:id — read-modify-write partial update.
   *
   * Fetches the current transform first so that a SQL change keeps the source
   * database and any other stage/source keys, and so that changing only the
   * target schema or only the table name keeps the other target fields.
   * Existing template-tag configs are preserved for tags still present in the
   * new SQL (same tag name → old config wins).
   */
  async updateTransform(
    transformId: number,
    updates: {
      name?: string;
      description?: string;
      sql?: string;
      targetSchema?: string;
      targetTable?: string;
      tagIds?: number[];
    },
  ): Promise<MetabaseTransform> {
    const body: Record<string, unknown> = {};
    if (updates.name !== undefined) body["name"] = updates.name;
    if (updates.description !== undefined) body["description"] = updates.description;
    if (updates.tagIds !== undefined) body["tag_ids"] = updates.tagIds;

    const needsCurrent =
      updates.sql !== undefined || updates.targetSchema !== undefined || updates.targetTable !== undefined;
    if (needsCurrent) {
      const current = await this.getTransform(transformId);

      if (updates.sql !== undefined) {
        const query = current.source?.query;
        const stage0 = query?.stages?.[0];
        if (current.source?.type !== "query" || !query || !stage0 || typeof stage0.native !== "string") {
          throw new Error(
            `Transform ${transformId} is not a native SQL transform (source_type: ${current.source_type ?? current.source?.type ?? "unknown"}); its SQL cannot be replaced by this tool.`,
          );
        }
        const oldTags = (stage0["template-tags"] ?? {}) as Record<string, unknown>;
        const newTags = buildTemplateTags(updates.sql);
        for (const name of Object.keys(newTags)) {
          if (oldTags[name] !== undefined) newTags[name] = oldTags[name];
        }
        body["source"] = {
          ...current.source,
          query: {
            ...query,
            stages: [{ ...stage0, native: updates.sql, "template-tags": newTags }],
          },
        };
      }

      if (updates.targetSchema !== undefined || updates.targetTable !== undefined) {
        body["target"] = {
          ...current.target,
          ...(updates.targetSchema !== undefined ? { schema: updates.targetSchema } : {}),
          ...(updates.targetTable !== undefined ? { name: updates.targetTable } : {}),
        };
      }
    }

    if (Object.keys(body).length === 0) {
      throw new Error("No fields to update: pass at least one of name, description, sql, target_schema, target_table, tag_ids.");
    }
    return this.request<MetabaseTransform>(`/api/transform/${transformId}`, this.jsonInit("PUT", body));
  }

  /** DELETE /api/transform/:id — removes the transform definition (not its table). */
  async deleteTransform(transformId: number): Promise<void> {
    await this.request<unknown>(`/api/transform/${transformId}`, { method: "DELETE" }, true);
  }

  /** DELETE /api/transform/:id/table — drops the transform's target table in the warehouse. */
  async deleteTransformTable(transformId: number): Promise<void> {
    await this.request<unknown>(`/api/transform/${transformId}/table`, { method: "DELETE" }, true);
  }

  /** POST /api/transform/:id/run — starts a manual run; returns whatever Metabase answers (may be empty). */
  async runTransform(transformId: number): Promise<unknown> {
    return this.request<unknown>(`/api/transform/${transformId}/run`, { method: "POST" }, true);
  }

  /**
   * GET /api/transform/run — paginated run history, newest first.
   * Multi-valued filters are sent as repeated query keys (statuses=a&statuses=b).
   */
  async listTransformRuns(
    opts: { transformIds?: number[]; statuses?: string[]; limit?: number; offset?: number } = {},
  ): Promise<MetabaseTransformRunList> {
    const params = new URLSearchParams();
    for (const id of opts.transformIds ?? []) params.append("transform-ids", String(id));
    for (const s of opts.statuses ?? []) params.append("statuses", s);
    if (opts.limit !== undefined) params.set("limit", String(opts.limit));
    if (opts.offset !== undefined) params.set("offset", String(opts.offset));
    const qs = params.toString();
    return this.request<MetabaseTransformRunList>(`/api/transform/run${qs ? `?${qs}` : ""}`);
  }

  /** GET /api/transform-job */
  async listTransformJobs(): Promise<MetabaseTransformJob[]> {
    return this.request<MetabaseTransformJob[]>("/api/transform-job");
  }

  /** GET /api/transform-job/:id */
  async getTransformJob(jobId: number): Promise<MetabaseTransformJob> {
    return this.request<MetabaseTransformJob>(`/api/transform-job/${jobId}`);
  }

  /** GET /api/transform-job/:id/transforms — transforms this job will run (matched by tag). */
  async listTransformJobTransforms(jobId: number): Promise<MetabaseTransform[]> {
    return this.request<MetabaseTransform[]>(`/api/transform-job/${jobId}/transforms`);
  }

  /**
   * POST /api/transform-job — ui_display_type "cron/raw" makes the Metabase UI
   * show the schedule as a raw cron string instead of trying to fit it into the builder.
   */
  async createTransformJob(input: {
    name: string;
    schedule: string;
    tagIds: number[];
    description?: string;
  }): Promise<MetabaseTransformJob> {
    const body: Record<string, unknown> = {
      name: input.name,
      schedule: input.schedule,
      ui_display_type: "cron/raw",
      tag_ids: input.tagIds,
    };
    if (input.description !== undefined) body["description"] = input.description;
    return this.request<MetabaseTransformJob>("/api/transform-job", this.jsonInit("POST", body));
  }

  /** PUT /api/transform-job/:id — partial update; never sends null for omitted fields. */
  async updateTransformJob(
    jobId: number,
    updates: { name?: string; schedule?: string; tagIds?: number[]; description?: string },
  ): Promise<MetabaseTransformJob> {
    const body: Record<string, unknown> = {};
    if (updates.name !== undefined) body["name"] = updates.name;
    if (updates.description !== undefined) body["description"] = updates.description;
    if (updates.schedule !== undefined) {
      body["schedule"] = updates.schedule;
      body["ui_display_type"] = "cron/raw";
    }
    if (updates.tagIds !== undefined) body["tag_ids"] = updates.tagIds;
    if (Object.keys(body).length === 0) {
      throw new Error("No fields to update: pass at least one of name, description, schedule, tag_ids.");
    }
    return this.request<MetabaseTransformJob>(`/api/transform-job/${jobId}`, this.jsonInit("PUT", body));
  }

  /** DELETE /api/transform-job/:id */
  async deleteTransformJob(jobId: number): Promise<void> {
    await this.request<unknown>(`/api/transform-job/${jobId}`, { method: "DELETE" }, true);
  }

  /** POST /api/transform-job/:id/run — runs all of the job's transforms now. */
  async runTransformJob(jobId: number): Promise<unknown> {
    return this.request<unknown>(`/api/transform-job/${jobId}/run`, { method: "POST" }, true);
  }

  /** GET /api/transform-tag */
  async listTransformTags(): Promise<MetabaseTransformTag[]> {
    return this.request<MetabaseTransformTag[]>("/api/transform-tag");
  }

  /** POST /api/transform-tag */
  async createTransformTag(name: string): Promise<MetabaseTransformTag> {
    return this.request<MetabaseTransformTag>("/api/transform-tag", this.jsonInit("POST", { name }));
  }

  /** PUT /api/transform-tag/:id */
  async updateTransformTag(tagId: number, name: string): Promise<MetabaseTransformTag> {
    return this.request<MetabaseTransformTag>(`/api/transform-tag/${tagId}`, this.jsonInit("PUT", { name }));
  }

  /** DELETE /api/transform-tag/:id */
  async deleteTransformTag(tagId: number): Promise<void> {
    await this.request<unknown>(`/api/transform-tag/${tagId}`, { method: "DELETE" }, true);
  }
}

/**
 * Builds the MBQL 5 native query used as a transform source:
 *   { "lib/type": "mbql/query", database, stages: [{ "lib/type": "mbql.stage/native", native, "template-tags" }] }
 */
export function buildNativeTransformQuery(databaseId: number, sql: string): MetabaseTransformNativeQuery {
  return {
    "lib/type": "mbql/query",
    database: databaseId,
    stages: [
      {
        "lib/type": "mbql.stage/native",
        native: sql,
        "template-tags": buildTemplateTags(sql),
      },
    ],
  };
}
