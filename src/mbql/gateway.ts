/**
 * Restricted HTTP access to Metabase for the MBQL profile.
 *
 * Only the endpoints below can be called; anything else throws before a
 * request is made. No DELETE, no PUT, no admin endpoints. Native queries are
 * refused here too, as a last line inside the tool (Metabase is the next one).
 */

const ALLOWED: Array<{ method: "GET" | "POST"; pattern: RegExp }> = [
  { method: "GET", pattern: /^\/api\/database$/ },
  { method: "GET", pattern: /^\/api\/database\/\d+\/metadata$/ },
  { method: "GET", pattern: /^\/api\/card\/\d+$/ },
  { method: "POST", pattern: /^\/api\/dataset$/ },
  { method: "POST", pattern: /^\/api\/card$/ },
  { method: "POST", pattern: /^\/api\/card\/\d+\/query$/ },
];

export class GatewayError extends Error {
  constructor(
    readonly kind: "http" | "timeout" | "network" | "blocked",
    message: string,
    readonly status?: number,
    readonly body?: unknown,
  ) {
    super(message);
    this.name = "GatewayError";
  }
}

export interface GatewayOptions {
  baseUrl: string;
  /** Exactly one of these is used. */
  apiKey?: string;
  sessionToken?: string;
  timeoutMs: number;
  /** Retries for network errors / 5xx (default 2). */
  retries?: number;
  retryDelayMs?: number;
}

export class MetabaseGateway {
  private readonly baseUrl: string;
  private readonly authHeader: Record<string, string>;
  private readonly secrets: string[];

  constructor(private readonly opts: GatewayOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/$/, "");
    if (opts.sessionToken) this.authHeader = { "X-Metabase-Session": opts.sessionToken };
    else if (opts.apiKey) this.authHeader = { "X-Api-Key": opts.apiKey };
    else throw new Error("MetabaseGateway: an API key or session token is required");
    this.secrets = [opts.apiKey, opts.sessionToken].filter((s): s is string => !!s && s.length >= 4);
  }

  /** Replaces any credential occurring in `text` with "***". */
  redact(text: string): string {
    let out = text;
    for (const s of this.secrets) out = out.split(s).join("***");
    return out;
  }

  get<T>(path: string): Promise<T> {
    return this.call<T>("GET", path, undefined, true);
  }

  /** `retry: false` for non-idempotent calls (card creation). */
  post<T>(path: string, body: unknown, retry = true): Promise<T> {
    return this.call<T>("POST", path, body, retry);
  }

  private async call<T>(method: "GET" | "POST", path: string, body: unknown, retry: boolean): Promise<T> {
    const pathOnly = path.split("?")[0]!;
    if (!ALLOWED.some((a) => a.method === method && a.pattern.test(pathOnly))) {
      throw new GatewayError("blocked", `Endpoint ${method} ${pathOnly} is not allowed for this tool`);
    }
    if (method === "POST") assertNoNative(body);

    const attempts = retry ? (this.opts.retries ?? 2) + 1 : 1;
    let lastError: GatewayError | undefined;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        return await this.once<T>(method, path, body);
      } catch (err) {
        const ge = err instanceof GatewayError ? err : new GatewayError("network", String(err));
        const transient = ge.kind === "network" || (ge.kind === "http" && (ge.status ?? 0) >= 500);
        lastError = ge;
        if (!transient || attempt === attempts) throw ge;
        await new Promise((r) => setTimeout(r, (this.opts.retryDelayMs ?? 500) * attempt));
      }
    }
    throw lastError!;
  }

  private async once<T>(method: string, path: string, body: unknown): Promise<T> {
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers: {
          ...this.authHeader,
          Accept: "application/json",
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(this.opts.timeoutMs),
      });
    } catch (err) {
      const name = (err as { name?: string })?.name;
      if (name === "TimeoutError" || name === "AbortError") {
        throw new GatewayError("timeout", `Metabase did not answer within ${this.opts.timeoutMs} ms`);
      }
      throw new GatewayError("network", this.redact(err instanceof Error ? err.message : String(err)));
    }

    let text: string;
    try {
      text = await response.text();
    } catch (err) {
      const name = (err as { name?: string })?.name;
      if (name === "TimeoutError" || name === "AbortError") {
        throw new GatewayError("timeout", `Metabase did not answer within ${this.opts.timeoutMs} ms`);
      }
      throw new GatewayError("network", "Failed to read Metabase response");
    }
    let parsed: unknown = text;
    try {
      parsed = text.length ? JSON.parse(text) : undefined;
    } catch {
      /* keep text */
    }
    if (!response.ok) {
      throw new GatewayError("http", `Metabase answered HTTP ${response.status}`, response.status, parsed);
    }
    return parsed as T;
  }
}

/** Throws if a request body carries a native (SQL) query anywhere we would send it. */
export function assertNoNative(body: unknown): void {
  const q = (body as { dataset_query?: unknown } | undefined)?.dataset_query ?? body;
  if (q === null || typeof q !== "object") return;
  const obj = q as Record<string, unknown>;
  if ("type" in obj || "native" in obj) {
    if (obj["type"] !== "query" || "native" in obj) {
      throw new GatewayError("blocked", "Native queries are not allowed for this tool");
    }
  }
}
