import { DEFAULT_MAX_RESPONSE_BYTES, DEFAULT_RATE_LIMIT_WAIT_MS } from "./client.js";

export interface OpenArchiverConfig {
  /** Effective API base, e.g. https://host/api/v1 (no trailing slash). */
  apiBase: string;
  apiKey: string;
  /** Request timeout in milliseconds. */
  timeoutMs: number;
  /** Upper bound for one response body in bytes. */
  maxResponseBytes: number;
  /** Total wait per request while OpenArchiver answers 429 (0 = no retries). */
  rateLimitWaitMs: number;
}

/**
 * Normalize a configured base URL to the effective API base.
 * - strips trailing slashes
 * - appends `/api/v1` unless an `/api/v<n>` suffix is already present
 */
export function normalizeApiBase(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (!trimmed) {
    throw new Error("OPENARCHIVER_BASE_URL is empty");
  }
  return /\/api\/v\d+$/.test(trimmed) ? trimmed : `${trimmed}/api/v1`;
}

/**
 * Load and validate configuration from the environment.
 * Throws with an actionable message when something is missing.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): OpenArchiverConfig {
  const baseUrl = env.OPENARCHIVER_BASE_URL?.trim();
  const apiKey = env.OPENARCHIVER_API_KEY?.trim();

  if (!baseUrl) {
    throw new Error(
      "OPENARCHIVER_BASE_URL is not set. Set it to your OpenArchiver instance URL, e.g. https://openarchiver.example.com",
    );
  }
  if (!apiKey) {
    throw new Error(
      "OPENARCHIVER_API_KEY is not set. Create an API key in OpenArchiver with search:archive and read:archive permissions.",
    );
  }

  const timeoutMs = Number.parseInt(env.OPENARCHIVER_TIMEOUT_MS ?? "", 10);
  const maxResponseBytes = Number.parseInt(env.OPENARCHIVER_MAX_RESPONSE_BYTES ?? "", 10);
  const rateLimitWaitMs = Number.parseInt(env.OPENARCHIVER_RATE_LIMIT_WAIT_MS ?? "", 10);

  return {
    apiBase: normalizeApiBase(baseUrl),
    apiKey,
    timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 30_000,
    maxResponseBytes:
      Number.isSafeInteger(maxResponseBytes) && maxResponseBytes > 0
        ? maxResponseBytes
        : DEFAULT_MAX_RESPONSE_BYTES,
    rateLimitWaitMs:
      Number.isSafeInteger(rateLimitWaitMs) && rateLimitWaitMs >= 0 ? rateLimitWaitMs : DEFAULT_RATE_LIMIT_WAIT_MS,
  };
}
