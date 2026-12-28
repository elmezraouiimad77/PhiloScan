/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Resolves an API path against an optional VITE_API_BASE_URL for split hosting
 * (e.g. Firebase Hosting Spark frontend + Render Free backend).
 * Defaults to relative same-origin paths when VITE_API_BASE_URL is unset.
 */
export function resolveApiUrl(path: string, baseOverride?: string): string {
  const cleanPath = path.startsWith('/') ? path : `/${path}`;
  const rawBase =
    baseOverride !== undefined
      ? baseOverride
      : typeof import.meta !== 'undefined' && (import.meta as any).env?.VITE_API_BASE_URL
      ? String((import.meta as any).env.VITE_API_BASE_URL)
      : '';

  const trimmedBase = String(rawBase || '').trim().replace(/\/+$/, '');
  if (!trimmedBase) {
    return cleanPath;
  }
  return `${trimmedBase}${cleanPath}`;
}

/**
 * Determines whether the frontend should open an authenticated SSE stream to the backend.
 * In split-hosting deployments (VITE_API_BASE_URL configured for stateless Cloudflare Workers),
 * cross-isolate SSE cannot fan out submission events, so Firestore onSnapshot is used as the
 * primary realtime channel unless VITE_ENABLE_SSE="true" is explicitly configured.
 */
export function shouldUseServerSseStream(options?: {
  apiBaseUrl?: string;
  enableSseFlag?: string;
}): boolean {
  const env = typeof import.meta !== 'undefined' ? (import.meta as any).env : undefined;
  const rawFlag =
    options?.enableSseFlag !== undefined
      ? options.enableSseFlag
      : env?.VITE_ENABLE_SSE !== undefined
      ? String(env.VITE_ENABLE_SSE)
      : '';
  const flag = String(rawFlag || '').trim().toLowerCase();
  if (flag === 'false' || flag === '0') return false;
  if (flag === 'true' || flag === '1') return true;

  const rawBase =
    options?.apiBaseUrl !== undefined
      ? options.apiBaseUrl
      : env?.VITE_API_BASE_URL !== undefined
      ? String(env.VITE_API_BASE_URL)
      : '';
  return String(rawBase || '').trim() === '';
}

