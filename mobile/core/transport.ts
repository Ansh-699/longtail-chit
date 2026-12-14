/**
 * An RPC transport that asks a second endpoint when the first cannot
 * answer. Public devnet RPCs refuse bursts, and one being down must not
 * stop the app while the other is up.
 */
import type { RpcTransport } from "@solana/kit";

/**
 * True for a failure another endpoint could do better on: the request never
 * arrived (fetch's `TypeError`), or the endpoint refused it for load (HTTP
 * 429) or broke (HTTP 5xx). `@solana/kit` puts an HTTP status in
 * `context.statusCode`. Anything else is an answer, and stays one.
 */
export function unavailable(error: unknown): boolean {
  const status = (error as { context?: { statusCode?: unknown } } | null)?.context?.statusCode;
  if (typeof status === "number") return status === 429 || status >= 500;
  return error instanceof TypeError;
}

/** `primary`, and `fallback` for a request `primary` could not serve (`unavailable`, or a JSON-RPC error 429 in its body). */
export function withFallback(primary: RpcTransport, fallback: RpcTransport): RpcTransport {
  return (async (config: Parameters<RpcTransport>[0]) => {
    try {
      const answer = await primary(config);
      if ((answer as { error?: { code?: unknown } } | null)?.error?.code !== 429) return answer;
    } catch (error) {
      if (!unavailable(error)) throw error;
    }
    return fallback(config);
  }) as RpcTransport;
}
