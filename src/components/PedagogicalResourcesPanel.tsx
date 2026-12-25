/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useMemo, useState } from 'react';
import {
  Archive,
  BookOpen,
  CheckCircle2,
  Edit3,
  ExternalLink,
  Eye,
  FileText,
  Library,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { PedagogicalResource } from '../types';
import {
  deletePedagogicalResourceInFirestore,
  fetchPedagogicalResourcesFromFirestore,
  savePedagogicalResourceToFirestore,
} from '../lib/firestoreSync';

interface PedagogicalResourcesPanelProps {
  mode: 'admin' | 'teacher';
  onShowToast?: (message: string, type?: 'success' | 'error') => void;
}

const TARGET_LEVELS = [
  'جميع المستويات',
  'جذع مشترك',
  'الأولى بكالوريا',
  'الثانية بكالوريا',
];

export const PedagogicalResourcesPanel: React.FC<PedagogicalResourcesPanelProps> = ({
  mode,
  onShowToast,
}) => {
  const [items, setItems] = useState<PedagogicalResource[]>([]);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [kindFilter, setKindFilter] = useState<'all' | 'resource' | 'article'>('all');
  const [levelFilter, setLevelFilter] = useState<string>('all');

  // Reader modal
  const [readingItem, setReadingItem] = useState<PedagogicalResource | null>(null);

  // Admin editor modal
  const [isEditorOpen, setIsEditorOpen] = useState<boolean>(false);
  const [editingId, setEditingId] = useState<string | undefined>(undefined);
  const [formKind, setFormKind] = useState<'resource' | 'article'>('resource');
  const [formTitle, setFormTitle] = useState<string>('');
  const [formDescription, setFormDescription] = useState<string>('');
  const [formTargetLevel, setFormTargetLevel] = useState<string>('جميع المستويات');
  const [formUrl, setFormUrl] = useState<string>('');
  const [formContentBody, setFormContentBody] = useState<string>('');
  const [formStatus, setFormStatus] = useState<'published' | 'archived'>('published');
  const [formError, setFormError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState<boolean>(false);

  const loadResources = async () => {
    setIsLoading(true);
    setErrorMsg(null);
    try {
      const res = await fetchPedagogicalResourcesFromFirestore(mode === 'admin');
      setItems(res.items || []);
      if (res.error) {
        setErrorMsg(
          res.error === 'unauthenticated'
            ? 'يرجى تسجيل الدخول بحساب Google الموثق للوصول إلى المكتبة السحابية.'
            : res.error
        );
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'تعذر تحميل الموارد التربوية حالياً.');
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    loadResources();
  }, [mode]);

  const filteredItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return items.filter((item) => {
      if (kindFilter !== 'all' && item.kind !== kindFilter) return false;
      if (levelFilter !== 'all' && item.targetLevel !== levelFilter) return false;
      if (!q) return true;
      return (
        item.title.toLowerCase().includes(q) ||
        item.description.toLowerCase().includes(q) ||
        item.targetLevel.toLowerCase().includes(q)
      );
    });
  }, [items, kindFilter, levelFilter, searchQuery]);

  const openCreateModal = (kind: 'resource' | 'article') => {
    setEditingId(undefined);
    setFormKind(kind);
    setFormTitle('');
    setFormDescription('');
    setFormTargetLevel('جميع المستويات');
    setFormUrl('');
    setFormContentBody('');
    setFormStatus('published');
    setFormError(null);
    setIsEditorOpen(true);
  };

  const openEditModal = (item: PedagogicalResource) => {
    setEditingId(item.id);
    setFormKind(item.kind);
    setFormTitle(item.title);
    setFormDescription(item.description);
    setFormTargetLevel(item.targetLevel || 'جميع المستويات');
    setFormUrl(item.url || '');
    setFormContentBody(item.contentBody || '');
    setFormStatus(item.status);
    setFormError(null);
    setIsEditorOpen(true);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!formTitle.trim()) {
      setFormError('عنوان المورد أو المنشور مطلوب.');
      return;
    }
    const trimmedUrl = formUrl.trim();
    if (trimmedUrl && !/^https:\/\//i.test(trimmedUrl)) {
      setFormError('يجب أن يبدأ الرابط الخارجي بـ https:// فقط.');
      return;
    }

    setIsSaving(true);
    setFormError(null);
    const res = await savePedagogicalResourceToFirestore({
      id: editingId,
      kind: formKind,
      title: formTitle.trim(),
      description: formDescription.trim(),
      targetLevel: formTargetLevel,
      url: trimmedUrl,
      contentBody: formContentBody.trim(),
      status: formStatus,
    });
    setIsSaving(false);

    if (!res.ok || !res.resource) {
      setFormError(res.error || 'تعذر حفظ المورد في قاعدة البيانات السحابية.');
      return;
    }

    setItems((prev) => {
      const idx = prev.findIndex((p) => p.id === res.resource!.id);
      if (idx >= 0) {
        const next = [...prev];
        next[idx] = res.resource!;
        return next;
      }
      return [res.resource!, ...prev];
    });
    setIsEditorOpen(false);
    onShowToast?.(
      editingId
        ? 'تم تحديث المورد البيداغوجي في السحابة بنجاح.'
        : 'تم نشر المورد البيداغوجي الجديد في السحابة بنجاح.',
      'success'
    );
  };

  const handleToggleStatus = async (item: PedagogicalResource) => {
    const nextStatus: 'published' | 'archived' =
      item.status === 'published' ? 'archived' : 'published';
    const res = await savePedagogicalResourceToFirestore({
      ...item,
      status: nextStatus,
    });
    if (res.ok && res.resource) {
      setItems((prev) => prev.map((p) => (p.id === item.id ? res.resource! : p)));
      onShowToast?.(
        nextStatus === 'published' ? 'تم تفعيل ونشر المورد للأساتذة.' : 'تمت أرشفة المورد وإخفاؤه عن العرض العام.',
        'success'
      );
    } else {
      onShowToast?.(res.error || 'فشل تغيير حالة المورد.', 'error');
    }
  };

  const handleDelete = async (item: PedagogicalResource) => {
    const res = await deletePedagogicalResourceInFirestore(item.id);
    if (res.ok) {
      setItems((prev) => prev.filter((p) => p.id !== item.id));
      onShowToast?.('تم حذف المورد التربوي من قاعدة البيانات.', 'success');
    } else {
      onShowToast?.(res.error || 'فشل حذف المورد.', 'error');
    }
  };

  const resourcesCount = items.filter((i) => i.kind === 'resource').length;
  const articlesCount = items.filter((i) => i.kind === 'article').length;

  return (
    <div
      className="bg-white border border-slate-200 rounded-2xl sm:rounded-3xl p-4 sm:p-6 space-y-5 text-right"
      dir="rtl"
    >
      {/* Header */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 border-b border-slate-200 pb-4">
        <div>
          <h3 className="text-base sm:text-lg font-black text-slate-900 flex items-center gap-2">
            <Library className="w-5 h-5 text-blue-600 shrink-0" />
            <span>
              {mode === 'admin'
                ? 'إدارة بنك الموارد والمحتوى التربوي السحابي'
                : 'مكتبة الموارد التربوية والمنشورات الفلسفية'}
            </span>
          </h3>
          <p className="text-xs text-slate-500 mt-1">
            {mode === 'admin'
              ? 'نشر الدلائل والوثائق الرسمية والمقالات التوجيهية مباشرة نحو حسابات الأساتذة عبر Firestore.'
              : 'مراجع معتمدة، بطاقات منهجية، ومقالات ديدكتيكية محدثة مباشرة من الإدارة التربوية.'}
            <span className="mx-1.5 text-slate-300">·</span>
            <span className="font-mono tabular-nums text-slate-700 font-bold">
              {resourcesCount} مورد · {articlesCount} منشور
            </span>
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={loadResources}
            disabled={isLoading}
            className="min-h-[44px] px-3.5 py-2 bg-white hover:bg-slate-50 border border-slate-200 text-slate-700 text-xs font-bold rounded-xl transition flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`w-4 h-4 ${isLoading ? 'animate-spin' : ''}`} />
            <span>تحديث</span>
          </button>

          {mode === 'admin' && (
            <>
              <button
                type="button"
                onClick={() => openCreateModal('resource')}
                className="min-h-[44px] px-4 py-2 bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold rounded-xl transition flex items-center gap-1.5 cursor-pointer"
              >
                <Plus className="w-4 h-4" />
                <span>إضافة مورد بيداغوجي</span>
              </button>
              <button
                type="button"
                onClick={() => openCreateModal('article')}
                className="min-h-[44px] px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold rounded-xl transition flex items-center gap-1.5 cursor-pointer"
              >
                <FileText className="w-4 h-4" />
                <span>كتابة منشور تعليمي</span>
              </button>
            </>
          )}
        </div>
      </div>

      {/* Filters */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <div className="relative">
          <Search className="w-4 h-4 text-slate-400 absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="بحث بالعنوان أو الوصف..."
            className="w-full min-h-[44px] pr-9 pl-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-base sm:text-xs font-semibold text-slate-800 focus:bg-white focus:outline-none focus:border-blue-500"
          />
        </div>

        <select
          aria-label="تصفية حسب نوع المحتوى"
          value={kindFilter}
          onChange={(e) => setKindFilter(e.target.value as any)}
          className="min-h-[44px] px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-base sm:text-xs font-bold text-slate-700 focus:bg-white focus:outline-none focus:border-blue-500"
        >
          <option value="all">كل الأنواع (موارد ومنشورات)</option>
          <option value="resource">موارد ودلائل بيداغوجية</option>
          <option value="article">مقالات ومنشورات توجيهية</option>
        </select>

        <select
          aria-label="تصفية حسب المستوى الدراسي"
          value={levelFilter}
          onChange={(e) => setLevelFilter(e.target.value)}
          className="min-h-[44px] px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-base sm:text-xs font-bold text-slate-700 focus:bg-white focus:outline-none focus:border-blue-500"
        >
          <option value="all">جميع المستويات الدراسية</option>
          {TARGET_LEVELS.map((lvl) => (
            <option key={lvl} value={lvl}>
              {lvl}
            </option>
          ))}
        </select>
      </div>

      {/* Error State */}
      {errorMsg && (
        <div className="p-4 bg-amber-50 border border-amber-200 rounded-xl flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs text-amber-900">
          <span className="font-bold">{errorMsg}</span>
          <button
            type="button"
            onClick={loadResources}
            className="min-h-[40px] px-3.5 py-1.5 bg-white border border-amber-300 rounded-lg font-bold text-amber-900 hover:bg-amber-100 cursor-pointer shrink-0"
          >
            إعادة المحاولة
          </button>
        </div>
      )}

      {/* Content List */}
      {isLoading ? (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 animate-pulse">
          {[1, 2, 3, 4].map((idx) => (
            <div key={idx} className="h-32 bg-slate-100 border border-slate-200 rounded-2xl" />
          ))}
        </div>
      ) : filteredItems.length === 0 ? (
        <div className="p-10 text-center bg-slate-50 border border-dashed border-slate-300 rounded-2xl space-y-2">
          <BookOpen className="w-8 h-8 text-slate-400 mx-auto" />
          <p className="text-sm font-black text-slate-800">
            {items.length === 0
              ? 'لا توجد موارد أو منشورات منشورة في المكتبة السحابية بعد'
              : 'لا توجد نتائج مطابقة لمعايير التصفية الحالية'}
          </p>
          <p className="text-xs text-slate-500 max-w-md mx-auto">
            {mode === 'admin'
              ? 'استخدم زر «إضافة مورد بيداغوجي» أو «كتابة منشور تعليمي» لإغناء المكتبة التربوية للأساتذة.'
              : 'ستظهر هنا الموارد والدلائل المعتمدة بمجرد نشرها من طرف الإدارة التربوية.'}
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {filteredItems.map((item) => {
            const isArticle = item.kind === 'article';
            const isPublished = item.status === 'published';
            return (
              <div
                key={item.id}
                className="p-4 sm:p-5 bg-slate-50/70 border border-slate-200 rounded-2xl flex flex-col justify-between gap-4"
              >
                <div className="space-y-2">
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-start gap-2.5 min-w-0">
                      <div className="w-9 h-9 rounded-xl bg-white border border-slate-200 flex items-center justify-center text-blue-600 shrink-0 mt-0.5">
                        {isArticle ? <FileText className="w-4 h-4" /> : <BookOpen className="w-4 h-4" />}
                      </div>
                      <div className="min-w-0">
                        <h4 className="text-sm font-black text-slate-900 leading-snug">
                          {item.title}
                        </h4>
                        <p className="text-[11px] text-slate-500 font-semibold mt-0.5">
                          {isArticle ? 'منشور تعليمي' : 'مورد بيداغوجي'}
                          <span className="mx-1.5 text-slate-300">·</span>
                          <span>{item.targetLevel}</span>
                          {mode === 'admin' && (
                            <>
                              <span className="mx-1.5 text-slate-300">·</span>
                              <span className={isPublished ? 'text-emerald-700 font-bold' : 'text-slate-500 font-bold'}>
                                {isPublished ? 'منشور ✓' : 'مؤرشف'}
                              </span>
                            </>
                          )}
                        </p>
                      </div>
                    </div>
                  </div>

                  {item.description && (
                    <p className="text-xs text-slate-600 leading-relaxed line-clamp-2">
                      {item.description}
                    </p>
                  )}
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-slate-200/80">
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setReadingItem(item)}
                      className="min-h-[40px] px-3 py-1.5 bg-white hover:bg-slate-100 border border-slate-200 text-slate-800 rounded-xl text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer transition"
                    >
                      <Eye className="w-3.5 h-3.5 text-blue-600" />
                      <span>قراءة التفاصيل</span>
                    </button>

                    {item.url && (
                      <a
                        href={item.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="min-h-[40px] px-3 py-1.5 bg-blue-50 hover:bg-blue-100 border border-blue-200 text-blue-800 rounded-xl text-xs font-bold inline-flex items-center gap-1.5 transition"
                      >
                        <ExternalLink className="w-3.5 h-3.5" />
                        <span>فتح الرابط</span>
                      </a>
                    )}
                  </div>

                  {mode === 'admin' && (
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => handleToggleStatus(item)}
                        title={isPublished ? 'أرشفة' : 'نشر'}
                        className="min-h-[40px] px-2.5 py-1.5 bg-white hover:bg-slate-100 border border-slate-200 text-slate-700 rounded-xl text-xs font-bold inline-flex items-center gap-1 cursor-pointer transition"
                      >
                        {isPublished ? (
                          <>
                            <Archive className="w-3.5 h-3.5 text-amber-600" />
                            <span>أرشفة</span>
                          </>
                        ) : (
                          <>
                            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
                            <span>نشر</span>
                          </>
                        )}
                      </button>

                      <button
                        type="button"
                        onClick={() => openEditModal(item)}
                        aria-label={`تعديل ${item.title}`}
                        className="min-h-[40px] min-w-[40px] p-2 bg-white hover:bg-slate-100 border border-slate-200 text-slate-700 rounded-xl inline-flex items-center justify-center cursor-pointer transition"
                      >
                        <Edit3 className="w-3.5 h-3.5" />
                      </button>

                      <button
                        type="button"
                        onClick={() => handleDelete(item)}
                        aria-label={`حذف ${item.title}`}
                        className="min-h-[40px] min-w-[40px] p-2 bg-white hover:bg-rose-50 border border-slate-200 text-rose-600 rounded-xl inline-flex items-center justify-center cursor-pointer transition"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Reader Modal */}
      {readingItem && (
        <div
          className="fixed inset-0 z-[120] bg-slate-950/70 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4"
          dir="rtl"
        >
          <div className="bg-white border border-slate-200 rounded-3xl max-w-2xl w-full max-h-[90vh] flex flex-col overflow-hidden shadow-2xl">
            <div className="p-4 sm:p-6 bg-slate-50 border-b border-slate-200 flex items-start justify-between gap-3 shrink-0">
              <div>
                <p className="text-[11px] font-bold text-slate-500">
                  {readingItem.kind === 'article' ? 'منشور تعليمي' : 'مورد بيداغوجي'} ·{' '}
                  {readingItem.targetLevel} ·{' '}
                  <span className="font-mono tabular-nums">
                    {new Date(readingItem.updatedAt || readingItem.createdAt).toLocaleDateString('ar-MA')}
                  </span>
                </p>
                <h4 className="text-base sm:text-lg font-black text-slate-900 mt-1">
                  {readingItem.title}
                </h4>
              </div>
              <button
                type="button"
                onClick={() => setReadingItem(null)}
                className="min-h-[44px] min-w-[44px] rounded-xl text-slate-500 hover:bg-slate-200 flex items-center justify-center cursor-pointer shrink-0"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-5 sm:p-6 overflow-y-auto space-y-4 text-right">
              {readingItem.description && (
                <p className="text-xs font-bold text-slate-700 bg-slate-50 border border-slate-200 rounded-xl p-3.5 leading-relaxed">
                  {readingItem.description}
                </p>
              )}

              {readingItem.contentBody ? (
                <div className="text-sm text-slate-800 leading-loose whitespace-pre-line">
                  {readingItem.contentBody}
                </div>
              ) : (
                <p className="text-xs text-slate-500">
                  لا يوجد نص تفصيلي مرفق؛ يمكنك فتح الرابط المعتمد أدناه للاطلاع على الوثيقة الكاملة.
                </p>
              )}

              {readingItem.url && (
                <div className="pt-2">
                  <a
                    href={readingItem.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="min-h-[44px] px-4 py-2.5 bg-blue-600 hover:bg-blue-700 text-white rounded-xl text-xs font-bold inline-flex items-center gap-2 transition"
                  >
                    <ExternalLink className="w-4 h-4" />
                    <span>الانتقال إلى المورد الخارجي الموثق</span>
                  </a>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Admin Create/Edit Modal */}
      {mode === 'admin' && isEditorOpen && (
        <div
          className="fixed inset-0 z-[120] bg-slate-950/70 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4"
          dir="rtl"
        >
          <div className="bg-white border border-slate-200 rounded-3xl max-w-xl w-full max-h-[92vh] flex flex-col overflow-hidden shadow-2xl">
            <div className="p-4 sm:p-5 bg-slate-50 border-b border-slate-200 flex items-center justify-between">
              <h4 className="font-black text-sm sm:text-base text-slate-900">
                {editingId
                  ? 'تعديل مورد أو منشور تربوي'
                  : formKind === 'article'
                  ? 'نشر منشور تعليمي جديد'
                  : 'إضافة مورد بيداغوجي جديد'}
              </h4>
              <button
                type="button"
                onClick={() => setIsEditorOpen(false)}
                className="min-h-[44px] min-w-[44px] rounded-xl text-slate-500 hover:bg-slate-200 flex items-center justify-center cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleSave} className="p-5 sm:p-6 overflow-y-auto space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">النوع</label>
                  <select
                    value={formKind}
                    onChange={(e) => setFormKind(e.target.value as 'resource' | 'article')}
                    className="w-full min-h-[44px] px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-base sm:text-xs font-bold text-slate-800"
                  >
                    <option value="resource">مورد بيداغوجي (دليل / حقيبة / PDF)</option>
                    <option value="article">منشور أو مقالة تعليمية</option>
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">المستوى المستهدف</label>
                  <select
                    value={formTargetLevel}
                    onChange={(e) => setFormTargetLevel(e.target.value)}
                    className="w-full min-h-[44px] px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-base sm:text-xs font-bold text-slate-800"
                  >
                    {TARGET_LEVELS.map((lvl) => (
                      <option key={lvl} value={lvl}>
                        {lvl}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">العنوان *</label>
                <input
                  type="text"
                  required
                  maxLength={200}
                  value={formTitle}
                  onChange={(e) => setFormTitle(e.target.value)}
                  placeholder="مثال: التوجيهات التربوية لمادة الفلسفة أو منهجية القولة..."
                  className="w-full min-h-[44px] px-3.5 py-2 bg-slate-50 border border-slate-200 rounded-xl text-base sm:text-xs font-semibold text-slate-900 focus:bg-white focus:outline-none focus:border-blue-500"
                />
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">وصف موجز</label>
                <input
                  type="text"
                  maxLength={500}
                  value={formDescription}
                  onChange={(e) => setFormDescription(e.target.value)}
                  placeholder="تعريف مقتضب يظهر في بطاقة المورد للأساتذة..."
                  className="w-full min-h-[44px] px-3.5 py-2 bg-slate-50 border border-slate-200 rounded-xl text-base sm:text-xs text-slate-800 focus:bg-white focus:outline-none focus:border-blue-500"
                />
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">
                  رابط خارجي آمن (اختياري، يبدأ بـ https://)
                </label>
                <input
                  type="url"
                  dir="ltr"
                  maxLength={500}
                  value={formUrl}
                  onChange={(e) => setFormUrl(e.target.value)}
                  placeholder="https://example.org/philosophy-guide.pdf"
                  className="w-full min-h-[44px] px-3.5 py-2 bg-slate-50 border border-slate-200 rounded-xl text-base sm:text-xs font-mono text-slate-800 focus:bg-white focus:outline-none focus:border-blue-500 text-left"
                />
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">
                  المضمون التفصيلي / النص التربوي (اختياري)
                </label>
                <textarea
                  rows={4}
                  maxLength={5000}
                  value={formContentBody}
                  onChange={(e) => setFormContentBody(e.target.value)}
                  placeholder="اكتب مضمون المقال أو التوجيهات الديدكتيكية هنا..."
                  className="w-full px-3.5 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-base sm:text-xs text-slate-800 focus:bg-white focus:outline-none focus:border-blue-500 leading-relaxed"
                />
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">حالة النشر</label>
                <select
                  value={formStatus}
                  onChange={(e) => setFormStatus(e.target.value as 'published' | 'archived')}
                  className="w-full min-h-[44px] px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-base sm:text-xs font-bold text-slate-800"
                >
                  <option value="published">منشور (متاح للأساتذة)</option>
                  <option value="archived">مؤرشف (مخفي عن الأساتذة)</option>
                </select>
              </div>

              {formError && (
                <div className="p-3 bg-rose-50 border border-rose-200 rounded-xl text-xs font-bold text-rose-700">
                  {formError}
                </div>
              )}

              <div className="flex flex-col-reverse sm:flex-row justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setIsEditorOpen(false)}
                  className="min-h-[44px] px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl text-xs font-bold cursor-pointer"
                >
                  إلغاء
                </button>
                <button
                  type="submit"
                  disabled={isSaving}
                  className="min-h-[44px] px-5 py-2 bg-slate-900 hover:bg-slate-800 disabled:opacity-60 text-white rounded-xl text-xs font-bold cursor-pointer"
                >
                  {isSaving ? 'جاري الحفظ...' : editingId ? 'حفظ التعديلات' : 'نشر في السحابة'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};

export default PedagogicalResourcesPanel;
