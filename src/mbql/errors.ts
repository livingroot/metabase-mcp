/**
 * Structured errors of the MBQL tool profile.
 * Every failure reaches the agent as {error: {code, message, hint?, path?, ...}}.
 */

export type ToolErrorCode =
  | "invalid_input"
  | "unknown_table"
  | "unknown_field"
  | "unsupported_feature"
  | "forbidden"
  | "metabase_error"
  | "timeout";

export class ToolError extends Error {
  constructor(
    readonly code: ToolErrorCode,
    message: string,
    readonly hint?: string,
    readonly path?: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "ToolError";
  }

  toJSON(): { error: Record<string, unknown> } {
    const error: Record<string, unknown> = { code: this.code, message: this.message };
    if (this.hint !== undefined) error.hint = this.hint;
    if (this.path !== undefined) error.path = this.path;
    return { error: { ...error, ...this.extra } };
  }
}

/** Levenshtein distance, case-insensitive. */
export function editDistance(a: string, b: string): number {
  a = a.toLowerCase();
  b = b.toLowerCase();
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0]!;
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j]!;
      prev[j] = Math.min(prev[j]! + 1, prev[j - 1]! + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = tmp;
    }
  }
  return prev[b.length]!;
}

/** The (up to) 3 candidates closest to `name`; substring matches rank first. */
export function closestNames(name: string, candidates: Iterable<string>, n = 3): string[] {
  const lower = name.toLowerCase();
  return [...new Set(candidates)]
    .map((c) => {
      const cl = c.toLowerCase();
      const sub = cl.includes(lower) || lower.includes(cl) ? -0.5 : 0;
      return { c, d: editDistance(name, c) + sub };
    })
    .sort((x, y) => x.d - y.d || x.c.localeCompare(y.c))
    .slice(0, n)
    .map((x) => x.c);
}

/** Formats a path like ["filters", 0, "op"] as "query.filters[0].op". */
export function formatPath(parts: Array<string | number>, root = "query"): string {
  return parts.reduce<string>((acc, p) => (typeof p === "number" ? `${acc}[${p}]` : `${acc}.${p}`), root);
}
