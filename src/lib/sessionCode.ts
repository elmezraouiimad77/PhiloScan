/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

const ARABIC_INDIC_DIGITS = '٠١٢٣٤٥٦٧٨٩';
const EASTERN_ARABIC_DIGITS = '۰۱۲۳۴۵۶۷۸۹';

/**
 * Converts Arabic/Persian numerals to ASCII digits and strips invisible RTL/LTR/BOM markers.
 */
export function normalizeArabicNumeralsAndMarks(raw: string): string {
  let out = '';
  for (const ch of String(raw || '')) {
    const arIdx = ARABIC_INDIC_DIGITS.indexOf(ch);
    if (arIdx !== -1) {
      out += String(arIdx);
      continue;
    }
    const faIdx = EASTERN_ARABIC_DIGITS.indexOf(ch);
    if (faIdx !== -1) {
      out += String(faIdx);
      continue;
    }
    if (/[\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/.test(ch)) {
      continue;
    }
    out += ch;
  }
  return out;
}

/**
 * Normalizes a manually entered session code OR a full pasted `/session/...` link.
 */
export function normalizeSessionCodeInput(raw: string): string {
  let text = normalizeArabicNumeralsAndMarks(raw).trim();
  if (!text) return '';

  try {
    text = decodeURIComponent(text);
  } catch {
    // Keep raw if malformed percent encoding
  }

  // Extract session ID if user pasted a full URL or path containing /session/
  const sessionPathMatch = text.match(/(?:#\/|\/)session\/([^?#\s/]+)/i);
  if (sessionPathMatch && sessionPathMatch[1]) {
    text = sessionPathMatch[1];
  } else {
    // Strip trailing query/hash/slashes if someone copied a partial URL segment
    text = text.split(/[?#]/)[0].replace(/^\/+|\/+$/g, '');
  }

  text = text.trim().toUpperCase();
  if (!text) return '';

  // Normalize PS separator variants: "PS S8TYV8", "PS_S8TYV8", "PS–S8TYV8", "PS—S8TYV8" -> "PS-S8TYV8"
  text = text.replace(/^PS[\s_–—-]+([A-Z0-9_-]+)$/i, 'PS-$1');
  // Normalize "PSS8TYV8" (8-char starting with PS followed by 6 alphanumerics) -> "PS-S8TYV8"
  if (/^PS[A-Z0-9]{6}$/.test(text)) {
    text = `PS-${text.slice(2)}`;
  }

  return text.replace(/\s+/g, '');
}

/**
 * Builds ordered lookup candidates from user input.
 * For example: "s8tyv8" -> ["S8TYV8", "PS-S8TYV8"].
 */
export function buildSessionCodeCandidates(raw: string): string[] {
  const primary = normalizeSessionCodeInput(raw);
  if (!primary) return [];

  const candidates = [primary];
  if (!primary.startsWith('PS-') && /^[A-Z0-9]{4,8}$/.test(primary)) {
    candidates.push(`PS-${primary}`);
  }
  return Array.from(new Set(candidates));
}

/**
 * Extracts and normalizes a session ID from `window.location.pathname` or `window.location.hash`.
 */
export function extractSessionIdFromUrl(pathname: string, hash: string): string {
  const path = String(pathname || '');
  if (path.startsWith('/session/')) {
    return normalizeSessionCodeInput(path);
  }
  const h = String(hash || '');
  if (h.startsWith('#/session/')) {
    return normalizeSessionCodeInput(h);
  }
  return '';
}
