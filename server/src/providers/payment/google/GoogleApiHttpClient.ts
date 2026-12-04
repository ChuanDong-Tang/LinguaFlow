import { fetch, ProxyAgent } from "undici";
import { setTimeout as sleep } from "node:timers/promises";
import { getRuntimeConfig } from "../../../config/runtimeConfig.js";
import {
  GooglePlayBillingConfigError,
  GooglePlayBillingVerifyError,
} from "./GooglePlayBillingErrors.js";

let cachedProxy: { key: string; dispatcher: ProxyAgent } | null = null;

/** Sends only explicitly selected Google API calls through the dedicated proxy. */
export async function fetchGoogleApi(input: string | URL, init?: Parameters<typeof fetch>[1]) {
  const config = getRuntimeConfig().payment.googlePlayBilling;
  const deadline = Date.now() + config.apiTimeoutMs;
  let lastError: unknown = null;
  let attempts = 0;

  while (attempts < config.apiMaxAttempts && Date.now() < deadline) {
    attempts += 1;
    const remainingMs = Math.max(deadline - Date.now(), 1);
    const timeoutSignal = AbortSignal.timeout(remainingMs);
    const signal = init?.signal
      ? AbortSignal.any([init.signal, timeoutSignal])
      : timeoutSignal;
    try {
      const response = await fetch(input, {
        ...init,
        signal,
        ...(config.apiProxyUrl
          ? {
              dispatcher: getProxyDispatcher(
                config.apiProxyUrl,
                config.apiConnectTimeoutMs
              ),
            }
          : {}),
      });
      const method = (init?.method ?? "GET").toUpperCase();
      const retryableRead = (method === "GET" || method === "HEAD")
        && [429, 500, 502, 503, 504].includes(response.status);
      const retryDelayMs = Math.max(
        config.apiRetryBaseDelayMs * 2 ** (attempts - 1),
        retryAfterMs(response.headers.get("retry-after")),
      );
      if (!retryableRead || attempts >= config.apiMaxAttempts || signal.aborted
        || Date.now() + retryDelayMs >= deadline) return response;
      // Release the failed response before reusing the connection. Never add
      // HTTP retries to acknowledge/cancel or other state-changing POSTs.
      await response.body?.cancel();
      await sleep(retryDelayMs, undefined, { signal });
    } catch (error) {
      if (error instanceof GooglePlayBillingConfigError) throw error;
      lastError = error;
      if (config.apiProxyUrl) resetProxyDispatcher();
      if (init?.signal?.aborted || attempts >= config.apiMaxAttempts) break;
      const delayMs = config.apiRetryBaseDelayMs * 2 ** (attempts - 1);
      if (Date.now() + delayMs >= deadline) break;
      try { await sleep(delayMs, undefined, { signal }); } catch { break; }
    }
  }

  throw new GooglePlayBillingVerifyError(
    "Google API network request failed",
    "GOOGLE_API_NETWORK_ERROR",
    {
      proxyEnabled: Boolean(config.apiProxyUrl),
      cause: describeNetworkError(lastError),
      attempts,
    }
  );
}

function getProxyDispatcher(rawProxyUrl: string, connectTimeoutMs: number): ProxyAgent {
  const cacheKey = `${rawProxyUrl}\n${connectTimeoutMs}`;
  if (cachedProxy?.key === cacheKey) return cachedProxy.dispatcher;

  let parsed: URL;
  try {
    parsed = new URL(rawProxyUrl);
  } catch {
    throw new GooglePlayBillingConfigError("GOOGLE_API_PROXY_URL must be a valid URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new GooglePlayBillingConfigError("GOOGLE_API_PROXY_URL must use http or https");
  }
  if (!parsed.hostname || !parsed.port) {
    throw new GooglePlayBillingConfigError("GOOGLE_API_PROXY_URL must include a host and port");
  }
  if (!parsed.username || !parsed.password) {
    throw new GooglePlayBillingConfigError("GOOGLE_API_PROXY_URL must include username and password authentication");
  }

  let username: string;
  let password: string;
  try {
    username = decodeURIComponent(parsed.username);
    password = decodeURIComponent(parsed.password);
  } catch {
    throw new GooglePlayBillingConfigError(
      "GOOGLE_API_PROXY_URL username and password must be URL-encoded"
    );
  }
  parsed.username = "";
  parsed.password = "";
  const dispatcher = new ProxyAgent({
    uri: parsed.toString(),
    token: `Basic ${Buffer.from(`${username}:${password}`, "utf8").toString("base64")}`,
    connectTimeout: connectTimeoutMs,
  });
  cachedProxy = { key: cacheKey, dispatcher };
  return dispatcher;
}

function resetProxyDispatcher(): void {
  const dispatcher = cachedProxy?.dispatcher;
  cachedProxy = null;
  if (dispatcher) void dispatcher.close().catch(() => undefined);
}

function retryAfterMs(value: string | null): number {
  if (!value) return 0;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1_000);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : 0;
}

function describeNetworkError(error: unknown): string {
  if (!(error instanceof Error)) return String(error).slice(0, 200);
  const cause = error.cause;
  if (cause && typeof cause === "object" && "code" in cause) {
    return String((cause as { code?: unknown }).code).slice(0, 200);
  }
  return error.name.slice(0, 200);
}
