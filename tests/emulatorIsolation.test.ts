/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * STATIC / MOCK ISOLATION GUARD TESTS (NOT Firestore Emulator tests).
 * Verifies fail-closed guards in tests/helpers/emulatorIsolation.ts prevent any
 * connection to production Firebase project/database endpoints.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {
  DEMO_PROJECT_ID,
  EXPECTED_DRAFT_RULES_SHA256,
  EXPECTED_PROD_DATABASE_ID,
  assertDemoProjectId,
  assertDraftRulesFile,
  assertEmulatorReachable,
  assertLoopbackEmulatorHost,
  assertNamedProdDatabaseConfigured,
  readProductionConfigSummary,
} from './helpers/emulatorIsolation';

test('C1.4.1 Guard [1]: assertLoopbackEmulatorHost accepts only loopback host:port endpoints', () => {
  assert.deepEqual(assertLoopbackEmulatorHost('127.0.0.1:8080'), {
    host: '127.0.0.1',
    port: 8080,
  });
  assert.deepEqual(assertLoopbackEmulatorHost('localhost:8080'), {
    host: 'localhost',
    port: 8080,
  });
  assert.deepEqual(assertLoopbackEmulatorHost('[::1]:8080'), {
    host: '::1',
    port: 8080,
  });

  assert.throws(() => assertLoopbackEmulatorHost(undefined), /not set/i);
  assert.throws(() => assertLoopbackEmulatorHost(''), /not set/i);
  assert.throws(() => assertLoopbackEmulatorHost('firestore.googleapis.com:443'), /Non-loopback/i);
  assert.throws(() => assertLoopbackEmulatorHost('10.0.0.5:8080'), /Non-loopback/i);
  assert.throws(() => assertLoopbackEmulatorHost('0.0.0.0:8080'), /Non-loopback/i);
  assert.throws(() => assertLoopbackEmulatorHost('localhost'), /Invalid/i);
  assert.throws(() => assertLoopbackEmulatorHost('localhost:abc'), /Invalid emulator port/i);
  assert.throws(() => assertLoopbackEmulatorHost('localhost:99999'), /out of range/i);
});

test('C1.4.1 Guard [2]: assertDemoProjectId blocks production projectId and env leaks', () => {
  const prod = readProductionConfigSummary();
  assert.doesNotThrow(() => assertDemoProjectId(DEMO_PROJECT_ID, {}));
  assert.throws(() => assertDemoProjectId(prod.projectId, {}), /production projectId/i);
  assert.throws(() => assertDemoProjectId('other-project', {}), /demo-philoscan-rules/i);
  assert.throws(() => assertDemoProjectId('demo-other', {}), /demo-philoscan-rules/i);
  assert.throws(() => assertDemoProjectId('', {}), /empty/i);

  assert.throws(
    () => assertDemoProjectId(DEMO_PROJECT_ID, { GCLOUD_PROJECT: prod.projectId }),
    /GCLOUD_PROJECT/i
  );
  assert.throws(
    () => assertDemoProjectId(DEMO_PROJECT_ID, { GOOGLE_CLOUD_PROJECT: prod.projectId }),
    /GOOGLE_CLOUD_PROJECT/i
  );
  assert.throws(
    () => assertDemoProjectId(DEMO_PROJECT_ID, { FIREBASE_PROJECT_ID: prod.projectId }),
    /FIREBASE_PROJECT_ID/i
  );
  assert.throws(
    () =>
      assertDemoProjectId(DEMO_PROJECT_ID, {
        FIREBASE_CONFIG: JSON.stringify({ projectId: prod.projectId }),
      }),
    /FIREBASE_CONFIG/i
  );
});

test('C1.4.1 Guard [3]: assertDraftRulesFile enforces DRAFT_firestore.rules and pinned SHA-256', () => {
  const draftPath = path.resolve(process.cwd(), 'DRAFT_firestore.rules');
  const prodRulesPath = path.resolve(process.cwd(), 'firestore.rules');
  const text = assertDraftRulesFile(draftPath);
  assert.ok(text.includes("rules_version = '2';"));
  assert.throws(() => assertDraftRulesFile(prodRulesPath), /DRAFT_firestore\.rules/);
  assert.throws(
    () => assertDraftRulesFile(draftPath, '0'.repeat(64)),
    /SHA-256 mismatch/i
  );
  assert.equal(EXPECTED_DRAFT_RULES_SHA256.length, 64);
});

test('C1.4.1 Guard [4]: assertNamedProdDatabaseConfigured confirms production named DB ID is preserved', () => {
  const dbId = assertNamedProdDatabaseConfigured();
  assert.equal(dbId, EXPECTED_PROD_DATABASE_ID);
  assert.notEqual(dbId, '(default)');
});

test('C1.4.1 Guard [5]: assertEmulatorReachable fails closed on closed loopback port', async () => {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as net.AddressInfo;
  const closedPort = address.port;
  await new Promise<void>((resolve) => server.close(() => resolve()));

  await assert.rejects(
    () => assertEmulatorReachable({ host: '127.0.0.1', port: closedPort }, 500),
    /not reachable/i
  );
});

test('C1.4.1 Guard [6]: Emulator test files contain zero references to production projectId', () => {
  const prod = readProductionConfigSummary();
  const files = [
    'tests/firestore.rules.test.ts',
    'tests/phase2b1.firestoreSync.test.ts',
    'tests/phase2b2.submissions.test.ts',
    'tests/answerIntegrity.test.ts',
  ];
  for (const rel of files) {
    const content = fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');
    assert.ok(
      !content.includes(prod.projectId),
      `${rel} must NOT reference production projectId "${prod.projectId}"`
    );
    assert.ok(
      content.includes('createIsolatedEmulatorEnv'),
      `${rel} must initialize Firestore Emulator via createIsolatedEmulatorEnv`
    );
  }
});
