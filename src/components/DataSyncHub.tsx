/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useMemo, useState } from 'react';
import {
  Cloud,
  Database,
  HardDrive,
  RefreshCw,
  FileSpreadsheet,
  ExternalLink,
  Download,
  Upload,
  CheckCircle2,
  AlertCircle,
  Loader2,
  ShieldCheck,
  X,
} from 'lucide-react';
import { auth } from '../lib/firebase';
import { classifySyncFailure } from '../lib/domainContracts';
import {
  computeSyncDiff,
  deleteLocalForm,
  deleteLocalSession,
  deleteLocalSubmission,
  enqueuePendingFormSync,
  enqueuePendingSessionSync,
  enqueuePendingSubmissionSync,
  getLocalForms,
  getLocalSessions,
  getLocalSubmissions,
  getPendingFormSyncs,
  getPendingOfflineSubmissions,
  getPendingSessionSyncs,
  getPendingSubmissionSyncs,
  getSheetExportRecords,
  getSyncSnapshotMeta,
  mergeSubmissionsPreferringPending,
  removePendingFormSync,
  removePendingOfflineSubmission,
  removePendingSessionSync,
  removePendingSubmissionSync,
  saveLocalForm,
  saveLocalForms,
  saveLocalSession,
  saveLocalSessions,
  saveLocalSubmission,
  saveLocalSubmissions,
  saveSheetExportRecord,
  saveSyncSnapshotMeta,
  SyncSnapshotMeta,
} from '../lib/localStore';
import {
  deleteFormInFirestore,
  deleteSessionInFirestore,
  deleteSubmissionInFirestore,
  fetchFormsFromFirestore,
  fetchSessionsFromFirestore,
  fetchSubmissionsFromFirestoreDetailed,
  repairUnpublishedSessionsInFirestore,
  saveFormToFirestore,
  saveSessionToFirestore,
  saveSubmissionToFirestore,
} from '../lib/firestoreSync';
import {
  exportPhiloScanToGoogleSheets,
  hasWorkspaceAccessToken,
  signInWithGoogleSheets,
} from '../lib/workspaceAuth';
import {
  DiagnosticSession,
  GoogleSheetExportRecord,
  StudentSubmission,
  TeacherSession,
} from '../types';

interface DataSyncHubProps {
  teacherSession: TeacherSession | null;
  sessions: DiagnosticSession[];
  submissions: StudentSubmission[];
  selectedSessionId: string;
  onDataReconciled: (nextSubmissions: StudentSubmission[], nextSessions: DiagnosticSession[]) => void;
  onShowToast: (message: string, type?: 'success' | 'error') => void;
}

export const DataSyncHub: React.FC<DataSyncHubProps> = ({
  teacherSession,
  sessions,
  submissions,
  selectedSessionId,
  onDataReconciled,
  onShowToast,
}) => {
  const teacherEmail = (teacherSession?.email || '').trim().toLowerCase();

  const [localSubs, setLocalSubs] = useState<StudentSubmission[]>([]);
  const [cloudSubs, setCloudSubs] = useState<StudentSubmission[]>([]);
  const [pendingQueueCount, setPendingQueueCount] = useState(0);
  const [syncMeta, setSyncMeta] = useState<SyncSnapshotMeta | null>(null);
  const [sheetExports, setSheetExports] = useState<GoogleSheetExportRecord[]>([]);

  const [isFirebaseConnected, setIsFirebaseConnected] = useState<boolean>(!!auth.currentUser);
  const [googleUserEmail, setGoogleUserEmail] = useState<string>(auth.currentUser?.email || '');
  const [sheetsConnected, setSheetsConnected] = useState<boolean>(hasWorkspaceAccessToken());

  const [syncingAll, setSyncingAll] = useState(false);
  const [pullingCloud, setPullingCloud] = useState(false);
  const [connectingGoogle, setConnectingGoogle] = useState(false);
  const [exportingSheets, setExportingSheets] = useState(false);

  // Google Sheets explicit target & confirmation modal states
  const [exportScopeSessionId, setExportScopeSessionId] = useState<string>(selectedSessionId || 'all');
  const [targetSpreadsheetId, setTargetSpreadsheetId] = useState<string>('new');
  const [customSheetTitle, setCustomSheetTitle] = useState<string>('');
  const [showSheetsConfirmModal, setShowSheetsConfirmModal] = useState(false);

  useEffect(() => {
    setExportScopeSessionId(selectedSessionId || 'all');
  }, [selectedSessionId]);

  const refreshLocalAndHistory = async () => {
    if (!teacherEmail) return;
    const knownSessionIds = sessions.map((s) => s.sessionId).filter(Boolean);
    const [loc, pendingSubs, pendingSubSyncs, pendingForms, pendingSessions, meta, exportsList] = await Promise.all([
      getLocalSubmissions(teacherEmail, knownSessionIds),
      getPendingOfflineSubmissions(),
      getPendingSubmissionSyncs(),
      getPendingFormSyncs(),
      getPendingSessionSyncs(),
      getSyncSnapshotMeta(teacherEmail),
      getSheetExportRecords(),
    ]);
    setLocalSubs(loc);
    setPendingQueueCount(pendingSubs.length + pendingSubSyncs.length + pendingForms.length + pendingSessions.length);
    setSyncMeta(meta);
    setSheetExports(exportsList);
  };

  useEffect(() => {
    refreshLocalAndHistory();
    const unsub = auth.onAuthStateChanged((user) => {
      setIsFirebaseConnected(!!user);
      setGoogleUserEmail(user?.email || '');
      setSheetsConnected(hasWorkspaceAccessToken());
    });
    return () => unsub();
  }, [teacherEmail]);

  const diffSummary = useMemo(
    () => computeSyncDiff(localSubs, submissions, cloudSubs),
    [localSubs, submissions, cloudSubs]
  );

  const scopedExportSubmissions = useMemo(() => {
    if (exportScopeSessionId === 'all') return submissions;
    return submissions.filter(
      (s) => (s.sessionId || s.session_id || '').toUpperCase() === exportScopeSessionId.toUpperCase()
    );
  }, [submissions, exportScopeSessionId]);

  const scopedSessionObj = useMemo(() => {
    if (exportScopeSessionId === 'all') return null;
    return sessions.find((s) => s.sessionId.toUpperCase() === exportScopeSessionId.toUpperCase()) || null;
  }, [sessions, exportScopeSessionId]);

  const defaultSheetTitle = useMemo(() => {
    const datePart = new Date().toLocaleDateString('en-CA');
    return scopedSessionObj
      ? `PhiloScan - ${scopedSessionObj.title} (${scopedSessionObj.sessionId}) - ${datePart}`
      : `PhiloScan - جميع الجلسات - ${datePart}`;
  }, [scopedSessionObj]);

  // Manual Bidirectional Sync: IndexedDB <-> Firestore (Forms, Sessions & Submissions)
  const handleManualFullSync = async () => {
    if (!teacherEmail) return;
    setSyncingAll(true);
    try {
      const knownSessionIds = sessions.map((s) => s.sessionId).filter(Boolean);
      const [currentLocalSubs, pendingQueue, pendingSubSyncs, pendingForms, pendingSessions, localSessions] =
        await Promise.all([
          getLocalSubmissions(teacherEmail, knownSessionIds),
          getPendingOfflineSubmissions(),
          getPendingSubmissionSyncs(teacherEmail),
          getPendingFormSyncs(teacherEmail),
          getPendingSessionSyncs(teacherEmail),
          getLocalSessions(teacherEmail),
        ]);

      let syncedFormsCount = 0;
      let failedFormsCount = 0;
      let syncedSessionsCount = 0;
      let failedSessionsCount = 0;
      let syncedSubsToCloud = 0;
      let failedSubsCount = 0;

      const sessionMap = new Map<string, DiagnosticSession>();
      [...localSessions, ...sessions].forEach((s) => {
        const key = String(s?.sessionId || '').toUpperCase().trim();
        if (key) sessionMap.set(key, s);
      });

      if (auth.currentUser) {
        // 1. Flush pending forms
        for (const item of pendingForms) {
          if (item.action === 'delete') {
            const delRes = await deleteFormInFirestore(item.formId);
            if (delRes.ok) {
              await removePendingFormSync(item.formId);
              await deleteLocalForm(item.formId);
              syncedFormsCount++;
            } else {
              failedFormsCount++;
              await enqueuePendingFormSync({
                ...item,
                attempts: (item.attempts || 0) + 1,
                lastError: delRes.error,
              });
            }
          } else if (item.payload) {
            const upRes = await saveFormToFirestore(item.payload);
            if (upRes.ok) {
              await removePendingFormSync(item.formId);
              await saveLocalForm(upRes.form);
              syncedFormsCount++;
            } else {
              failedFormsCount++;
              const failCls = classifySyncFailure(undefined, upRes.error);
              await saveLocalForm({ ...upRes.form, syncState: failCls.nextSyncState });
              await enqueuePendingFormSync({
                ...item,
                attempts: (item.attempts || 0) + 1,
                lastError: upRes.error,
              });
            }
          }
        }

        // 2. Flush pending sessions & sync non-synced sessions to Firestore
        const pendingSessionIds = new Set(
          pendingSessions.map((p) => String(p.sessionId || '').toUpperCase().trim())
        );

        for (const item of pendingSessions) {
          const key = String(item.sessionId || '').toUpperCase().trim();
          if (item.action === 'delete') {
            const delRes = await deleteSessionInFirestore(item.sessionId);
            if (delRes.ok) {
              await removePendingSessionSync(item.sessionId);
              await deleteLocalSession(item.sessionId);
              sessionMap.delete(key);
              syncedSessionsCount++;
            } else {
              failedSessionsCount++;
              await enqueuePendingSessionSync({
                ...item,
                attempts: (item.attempts || 0) + 1,
                lastError: delRes.error,
              });
            }
          } else if (item.payload) {
            const saveRes = await saveSessionToFirestore(item.payload);
            if (saveRes.ok) {
              await removePendingSessionSync(item.sessionId);
              await saveLocalSession(saveRes.session);
              sessionMap.set(key, saveRes.session);
              syncedSessionsCount++;
            } else if (saveRes.skippedOwnershipMismatch) {
              await removePendingSessionSync(item.sessionId);
            } else {
              failedSessionsCount++;
              const pendingSess: DiagnosticSession = {
                ...saveRes.session,
                syncState: 'cloud_pending',
              };
              await saveLocalSession(pendingSess);
              await enqueuePendingSessionSync({
                ...item,
                attempts: (item.attempts || 0) + 1,
                lastError: saveRes.error,
              });
              sessionMap.set(key, pendingSess);
            }
          }
        }

        for (const [key, sess] of sessionMap.entries()) {
          if (pendingSessionIds.has(key)) continue;
          if (sess.syncState === 'synced') continue;
          const saveRes = await saveSessionToFirestore(sess);
          if (saveRes.ok) {
            await saveLocalSession(saveRes.session);
            sessionMap.set(key, saveRes.session);
            syncedSessionsCount++;
          } else if (saveRes.skippedOwnershipMismatch) {
            await removePendingSessionSync(key);
          } else {
            failedSessionsCount++;
            const failCls = classifySyncFailure(undefined, saveRes.error);
            const pendingSess: DiagnosticSession = { ...saveRes.session, syncState: failCls.nextSyncState };
            await saveLocalSession(pendingSess);
            await enqueuePendingSessionSync({
              sessionId: pendingSess.sessionId,
              action: 'update',
              teacherEmail,
              payload: pendingSess,
              queuedAt: new Date().toISOString(),
              attempts: 1,
              lastError: saveRes.error,
            });
            sessionMap.set(key, pendingSess);
          }
        }

        const remoteSessions = await fetchSessionsFromFirestore().catch(() => [] as DiagnosticSession[]);
        const repairRes = await repairUnpublishedSessionsInFirestore(remoteSessions).catch(() => ({
          sessions: remoteSessions,
          repairedIds: [] as string[],
          failedIds: [] as string[],
        }));
        syncedSessionsCount += repairRes.repairedIds.length;
        failedSessionsCount += repairRes.failedIds.length;
        const remainingSessionPending = new Set(
          (await getPendingSessionSyncs(teacherEmail)).map((p) => String(p.sessionId || '').toUpperCase().trim())
        );
        repairRes.sessions.forEach((rs) => {
          const key = String(rs.sessionId || '').toUpperCase().trim();
          if (key && !remainingSessionPending.has(key)) {
            sessionMap.set(key, {
              ...rs,
              syncState: repairRes.failedIds.includes(key) ? 'cloud_pending' : 'synced',
            });
          }
        });
      }

      const nextSessions = Array.from(sessionMap.values());
      if (nextSessions.length > 0) {
        await saveLocalSessions(nextSessions);
      }

      // 3. Phase 2B.2: Reconcile submissions directly with Firestore (never via /api/sync/reconcile)
      const submissionMap = new Map<string, StudentSubmission>();
      [...currentLocalSubs, ...submissions].forEach((s) => {
        if (s?.id) submissionMap.set(s.id, s);
      });

      let latestCloudSubs = cloudSubs;
      let stampedSubs: StudentSubmission[] = [];

      if (auth.currentUser) {
        const pendingSubIds = new Set(pendingSubSyncs.map((p) => p.submissionId));

        for (const item of pendingSubSyncs) {
          if (item.action === 'delete') {
            const delRes = await deleteSubmissionInFirestore(item.submissionId);
            if (delRes.ok) {
              await removePendingSubmissionSync(item.submissionId);
              await deleteLocalSubmission(item.submissionId);
              submissionMap.delete(item.submissionId);
              syncedSubsToCloud++;
            } else {
              failedSubsCount++;
              await enqueuePendingSubmissionSync({
                ...item,
                attempts: (item.attempts || 0) + 1,
                lastError: delRes.error,
              });
            }
          } else if (item.payload) {
            const saveRes = await saveSubmissionToFirestore(item.payload);
            if (saveRes.ok) {
              await removePendingSubmissionSync(item.submissionId);
              await saveLocalSubmission(saveRes.submission);
              submissionMap.set(saveRes.submission.id, saveRes.submission);
              syncedSubsToCloud++;
            } else {
              failedSubsCount++;
              const pendingSub: StudentSubmission = {
                ...saveRes.submission,
                syncState: 'cloud_pending',
              };
              await saveLocalSubmission(pendingSub);
              await enqueuePendingSubmissionSync({
                ...item,
                attempts: (item.attempts || 0) + 1,
                lastError: saveRes.error,
              });
              submissionMap.set(pendingSub.id, pendingSub);
            }
          }
        }

        for (const [subId, sub] of submissionMap.entries()) {
          if (pendingSubIds.has(subId)) continue;
          if (sub.syncState === 'synced') continue;
          const saveRes = await saveSubmissionToFirestore(sub);
          if (saveRes.ok) {
            await saveLocalSubmission(saveRes.submission);
            submissionMap.set(subId, saveRes.submission);
            syncedSubsToCloud++;
          } else {
            failedSubsCount++;
            const failCls = classifySyncFailure(undefined, saveRes.error);
            const pendingSub: StudentSubmission = { ...saveRes.submission, syncState: failCls.nextSyncState };
            await saveLocalSubmission(pendingSub);
            await enqueuePendingSubmissionSync({
              submissionId: pendingSub.id,
              action: 'upsert',
              teacherEmail,
              payload: pendingSub,
              queuedAt: new Date().toISOString(),
              attempts: 1,
              lastError: saveRes.error,
            });
            submissionMap.set(subId, pendingSub);
          }
        }

        // Flush any offline student submissions buffered on this browser
        for (const qItem of pendingQueue) {
          const candidateSub: StudentSubmission | null = qItem.payload?.signedSubmission
            ? qItem.payload.signedSubmission
            : qItem.payload?.answers && qItem.sessionId
            ? {
                id: `${String(qItem.sessionId).toUpperCase().trim()}_${qItem.localQueueId}`,
                studentName: qItem.studentName || qItem.payload.studentName || 'تلميذ',
                studentAuthUid: qItem.payload.studentAuthUid || qItem.localQueueId,
                sessionId: String(qItem.sessionId).toUpperCase().trim(),
                session_id: String(qItem.sessionId).toUpperCase().trim(),
                answers: qItem.payload.answers,
                analysis: qItem.payload.analysis || {
                  classification: 'فضول معرفي',
                  metrics: { cognitiveFear: 20, cognitiveCuriosity: 65, shallowThinking: 25, criticalThinking: 55 },
                  explanation: 'تحليل مرفوع من طابور المتصفح المحلي.',
                  pedagogicalRecommendation: 'مراجعة الأستاذ عند الاستلام.',
                },
                reliabilityIndex:
                  typeof qItem.payload.reliabilityIndex === 'number' ? qItem.payload.reliabilityIndex : 100,
                violations: Array.isArray(qItem.payload.violations) ? qItem.payload.violations : [],
                deliveryChannel: 'offline_requeued',
                submittedAt: qItem.queuedAt || new Date().toISOString(),
              }
            : null;
          if (candidateSub) {
            const saveRes = await saveSubmissionToFirestore(candidateSub);
            if (saveRes.ok) {
              await removePendingOfflineSubmission(qItem.localQueueId);
              await saveLocalSubmission(saveRes.submission);
              submissionMap.set(saveRes.submission.id, saveRes.submission);
              syncedSubsToCloud++;
            } else {
              failedSubsCount++;
            }
          }
        }

        const mergedSessionIds = nextSessions
          .filter((s) => s.syncState === 'synced' && s.sessionId)
          .map((s) => s.sessionId);
        const cloudDetailed = await fetchSubmissionsFromFirestoreDetailed(undefined, mergedSessionIds).catch(
          () => ({ items: cloudSubs, authoritative: false })
        );
        latestCloudSubs = cloudDetailed.authoritative || cloudDetailed.items.length > 0 ? cloudDetailed.items : cloudSubs;
        setCloudSubs(latestCloudSubs);

        const remainingPending = await getPendingSubmissionSyncs();
        stampedSubs = mergeSubmissionsPreferringPending(
          latestCloudSubs,
          Array.from(submissionMap.values()),
          remainingPending,
          { pruneMissingSyncedFromCloud: cloudDetailed.authoritative }
        );
      } else {
        stampedSubs = Array.from(submissionMap.values()).map((s) => ({
          ...s,
          syncState: s.syncState || 'local_pending',
        }));
      }

      const nowIso = new Date().toISOString();
      await Promise.all([
        saveLocalSubmissions(stampedSubs),
        saveSyncSnapshotMeta({
          key: `sync_${teacherEmail}`,
          teacherEmail,
          lastServerSyncAt: nowIso,
          lastCloudSyncAt: auth.currentUser ? nowIso : syncMeta?.lastCloudSyncAt,
          lastSheetsSyncAt: syncMeta?.lastSheetsSyncAt,
          localCount: stampedSubs.length,
          serverCount: stampedSubs.length,
          cloudCount: latestCloudSubs.length,
        }),
      ]);

      onDataReconciled(stampedSubs, nextSessions);
      await refreshLocalAndHistory();

      if (failedFormsCount > 0 || failedSessionsCount > 0 || failedSubsCount > 0) {
        onShowToast(
          `تمت المزامنة الجزئية: أبقيت العناصر المتعذرة (${failedFormsCount} استمارة، ${failedSessionsCount} جلسة، ${failedSubsCount} مشاركة) بحالة انتظار المزامنة (cloud_pending).`,
          'error'
        );
      } else {
        onShowToast(
          auth.currentUser
            ? `تمت المزامنة السحابية بنجاح (${syncedFormsCount} استمارة، ${syncedSessionsCount} جلسة، ${syncedSubsToCloud} ملف تلميذ في Firestore).`
            : `تم تحديث التخزين المحلي IndexedDB (${stampedSubs.length} ملف). اربط حساب غوغل للمزامنة مع Firestore.`
        );
      }
    } catch (err: any) {
      onShowToast(err.message || 'تعذر إتمام المزامنة اليدوية.', 'error');
    } finally {
      setSyncingAll(false);
    }
  };

  // Manual Pull from Firestore Cloud directly into IndexedDB
  const handlePullFromCloud = async () => {
    if (!auth.currentUser) {
      onShowToast('يرجى ربط حساب غوغل أولاً لسحب النسخة السحابية من Firestore.', 'error');
      return;
    }
    setPullingCloud(true);
    try {
      const [remoteSessions, remoteForms, pendingSubSyncs, pendingForms, pendingSessions, localForms, localSessions] =
        await Promise.all([
          fetchSessionsFromFirestore(),
          fetchFormsFromFirestore(teacherEmail),
          getPendingSubmissionSyncs(),
          getPendingFormSyncs(),
          getPendingSessionSyncs(),
          getLocalForms(teacherEmail),
          getLocalSessions(teacherEmail),
        ]);

      const knownSessionIds = Array.from(
        new Set([
          ...sessions.map((s) => s.sessionId),
          ...localSessions.map((s) => s.sessionId),
          ...remoteSessions.map((s) => s.sessionId),
        ].filter(Boolean))
      );

      const remoteSessionIds = remoteSessions.map((s) => s.sessionId).filter(Boolean);
      const [remoteDetailed, currentLocalSubs] = await Promise.all([
        fetchSubmissionsFromFirestoreDetailed(undefined, remoteSessionIds),
        getLocalSubmissions(teacherEmail, knownSessionIds),
      ]);
      const remoteSubs = remoteDetailed.items;
      setCloudSubs(remoteSubs);

      // Merge forms cleanly preserving pending local changes
      const pendingFormIds = new Set(pendingForms.map((p) => p.formId));
      const formMap = new Map(localForms.map((f) => [f.formId, f]));
      remoteForms.forEach((rf) => {
        if (!pendingFormIds.has(rf.formId)) {
          formMap.set(rf.formId, { ...rf, syncState: 'synced' });
        }
      });
      await saveLocalForms(Array.from(formMap.values()));

      // Merge sessions cleanly preserving pending local changes
      const pendingSessionIds = new Set(
        pendingSessions.map((p) => String(p.sessionId || '').toUpperCase().trim())
      );
      const sessionMap = new Map(
        localSessions.map((s) => [String(s.sessionId || '').toUpperCase().trim(), s])
      );
      remoteSessions.forEach((rs) => {
        const key = String(rs.sessionId || '').toUpperCase().trim();
        if (key && !pendingSessionIds.has(key)) {
          sessionMap.set(key, { ...rs, syncState: 'synced' });
        }
      });
      const mergedSessions = Array.from(sessionMap.values());
      await saveLocalSessions(mergedSessions);

      // Merge submissions cleanly preserving pending local changes & deletions
      const mergedSubs = mergeSubmissionsPreferringPending(
        remoteSubs,
        currentLocalSubs,
        pendingSubSyncs,
        { pruneMissingSyncedFromCloud: remoteDetailed.authoritative }
      );

      await saveLocalSubmissions(mergedSubs);
      onDataReconciled(mergedSubs, mergedSessions);

      await saveSyncSnapshotMeta({
        key: `sync_${teacherEmail}`,
        teacherEmail,
        lastServerSyncAt: syncMeta?.lastServerSyncAt,
        lastCloudSyncAt: new Date().toISOString(),
        lastSheetsSyncAt: syncMeta?.lastSheetsSyncAt,
        localCount: mergedSubs.length,
        serverCount: mergedSubs.length,
        cloudCount: remoteSubs.length,
      });

      await refreshLocalAndHistory();
      onShowToast(
        `تم استرداد ${remoteForms.length} استمارة و${remoteSessions.length} جلسة و${remoteSubs.length} ملف تلميذ من Firestore بنجاح.`
      );
    } catch (err: any) {
      onShowToast(err.message || 'تعذر سحب البيانات من Firestore.', 'error');
    } finally {
      setPullingCloud(false);
    }
  };

  // Connect Google Account + Google Sheets scope
  const handleConnectGoogleSheets = async () => {
    setConnectingGoogle(true);
    try {
      const { user } = await signInWithGoogleSheets(teacherEmail);
      setIsFirebaseConnected(true);
      setGoogleUserEmail(user.email || '');
      setSheetsConnected(hasWorkspaceAccessToken());
      const remoteDetailed = await fetchSubmissionsFromFirestoreDetailed();
      setCloudSubs(remoteDetailed.items);
      onShowToast(`تم ربط حساب غوغل (${user.email}) وتفعيل صلاحية Google Sheets بنجاح.`);
    } catch (err: any) {
      onShowToast(err.message || 'فشل ربط حساب غوغل أو منح إذن Google Sheets.', 'error');
    } finally {
      setConnectingGoogle(false);
    }
  };

  // Execute confirmed Google Sheets Export
  const handleConfirmedSheetsExport = async () => {
    setShowSheetsConfirmModal(false);
    setExportingSheets(true);
    try {
      const existingRecord =
        targetSpreadsheetId !== 'new'
          ? sheetExports.find((r) => r.spreadsheetId === targetSpreadsheetId)
          : undefined;

      const record = await exportPhiloScanToGoogleSheets({
        spreadsheetId: existingRecord?.spreadsheetId,
        title: existingRecord?.title || customSheetTitle.trim() || defaultSheetTitle,
        teacherName: teacherSession?.fullName || 'الأستاذ الموجه',
        teacherEmail: teacherEmail || googleUserEmail,
        selectedSession: scopedSessionObj,
        sessions,
        submissions: scopedExportSubmissions,
      });

      await saveSheetExportRecord(record);
      await saveSyncSnapshotMeta({
        key: `sync_${teacherEmail}`,
        teacherEmail,
        lastServerSyncAt: syncMeta?.lastServerSyncAt,
        lastCloudSyncAt: syncMeta?.lastCloudSyncAt,
        lastSheetsSyncAt: record.lastExportedAt,
        localCount: localSubs.length,
        serverCount: submissions.length,
        cloudCount: cloudSubs.length,
      });
      await refreshLocalAndHistory();
      onShowToast(`تم تصدير ${record.rowCount} ملف تلميذ إلى Google Sheets بنجاح!`);
    } catch (err: any) {
      setSheetsConnected(hasWorkspaceAccessToken());
      onShowToast(err.message || 'حدث خطأ أثناء التصدير إلى Google Sheets.', 'error');
    } finally {
      setExportingSheets(false);
    }
  };

  // Download Local JSON Backup
  const handleDownloadBackupJson = () => {
    const backup = {
      exportedAt: new Date().toISOString(),
      teacherEmail,
      sessions,
      submissions,
    };
    const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `philoscan_backup_${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    onShowToast('تم تنزيل نسخة احتياطية محلية شاملة بصيغة JSON.');
  };

  // Import Local JSON Backup
  const handleImportBackupJson = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async (ev) => {
      try {
        const parsed = JSON.parse(String(ev.target?.result || '{}'));
        const importedSubs: StudentSubmission[] = Array.isArray(parsed.submissions) ? parsed.submissions : [];
        if (importedSubs.length === 0) {
          onShowToast('الملف لا يحتوي على ملفات تلاميذ صالحة للاستيراد.', 'error');
          return;
        }
        await saveLocalSubmissions(
          importedSubs.map((s) => ({ ...s, syncState: 'local_pending' as const }))
        );
        await refreshLocalAndHistory();
        onShowToast(`تم استيراد ${importedSubs.length} ملفاً إلى IndexedDB المحلي. اضغط "مزامنة ثنائية شاملة" لرفعها للخادم.`);
      } catch {
        onShowToast('تعذر قراءة ملف النسخة الاحتياطية JSON.', 'error');
      }
    };
    reader.readAsText(file);
    e.target.value = '';
  };

  return (
    <div className="space-y-6 animate-fade-in text-right" dir="rtl">
      {/* Header Banner */}
      <div className="bg-white rounded-[24px] sm:rounded-[32px] border border-slate-200 p-5 sm:p-7 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div>
          <h3 className="text-lg sm:text-xl font-black text-slate-900 flex items-center gap-2">
            <Database className="w-5 h-5 text-indigo-600 shrink-0" />
            <span>مركز المزامنة المزدوجة والربط المباشر مع غوغل</span>
          </h3>
          <p className="text-xs text-slate-500 mt-1 leading-relaxed">
            حفظ مزدوج تلقائي بين ذاكرة المتصفح (IndexedDB) وخادم المنصة مع مزامنة يدوية فورية نحو Firestore و Google Sheets.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            disabled={syncingAll}
            onClick={handleManualFullSync}
            className="min-h-[44px] px-4 py-2.5 bg-slate-900 hover:bg-slate-800 disabled:bg-slate-400 text-white rounded-xl text-xs font-black flex items-center gap-2 cursor-pointer transition"
          >
            {syncingAll ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}
            <span>مزامنة ثنائية شاملة الآن</span>
          </button>

          <button
            type="button"
            disabled={pullingCloud || !isFirebaseConnected}
            onClick={handlePullFromCloud}
            className="min-h-[44px] px-4 py-2.5 bg-indigo-50 hover:bg-indigo-100 disabled:opacity-50 text-indigo-700 border border-indigo-200 rounded-xl text-xs font-black flex items-center gap-2 cursor-pointer transition"
          >
            {pullingCloud ? <Loader2 className="w-4 h-4 animate-spin" /> : <Cloud className="w-4 h-4" />}
            <span>استرداد من سحابة Firestore</span>
          </button>
        </div>
      </div>

      {/* 3-Tier Storage & Sync Status Cards (Single-elevation, max 3 metrics) */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4 tabular-nums">
        <div className="bg-white rounded-2xl border border-slate-200 p-5 space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-xs font-black text-slate-500">1. التخزين المحلي (IndexedDB)</span>
            <HardDrive className="w-5 h-5 text-emerald-600" />
          </div>
          <div className="text-2xl font-black font-mono text-slate-900">
            {diffSummary.localCount} <span className="text-xs font-sans font-bold text-slate-500">ملف محفوظ محلياً</span>
          </div>
          <p className="text-[11px] text-slate-500">
            {pendingQueueCount > 0
              ? `طابور إرسال مؤجل: ${pendingQueueCount} استمارة بانتظار الرفع.`
              : diffSummary.localOnlyCount > 0
              ? `${diffSummary.localOnlyCount} تعديل محلي يحتاج المزامنة مع الخادم.`
              : 'متطابق وجاهز للعمل دون انقطاع.'}
          </p>
        </div>

        <div className="bg-white rounded-2xl border border-slate-200 p-5 space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-xs font-black text-slate-500">2. سجلات الجلسات والمشاركات الحية</span>
            <Database className="w-5 h-5 text-blue-600" />
          </div>
          <div className="text-2xl font-black font-mono text-slate-900">
            {submissions.length} <span className="text-xs font-sans font-bold text-slate-500">ملف عبر {sessions.length} جلسة</span>
          </div>
          <p className="text-[11px] text-slate-500">
            آخر توفيق يدوي:{' '}
            {syncMeta?.lastServerSyncAt
              ? new Date(syncMeta.lastServerSyncAt).toLocaleTimeString('ar-MA', { hour: '2-digit', minute: '2-digit' })
              : 'تلقائي مع كل بث لحظي'}
          </p>
        </div>

        <div className="bg-white rounded-2xl border border-slate-200 p-5 space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-xs font-black text-slate-500">3. سحابة غوغل (Firestore)</span>
            <Cloud className={`w-5 h-5 ${isFirebaseConnected ? 'text-indigo-600' : 'text-slate-400'}`} />
          </div>
          <div className="text-2xl font-black font-mono text-slate-900">
            {isFirebaseConnected ? (
              <>
                {cloudSubs.length || submissions.filter((s) => s.syncState === 'synced').length || diffSummary.cloudCount}{' '}
                <span className="text-xs font-sans font-bold text-slate-500">ملف متزامن سحابياً</span>
              </>
            ) : (
              <span className="text-sm font-sans font-bold text-amber-700">غير مربوط بحساب غوغل</span>
            )}
          </div>
          <p className="text-[11px] text-slate-500 truncate">
            {isFirebaseConnected
              ? `متصل عبر: ${googleUserEmail}`
              : 'اربط حساب غوغل أسفله لتفعيل المزامنة السحابية الآمنة.'}
          </p>
        </div>
      </div>

      {/* Google Sheets & Google Sign-In Control Panel */}
      <div className="bg-white rounded-[24px] sm:rounded-[32px] border border-slate-200 p-5 sm:p-7 space-y-5">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 border-b border-slate-100 pb-4">
          <div className="flex items-start gap-3">
            <div className="p-3 bg-emerald-50 text-emerald-700 rounded-2xl border border-emerald-200 shrink-0">
              <FileSpreadsheet className="w-6 h-6" />
            </div>
            <div>
              <h4 className="text-base font-black text-slate-900">التصدير والمزامنة المباشرة إلى Google Sheets</h4>
              <p className="text-xs text-slate-500 mt-0.5">
                تصدير جدول متكامل من 4 تبويبات (ملخص الجلسة، نتائج التلاميذ، تحليل الأسئلة والعوائق، مقارنة الفصول) مباشرة إلى حسابك في Google Drive.
              </p>
            </div>
          </div>

          <button
            type="button"
            disabled={connectingGoogle}
            onClick={handleConnectGoogleSheets}
            className={`min-h-[44px] px-4 py-2.5 rounded-xl text-xs font-black flex items-center justify-center gap-2 cursor-pointer transition shrink-0 ${
              sheetsConnected
                ? 'bg-emerald-50 text-emerald-800 border border-emerald-200 hover:bg-emerald-100'
                : 'bg-blue-600 hover:bg-blue-700 text-white'
            }`}
          >
            {connectingGoogle ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : sheetsConnected ? (
              <CheckCircle2 className="w-4 h-4" />
            ) : (
              <ShieldCheck className="w-4 h-4" />
            )}
            <span>
              {sheetsConnected
                ? `متصل بـ Google Sheets (${googleUserEmail || 'مفوّض'})`
                : 'ربط حساب غوغل وتفعيل Google Sheets'}
            </span>
          </button>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div className="space-y-1.5">
            <label className="block text-xs font-black text-slate-700">نطاق البيانات المراد تصديرها:</label>
            <select
              value={exportScopeSessionId}
              onChange={(e) => setExportScopeSessionId(e.target.value)}
              className="w-full min-h-[44px] bg-slate-50 border border-slate-200 rounded-xl px-3 text-sm font-bold text-slate-800 outline-none focus:border-indigo-500"
            >
              <option value="all">جميع الجلسات ({submissions.length} ملف)</option>
              {sessions.map((s) => (
                <option key={s.sessionId} value={s.sessionId}>
                  {s.title} — {s.sessionId}
                </option>
              ))}
            </select>
          </div>

          <div className="space-y-1.5">
            <label className="block text-xs font-black text-slate-700">الوجهة في Google Sheets:</label>
            <select
              value={targetSpreadsheetId}
              onChange={(e) => setTargetSpreadsheetId(e.target.value)}
              className="w-full min-h-[44px] bg-slate-50 border border-slate-200 rounded-xl px-3 text-sm font-bold text-slate-800 outline-none focus:border-indigo-500"
            >
              <option value="new">إنشاء ملف Google Sheets جديد</option>
              {sheetExports.map((exp) => (
                <option key={exp.spreadsheetId} value={exp.spreadsheetId}>
                  تحديث: {exp.title}
                </option>
              ))}
            </select>
          </div>

          <div className="space-y-1.5">
            <label className="block text-xs font-black text-slate-700">اسم ملف Google Sheets:</label>
            <input
              type="text"
              disabled={targetSpreadsheetId !== 'new'}
              value={targetSpreadsheetId === 'new' ? customSheetTitle : sheetExports.find((r) => r.spreadsheetId === targetSpreadsheetId)?.title || ''}
              onChange={(e) => setCustomSheetTitle(e.target.value)}
              placeholder={defaultSheetTitle}
              className="w-full min-h-[44px] bg-slate-50 border border-slate-200 rounded-xl px-3 text-sm font-semibold text-slate-800 outline-none focus:border-indigo-500 disabled:opacity-60"
            />
          </div>
        </div>

        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-1">
          <div className="text-xs text-slate-500 flex items-center gap-2">
            <AlertCircle className="w-4 h-4 text-slate-400 shrink-0" />
            <span>
              سيتم تضمين <strong className="text-slate-800 font-mono tabular-nums">{scopedExportSubmissions.length}</strong> سجل تلميذ، مع مؤشرات المصداقية والتناقضات والعوائق.
            </span>
          </div>

          <button
            type="button"
            disabled={exportingSheets || scopedExportSubmissions.length === 0 || !sheetsConnected}
            onClick={() => setShowSheetsConfirmModal(true)}
            className="min-h-[46px] px-5 py-2.5 bg-emerald-600 hover:bg-emerald-700 disabled:bg-slate-300 text-white rounded-xl text-xs font-black flex items-center justify-center gap-2 cursor-pointer transition"
          >
            {exportingSheets ? <Loader2 className="w-4 h-4 animate-spin" /> : <FileSpreadsheet className="w-4 h-4" />}
            <span>{targetSpreadsheetId === 'new' ? 'تصدير إلى Google Sheets' : 'تحديث الملف في Google Sheets'}</span>
          </button>
        </div>

        {/* Previous Google Sheet Exports History */}
        {sheetExports.length > 0 && (
          <div className="border-t border-slate-100 pt-4 space-y-2.5">
            <h5 className="text-xs font-black text-slate-700">ملفات Google Sheets المرتبطة مؤخراً</h5>
            <div className="divide-y divide-slate-100 border border-slate-200 rounded-2xl overflow-hidden">
              {sheetExports.slice(0, 5).map((rec) => (
                <div
                  key={rec.spreadsheetId}
                  className="p-3 sm:p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 bg-slate-50/40"
                >
                  <div>
                    <p className="text-xs font-black text-slate-900">{rec.title}</p>
                    <p className="text-[11px] text-slate-500 tabular-nums">
                      آخر مزامنة: {new Date(rec.lastExportedAt).toLocaleString('ar-MA')} · الصفوف المصدرة: {rec.rowCount}
                    </p>
                  </div>
                  <a
                    href={rec.spreadsheetUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="min-h-[40px] px-3.5 py-2 bg-white hover:bg-emerald-50 text-emerald-700 border border-emerald-200 rounded-xl text-xs font-black inline-flex items-center justify-center gap-1.5 transition shrink-0"
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                    <span>فتح في Google Sheets</span>
                  </a>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Offline Backup / Restore JSON */}
      <div className="bg-white rounded-[24px] border border-slate-200 p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h4 className="text-sm font-black text-slate-900">الأرشفة المحلية اليدوية (JSON Backup)</h4>
          <p className="text-xs text-slate-500 mt-0.5">
            احفظ نسخة احتياطية كاملة على جهازك أو استورد ملفاً محلياً للمزامنة مع الخادم.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            onClick={handleDownloadBackupJson}
            className="min-h-[44px] px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-800 rounded-xl text-xs font-black flex items-center gap-2 cursor-pointer transition"
          >
            <Download className="w-4 h-4" />
            <span>تنزيل نسخة محلية (JSON)</span>
          </button>

          <label className="min-h-[44px] px-4 py-2 bg-white hover:bg-slate-50 text-slate-800 border border-slate-300 rounded-xl text-xs font-black flex items-center gap-2 cursor-pointer transition">
            <Upload className="w-4 h-4" />
            <span>استيراد نسخة (JSON)</span>
            <input type="file" accept=".json,application/json" onChange={handleImportBackupJson} className="hidden" />
          </label>
        </div>
      </div>

      {/* Explicit Confirmation Modal before creating/updating Google Sheets */}
      {showSheetsConfirmModal && (
        <div
          className="fixed inset-0 bg-slate-950/60 backdrop-blur-xs z-[120] flex items-center justify-center p-4"
          dir="rtl"
        >
          <div className="bg-white rounded-3xl border border-slate-200 max-w-md w-full p-6 space-y-4 shadow-2xl">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <h4 className="text-base font-black text-slate-900">تأكيد التصدير إلى Google Sheets</h4>
              <button
                type="button"
                onClick={() => setShowSheetsConfirmModal(false)}
                className="p-1.5 text-slate-400 hover:text-slate-700 rounded-lg cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="space-y-2 text-xs text-slate-700 bg-slate-50 p-4 rounded-2xl border border-slate-200">
              <p>
                <strong>العملية:</strong>{' '}
                {targetSpreadsheetId === 'new' ? 'إنشاء ملف جداول بيانات جديد في حساب غوغل' : 'تحديث واستبدال بيانات الملف المحدد'}
              </p>
              <p>
                <strong>عنوان الملف:</strong>{' '}
                {targetSpreadsheetId === 'new'
                  ? customSheetTitle.trim() || defaultSheetTitle
                  : sheetExports.find((r) => r.spreadsheetId === targetSpreadsheetId)?.title}
              </p>
              <p>
                <strong>التبويبات الأربعة:</strong> ملخص الجلسة · نتائج التلاميذ · تحليل الأسئلة والعوائق · مقارنة الفصول
              </p>
              <p className="tabular-nums">
                <strong>عدد سجلات التلاميذ التي ستُكتب:</strong> {scopedExportSubmissions.length} تلميذ(ة)
              </p>
            </div>

            <div className="flex flex-col-reverse sm:flex-row justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setShowSheetsConfirmModal(false)}
                className="min-h-[44px] px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl text-xs font-black cursor-pointer"
              >
                إلغاء
              </button>
              <button
                type="button"
                onClick={handleConfirmedSheetsExport}
                className="min-h-[44px] px-5 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-black cursor-pointer"
              >
                موافقة وتصدير البيانات
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default DataSyncHub;
