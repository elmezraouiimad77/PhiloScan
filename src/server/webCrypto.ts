/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Runtime-agnostic Web Crypto utilities compatible with Cloudflare Workers Free
 * (stays well below the 10ms CPU limit) and Node.js 20+.
 * Intentionally avoids node:crypto, Buffer, fs, and X.509 PEM parsing.
 */

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

export function hexToBytes(hex: string): Uint8Array | null {
  if (!hex || typeof hex !== 'string' || hex.length % 2 !== 0) return null;
  if (!/^[a-fA-F0-9]+$/.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) {
    out[i / 2] = parseInt(hex.slice(i, i + 2), 16);
  }
  return out;
}

export function base64UrlToBytes(input: string): Uint8Array {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/').padEnd(
    Math.ceil(input.length / 4) * 4,
    '='
  );
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length === 0 || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

export function timingSafeEqualHex(a: string, b: string): boolean {
  const ab = hexToBytes(a);
  const bb = hexToBytes(b);
  if (!ab || !bb) return false;
  return timingSafeEqualBytes(ab, bb);
}

/**
 * Deterministic canonical JSON serialization matching src/server/canonicalSigning.ts.
 */
export function canonicalJsonWeb(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return 'null';
    return Object.is(value, -0) ? '0' : JSON.stringify(value);
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'bigint') return JSON.stringify(value.toString());
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? 'null' : canonicalJsonWeb(item))).join(',')}]`;
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const sortedKeys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined && typeof obj[k] !== 'function' && typeof obj[k] !== 'symbol')
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${sortedKeys.map((k) => `${JSON.stringify(k)}:${canonicalJsonWeb(obj[k])}`).join(',')}}`;
  }
  return 'null';
}

export async function sha256HexWeb(value: unknown): Promise<string> {
  const serialized = typeof value === 'string' ? value : canonicalJsonWeb(value);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', textEncoder.encode(serialized));
  return bytesToHex(new Uint8Array(digest));
}

export async function hmacSha256HexWeb(secret: string, message: string): Promise<string> {
  const key = await globalThis.crypto.subtle.importKey(
    'raw',
    textEncoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await globalThis.crypto.subtle.sign('HMAC', key, textEncoder.encode(message));
  return bytesToHex(new Uint8Array(sig));
}

export async function verifyHmacSha256HexWeb(
  secret: string,
  message: string,
  candidateHex: string
): Promise<boolean> {
  const expectedHex = await hmacSha256HexWeb(secret, message);
  return timingSafeEqualHex(candidateHex, expectedHex);
}

export interface DecodedJwtWeb {
  header: Record<string, any>;
  payload: Record<string, any>;
  signingInput: string;
  signatureB64Url: string;
}

export function decodeJwtPartsWeb(token: string): DecodedJwtWeb | null {
  if (!token || typeof token !== 'string') return null;
  const parts = token.trim().split('.');
  if (parts.length !== 3) return null;
  try {
    const header = JSON.parse(textDecoder.decode(base64UrlToBytes(parts[0])));
    const payload = JSON.parse(textDecoder.decode(base64UrlToBytes(parts[1])));
    if (!header || typeof header !== 'object' || !payload || typeof payload !== 'object') {
      return null;
    }
    return {
      header,
      payload,
      signingInput: `${parts[0]}.${parts[1]}`,
      signatureB64Url: parts[2],
    };
  } catch {
    return null;
  }
}

export async function verifyRs256JwkWeb(
  signingInput: string,
  signatureB64Url: string,
  jwk: JsonWebKey
): Promise<boolean> {
  try {
    const key = await globalThis.crypto.subtle.importKey(
      'jwk',
      jwk,
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify']
    );
    const sigBytes = base64UrlToBytes(signatureB64Url);
    return await globalThis.crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5',
      key,
      sigBytes.buffer as ArrayBuffer,
      textEncoder.encode(signingInput)
    );
  } catch {
    return false;
  }
}

const jwkMemoryCache = new Map<string, { keys: JsonWebKey[]; expiresAt: number }>();

function parseMaxAgeMs(cacheControlHeader: string | null): number {
  if (!cacheControlHeader) return 5 * 60 * 1000;
  const match = cacheControlHeader.match(/max-age=(\d+)/i);
  if (!match) return 5 * 60 * 1000;
  const sec = Number(match[1]);
  if (!Number.isFinite(sec) || sec <= 0) return 60 * 1000;
  return Math.min(sec, 6 * 3600) * 1000;
}

export async function fetchJwkSetWeb(
  jwksUrl: string,
  fetchImpl: typeof fetch = fetch,
  nowMs = Date.now()
): Promise<JsonWebKey[]> {
  const cached = jwkMemoryCache.get(jwksUrl);
  if (cached && cached.expiresAt > nowMs) {
    return cached.keys;
  }

  const resp = await fetchImpl(jwksUrl);
  if (!resp.ok) {
    throw new Error(`Failed to fetch JWKS (${resp.status}) from ${jwksUrl}`);
  }
  const body = (await resp.json()) as { keys?: JsonWebKey[] };
  if (!Array.isArray(body?.keys) || body.keys.length === 0) {
    throw new Error(`JWKS response contained no keys from ${jwksUrl}`);
  }
  const expiresAt = nowMs + parseMaxAgeMs(resp.headers.get('cache-control'));
  jwkMemoryCache.set(jwksUrl, { keys: body.keys, expiresAt });
  return body.keys;
}

export const FIREBASE_AUTH_JWKS_URL =
  'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
export const FIREBASE_APPCHECK_JWKS_URL = 'https://firebaseappcheck.googleapis.com/v1/jwks';

export interface VerifyJwtViaJwkResult {
  valid: boolean;
  payload?: Record<string, any>;
  error?: string;
}

/**
 * Verifies a Firebase Auth ID token using Google's JWK endpoint + Web Crypto API.
 * Avoids X.509 PEM parsing to stay within Cloudflare Workers Free CPU budget.
 */
export async function verifyFirebaseIdTokenViaJwkWeb(params: {
  token: string;
  projectId: string;
  fetchImpl?: typeof fetch;
  jwksOverride?: JsonWebKey[];
  nowSeconds?: number;
}): Promise<VerifyJwtViaJwkResult> {
  const decoded = decodeJwtPartsWeb(params.token);
  if (!decoded) return { valid: false, error: 'malformed_jwt' };
  const { header, payload, signingInput, signatureB64Url } = decoded;
  if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid) {
    return { valid: false, error: 'invalid_header' };
  }

  const expectedIss = `https://securetoken.google.com/${params.projectId}`;
  const nowSec = params.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (payload.iss !== expectedIss) return { valid: false, error: 'invalid_issuer' };
  if (payload.aud !== params.projectId) return { valid: false, error: 'invalid_audience' };
  if (typeof payload.sub !== 'string' || payload.sub.length === 0 || payload.sub.length > 128) {
    return { valid: false, error: 'invalid_subject' };
  }
  if (typeof payload.exp !== 'number' || payload.exp <= nowSec) {
    return { valid: false, error: 'token_expired' };
  }
  if (typeof payload.iat !== 'number' || payload.iat > nowSec + 60) {
    return { valid: false, error: 'invalid_iat' };
  }

  const keys =
    params.jwksOverride ?? (await fetchJwkSetWeb(FIREBASE_AUTH_JWKS_URL, params.fetchImpl));
  const match = keys.find((k) => (k as any).kid === header.kid);
  if (!match) return { valid: false, error: 'unknown_kid' };

  const ok = await verifyRs256JwkWeb(signingInput, signatureB64Url, match);
  if (!ok) return { valid: false, error: 'invalid_signature' };
  return { valid: true, payload };
}

/**
 * Verifies a Firebase App Check token using App Check JWKS + Web Crypto API.
 */
export async function verifyAppCheckTokenViaJwkWeb(params: {
  token: string;
  projectNumberOrId: string;
  fetchImpl?: typeof fetch;
  jwksOverride?: JsonWebKey[];
  nowSeconds?: number;
}): Promise<VerifyJwtViaJwkResult> {
  const decoded = decodeJwtPartsWeb(params.token);
  if (!decoded) return { valid: false, error: 'malformed_jwt' };
  const { header, payload, signingInput, signatureB64Url } = decoded;
  if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid) {
    return { valid: false, error: 'invalid_header' };
  }

  const nowSec = params.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== 'number' || payload.exp <= nowSec) {
    return { valid: false, error: 'token_expired' };
  }
  if (typeof payload.iat !== 'number' || payload.iat > nowSec + 60) {
    return { valid: false, error: 'invalid_iat' };
  }
  const iss = String(payload.iss || '');
  if (!iss.startsWith('https://firebaseappcheck.googleapis.com/')) {
    return { valid: false, error: 'invalid_issuer' };
  }
  const audList = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  const expectedProject = params.projectNumberOrId.trim();
  const audMatches = audList.some(
    (entry) =>
      typeof entry === 'string' &&
      (entry === `projects/${expectedProject}` || entry.endsWith(`/${expectedProject}`))
  );
  if (!audMatches) return { valid: false, error: 'invalid_audience' };

  const keys =
    params.jwksOverride ?? (await fetchJwkSetWeb(FIREBASE_APPCHECK_JWKS_URL, params.fetchImpl));
  const match = keys.find((k) => (k as any).kid === header.kid);
  if (!match) return { valid: false, error: 'unknown_kid' };

  const ok = await verifyRs256JwkWeb(signingInput, signatureB64Url, match);
  if (!ok) return { valid: false, error: 'invalid_signature' };
  return { valid: true, payload };
}
