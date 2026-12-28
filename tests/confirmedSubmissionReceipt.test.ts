/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  hasVerifiedConfirmedSubmissionReceipt,
  recordConfirmedSubmissionReceipt,
} from '../src/lib/localStore';

function installInMemoryLocalStorage() {
  const store = new Map<string, string>();
  (globalThis as any).localStorage = {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => {
      store.set(k, String(v));
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
    clear: () => store.clear(),
  };
  return store;
}

const BASE_RECEIPT = {
  submissionId: 'PS-2B2TST_stu_2b2',
  sessionId: 'PS-2B2TST',
  studentAuthUid: 'stu_2b2',
  answersHash: 'a'.repeat(64),
  deliveryReceiptId: 'rcpt_valid_001',
  confirmedAt: '2026-12-26T10:00:00.000Z',
};

test.beforeEach(() => {
  installInMemoryLocalStorage();
});

test('1. Valid receipt with matching answersHash and deliveryReceiptId returns true', async () => {
  await recordConfirmedSubmissionReceipt(BASE_RECEIPT);
  assert.equal(
    await hasVerifiedConfirmedSubmissionReceipt({
      submissionId: BASE_RECEIPT.submissionId,
      sessionId: BASE_RECEIPT.sessionId,
      studentAuthUid: BASE_RECEIPT.studentAuthUid,
      answersHash: BASE_RECEIPT.answersHash,
      deliveryReceiptId: BASE_RECEIPT.deliveryReceiptId,
    }),
    true
  );
  // Case-insensitive sessionId normalization preserves match when answersHash matches
  assert.equal(
    await hasVerifiedConfirmedSubmissionReceipt({
      submissionId: BASE_RECEIPT.submissionId,
      sessionId: BASE_RECEIPT.sessionId.toLowerCase(),
      studentAuthUid: BASE_RECEIPT.studentAuthUid,
      answersHash: BASE_RECEIPT.answersHash,
    }),
    true
  );
});

test('2. Missing or blank answersHash in submission params returns false even when deliveryReceiptId matches', async () => {
  await recordConfirmedSubmissionReceipt(BASE_RECEIPT);
  assert.equal(
    await hasVerifiedConfirmedSubmissionReceipt({
      submissionId: BASE_RECEIPT.submissionId,
      sessionId: BASE_RECEIPT.sessionId,
      studentAuthUid: BASE_RECEIPT.studentAuthUid,
      answersHash: undefined,
      deliveryReceiptId: BASE_RECEIPT.deliveryReceiptId,
    }),
    false
  );
  assert.equal(
    await hasVerifiedConfirmedSubmissionReceipt({
      submissionId: BASE_RECEIPT.submissionId,
      sessionId: BASE_RECEIPT.sessionId,
      studentAuthUid: BASE_RECEIPT.studentAuthUid,
      answersHash: '   ',
      deliveryReceiptId: BASE_RECEIPT.deliveryReceiptId,
    }),
    false
  );
});

test('3. Missing or blank answersHash in stored receipt returns false even when deliveryReceiptId matches', async () => {
  await recordConfirmedSubmissionReceipt({
    submissionId: BASE_RECEIPT.submissionId,
    sessionId: BASE_RECEIPT.sessionId,
    studentAuthUid: BASE_RECEIPT.studentAuthUid,
    deliveryReceiptId: BASE_RECEIPT.deliveryReceiptId,
    confirmedAt: BASE_RECEIPT.confirmedAt,
  });
  assert.equal(
    await hasVerifiedConfirmedSubmissionReceipt({
      submissionId: BASE_RECEIPT.submissionId,
      sessionId: BASE_RECEIPT.sessionId,
      studentAuthUid: BASE_RECEIPT.studentAuthUid,
      answersHash: BASE_RECEIPT.answersHash,
      deliveryReceiptId: BASE_RECEIPT.deliveryReceiptId,
    }),
    false
  );
});

test('4. Mismatched answersHash returns false even when deliveryReceiptId matches', async () => {
  await recordConfirmedSubmissionReceipt(BASE_RECEIPT);
  assert.equal(
    await hasVerifiedConfirmedSubmissionReceipt({
      submissionId: BASE_RECEIPT.submissionId,
      sessionId: BASE_RECEIPT.sessionId,
      studentAuthUid: BASE_RECEIPT.studentAuthUid,
      answersHash: 'b'.repeat(64),
      deliveryReceiptId: BASE_RECEIPT.deliveryReceiptId,
    }),
    false
  );
});

test('5. Mismatched or missing deliveryReceiptId when caller provides it returns false', async () => {
  await recordConfirmedSubmissionReceipt(BASE_RECEIPT);
  assert.equal(
    await hasVerifiedConfirmedSubmissionReceipt({
      submissionId: BASE_RECEIPT.submissionId,
      sessionId: BASE_RECEIPT.sessionId,
      studentAuthUid: BASE_RECEIPT.studentAuthUid,
      answersHash: BASE_RECEIPT.answersHash,
      deliveryReceiptId: 'rcpt_other_999',
    }),
    false
  );
  assert.equal(
    await hasVerifiedConfirmedSubmissionReceipt({
      submissionId: BASE_RECEIPT.submissionId,
      sessionId: BASE_RECEIPT.sessionId,
      studentAuthUid: BASE_RECEIPT.studentAuthUid,
      answersHash: BASE_RECEIPT.answersHash,
      deliveryReceiptId: '',
    }),
    false
  );
  // Stored receipt lacks deliveryReceiptId while caller requires one -> false
  await recordConfirmedSubmissionReceipt({
    submissionId: 'PS-2B2TST_stu_no_rcpt',
    sessionId: BASE_RECEIPT.sessionId,
    studentAuthUid: 'stu_no_rcpt',
    answersHash: BASE_RECEIPT.answersHash,
    confirmedAt: BASE_RECEIPT.confirmedAt,
  });
  assert.equal(
    await hasVerifiedConfirmedSubmissionReceipt({
      submissionId: 'PS-2B2TST_stu_no_rcpt',
      sessionId: BASE_RECEIPT.sessionId,
      studentAuthUid: 'stu_no_rcpt',
      answersHash: BASE_RECEIPT.answersHash,
      deliveryReceiptId: 'rcpt_expected',
    }),
    false
  );
});

test('6. Mismatched submissionId, sessionId, or studentAuthUid returns false', async () => {
  await recordConfirmedSubmissionReceipt(BASE_RECEIPT);
  assert.equal(
    await hasVerifiedConfirmedSubmissionReceipt({
      submissionId: 'PS-2B2TST_stu_other',
      sessionId: BASE_RECEIPT.sessionId,
      studentAuthUid: BASE_RECEIPT.studentAuthUid,
      answersHash: BASE_RECEIPT.answersHash,
      deliveryReceiptId: BASE_RECEIPT.deliveryReceiptId,
    }),
    false
  );
  assert.equal(
    await hasVerifiedConfirmedSubmissionReceipt({
      submissionId: BASE_RECEIPT.submissionId,
      sessionId: 'PS-OTHER9',
      studentAuthUid: BASE_RECEIPT.studentAuthUid,
      answersHash: BASE_RECEIPT.answersHash,
      deliveryReceiptId: BASE_RECEIPT.deliveryReceiptId,
    }),
    false
  );
  assert.equal(
    await hasVerifiedConfirmedSubmissionReceipt({
      submissionId: BASE_RECEIPT.submissionId,
      sessionId: BASE_RECEIPT.sessionId,
      studentAuthUid: 'stu_other',
      answersHash: BASE_RECEIPT.answersHash,
      deliveryReceiptId: BASE_RECEIPT.deliveryReceiptId,
    }),
    false
  );
});

test('7. Receipt with confirmedAt only (no answersHash, no deliveryReceiptId) returns false', async () => {
  await recordConfirmedSubmissionReceipt({
    submissionId: 'PS-2B2TST_stu_only_time',
    sessionId: BASE_RECEIPT.sessionId,
    studentAuthUid: 'stu_only_time',
    confirmedAt: BASE_RECEIPT.confirmedAt,
  });
  assert.equal(
    await hasVerifiedConfirmedSubmissionReceipt({
      submissionId: 'PS-2B2TST_stu_only_time',
      sessionId: BASE_RECEIPT.sessionId,
      studentAuthUid: 'stu_only_time',
    }),
    false
  );
  assert.equal(
    await hasVerifiedConfirmedSubmissionReceipt({
      submissionId: 'PS-2B2TST_stu_only_time',
      sessionId: BASE_RECEIPT.sessionId,
      studentAuthUid: 'stu_only_time',
      answersHash: BASE_RECEIPT.answersHash,
    }),
    false
  );
});
