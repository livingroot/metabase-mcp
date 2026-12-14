/**
 * Hand-written Metabase TypeScript interfaces.
 *
 * No official OpenAPI spec exists for the Metabase REST API (see CLAUDE.md).
 * These interfaces are scoped strictly to the endpoints this server uses.
 * They are not exhaustive Metabase type definitions.
 */

/**
 * Represents the authenticated user returned by GET /api/user/current.
 * Used by MetabaseClient.getUser() to validate API key auth.
 */
export interface MetabaseUser {
  id: number;
  email: string;
  first_name: string;
  last_name: string;
  common_name: string;
  is_superuser: boolean;
  is_active: boolean;
}

/**
 * Represents a Metabase database returned by GET /api/database.
 * Used by schema discovery tools in Phase 2.
 */
export interface MetabaseDatabase {
  id: number;
  name: string;
  engine: string;
  is_full_sync: boolean;
  is_sample: boolean;
}

/**
 * Represents a table within a Metabase database.
 * Returned as part of GET /api/database/:id/metadata.
 */
export interface MetabaseTable {
  id: number;
  name: string;
  display_name: string;
  schema: string | null;
  db_id: number;
  description: string | null;
}

/**
 * Represents a saved question (card) as returned in the list by GET /api/card.
 * Used by cards_list and as the base for MetabaseCard.
 *
 * Note: creator is marked optional because list items in some Metabase versions
 * may carry only creator_id (Open Question 3 from 04-RESEARCH.md). Handlers
 * should fall back to creator_id when creator is absent.
 */
export interface MetabaseCardListItem {
  id: number;
  name: string;
  description: string | null;
  database_id: number | null;
  creator?: {
    id: number;
    common_name: string;
    email: string;
  };
  creator_id: number;
  updated_at: string;
  created_at: string;
  display: string;
  archived: boolean;
  type?: string;                         // "question" | "model" | "metric" (v0.59 list items carry it)
}

/**
 * A single template-tag configuration as returned by GET /api/card/:id inside
 * dataset_query.native["template-tags"] (legacy) or stages[i]["template-tags"]
 * (v0.59+ pMBQL). Keys use Metabase's hyphenated names verbatim.
 */
export interface MetabaseTemplateTag {
  id: string;
  name: string;
  "display-name"?: string;
  type: string;                          // "text" | "number" | "date" | "dimension" | "card" | "snippet"
  // Legacy ["field", <field_id>, <options>] or v0.59 pMBQL ["field", {"lib/uuid": …}, <field_id>]
  dimension?: [string, unknown, unknown]; // dimension / temporal-unit tags only
  "widget-type"?: string;                // e.g. "string/=" — dimension tags only
  default?: unknown;
  required?: boolean;
  "card-id"?: number;                    // card-reference tags ({{#87-slug}}) only
  "snippet-name"?: string;               // snippet tags only
  /**
   * "Table and field alias" (dimension / temporal-unit tags): the SQL identifier
   * Metabase emits instead of the fully qualified column name. Required when the
   * column is selected from a subquery such as {{#87-slug}} or a CTE.
   */
  alias?: string;
}

/**
 * Represents a saved question (card) returned by GET /api/card/:id.
 * Extends MetabaseCardListItem with the full query definition, visualization
 * settings, and result metadata. Used by card CRUD tools in Phase 4.
 *
 * Metabase v0.59+ switched to pMBQL: dataset_query no longer has a top-level
 * "type" field; instead, stages[i]["lib/type"] === "mbql.stage/native" marks a
 * native SQL card, and stages[i].native is the SQL string (not an object).
 * Legacy format (< v0.59) uses dataset_query.type === "native" and
 * dataset_query.native.query. Both shapes are represented here.
 */
export interface MetabaseCard extends MetabaseCardListItem {
  type?: string;                       // v0.59+: "question" | "model" (top-level)
  dataset_query: {
    // Legacy format (< v0.59)
    type?: string;                     // "native" | "query"
    // v0.59+ pMBQL format
    "lib/type"?: string;               // "mbql/query"
    database: number;
    // Legacy native sub-object
    native?: {
      query: string;
      "template-tags": Record<string, MetabaseTemplateTag>;
    };
    query?: Record<string, unknown>;
    // v0.59+ stages array — each stage has lib/type and (for native) a string native field
    stages?: Array<{
      "lib/type": string;              // "mbql.stage/native" | "mbql.stage/mbql"
      native?: string;                 // SQL string (v0.59+ native stage only)
      "template-tags"?: Record<string, MetabaseTemplateTag>; // Template tag configs (v0.59+ pMBQL native stage)
    }>;
  };
  visualization_settings: Record<string, unknown>;
  result_metadata: unknown[] | null;
  /**
   * Card-level parameters (one per template tag). In v0.59 the parameter id is
   * REQUIRED when running POST /api/card/:id/query with parameters; it equals
   * the template tag's id.
   */
  parameters?: MetabaseCardParameter[];
}

/** A parameter of a saved question (card.parameters[]). */
export interface MetabaseCardParameter {
  id: string;
  name?: string;
  slug?: string;
  type: string;
  target?: unknown;
  default?: unknown;
  required?: boolean;
  isMultiSelect?: boolean;
  values_source_type?: string | null;
  values_source_config?: Record<string, unknown>;
  temporal_units?: string[];
  [key: string]: unknown;
}

/**
 * A tab on a dashboard (Metabase v0.50+).
 * Returned in GET /api/dashboard/:id as `tabs[]`.
 * Must be sent back verbatim in PUT /api/dashboard/:id/cards as `ordered_tabs[]`.
 */
export interface MetabaseDashboardTab {
  id: number;
  name: string;
  position?: number;
  dashboard_id?: number;
}

/**
 * Represents a dashboard returned by GET /api/dashboard/:id.
 * Used by dashboard CRUD tools in Phase 5.
 */
export interface MetabaseDashboard {
  id: number;
  name: string;
  description: string | null;
  parameters: MetabaseDashboardParameter[];
  dashcards: MetabaseDashcard[];
  /** Tab definitions — present only when the dashboard has tabs. */
  tabs?: MetabaseDashboardTab[];
  collection_id?: number | null;
  created_at: string;
  updated_at: string;
}

/**
 * A filter parameter attached to a dashboard.
 *
 * values_source_type controls where dropdown values come from:
 *   "card"        — values from a saved question (needs values_source_config.card_id + value_field)
 *   "static-list" — hardcoded list (needs values_source_config.values: string[][])
 *   "fields"      — values from connected fields (default when type=dimension filter)
 *   absent/null   — Metabase default: derives values from connected field
 */
export interface MetabaseDashboardParameter {
  id: string;
  name: string;
  type: string;
  slug: string;
  default?: unknown;
  values_source_type?: "card" | "static-list" | "fields" | null;
  values_source_config?: Record<string, unknown>;
  values_query_type?: string;
  /** "Time grouping" filters only: units offered in the widget (all when absent). */
  temporal_units?: string[];
  required?: boolean;
  isMultiSelect?: boolean;
  /** IDs of other filters that narrow this filter's dropdown values (linked filters). */
  filteringParameters?: string[];
  sectionId?: string;
  [key: string]: unknown;
}

/**
 * A card placed on a dashboard (dashboard card).
 * card_id is null for virtual cards (text blocks, headings).
 */
export interface MetabaseDashcard {
  id: number;
  card_id: number | null;
  dashboard_id: number;
  row: number;
  col: number;
  size_x: number;
  size_y: number;
  parameter_mappings: MetabaseParameterMapping[];
  /** Tab this card belongs to — null/absent when dashboard has no tabs. */
  dashboard_tab_id?: number | null;
  /**
   * Dashcard-level settings. For virtual cards (card_id: null — text, heading,
   * link, iframe, placeholder) this holds ALL of the card's content:
   * virtual_card.display plus `text` / `link` / `iframe`. Dropping it on a PUT
   * blanks the card.
   */
  visualization_settings?: Record<string, unknown>;
  series?: unknown[];
  /** Action button cards only. */
  action_id?: number | null;
  /** IDs of filters placed inside this card (v0.56+ "inline" dashcard filters). */
  inline_parameters?: string[] | null;
  /** The saved question, hydrated by GET (read-only; never sent back). */
  card?: { id?: number; name?: string; display?: string; visualization_settings?: Record<string, unknown> } | null;
}

/**
 * Links a dashboard parameter to a field within a dashcard's query.
 * Three-layer consistency required: dashboard.parameters + dashcard.parameter_mappings
 * + query parameters must all reference the same parameter_id.
 */
export interface MetabaseParameterMapping {
  parameter_id: string;
  card_id: number | null;
  target: unknown;
}

/**
 * GET /api/dashboard list response item shape.
 *
 * Simpler than the full MetabaseDashboard detail shape — list items may not
 * include the complete dashcards array. Card count must be derived defensively:
 *   d.dashcard_count ?? (d.dashcards ?? d.ordered_cards ?? []).length
 * because Metabase has used both field names across versions (Pitfall 6).
 * Metabase v0.59 returns a dedicated `dashcard_count` integer field on list items
 * instead of embedding the full dashcards array, so prefer that when present.
 *
 * Both dashcards and ordered_cards are optional because the list endpoint
 * response shape is not guaranteed to include either field.
 */
export interface MetabaseDashboardListItem {
  id: number;
  name: string;
  description: string | null;
  updated_at: string;
  created_at: string;
  archived: boolean;
  /**
   * Number of cards on this dashboard — present on list items in Metabase v0.59.
   * Prefer this over computing .length on the dashcards array (which may be absent).
   */
  dashcard_count?: number;
  /** Cards placed on this dashboard (may be absent on list items). */
  dashcards?: MetabaseDashcard[];
  /** Alternate field name used in some Metabase versions — see Pitfall 6. */
  ordered_cards?: MetabaseDashcard[];
}

/**
 * A non-2xx HTTP response from the Metabase API.
 * Thrown by MetabaseClient on failed requests.
 */
export interface MetabaseApiErrorBody {
  message?: string;
  errors?: Record<string, string[]>;
}

// ---------------------------------------------------------------------------
// Phase 2: Schema Discovery types
// ---------------------------------------------------------------------------

/**
 * A field (column) within a Metabase table.
 * Returned as part of GET /api/database/:id/metadata and GET /api/table/:id/query_metadata.
 */
export interface MetabaseField {
  id: number;
  name: string;
  display_name: string;
  base_type: string;             // e.g. "type/Integer", "type/Text", "type/DateTime"
  semantic_type: string | null;  // e.g. "type/PK", "type/FK", "type/Name", null
  visibility_type: string;       // "normal" | "details-only" | "hidden" | "retired"
  database_required: boolean;    // NOT NULL constraint proxy
  fk_target_field_id: number | null;
  has_field_values?: string | null; // "list" | "search" | "none" | null
  description?: string | null;
  table_id?: number;
  /** Hydrated by GET /api/field/:id. */
  table?: { id?: number; name: string; schema?: string | null; db_id?: number };
}

/**
 * Response shape for GET /api/database/:id/metadata.
 * Contains the complete database → tables → fields tree.
 */
export interface MetabaseDatabaseMetadata {
  id: number;
  name: string;
  engine: string;
  tables: MetabaseTableWithFields[];
}

/**
 * Table as returned within database metadata — extends MetabaseTable with
 * estimated row count and nested fields array.
 * Used by GET /api/database/:id/metadata.
 */
export interface MetabaseTableWithFields extends MetabaseTable {
  estimated_row_count: number | null;
  fields: MetabaseField[];
}

/**
 * Response shape for GET /api/database (list endpoint).
 * The endpoint may return a plain array OR this envelope — both shapes are handled.
 */
export interface MetabaseDatabaseListResponse {
  data: MetabaseDatabase[];
  total: number;
}

/**
 * Response shape for GET /api/table/:id/query_metadata.
 * Extends MetabaseTable with estimated row count and the full fields array.
 * Used by the tables_get tool (SCHEMA-04).
 *
 * Reuses MetabaseField from the database metadata types above — identical field
 * shape across both endpoints (database metadata and table query metadata).
 */
export interface MetabaseTableQueryMetadata extends MetabaseTable {
  estimated_row_count: number | null;
  fields: MetabaseField[];
}

/**
 * Response shape for GET /api/field/:id/values.
 * Contains the enumerated valid values for a low-cardinality (list) field.
 * Only fetched when MetabaseField.has_field_values === "list" (Pitfall 3).
 *
 * The values array is an array of arrays: each inner array is [rawValue] or
 * [rawValue, displayValue] when Metabase has human-readable remappings (A5).
 * Used by the fields_get tool (SCHEMA-05).
 */
export interface MetabaseFieldValues {
  field_id: number;
  values: unknown[][];           // e.g. [["pending"], ["shipped"]] or [["1", "Active"]]
  human_readable_values: unknown[];
}

// ---------------------------------------------------------------------------
// Phase 3: Query Execution types
// ---------------------------------------------------------------------------

/**
 * A column descriptor returned within a dataset response.
 * Used by formatQueryResult() to build Markdown table headers.
 *
 * name:         internal column identifier (e.g. "created_at")
 * display_name: human-readable label used as the Markdown column header
 * base_type:    optional data type string (e.g. "type/Integer")
 * special_type: semantic type alias on older Metabase versions
 */
export interface MetabaseDatasetColumn {
  name: string;
  display_name: string;
  base_type?: string;
  special_type?: string;
}

/**
 * Response shape for POST /api/dataset and POST /api/card/:id/query.
 *
 * data, data.cols, and data.rows are intentionally optional (?) per Pitfall 4:
 * MBQL (GUI-built) saved questions may omit them; handlers must guard defensively.
 *
 * row_count: number of rows in this response (same as data.rows.length in practice)
 * status:    "completed" | "failed"
 * error:     present when status === "failed"
 */
export interface MetabaseDatasetResponse {
  data?: {
    cols?: MetabaseDatasetColumn[];
    rows?: unknown[][];
  };
  row_count: number;
  status: string;
  error?: string;
}

/**
 * Simplified parameter shape exposed to agents for queries_execute_sql and cards_execute.
 *
 * The MCP server maps this to Metabase's internal wire format:
 *   { type, value, target: ["variable", ["template-tag", name]] }
 *
 * name:  template tag name — must match {{name}} placeholder in SQL (case-sensitive)
 * value: value to bind to this tag
 * type:  Metabase parameter type (e.g. "category", "date/single"); defaults to "category"
 */
export interface MetabaseQueryParameter {
  name: string;
  value: MetabaseParameterValue;
  type?: string;
}

/** A parameter value: scalar, or a list for multi-select / IN filters. */
export type MetabaseParameterValue = string | number | boolean | Array<string | number | boolean>;

// ---------------------------------------------------------------------------
// Transforms (Metabase v0.57+; /api/transform, /api/transform-job, /api/transform-tag)
// ---------------------------------------------------------------------------

/**
 * MBQL 5 ("pMBQL") native query stored as a transform source.
 * Transforms use the stages format, NOT the legacy dataset_query.native shape
 * used by cards.
 */
export interface MetabaseTransformNativeQuery {
  "lib/type": "mbql/query";
  database: number;
  stages: Array<{
    "lib/type": string;
    native?: string;
    "template-tags"?: Record<string, unknown>;
    [key: string]: unknown;
  }>;
  [key: string]: unknown;
}

export interface MetabaseTransformSource {
  type: string; // "query" | "python"
  query?: MetabaseTransformNativeQuery;
  [key: string]: unknown;
}

export interface MetabaseTransformTarget {
  type: string; // "table" | "table-incremental"
  schema: string | null;
  name: string;
  database?: number;
  [key: string]: unknown;
}

/** One execution of a transform — GET /api/transform/run, transform.last_run. */
export interface MetabaseTransformRun {
  id: number;
  transform_id: number;
  transform_name?: string;
  status: string; // "started" | "succeeded" | "failed" | "timeout" | "canceling" | "canceled"
  run_method: string; // "manual" | "cron"
  start_time: string | null;
  end_time: string | null;
  message: string | null;
}

/** Paginated envelope returned by GET /api/transform/run. */
export interface MetabaseTransformRunList {
  data: MetabaseTransformRun[];
  total: number;
  limit: number | null;
  offset: number | null;
}

export interface MetabaseTransform {
  id: number;
  name: string;
  description: string | null;
  source: MetabaseTransformSource;
  source_type?: string; // "native" | "mbql" | "python"
  target: MetabaseTransformTarget;
  tag_ids: number[];
  collection_id: number | null;
  last_run: MetabaseTransformRun | null;
  created_at: string;
  updated_at: string;
}

/** One execution of a transform job. */
export interface MetabaseTransformJobRun {
  id: number;
  job_id: number;
  status: string;
  run_method: string;
  start_time: string | null;
  end_time: string | null;
  message: string | null;
}

/** Scheduled job: runs every transform carrying one of its tag_ids on a Quartz cron. */
export interface MetabaseTransformJob {
  id: number;
  name: string;
  description: string | null;
  schedule: string; // Quartz cron, 7 fields, e.g. "0 */10 * * * ? *"
  ui_display_type: string | null; // "cron/raw" | "cron/builder"
  tag_ids: number[];
  built_in_type: string | null; // "hourly" | "daily" | "weekly" | "monthly" | null
  last_run: MetabaseTransformJobRun | null;
  next_run: { start_time: string } | null;
  created_at: string;
  updated_at: string;
}

export interface MetabaseTransformTag {
  id: number;
  name: string;
  built_in_type: string | null;
  created_at?: string;
  updated_at?: string;
}

// ---------------------------------------------------------------------------
// Models (cards with type "model")
// ---------------------------------------------------------------------------

/**
 * One column entry of a card's result_metadata. For models this is the
 * user-editable column metadata (Metabase "model metadata" editor).
 *
 * id: for native-SQL models, the physical database field the column is mapped
 *     to ("Database column this maps to"). Mapping is what lets Field Filters
 *     and drill-through treat the column like the real table column.
 */
export interface MetabaseResultColumn {
  name: string;
  display_name?: string;
  description?: string | null;
  base_type?: string;
  semantic_type?: string | null;
  id?: number | null;
  fk_target_field_id?: number | null;
  visibility_type?: string | null; // "normal" | "details-only" | "hidden"
  field_ref?: unknown;
  [key: string]: unknown;
}

/** Editable subset of a model column's metadata (models_update_columns). */
export interface MetabaseModelColumnUpdate {
  display_name?: string;
  description?: string;
  semantic_type?: string | null;
  field_id?: number | null;
  fk_target_field_id?: number | null;
  visibility_type?: "normal" | "details-only" | "hidden";
}

/** A Metabase collection (folder). GET /api/collection, /api/collection/:id. */
export interface MetabaseCollection {
  id: number | "root";
  name: string;
  description?: string | null;
  location?: string;
  parent_id?: number | null;
  archived?: boolean;
  personal_owner_id?: number | null;
}

/** One entry of GET /api/collection/:id/items. */
export interface MetabaseCollectionItem {
  id: number;
  model: string; // "card" | "dataset" | "metric" | "dashboard" | "collection" | ...
  name: string;
  description?: string | null;
  display?: string;
}
