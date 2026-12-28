/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PLACEHOLDER_HMAC_SECRET,
  shouldBypassMissingAppCheckHeader,
} from '../src/server/deploymentConfig';
import { getAnalysisHmacKey } from '../src/server/canonicalSigning';
import {
  fetchFirestoreDocWithToken,
  getFirebaseRuntimeConfig,
} from '../src/server/firestoreRestClient';

test('getAnalysisHmacKey rejects placeholder secret and fails closed in production', () => {
  const placeholderProdEnv: NodeJS.ProcessEnv = {
    NODE_ENV: 'production',
    ANALYSIS_HMAC_SECRET: PLACEHOLDER_HMAC_SECRET,
  };
  assert.throws(() => getAnalysisHmacKey(placeholderProdEnv), /ANALYSIS_HMAC_SECRET is required/);

  const missingProdEnv: NodeJS.ProcessEnv = {
    NODE_ENV: 'production',
  };
  assert.throws(() => getAnalysisHmacKey(missingProdEnv), /ANALYSIS_HMAC_SECRET is required/);

  const shortProdEnv: NodeJS.ProcessEnv = {
    NODE_ENV: 'production',
    ANALYSIS_HMAC_SECRET: 'too_short_123',
  };
  assert.throws(() => getAnalysisHmacKey(shortProdEnv), /ANALYSIS_HMAC_SECRET is required/);

  // Non-production never returns the literal placeholder string as the HMAC signing key
  const placeholderDevKey = getAnalysisHmacKey({
    NODE_ENV: 'development',
    ANALYSIS_HMAC_SECRET: PLACEHOLDER_HMAC_SECRET,
  });
  assert.notEqual(placeholderDevKey, PLACEHOLDER_HMAC_SECRET);
  assert.ok(placeholderDevKey.length >= 32);

  // Valid mock secret is returned verbatim in both environments
  const validMockSecret = 'LocalTestOnlyMockSecret_1234567890';
  assert.equal(
    getAnalysisHmacKey({ NODE_ENV: 'production', ANALYSIS_HMAC_SECRET: validMockSecret }),
    validMockSecret
  );
  assert.equal(
    getAnalysisHmacKey({ NODE_ENV: 'development', ANALYSIS_HMAC_SECRET: validMockSecret }),
    validMockSecret
  );
});

test('shouldBypassMissingAppCheckHeader respects ALLOW_MISSING_APP_CHECK_IN_DEV and REQUIRE_APP_CHECK', () => {
  // REQUIRE_APP_CHECK="true" always blocks missing headers even when dev bypass is true
  assert.equal(
    shouldBypassMissingAppCheckHeader({
      REQUIRE_APP_CHECK: 'true',
      ALLOW_MISSING_APP_CHECK_IN_DEV: 'true',
    }),
    false
  );

  // ALLOW_MISSING_APP_CHECK_IN_DEV="false" blocks missing headers even when REQUIRE_APP_CHECK="false"
  assert.equal(
    shouldBypassMissingAppCheckHeader({
      REQUIRE_APP_CHECK: 'false',
      ALLOW_MISSING_APP_CHECK_IN_DEV: 'false',
    }),
    false
  );

  // Explicit REQUIRE_APP_CHECK="false" without ALLOW_MISSING_APP_CHECK_IN_DEV="false" allows bypass
  assert.equal(
    shouldBypassMissingAppCheckHeader({
      REQUIRE_APP_CHECK: 'false',
      ALLOW_MISSING_APP_CHECK_IN_DEV: 'true',
    }),
    true
  );

  // Unset flags bypass only when no site key is configured
  assert.equal(shouldBypassMissingAppCheckHeader({}, ''), true);
  assert.equal(shouldBypassMissingAppCheckHeader({}, 'site-key-configured'), false);
  assert.equal(
    shouldBypassMissingAppCheckHeader({ VITE_FIREBASE_APP_CHECK_SITE_KEY: 'env-site-key' }, ''),
    false
  );
});

test('getFirebaseRuntimeConfig isolates emulator host routing from production IDs', () => {
  // Default emulator resolution without explicit project/db env uses demo + (default)
  const defaultEmu = getFirebaseRuntimeConfig({
    FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
  });
  assert.deepEqual(defaultEmu, {
    projectId: 'demo-philoscan-rules',
    firestoreDatabaseId: '(default)',
  });

  // Explicit emulator project/db overrides bundled config
  const explicitEmu = getFirebaseRuntimeConfig({
    FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
    FIREBASE_PROJECT_ID: 'demo-custom-project',
    FIRESTORE_DATABASE_ID: 'test-db',
  });
  assert.deepEqual(explicitEmu, {
    projectId: 'demo-custom-project',
    firestoreDatabaseId: 'test-db',
  });

  // GCLOUD_PROJECT is honored when FIREBASE_PROJECT_ID is unset
  const gcloudEmu = getFirebaseRuntimeConfig({
    FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
    GCLOUD_PROJECT: 'demo-gcloud-emu',
  });
  assert.deepEqual(gcloudEmu, {
    projectId: 'demo-gcloud-emu',
    firestoreDatabaseId: '(default)',
  });

  // Production project ID is strictly refused when FIRESTORE_EMULATOR_HOST is set
  assert.throws(
    () =>
      getFirebaseRuntimeConfig({
        FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
        FIREBASE_PROJECT_ID: 'project-ae3ca3a5-d34f-42a5-a4a',
      }),
    /Refusing to route FIRESTORE_EMULATOR_HOST/
  );
});

test('fetchFirestoreDocWithToken targets emulator demo project and (default) database when emulator host is set', async () => {
  const prevEmu = process.env.FIRESTORE_EMULATOR_HOST;
  const prevProject = process.env.FIREBASE_PROJECT_ID;
  const prevDb = process.env.FIRESTORE_DATABASE_ID;
  let capturedUrl = '';

  process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
  process.env.FIREBASE_PROJECT_ID = 'demo-philoscan-rules';
  delete process.env.FIRESTORE_DATABASE_ID;

  try {
    const res = await fetchFirestoreDocWithToken(
      'teachers/uid_1',
      'mock-id-token',
      async (url) => {
        capturedUrl = String(url);
        return new Response(
          JSON.stringify({ fields: { isDisabled: { booleanValue: false } } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
    );
    assert.equal(res.ok, true);
    assert.equal(
      capturedUrl,
      'http://127.0.0.1:8080/v1/projects/demo-philoscan-rules/databases/(default)/documents/teachers/uid_1'
    );
  } finally {
    if (prevEmu === undefined) delete process.env.FIRESTORE_EMULATOR_HOST;
    else process.env.FIRESTORE_EMULATOR_HOST = prevEmu;
    if (prevProject === undefined) delete process.env.FIREBASE_PROJECT_ID;
    else process.env.FIREBASE_PROJECT_ID = prevProject;
    if (prevDb === undefined) delete process.env.FIRESTORE_DATABASE_ID;
    else process.env.FIRESTORE_DATABASE_ID = prevDb;
  }
});
