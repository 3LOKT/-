import { useEffect, useRef, useState } from 'react';
import {
  Download,
  Image as ImageIcon,
  Palette,
  PenLine,
  Upload,
  UserMinus,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import type { ParsedColorResult, PrivateRoleRecord, ServerMemberItem } from '../types';

interface RoleCardStudioProps {
  role: PrivateRoleRecord;
  isSandbox: boolean;
  supportsDualColor: boolean;
  serverMembers: ServerMemberItem[];
  onUpdated: (updated: PrivateRoleRecord) => void;
}

type ActiveDialog =
  | 'rename'
  | 'color'
  | 'icon'
  | 'give'
  | 'members'
  | 'remove'
  | null;

const QUICK_COLOR_PRESETS = [
  { label: 'أبيض مزرق', value: 'أبيض مزرق' },
  { label: 'أحمر مسود لامع', value: 'أحمر مسود لامع' },
  { label: 'فضي كروم', value: 'فضي كروم' },
  { label: 'أزرق لامع', value: 'أزرق لامع' },
  { label: 'أحمر وأبيض', value: 'أحمر وأبيض' },
  { label: 'ذهبي لامع', value: 'ذهبي لامع' },
  { label: 'بنفسجي لامع', value: 'بنفسجي لامع' },
  { label: 'أسود فاحم', value: 'أسود فاحم' },
];

export function RoleCardStudio({
  role,
  isSandbox,
  supportsDualColor,
  serverMembers,
  onUpdated,
}: RoleCardStudioProps) {
  const [activeDialog, setActiveDialog] = useState<ActiveDialog>(null);
  const [nameInput, setNameInput] = useState(role.name);
  const [colorInput, setColorInput] = useState(
    role.secondaryColor
      ? `${role.primaryColor}, ${role.secondaryColor}`
      : role.primaryColor,
  );
  const [colorPreview, setColorPreview] = useState<ParsedColorResult | null>(null);
  const [iconInput, setIconInput] = useState(role.iconUrl || '');
  const [memberInput, setMemberInput] = useState('');
  const [selectedGiveMemberId, setSelectedGiveMemberId] = useState('');
  const [selectedRemoveId, setSelectedRemoveId] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [uploadingIcon, setUploadingIcon] = useState(false);
  const [iconUploadError, setIconUploadError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [imageBust, setImageBust] = useState(role.cardVersion);
  const iconFileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setNameInput(role.name);
    setColorInput(
      role.secondaryColor
        ? `${role.primaryColor}, ${role.secondaryColor}`
        : role.primaryColor,
    );
    setIconInput(role.iconUrl || '');
    setImageBust(role.cardVersion);
  }, [role]);

  useEffect(() => {
    if (activeDialog !== 'color') return;
    const timer = window.setTimeout(async () => {
      try {
        const res = await fetch('/api/color/parse', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ input: colorInput }),
        });
        if (res.ok) {
          setColorPreview((await res.json()) as ParsedColorResult);
        }
      } catch {
        // Ignore transient preview errors
      }
    }, 150);
    return () => window.clearTimeout(timer);
  }, [colorInput, activeDialog]);

  const cardUrl = `/api/cards/${encodeURIComponent(role.guildId)}/${encodeURIComponent(role.roleId)}.png?v=${imageBust}`;

  const submitUpdate = async (payload: Record<string, unknown>, successMessage: string) => {
    setSubmitting(true);
    setFeedback(null);
    try {
      const endpoint = isSandbox
        ? '/api/sandbox/role'
        : `/api/guilds/${encodeURIComponent(role.guildId)}/private-roles/${encodeURIComponent(role.roleId)}`;
      const method = isSandbox ? 'POST' : 'PATCH';
      const res = await fetch(endpoint, {
        method,
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify(payload),
      });
      const data = (await res.json()) as { ok?: boolean; role?: PrivateRoleRecord; error?: string };
      if (!res.ok || !data.role) {
        throw new Error(data.error || 'تعذر تنفيذ التعديل');
      }
      onUpdated(data.role);
      setImageBust(data.role.cardVersion);
      setActiveDialog(null);
      setFeedback({ type: 'ok', text: successMessage });
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'حدث خطأ غير متوقع',
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handleUploadIconFile = async (file: File) => {
    setIconUploadError(null);
    if (file.size > 3 * 1024 * 1024) {
      setIconUploadError('حجم الصورة يجب أن يكون أقل من 3 ميجابايت.');
      return;
    }
    setUploadingIcon(true);
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(new Error('تعذر قراءة ملف الصورة.'));
        reader.readAsDataURL(file);
      });
      const res = await fetch('/api/uploads/role-icon', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ dataUrl }),
      });
      const data = (await res.json()) as { ok?: boolean; iconUrl?: string; error?: string };
      if (!res.ok || !data.iconUrl) {
        throw new Error(data.error || 'تعذر رفع الصورة');
      }
      setIconInput(data.iconUrl);
    } catch (err) {
      setIconUploadError(err instanceof Error ? err.message : 'فشل رفع الصورة');
    } finally {
      setUploadingIcon(false);
    }
  };

  const removableMembers = role.members.filter((m) => m.id !== role.ownerId);

  return (
    <div className="space-y-6">
      {/* Command Header */}
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-white/[0.08] pb-4">
        <div>
          <h2 className="text-lg font-semibold text-[#F8FAFC]">
            معاينة أمر <span className="font-mono-tabular text-[#8BB8FF]">!رولي</span> التفاعلية
          </h2>
          <p className="mt-1 text-sm text-[#94A3B8]">
            {isSandbox
              ? 'وضع تجربة الاستوديو — أي تعديل يعيد توليد صورة البطاقة فوراً بنفس ستايل البوت داخل ديسكورد'
              : `متصل مباشرة بالرول في السيرفر · مالك الرول: @${role.ownerUsername}`}
          </p>
        </div>
        <div className="flex items-center gap-3">
          <a
            href={cardUrl}
            download={`vip-role-${role.roleId}.png`}
            className="inline-flex items-center gap-2 rounded-lg border border-white/[0.12] bg-[#111724] px-4 py-2 text-xs font-medium text-[#E2E8F0] transition-colors hover:border-white/25 hover:bg-[#161F30] whitespace-nowrap shrink-0"
          >
            <Download className="h-3.5 w-3.5" />
            <span>تحميل PNG</span>
          </a>
        </div>
      </div>

      {/* Simulated Discord Message Frame */}
      <div className="rounded-2xl border border-white/[0.09] bg-[#0B0F17] p-5 sm:p-6">
        {/* User trigger line */}
        <div className="mb-4 flex items-center gap-3 text-sm text-[#94A3B8]">
          <div className="flex h-8 w-8 items-center justify-center rounded-full border border-white/15 bg-[#131A29] text-xs font-semibold text-[#E2E8F0]">
            {role.ownerDisplayName.slice(0, 1)}
          </div>
          <span className="font-medium text-[#E2E8F0]">{role.ownerDisplayName}</span>
          <span aria-hidden="true">·</span>
          <code className="rounded bg-[#141C2B] px-2 py-0.5 font-mono-tabular text-xs text-[#8BB8FF]">
            !رولي
          </code>
        </div>

        {/* Bot reply with rendered PNG */}
        <div className="space-y-4">
          <div className="overflow-hidden rounded-xl border border-white/[0.1] bg-[#06080D]">
            <img
              src={cardUrl}
              alt={`بطاقة رول ${role.name}`}
              className="block w-full h-auto object-contain"
              referrerPolicy="no-referrer"
            />
          </div>

          {/* Interactive VIP Discord ActionRows (Buttons side-by-side) */}
          <div className="space-y-2.5 pt-1">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  setFeedback(null);
                  setActiveDialog('rename');
                }}
                className="inline-flex items-center gap-2 rounded-md border border-white/[0.12] bg-[#171E2E] px-4 py-2 text-xs font-medium text-[#F1F5F9] transition-colors hover:border-white/25 hover:bg-[#1E273B] whitespace-nowrap shrink-0"
              >
                <PenLine className="h-3.5 w-3.5 text-[#CBD5E1]" />
                <span>تغيير اسم الرول</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setFeedback(null);
                  setActiveDialog('color');
                }}
                className="inline-flex items-center gap-2 rounded-md bg-[#4F8BFF] px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-[#3B78F5] whitespace-nowrap shrink-0"
              >
                <Palette className="h-3.5 w-3.5" />
                <span>تغيير لون الرول</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setFeedback(null);
                  setActiveDialog('icon');
                }}
                className="inline-flex items-center gap-2 rounded-md border border-white/[0.12] bg-[#171E2E] px-4 py-2 text-xs font-medium text-[#F1F5F9] transition-colors hover:border-white/25 hover:bg-[#1E273B] whitespace-nowrap shrink-0"
              >
                <ImageIcon className="h-3.5 w-3.5 text-[#CBD5E1]" />
                <span>تغيير صورة الرول</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setFeedback(null);
                  setActiveDialog('give');
                }}
                className="inline-flex items-center gap-2 rounded-md border border-emerald-500/30 bg-emerald-600/20 px-4 py-2 text-xs font-medium text-emerald-200 transition-colors hover:bg-emerald-600/30 whitespace-nowrap shrink-0"
              >
                <UserPlus className="h-3.5 w-3.5" />
                <span>إعطاء الرول لعضو</span>
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  setFeedback(null);
                  setActiveDialog('members');
                }}
                className="inline-flex items-center gap-2 rounded-md border border-white/[0.12] bg-[#171E2E] px-4 py-2 text-xs font-medium text-[#F1F5F9] transition-colors hover:border-white/25 hover:bg-[#1E273B] whitespace-nowrap shrink-0"
              >
                <Users className="h-3.5 w-3.5 text-[#CBD5E1]" />
                <span>عرض الأعضاء ({role.memberCount})</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setFeedback(null);
                  setSelectedRemoveId(removableMembers[0]?.id || '');
                  setActiveDialog('remove');
                }}
                className="inline-flex items-center gap-2 rounded-md border border-rose-500/30 bg-rose-600/20 px-4 py-2 text-xs font-medium text-rose-200 transition-colors hover:bg-rose-600/30 whitespace-nowrap shrink-0"
              >
                <UserMinus className="h-3.5 w-3.5" />
                <span>إزالة عضو</span>
              </button>
            </div>
          </div>
        </div>
      </div>

      {feedback && (
        <div
          role="status"
          className={`rounded-xl border px-4 py-3 text-sm ${
            feedback.type === 'ok'
              ? 'border-emerald-500/30 bg-emerald-950/30 text-emerald-200'
              : 'border-rose-500/30 bg-rose-950/30 text-rose-200'
          }`}
        >
          {feedback.text}
        </div>
      )}

      {/* Interactive Modal corresponding to clicked VIP button */}
      {activeDialog && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-lg rounded-2xl border border-white/[0.12] bg-[#0B0F17] p-6 shadow-2xl">
            <div className="mb-5 flex items-center justify-between border-b border-white/[0.08] pb-3">
              <h3 className="text-base font-semibold text-[#F8FAFC]">
                {activeDialog === 'rename' && 'تغيير اسم الرول الخاص'}
                {activeDialog === 'color' && 'تغيير لون الرول (هيكس أو اسم عربي)'}
                {activeDialog === 'icon' && 'تغيير صورة الرول'}
                {activeDialog === 'give' && 'إعطاء الرول لعضو'}
                {activeDialog === 'members' && `قائمة أعضاء رول: ${role.name}`}
                {activeDialog === 'remove' && 'إزالة عضو من الرول'}
              </h3>
              <button
                type="button"
                onClick={() => setActiveDialog(null)}
                className="rounded-lg p-1.5 text-[#94A3B8] transition-colors hover:bg-white/[0.06] hover:text-white"
                aria-label="إغلاق"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {activeDialog === 'rename' && (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void submitUpdate({ name: nameInput }, 'تم تغيير اسم الرول وتحديث البطاقة.');
                }}
                className="space-y-4"
              >
                <div>
                  <label className="mb-2 block text-xs font-medium text-[#CBD5E1]">
                    اسم الرول الجديد
                  </label>
                  <input
                    type="text"
                    value={nameInput}
                    onChange={(e) => setNameInput(e.target.value)}
                    maxLength={80}
                    required
                    className="w-full rounded-lg border border-white/[0.12] bg-[#06080D] px-3.5 py-2.5 text-sm text-white outline-none focus:border-[#4F8BFF]"
                    placeholder="مثال: VIP · النخبة الملكية"
                  />
                </div>
                <div className="flex justify-end gap-2 pt-2">
                  <button
                    type="button"
                    onClick={() => setActiveDialog(null)}
                    className="rounded-lg border border-white/[0.1] px-4 py-2 text-xs font-medium text-[#CBD5E1] hover:bg-white/[0.05]"
                  >
                    إلغاء
                  </button>
                  <button
                    type="submit"
                    disabled={submitting}
                    className="rounded-lg bg-[#4F8BFF] px-5 py-2 text-xs font-semibold text-white hover:bg-[#3B78F5] disabled:opacity-50"
                  >
                    {submitting ? 'جاري الحفظ...' : 'حفظ وتحديث الصورة'}
                  </button>
                </div>
              </form>
            )}

            {activeDialog === 'color' && (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void submitUpdate(
                    { colorInput },
                    'تم تحديث لون الرول وإعادة توليد صورة البطاقة.',
                  );
                }}
                className="space-y-4"
              >
                <div>
                  <label className="mb-2 block text-xs font-medium text-[#CBD5E1]">
                    أدخل كود هيكس أو وصفاً عربياً (مثل: أبيض مزرق، أحمر مسود لامع، أو أحمر وأبيض)
                  </label>
                  <input
                    type="text"
                    value={colorInput}
                    onChange={(e) => setColorInput(e.target.value)}
                    required
                    className="w-full rounded-lg border border-white/[0.12] bg-[#06080D] px-3.5 py-2.5 text-sm text-white outline-none focus:border-[#4F8BFF]"
                    placeholder="مثال: #4F8BFF أو أبيض مزرق أو أحمر مسود لامع"
                  />
                  <p className="mt-1.5 text-xs text-[#64748B]">
                    {supportsDualColor || isSandbox
                      ? 'دعم اللونين مفعل: كتابة لونين (مثل أحمر وأبيض) تطبق تدرجاً ثنائياً على البطاقة والسيرفر.'
                      : 'هذا السيرفر لا يدعم اللونين المشتركة حالياً (بوستات غير كافية) — استخدم لوناً واحداً مثل: أبيض مزرق أو أحمر مسود لامع.'}
                  </p>
                  {!isSandbox && !supportsDualColor && colorPreview?.isDual && (
                    <div className="mt-2.5 rounded-lg border border-amber-500/35 bg-amber-950/25 px-3 py-2 text-xs text-amber-200">
                      ما يمديك تحط لونين لأن السيرفر ما يدعم ميزة اللونين المشتركة أو ما عنده بوستات
                      كافية حالياً. اكتب لوناً واحداً فقط (مثل: أبيض مزرق أو أحمر مسود لامع).
                    </div>
                  )}
                </div>

                {/* Live Parsed Color Preview */}
                {colorPreview && (
                  <div className="flex items-center justify-between rounded-xl border border-white/[0.08] bg-[#06080D] px-4 py-3">
                    <div className="flex items-center gap-3">
                      <span
                        className="h-6 w-6 rounded-full border border-white/30"
                        style={{
                          background: colorPreview.secondaryHex
                            ? `linear-gradient(135deg, ${colorPreview.primaryHex} 50%, ${colorPreview.secondaryHex} 50%)`
                            : colorPreview.primaryHex,
                        }}
                      />
                      <span className="text-sm text-[#E2E8F0]">
                        {colorPreview.valid ? colorPreview.labelAr : colorPreview.error}
                      </span>
                    </div>
                    {colorPreview.valid && (
                      <span className="font-mono-tabular text-xs text-[#94A3B8]">
                        {colorPreview.primaryHex}
                        {colorPreview.secondaryHex ? ` / ${colorPreview.secondaryHex}` : ''}
                      </span>
                    )}
                  </div>
                )}

                <div className="flex flex-wrap gap-1.5">
                  {QUICK_COLOR_PRESETS.map((preset) => (
                    <button
                      key={preset.value}
                      type="button"
                      onClick={() => setColorInput(preset.value)}
                      className="rounded-md border border-white/[0.08] bg-[#111724] px-2.5 py-1 text-xs text-[#CBD5E1] transition-colors hover:border-[#4F8BFF]/50 hover:text-white"
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>

                <div className="flex justify-end gap-2 pt-2">
                  <button
                    type="button"
                    onClick={() => setActiveDialog(null)}
                    className="rounded-lg border border-white/[0.1] px-4 py-2 text-xs font-medium text-[#CBD5E1] hover:bg-white/[0.05]"
                  >
                    إلغاء
                  </button>
                  <button
                    type="submit"
                    disabled={
                      submitting ||
                      (colorPreview !== null && !colorPreview.valid) ||
                      (!isSandbox && !supportsDualColor && Boolean(colorPreview?.isDual))
                    }
                    className="rounded-lg bg-[#4F8BFF] px-5 py-2 text-xs font-semibold text-white hover:bg-[#3B78F5] disabled:opacity-50"
                  >
                    {submitting ? 'جاري التحديث...' : 'تطبيق اللون'}
                  </button>
                </div>
              </form>
            )}

            {activeDialog === 'icon' && (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void submitUpdate(
                    { iconUrl: iconInput.trim() || null },
                    'تم تحديث صورة الرول وتوليد البطاقة.',
                  );
                }}
                className="space-y-4"
              >
                <div className="space-y-2.5">
                  <label className="block text-xs font-medium text-[#CBD5E1]">
                    ارفع صورة مباشرة من جهازك (بدون رابط)
                  </label>
                  <input
                    ref={iconFileInputRef}
                    type="file"
                    accept="image/png,image/jpeg,image/webp,image/gif"
                    className="hidden"
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      if (file) void handleUploadIconFile(file);
                      e.target.value = '';
                    }}
                  />
                  <div className="flex flex-wrap items-center gap-3 rounded-xl border border-dashed border-white/[0.16] bg-[#06080D] p-3.5">
                    {iconInput ? (
                      <img
                        src={iconInput}
                        alt="معاينة صورة الرول"
                        className="h-12 w-12 rounded-xl border border-white/20 object-cover shrink-0"
                        referrerPolicy="no-referrer"
                      />
                    ) : (
                      <div className="flex h-12 w-12 items-center justify-center rounded-xl border border-white/10 bg-[#111724] text-[#8BB8FF] shrink-0">
                        <ImageIcon className="h-5 w-5" />
                      </div>
                    )}
                    <div className="flex flex-1 flex-wrap items-center gap-2">
                      <button
                        type="button"
                        disabled={uploadingIcon}
                        onClick={() => iconFileInputRef.current?.click()}
                        className="inline-flex items-center gap-2 rounded-lg bg-[#172136] px-3.5 py-2 text-xs font-medium text-[#E2E8F0] transition-colors hover:bg-[#1E2B45] disabled:opacity-50"
                      >
                        <Upload className="h-3.5 w-3.5 text-[#8BB8FF]" />
                        <span>{uploadingIcon ? 'جاري الرفع...' : 'اختيار صورة من الجهاز'}</span>
                      </button>
                      {iconInput && (
                        <button
                          type="button"
                          onClick={() => setIconInput('')}
                          className="rounded-lg border border-white/[0.1] px-3 py-2 text-xs text-[#94A3B8] hover:border-rose-500/40 hover:text-rose-200"
                        >
                          إزالة الصورة
                        </button>
                      )}
                    </div>
                  </div>
                  {iconUploadError && (
                    <p className="text-xs text-rose-300">{iconUploadError}</p>
                  )}
                </div>

                <div>
                  <label className="mb-1.5 block text-xs font-medium text-[#94A3B8]">
                    أو أدخل رابط صورة (HTTPS اختياري) — اترك الكل فارغاً للعودة لشعار النجمة الفضية
                  </label>
                  <input
                    type="text"
                    value={iconInput}
                    onChange={(e) => setIconInput(e.target.value)}
                    dir="ltr"
                    className="w-full rounded-lg border border-white/[0.12] bg-[#06080D] px-3.5 py-2 font-mono-tabular text-xs text-white outline-none focus:border-[#4F8BFF]"
                    placeholder="/api/role-icons/... أو https://..."
                  />
                </div>

                <div className="flex justify-end gap-2 pt-2">
                  <button
                    type="button"
                    onClick={() => setActiveDialog(null)}
                    className="rounded-lg border border-white/[0.1] px-4 py-2 text-xs font-medium text-[#CBD5E1] hover:bg-white/[0.05]"
                  >
                    إلغاء
                  </button>
                  <button
                    type="submit"
                    disabled={submitting || uploadingIcon}
                    className="rounded-lg bg-[#4F8BFF] px-5 py-2 text-xs font-semibold text-white hover:bg-[#3B78F5] disabled:opacity-50"
                  >
                    {submitting ? 'جاري التحديث...' : 'حفظ الصورة'}
                  </button>
                </div>
              </form>
            )}

            {activeDialog === 'give' && (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  if (isSandbox) {
                    void submitUpdate(
                      { addMemberName: memberInput },
                      `تم منح الرول إلى ${memberInput} وتحديث عدد الأعضاء.`,
                    );
                    setMemberInput('');
                  } else {
                    void submitUpdate(
                      { addMemberId: selectedGiveMemberId },
                      'تم منح الرول للعضو وتحديث البطاقة.',
                    );
                  }
                }}
                className="space-y-4"
              >
                {isSandbox ? (
                  <div>
                    <label className="mb-2 block text-xs font-medium text-[#CBD5E1]">
                      اسم العضو التجريبي لإضافته إلى الرول
                    </label>
                    <input
                      type="text"
                      value={memberInput}
                      onChange={(e) => setMemberInput(e.target.value)}
                      required
                      className="w-full rounded-lg border border-white/[0.12] bg-[#06080D] px-3.5 py-2.5 text-sm text-white outline-none focus:border-[#4F8BFF]"
                      placeholder="مثال: خالد"
                    />
                  </div>
                ) : (
                  <div>
                    <label className="mb-2 block text-xs font-medium text-[#CBD5E1]">
                      اختر العضو من السيرفر
                    </label>
                    <select
                      value={selectedGiveMemberId}
                      onChange={(e) => setSelectedGiveMemberId(e.target.value)}
                      required
                      className="w-full rounded-lg border border-white/[0.12] bg-[#06080D] px-3.5 py-2.5 text-sm text-white outline-none focus:border-[#4F8BFF]"
                    >
                      <option value="">-- اختر عضواً --</option>
                      {serverMembers
                        .filter((sm) => !role.members.some((rm) => rm.id === sm.id))
                        .map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.displayName} (@{m.username})
                          </option>
                        ))}
                    </select>
                  </div>
                )}
                <div className="flex justify-end gap-2 pt-2">
                  <button
                    type="button"
                    onClick={() => setActiveDialog(null)}
                    className="rounded-lg border border-white/[0.1] px-4 py-2 text-xs font-medium text-[#CBD5E1] hover:bg-white/[0.05]"
                  >
                    إلغاء
                  </button>
                  <button
                    type="submit"
                    disabled={submitting}
                    className="rounded-lg bg-emerald-600 px-5 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
                  >
                    {submitting ? 'جاري المنح...' : 'منح الرول'}
                  </button>
                </div>
              </form>
            )}

            {activeDialog === 'members' && (
              <div className="space-y-3">
                <div className="max-h-72 divide-y divide-white/[0.06] overflow-y-auto rounded-xl border border-white/[0.08] bg-[#06080D]">
                  {role.members.map((m, idx) => (
                    <div key={m.id} className="flex items-center justify-between px-4 py-2.5">
                      <div className="flex items-center gap-3">
                        <span className="font-mono-tabular text-xs text-[#64748B] w-5">
                          {idx + 1}.
                        </span>
                        {m.avatarUrl ? (
                          <img
                            src={m.avatarUrl}
                            alt={m.displayName}
                            className="h-7 w-7 rounded-full object-cover"
                            referrerPolicy="no-referrer"
                          />
                        ) : (
                          <div className="flex h-7 w-7 items-center justify-center rounded-full bg-[#151D2E] text-xs font-semibold text-[#CBD5E1]">
                            {m.displayName.slice(0, 1)}
                          </div>
                        )}
                        <div>
                          <div className="text-sm font-medium text-[#F1F5F9]">
                            {m.displayName}
                          </div>
                          <div className="font-mono-tabular text-xs text-[#64748B]">
                            @{m.username}
                          </div>
                        </div>
                      </div>
                      {m.id === role.ownerId && (
                        <span className="text-xs font-medium text-[#8BB8FF]">
                          مالك الرول الرسمي
                        </span>
                      )}
                    </div>
                  ))}
                </div>
                <div className="flex justify-end pt-1">
                  <button
                    type="button"
                    onClick={() => setActiveDialog(null)}
                    className="rounded-lg border border-white/[0.1] px-4 py-2 text-xs font-medium text-[#CBD5E1] hover:bg-white/[0.05]"
                  >
                    إغلاق
                  </button>
                </div>
              </div>
            )}

            {activeDialog === 'remove' && (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!selectedRemoveId) return;
                  void submitUpdate(
                    { removeMemberId: selectedRemoveId },
                    'تمت إزالة العضو وتحديث صورة البطاقة.',
                  );
                }}
                className="space-y-4"
              >
                {removableMembers.length === 0 ? (
                  <p className="text-sm text-[#94A3B8]">
                    لا يوجد أعضاء آخرون غير مالك الرول لإزالتهم.
                  </p>
                ) : (
                  <div>
                    <label className="mb-2 block text-xs font-medium text-[#CBD5E1]">
                      اختر العضو لإزالته من الرول (مالك الرول محمي)
                    </label>
                    <select
                      value={selectedRemoveId}
                      onChange={(e) => setSelectedRemoveId(e.target.value)}
                      required
                      className="w-full rounded-lg border border-white/[0.12] bg-[#06080D] px-3.5 py-2.5 text-sm text-white outline-none focus:border-[#4F8BFF]"
                    >
                      {removableMembers.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.displayName} (@{m.username})
                        </option>
                      ))}
                    </select>
                  </div>
                )}
                <div className="flex justify-end gap-2 pt-2">
                  <button
                    type="button"
                    onClick={() => setActiveDialog(null)}
                    className="rounded-lg border border-white/[0.1] px-4 py-2 text-xs font-medium text-[#CBD5E1] hover:bg-white/[0.05]"
                  >
                    إلغاء
                  </button>
                  {removableMembers.length > 0 && (
                    <button
                      type="submit"
                      disabled={submitting}
                      className="rounded-lg bg-rose-600 px-5 py-2 text-xs font-semibold text-white hover:bg-rose-500 disabled:opacity-50"
                    >
                      {submitting ? 'جاري الإزالة...' : 'إزالة العضو'}
                    </button>
                  )}
                </div>
              </form>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
