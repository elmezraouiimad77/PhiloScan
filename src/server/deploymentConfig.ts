/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

export interface SecurityHeadersConfig {
  includeHsts: boolean;
}

/**
 * Pure helper returning safe baseline HTTP security headers.
 * Intentionally omits X-Frame-Options so AI Studio preview iframes continue to render.
 */
export function buildSecurityHeaders(config: SecurityHeadersConfig): Record<string, string> {
  const headers: Record<string, string> = {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    'X-DNS-Prefetch-Control': 'off',
  };
  if (config.includeHsts) {
    headers['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains';
  }
  return headers;
}

/**
 * Parses a comma-separated list of allowed CORS origins.
 * Wildcards ("*") and non-HTTP(S) schemes are strictly rejected.
 */
export function parseAllowedCorsOrigins(raw: string | undefined): string[] {
  if (!raw || typeof raw !== 'string') return [];
  const seen = new Set<string>();
  for (const part of raw.split(',')) {
    const trimmed = part.trim().replace(/\/+$/, '');
    if (!trimmed || trimmed === '*') continue;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') continue;
      seen.add(parsed.origin);
    } catch {
      // Ignore malformed origin entries safely
    }
  }
  return Array.from(seen);
}

/**
 * Checks whether an incoming Origin header is permitted by the configured allowlist.
 * Never returns true for wildcard matching or malformed URLs.
 */
export function isOriginAllowedByCors(
  origin: string | undefined,
  allowedOrigins: string[],
  requestHost?: string
): boolean {
  if (!origin || typeof origin !== 'string') return false;
  const cleanOrigin = origin.trim().replace(/\/+$/, '');
  if (!cleanOrigin || cleanOrigin === 'null') return false;

  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(cleanOrigin);
    if (parsedOrigin.protocol !== 'https:' && parsedOrigin.protocol !== 'http:') {
      return false;
    }
  } catch {
    return false;
  }

  // Always allow exact same-host origin
  if (requestHost) {
    const normalizedHost = requestHost.trim().toLowerCase();
    if (parsedOrigin.host.toLowerCase() === normalizedHost) {
      return true;
    }
  }

  return allowedOrigins.includes(parsedOrigin.origin);
}

export const PLACEHOLDER_HMAC_SECRET = 'REPLACE_WITH_LONG_RANDOM_HMAC_SECRET';

export function isPersistentHmacSecretConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  const analysisSecret = String(env.ANALYSIS_HMAC_SECRET || '').trim();
  const tokenSecret = String(env.AUTH_TOKEN_SECRET || '').trim();
  const candidate = analysisSecret || tokenSecret;
  if (!candidate) return false;
  if (candidate === PLACEHOLDER_HMAC_SECRET) return false;
  return candidate.length >= 16;
}

/**
 * Determines whether a completely absent X-Firebase-AppCheck header may bypass verification.
 * Both REQUIRE_APP_CHECK="true" and ALLOW_MISSING_APP_CHECK_IN_DEV="false" strictly fail closed.
 * Non-empty malformed tokens are always verified and never governed by this helper.
 */
export function shouldBypassMissingAppCheckHeader(
  env: NodeJS.ProcessEnv = process.env,
  configuredSiteKey?: string
): boolean {
  if (env.REQUIRE_APP_CHECK === 'true') return false;
  if (env.ALLOW_MISSING_APP_CHECK_IN_DEV === 'false') return false;
  if (env.REQUIRE_APP_CHECK === 'false') return true;
  const siteKey =
    String(env.VITE_FIREBASE_APP_CHECK_SITE_KEY || '').trim() ||
    String(configuredSiteKey || '').trim();
  return !siteKey;
}
