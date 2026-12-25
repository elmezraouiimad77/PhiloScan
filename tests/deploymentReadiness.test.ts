import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSecurityHeaders,
  isOriginAllowedByCors,
  isPersistentHmacSecretConfigured,
  parseAllowedCorsOrigins,
} from '../src/server/deploymentConfig';
import { resolveApiUrl } from '../src/lib/apiClient';

describe('deploymentReadiness', () => {
  it('builds baseline security headers safely without breaking iframe previews', () => {
    const devHeaders = buildSecurityHeaders({ includeHsts: false });
    assert.equal(devHeaders['X-Content-Type-Options'], 'nosniff');
    assert.equal(devHeaders['Referrer-Policy'], 'strict-origin-when-cross-origin');
    assert.equal(devHeaders['X-Frame-Options'], undefined);
    assert.equal(devHeaders['Strict-Transport-Security'], undefined);

    const prodHeaders = buildSecurityHeaders({ includeHsts: true });
    assert.equal(prodHeaders['Strict-Transport-Security'], 'max-age=31536000; includeSubDomains');
  });

  it('parses CORS allowlist strictly and rejects wildcards and malformed origins', () => {
    const parsed = parseAllowedCorsOrigins(
      'https://project-ae3ca3a5-d34f-42a5-a4a.web.app/, *, javascript:alert(1), https://philoscan.onrender.com'
    );
    assert.deepEqual(parsed, [
      'https://project-ae3ca3a5-d34f-42a5-a4a.web.app',
      'https://philoscan.onrender.com',
    ]);

    assert.equal(
      isOriginAllowedByCors('https://project-ae3ca3a5-d34f-42a5-a4a.web.app', parsed, 'philoscan.onrender.com'),
      true
    );
    assert.equal(
      isOriginAllowedByCors('https://philoscan.ai.studio', [], 'philoscan.ai.studio'),
      true
    );
    assert.equal(
      isOriginAllowedByCors('https://evil.example.com', parsed, 'philoscan.onrender.com'),
      false
    );
    assert.equal(isOriginAllowedByCors('null', parsed, 'philoscan.onrender.com'), false);
  });

  it('resolves API URLs cleanly for same-origin and split hosting', () => {
    assert.equal(resolveApiUrl('/api/health', ''), '/api/health');
    assert.equal(resolveApiUrl('api/health', ''), '/api/health');
    assert.equal(
      resolveApiUrl('/api/health', 'https://philoscan.onrender.com///'),
      'https://philoscan.onrender.com/api/health'
    );
  });

  it('detects persistent vs placeholder HMAC secrets safely', () => {
    assert.equal(isPersistentHmacSecretConfigured({}), false);
    assert.equal(
      isPersistentHmacSecretConfigured({ ANALYSIS_HMAC_SECRET: 'REPLACE_WITH_LONG_RANDOM_HMAC_SECRET' }),
      false
    );
    assert.equal(isPersistentHmacSecretConfigured({ ANALYSIS_HMAC_SECRET: 'short' }), false);
    assert.equal(
      isPersistentHmacSecretConfigured({ ANALYSIS_HMAC_SECRET: 'a1b2c3d4e5f6g7h8i9j0' }),
      true
    );
  });
});
