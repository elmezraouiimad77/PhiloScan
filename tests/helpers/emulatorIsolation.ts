/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';

export const DEMO_PROJECT_ID = 'demo-philoscan-rules';
export const EXPECTED_DRAFT_RULES_SHA256 =
  '078eff0dc7d4d43fa33b5ea9ee918bb5f218ff8b7d47895a69e39c991f5c70ba';
export const EXPECTED_PROD_DATABASE_ID =
  'ai-studio-d15e3b81-015e-4e2a-bd5c-ec61f18d0bde';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

export interface EmulatorEndpoint {
  host: string;
  port: number;
}

export interface ProductionFirebaseConfigSummary {
  projectId: string;
  firestoreDatabaseId: string;
}

export function readProductionConfigSummary(
  cwd = process.cwd()
): ProductionFirebaseConfigSummary {
  const configPath = path.resolve(cwd, 'firebase-applet-config.json');
  const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const projectId = String(raw?.projectId || '').trim();
  const firestoreDatabaseId = String(raw?.firestoreDatabaseId || '').trim();
  if (!projectId || !firestoreDatabaseId) {
    throw new Error(
      'ISOLATION ERROR: Could not read production projectId / firestoreDatabaseId from firebase-applet-config.json.'
    );
  }
  return { projectId, firestoreDatabaseId };
}

/**
 * Verifies firebase.json and firebase-applet-config.json pin the named production DB ID
 * and do NOT silently fall back to `(default)`.
 * Note: @firebase/rules-unit-testing@5.0.2 targets `(default)` ONLY inside the local
 * isolated `demo-philoscan-rules` emulator project (it has no named databaseId option).
 */
export function assertNamedProdDatabaseConfigured(cwd = process.cwd()): string {
  const prod = readProductionConfigSummary(cwd);
  if (prod.firestoreDatabaseId === '(default)') {
    throw new Error(
      'ISOLATION ERROR: firebase-applet-config.json firestoreDatabaseId must not be (default).'
    );
  }
  const firebaseJsonPath = path.resolve(cwd, 'firebase.json');
  const firebaseJson = JSON.parse(fs.readFileSync(firebaseJsonPath, 'utf8'));
  const entries = Array.isArray(firebaseJson?.firestore)
    ? firebaseJson.firestore
    : firebaseJson?.firestore
      ? [firebaseJson.firestore]
      : [];
  const hasNamedDb = entries.some(
    (entry: any) => String(entry?.database || '').trim() === prod.firestoreDatabaseId
  );
  if (!hasNamedDb) {
    throw new Error(
      `ISOLATION ERROR: firebase.json does not declare named database "${prod.firestoreDatabaseId}".`
    );
  }
  return prod.firestoreDatabaseId;
}

export function assertDemoProjectId(
  projectId: string,
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd()
): void {
  const prod = readProductionConfigSummary(cwd);
  const clean = String(projectId || '').trim();

  if (!clean) {
    throw new Error('ISOLATION ERROR: Emulator projectId must not be empty.');
  }
  if (clean === prod.projectId) {
    throw new Error(
      `ISOLATION ERROR: Refusing to run tests with production projectId "${prod.projectId}". Use "${DEMO_PROJECT_ID}".`
    );
  }
  if (!clean.startsWith('demo-') || clean !== DEMO_PROJECT_ID) {
    throw new Error(
      `ISOLATION ERROR: Test projectId must be "${DEMO_PROJECT_ID}" (got "${clean}").`
    );
  }

  for (const key of ['GCLOUD_PROJECT', 'GOOGLE_CLOUD_PROJECT', 'FIREBASE_PROJECT_ID']) {
    const val = String(env[key] || '').trim();
    if (val && val === prod.projectId) {
      throw new Error(
        `ISOLATION ERROR: Environment variable ${key} points to production projectId "${prod.projectId}". Aborting.`
      );
    }
  }
  const firebaseConfigEnv = String(env.FIREBASE_CONFIG || '');
  if (firebaseConfigEnv && firebaseConfigEnv.includes(prod.projectId)) {
    throw new Error(
      `ISOLATION ERROR: FIREBASE_CONFIG references production projectId "${prod.projectId}". Aborting.`
    );
  }
}

export function assertLoopbackEmulatorHost(rawHost: string | undefined): EmulatorEndpoint {
  const raw = String(rawHost || '').trim();
  if (!raw) {
    throw new Error(
      'ISOLATION ERROR: FIRESTORE_EMULATOR_HOST is not set. Run via `firebase emulators:exec --only firestore --project demo-philoscan-rules "npx tsx --test tests/firestore.rules.test.ts"`.'
    );
  }

  let host = '';
  let portStr = '';
  if (raw.startsWith('[')) {
    const closeIdx = raw.indexOf(']:');
    if (closeIdx === -1) {
      throw new Error(`ISOLATION ERROR: Invalid IPv6 FIRESTORE_EMULATOR_HOST "${raw}".`);
    }
    host = raw.slice(1, closeIdx);
    portStr = raw.slice(closeIdx + 2);
  } else {
    const parts = raw.split(':');
    if (parts.length !== 2) {
      throw new Error(`ISOLATION ERROR: Invalid FIRESTORE_EMULATOR_HOST "${raw}". Expected host:port.`);
    }
    host = parts[0];
    portStr = parts[1];
  }

  host = host.trim().toLowerCase();
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error(
      `ISOLATION ERROR: Non-loopback FIRESTORE_EMULATOR_HOST "${host}" rejected. Only 127.0.0.1, localhost, or ::1 are allowed.`
    );
  }
  if (!/^\d+$/.test(portStr)) {
    throw new Error(`ISOLATION ERROR: Invalid emulator port "${portStr}".`);
  }
  const port = Number(portStr);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`ISOLATION ERROR: Emulator port out of range (1..65535): ${port}.`);
  }
  return { host, port };
}

export function assertDraftRulesFile(
  rulesPath: string,
  expectedSha256 = EXPECTED_DRAFT_RULES_SHA256
): string {
  const resolved = path.resolve(rulesPath);
  if (path.basename(resolved) !== 'DRAFT_firestore.rules') {
    throw new Error(
      `ISOLATION ERROR: Expected DRAFT_firestore.rules as target rules file, got "${path.basename(resolved)}".`
    );
  }
  if (!fs.existsSync(resolved)) {
    throw new Error(`ISOLATION ERROR: Target rules file not found: ${resolved}`);
  }
  const content = fs.readFileSync(resolved, 'utf8');
  const actualSha = crypto.createHash('sha256').update(content).digest('hex');
  if (actualSha !== expectedSha256) {
    throw new Error(
      `ISOLATION ERROR: DRAFT_firestore.rules SHA-256 mismatch.\nExpected: ${expectedSha256}\nActual:   ${actualSha}`
    );
  }
  return content;
}

export function assertEmulatorReachable(
  endpoint: EmulatorEndpoint,
  timeoutMs = 1500
): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({
      host: endpoint.host,
      port: endpoint.port,
    });
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (err) reject(err);
      else resolve();
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish());
    socket.once('timeout', () =>
      finish(
        new Error(
          `ISOLATION ERROR: Timed out connecting to local Firestore Emulator at ${endpoint.host}:${endpoint.port}.`
        )
      )
    );
    socket.once('error', (err) =>
      finish(
        new Error(
          `ISOLATION ERROR: Local Firestore Emulator is not reachable at ${endpoint.host}:${endpoint.port} (${err.message}).`
        )
      )
    );
  });
}

export async function createIsolatedEmulatorEnv(options?: {
  rulesPath?: string;
  projectId?: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  timeoutMs?: number;
}): Promise<{
  testEnv: RulesTestEnvironment;
  projectId: string;
  endpoint: EmulatorEndpoint;
  prodDatabaseId: string;
}> {
  const cwd = options?.cwd || process.cwd();
  const env = options?.env || process.env;
  const projectId = options?.projectId ?? DEMO_PROJECT_ID;
  const rulesPath = options?.rulesPath || path.resolve(cwd, 'DRAFT_firestore.rules');

  // Strict fail-closed preflight before initializing any Firebase SDK handle
  const prodDatabaseId = assertNamedProdDatabaseConfigured(cwd);
  assertDemoProjectId(projectId, env, cwd);
  const endpoint = assertLoopbackEmulatorHost(env.FIRESTORE_EMULATOR_HOST);
  const rules = assertDraftRulesFile(rulesPath);
  await assertEmulatorReachable(endpoint, options?.timeoutMs ?? 1500);

  const testEnv = await initializeTestEnvironment({
    projectId,
    firestore: {
      rules,
      host: endpoint.host,
      port: endpoint.port,
    },
  });

  return { testEnv, projectId, endpoint, prodDatabaseId };
}
