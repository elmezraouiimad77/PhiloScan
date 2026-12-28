/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { resolveApiUrl, shouldUseServerSseStream } from '../src/lib/apiClient';

function collectSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectSourceFiles(full));
    } else if (/\.(ts|tsx)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

test('resolveApiUrl supports same-origin default and split-hosting Workers base URL', () => {
  assert.equal(resolveApiUrl('/api/health', ''), '/api/health');
  assert.equal(resolveApiUrl('api/health', ''), '/api/health');
  assert.equal(
    resolveApiUrl('/api/health', 'https://philoscan-api.example.workers.dev'),
    'https://philoscan-api.example.workers.dev/api/health'
  );
  assert.equal(
    resolveApiUrl('/api/student-submit', 'https://philoscan-api.example.workers.dev///'),
    'https://philoscan-api.example.workers.dev/api/student-submit'
  );
});

test('all frontend /api/ fetch calls are wrapped in resolveApiUrl for split hosting', () => {
  const srcRoot = path.resolve(process.cwd(), 'src');
  const files = collectSourceFiles(srcRoot);
  const violations: string[] = [];
  const rawFetchApiRegex = /\b(?:fetch|fetchImpl)\(\s*(['"`])\/api\/[^'"`]*\1/g;

  for (const file of files) {
    const content = fs.readFileSync(file, 'utf8');
    const lines = content.split(/\r?\n/);
    lines.forEach((line, idx) => {
      if (rawFetchApiRegex.test(line)) {
        violations.push(`${path.relative(process.cwd(), file)}:${idx + 1}: ${line.trim()}`);
      }
      rawFetchApiRegex.lastIndex = 0;
    });
  }

  assert.deepEqual(
    violations,
    [],
    `Found unwrapped relative /api/ fetch calls:\n${violations.join('\n')}`
  );
});

test('shouldUseServerSseStream disables cross-isolate SSE in split-hosting mode by default', () => {
  assert.equal(shouldUseServerSseStream({ apiBaseUrl: '', enableSseFlag: '' }), true);
  assert.equal(
    shouldUseServerSseStream({
      apiBaseUrl: 'https://philoscan-api.example.workers.dev',
      enableSseFlag: '',
    }),
    false
  );
  assert.equal(
    shouldUseServerSseStream({
      apiBaseUrl: 'https://philoscan-api.example.workers.dev',
      enableSseFlag: 'true',
    }),
    true
  );
  assert.equal(
    shouldUseServerSseStream({
      apiBaseUrl: '',
      enableSseFlag: 'false',
    }),
    false
  );
});

