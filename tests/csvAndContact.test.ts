/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

import { buildCsvContent, escapeCsvCell } from '../src/lib/csvExport';
import {
  deletePedagogicalResourceInFirestore,
  fetchPedagogicalResourcesFromFirestore,
  savePedagogicalResourceToFirestore,
} from '../src/lib/firestoreSync';

// Isolated temp directory BEFORE importing server.ts
const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'philoscan-csv-contact-test-'));
process.env.PHILOSCAN_DISABLE_AUTO_LISTEN = '1';
process.env.PHILOSCAN_DATA_DIR = tempDataDir;
process.env.ADMIN_SECRET_KEY = 'TestAdminSecretKeyValue_Strict_987654';
process.env.ANALYSIS_HMAC_SECRET = 'TestAnalysisHmacSecret_Strict_987654321';

fs.writeFileSync(
  path.join(tempDataDir, 'teachers.json'),
  JSON.stringify(
    [
      {
        id: 'TCH-ACTIVE',
        uid: 'teacher_uid_active',
        fullName: 'أستاذ نشط',
        email: 'teacher@example.ma',
        school: 'ثانوية التجربة',
        regionalAcademy: 'الرباط',
        province: 'الرباط',
        createdAt: '2026-12-01T08:00:00.000Z',
        isDisabled: false,
      },
    ],
    null,
    2
  )
);
fs.writeFileSync(path.join(tempDataDir, 'sessions.json'), JSON.stringify([], null, 2));
fs.writeFileSync(path.join(tempDataDir, 'submissions.json'), JSON.stringify([], null, 2));
fs.writeFileSync(path.join(tempDataDir, 'forms.json'), JSON.stringify([], null, 2));
fs.writeFileSync(path.join(tempDataDir, 'reports.json'), JSON.stringify([], null, 2));
fs.writeFileSync(path.join(tempDataDir, 'contact_messages.json'), JSON.stringify([], null, 2));

const { app, setSecurityTestHooks, resetSecurityTestHooks } = await import('../server.ts');

let server: http.Server;
let baseUrl = '';

const ADMIN_TOKEN = 'header.payload.adminUser';
const TEACHER_TOKEN = 'header.payload.teacherUser';

test.before(async () => {
  setSecurityTestHooks({
    verifyIdToken: async (token: string) => {
      if (token === ADMIN_TOKEN) {
        return {
          uid: 'admin_uid_001',
          email: 'phillofikr@gmail.com',
          emailVerified: true,
          signInProvider: 'google.com',
          isAnonymous: false,
          authTime: Math.floor(Date.now() / 1000) - 30,
          issuedAt: Math.floor(Date.now() / 1000) - 10,
          expiresAt: Math.floor(Date.now() / 1000) + 3600,
          rawClaims: {},
        };
      }
      if (token === TEACHER_TOKEN) {
        return {
          uid: 'teacher_uid_active',
          email: 'teacher@example.ma',
          emailVerified: true,
          signInProvider: 'google.com',
          isAnonymous: false,
          authTime: Math.floor(Date.now() / 1000) - 30,
          issuedAt: Math.floor(Date.now() / 1000) - 10,
          expiresAt: Math.floor(Date.now() / 1000) + 3600,
          rawClaims: {},
        };
      }
      return null;
    },
    verifyAppCheck: async () => ({ valid: true, appId: 'test-app' }),
    checkAdminActive: async (_uid, email, emailVerified) =>
      emailVerified && email === 'phillofikr@gmail.com',
    checkTeacherActive: async (uid) => ({
      exists: uid === 'teacher_uid_active',
      isDisabled: false,
    }),
  });

  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr && typeof addr !== 'string') {
        baseUrl = `http://127.0.0.1:${addr.port}`;
      }
      resolve();
    });
  });
});

test.after(async () => {
  resetSecurityTestHooks();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(tempDataDir, { recursive: true, force: true });
});

test('escapeCsvCell and buildCsvContent enforce UTF-8 BOM and formula-injection neutralization', () => {
  assert.equal(escapeCsvCell('=CMD|"/C calc"!A0'), '"\'=CMD|""/C calc""!A0"');
  assert.equal(escapeCsvCell('+1+1'), '"\'+1+1"');
  assert.equal(escapeCsvCell('-2+3'), '"\'-2+3"');
  assert.equal(escapeCsvCell('@SUM(1,1)'), '"\'@SUM(1,1)"');
  assert.equal(escapeCsvCell('تفكير نقدي'), '"تفكير نقدي"');

  const csv = buildCsvContent(['الاسم', 'النسبة'], [['أمين العلمي', 85]]);
  assert.ok(csv.startsWith('\uFEFF'), 'CSV output must start with UTF-8 BOM for Arabic Excel support');
  assert.ok(csv.includes('"الاسم","النسبة"\r\n"أمين العلمي","85"'));
});

test('Public /api/contact validates input, persists messages, and restricts read/update/delete to Admin', async () => {
  // Reject invalid email
  const badRes = await fetch(`${baseUrl}/api/contact`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'أستاذ',
      email: 'not-an-email',
      subject: 'موضوع',
      message: 'رسالة تجريبية',
    }),
  });
  assert.equal(badRes.status, 400);

  // Public POST succeeds
  const createRes = await fetch(`${baseUrl}/api/contact`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'ذ. رشيد الفلسفي',
      email: 'rachid@academy.ma',
      subject: 'استفسار بيداغوجي',
      message: 'هل يمكن اعتماد الاستمارة في الجذع المشترك؟',
    }),
  });
  assert.equal(createRes.status, 200);
  const createdBody = (await createRes.json()) as any;
  assert.equal(createdBody.success, true);
  assert.equal(createdBody.contactMessage.status, 'new');
  const msgId = createdBody.contactMessage.id;

  // Non-admin teacher cannot list contact messages
  const teacherListRes = await fetch(`${baseUrl}/api/contact`, {
    headers: { Authorization: `Bearer ${TEACHER_TOKEN}` },
  });
  assert.ok(teacherListRes.status === 401 || teacherListRes.status === 403);

  // Admin can list, update status, and delete
  const adminListRes = await fetch(`${baseUrl}/api/contact`, {
    headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
  });
  assert.equal(adminListRes.status, 200);
  const listData = (await adminListRes.json()) as any;
  assert.equal(listData.contactMessages.length, 1);
  assert.equal(listData.contactMessages[0].id, msgId);

  const putRes = await fetch(`${baseUrl}/api/contact/${encodeURIComponent(msgId)}`, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${ADMIN_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ status: 'read' }),
  });
  assert.equal(putRes.status, 200);
  const putBody = (await putRes.json()) as any;
  assert.equal(putBody.contactMessage.status, 'read');

  const delRes = await fetch(`${baseUrl}/api/contact/${encodeURIComponent(msgId)}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
  });
  assert.equal(delRes.status, 200);

  const afterDelRes = await fetch(`${baseUrl}/api/contact`, {
    headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
  });
  const afterDelData = (await afterDelRes.json()) as any;
  assert.equal(afterDelData.contactMessages.length, 0);
});

test('GET /api/health returns healthy status and numeric uptimeSeconds', async () => {
  const res = await fetch(`${baseUrl}/api/health`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as any;
  assert.equal(body.ok, true);
  assert.equal(typeof body.uptimeSeconds, 'number');
});

test('pedagogicalResources sync enforces admin-only writes, https:// URLs, and teacher read listing', async () => {
  const store = new Map<string, any>();
  const mockOps: any = {
    collection: (_db: any, col: string) => ({ col }),
    doc: (_db: any, col: string, id: string) => ({ col, id }),
    query: (base: any) => base,
    where: () => ({}),
    serverTimestamp: () => 'SERVER_TS',
    getDoc: async (ref: any) => ({
      exists: () => store.has(ref.id),
      data: () => store.get(ref.id),
    }),
    setDoc: async (ref: any, data: any) => {
      store.set(ref.id, { ...data, createdAt: '2026-12-01T10:00:00.000Z', updatedAt: '2026-12-01T10:00:00.000Z' });
    },
    updateDoc: async (ref: any, patch: any) => {
      const prev = store.get(ref.id) || {};
      store.set(ref.id, { ...prev, ...patch, updatedAt: '2026-12-01T11:00:00.000Z' });
    },
    deleteDoc: async (ref: any) => {
      store.delete(ref.id);
    },
    getDocs: async () => ({
      docs: Array.from(store.entries()).map(([id, data]) => ({
        id,
        data: () => data,
      })),
    }),
  };

  // Teacher cannot create or delete
  const teacherWrite = await savePedagogicalResourceToFirestore(
    {
      kind: 'resource',
      title: 'مورد غير مصرح به',
      description: 'وصف',
      targetLevel: 'جميع المستويات',
      url: 'https://example.org/doc.pdf',
      contentBody: '',
      status: 'published',
    },
    { db: {}, uid: 'teacher_uid_active', email: 'teacher@example.ma', isAdmin: false, ops: mockOps }
  );
  assert.equal(teacherWrite.ok, false);

  // Admin cannot save javascript: or http:// URL
  const unsafeUrl = await savePedagogicalResourceToFirestore(
    {
      kind: 'resource',
      title: 'مورد غير آمن',
      description: 'وصف',
      targetLevel: 'جميع المستويات',
      url: 'javascript:alert(1)',
      contentBody: '',
      status: 'published',
    },
    { db: {}, uid: 'admin_uid_001', email: 'phillofikr@gmail.com', isAdmin: true, ops: mockOps }
  );
  assert.equal(unsafeUrl.ok, false);

  // Admin saves valid https:// resource
  const validSave = await savePedagogicalResourceToFirestore(
    {
      id: 'RES-GUIDE-1',
      kind: 'resource',
      title: 'كتاب التوجيهات التربوية لمادة الفلسفة',
      description: 'وثيقة مرجعية رسمية',
      targetLevel: 'الثانية بكالوريا',
      url: 'https://example.org/guidelines.pdf',
      contentBody: 'ملخص التوجيهات الأساسية',
      status: 'published',
    },
    { db: {}, uid: 'admin_uid_001', email: 'phillofikr@gmail.com', isAdmin: true, ops: mockOps }
  );
  assert.equal(validSave.ok, true);
  assert.equal(validSave.resource?.id, 'RES-GUIDE-1');

  // Active teacher can read published resources
  const teacherRead = await fetchPedagogicalResourcesFromFirestore(false, {
    db: {},
    uid: 'teacher_uid_active',
    email: 'teacher@example.ma',
    isAdmin: false,
    ops: mockOps,
  });
  assert.equal(teacherRead.items.length, 1);
  assert.equal(teacherRead.items[0].title, 'كتاب التوجيهات التربوية لمادة الفلسفة');

  // Teacher cannot delete; admin can delete
  const teacherDel = await deletePedagogicalResourceInFirestore('RES-GUIDE-1', {
    db: {},
    uid: 'teacher_uid_active',
    email: 'teacher@example.ma',
    isAdmin: false,
    ops: mockOps,
  });
  assert.equal(teacherDel.ok, false);

  const adminDel = await deletePedagogicalResourceInFirestore('RES-GUIDE-1', {
    db: {},
    uid: 'admin_uid_001',
    email: 'phillofikr@gmail.com',
    isAdmin: true,
    ops: mockOps,
  });
  assert.equal(adminDel.ok, true);
  assert.equal(store.size, 0);
});
