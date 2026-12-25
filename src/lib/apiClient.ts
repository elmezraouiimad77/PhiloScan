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
