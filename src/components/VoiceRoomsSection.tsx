import { useEffect, useState } from 'react';
import {
  Check,
  Mic,
  RefreshCw,
  Send,
  Trash2,
  Volume2,
} from 'lucide-react';
import type { DashboardState, TempVoiceRoomRecord } from '../types';

interface VoiceRoomsSectionProps {
  state: DashboardState;
  onRefreshState: () => Promise<void>;
  onNotice: (msg: string) => void;
  onError: (msg: string) => void;
}

function formatElapsedClient(createdAtIso: string): string {
  const startMs = Date.parse(createdAtIso);
  if (Number.isNaN(startMs)) return 'أقل من دقيقة';
  const totalMin = Math.max(0, Math.floor((Date.now() - startMs) / 60_000));
  if (totalMin < 1) return 'أقل من دقيقة';
  const days = Math.floor(totalMin / (60 * 24));
  const hours = Math.floor((totalMin % (60 * 24)) / 60);
  const mins = totalMin % 60;
  if (days > 0) return hours > 0 ? `${days} يوم و ${hours} س` : `${days} يوم`;
  if (hours > 0) return mins > 0 ? `${hours} س و ${mins} د` : `${hours} ساعة`;
  if (mins === 1) return 'دقيقة واحدة';
  if (mins === 2) return 'دقيقتان';
  if (mins <= 10) return `${mins} دقائق`;
  return `${mins} دقيقة`;
}

export function VoiceRoomsSection({
  state,
  onRefreshState,
  onNotice,
  onError,
}: VoiceRoomsSectionProps) {
  const activeGuild = state.activeGuild;
  const guildId = activeGuild?.config.guildId || '';
  const serverChannels = activeGuild?.serverChannels || [];
  const voiceChannels = serverChannels.filter((c) => c.type === 'voice');
  const categories = serverChannels.filter((c) => c.type === 'category');

  const voiceConfig = activeGuild?.config.voiceConfig;
  const activeRooms: TempVoiceRoomRecord[] = Object.values(
    activeGuild?.config.activeVoiceRooms || {},
  );

  const [hubChannelId, setHubChannelId] = useState(voiceConfig?.hubChannelId || '');
  const [categoryId, setCategoryId] = useState(voiceConfig?.categoryId || '');
  const [hubName, setHubName] = useState('اخترع رومك');
  const [categoryName, setCategoryName] = useState('الرومات الصوتية');
  const [nameTemplate, setNameTemplate] = useState(voiceConfig?.nameTemplate || 'روم {name}');
  const [lockChatByDefault, setLockChatByDefault] = useState(Boolean(voiceConfig?.lockChatByDefault));

  const [saving, setSaving] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [previewTab, setPreviewTab] = useState<'voice-panel' | 'active-roles'>('voice-panel');
  const [previewNonce, setPreviewNonce] = useState(0);

  useEffect(() => {
    setHubChannelId(voiceConfig?.hubChannelId || '');
    setCategoryId(voiceConfig?.categoryId || '');
    setNameTemplate(voiceConfig?.nameTemplate || 'روم {name}');
    setLockChatByDefault(Boolean(voiceConfig?.lockChatByDefault));
  }, [
    guildId,
    voiceConfig?.hubChannelId,
    voiceConfig?.categoryId,
    voiceConfig?.nameTemplate,
    voiceConfig?.lockChatByDefault,
  ]);

  if (!activeGuild) {
    return (
      <div className="rounded-2xl border border-white/[0.08] bg-[#0B0F17] p-10 text-center space-y-3">
        <Mic className="mx-auto h-8 w-8 text-[#8BB8FF]" />
        <h2 className="text-base font-semibold text-[#F8FAFC]">
          السيرفر غير متصل حالياً
        </h2>
        <p className="mx-auto max-w-md text-xs text-[#94A3B8]">
          اربط البوت بالسيرفر أولاً لتفعيل قناة «اخترع رومك» — تُرسل بطاقة التفاصيل والتحكم والأزرار تلقائياً داخل كل روم يُنشأ.
        </p>
        <div className="pt-4 max-w-3xl mx-auto overflow-hidden rounded-xl border border-white/[0.08]">
          <img
            src="/api/cards/voice-panel.png"
            alt="معاينة بطاقة الروم الصوتي التفاعلية"
            className="w-full h-auto block"
          />
        </div>
      </div>
    );
  }

  const hubChannelObj = voiceChannels.find((c) => c.id === voiceConfig?.hubChannelId);
  const membersMap = new Map(activeGuild.serverMembers.map((m) => [m.id, m.displayName]));

  const handleSaveConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const res = await fetch(`/api/guilds/${encodeURIComponent(guildId)}/voice-config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          hubChannelId: hubChannelId || null,
          panelChannelId: null,
          categoryId: categoryId || null,
          nameTemplate: nameTemplate.trim() || 'روم {name}',
          lockChatByDefault,
        }),
      });
      const data = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok) throw new Error(data.error || 'تعذر حفظ إعدادات الرومات الصوتية');
      onNotice('تم حفظ إعدادات نظام الرومات الصوتية بنجاح.');
      await onRefreshState();
    } catch (err) {
      onError(err instanceof Error ? err.message : 'خطأ أثناء حفظ الإعدادات');
    } finally {
      setSaving(false);
    }
  };

  const handlePublishPanel = async () => {
    setPublishing(true);
    try {
      const res = await fetch(`/api/guilds/${encodeURIComponent(guildId)}/voice-panel/publish`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          hubChannelId: hubChannelId || null,
          categoryId: categoryId || null,
          hubName: hubName.trim() || 'اخترع رومك',
          categoryName: categoryName.trim() || 'الرومات الصوتية',
          nameTemplate: nameTemplate.trim() || 'روم {name}',
          lockChatByDefault,
          autoCreateMissing: true,
        }),
      });
      const data = (await res.json()) as {
        ok?: boolean;
        error?: string;
        hubChannelName?: string;
      };
      if (!res.ok || !data.ok) throw new Error(data.error || 'تعذر تجهيز قناة الإنشاء في ديسكورد');
      setPreviewNonce((n) => n + 1);
      onNotice(
        `تم تجهيز قناة «${data.hubChannelName || 'اخترع رومك'}» — الآن تُرسل بطاقة التفاصيل والتحكم تلقائياً داخل كل روم جديد.`,
      );
      await onRefreshState();
    } catch (err) {
      onError(err instanceof Error ? err.message : 'تعذر تفعيل نظام الرومات');
    } finally {
      setPublishing(false);
    }
  };

  const handleDeleteRoom = async (channelId: string) => {
    setDeletingId(channelId);
    try {
      const res = await fetch(
        `/api/guilds/${encodeURIComponent(guildId)}/voice-rooms/${encodeURIComponent(channelId)}`,
        { method: 'DELETE', credentials: 'include' },
      );
      const data = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok) throw new Error(data.error || 'تعذر حذف الروم الصوتي');
      onNotice('تم حذف الروم الصوتي المؤقت وتنظيف سجله.');
      await onRefreshState();
    } catch (err) {
      onError(err instanceof Error ? err.message : 'خطأ أثناء حذف الروم');
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <div className="space-y-6">
      {/* KPI Summary Strip */}
      <section className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <div className="rounded-xl border border-white/[0.08] bg-[#0B0F17] p-5">
          <div className="text-xs text-[#94A3B8]">حالة النظام</div>
          <div
            className={`mt-2 text-base font-semibold ${
              voiceConfig?.enabled ? 'text-emerald-400' : 'text-[#CBD5E1]'
            }`}
          >
            {voiceConfig?.enabled ? 'مفعّل ويعمل' : 'جاهز للإعداد'}
          </div>
        </div>
        <div className="rounded-xl border border-white/[0.08] bg-[#0B0F17] p-5">
          <div className="text-xs text-[#94A3B8]">قناة «اخترع رومك»</div>
          <div className="mt-2 truncate text-base font-semibold text-[#F8FAFC]">
            {hubChannelObj ? hubChannelObj.name : 'غير محددة'}
          </div>
        </div>
        <div className="rounded-xl border border-white/[0.08] bg-[#0B0F17] p-5">
          <div className="text-xs text-[#94A3B8]">لوحة التحكم والتفاصيل</div>
          <div className="mt-2 truncate text-base font-semibold text-[#8BB8FF]">
            داخل كل روم تلقائياً
          </div>
        </div>
        <div className="rounded-xl border border-white/[0.08] bg-[#0B0F17] p-5">
          <div className="text-xs text-[#94A3B8]">الرومات النشطة الآن</div>
          <div className="mt-2 font-mono-tabular text-2xl font-bold text-[#F8FAFC]">
            {activeRooms.length}
          </div>
        </div>
      </section>

      {/* Main Split: Setup Controls + Live Card Preview */}
      <section className="grid grid-cols-1 gap-6 xl:grid-cols-12">
        <form
          onSubmit={handleSaveConfig}
          className="rounded-2xl border border-white/[0.08] bg-[#0B0F17] p-6 space-y-5 xl:col-span-5"
        >
          <div className="border-b border-white/[0.08] pb-3.5">
            <h2 className="text-sm font-semibold text-[#F8FAFC]">
              إعدادات قناة الإنشاء التلقائي
            </h2>
            <p className="mt-1 text-xs leading-relaxed text-[#94A3B8]">
              يُنشأ كل روم صوتي جديد أسفل قناة «اخترع رومك» مباشرة، وتُرسل داخله البطاقة المطوّرة مع صفّين من الأزرار المتقابلة وقائمتين منسدلتين مرتبتين بحيث يقع كل إجراء وضده تحته مباشرة — وتُحذف اللوحة القديمة وتُرسل من جديد أسفل الشات تلقائياً كل دقيقتين.
            </p>
          </div>

          <div className="space-y-4">
            <div>
              <label className="mb-1.5 block text-xs font-medium text-[#CBD5E1]">
                الكاتجوري الحاضنة للرومات
              </label>
              <select
                value={categoryId}
                onChange={(e) => setCategoryId(e.target.value)}
                className="w-full rounded-lg border border-white/[0.12] bg-[#06080D] px-3 py-2 text-xs text-[#F8FAFC] outline-none focus:border-[#4F8BFF]"
              >
                <option value="">إنشاء كاتجوري جديدة تلقائياً</option>
                {categories.map((cat) => (
                  <option key={cat.id} value={cat.id}>
                    {cat.name}
                  </option>
                ))}
              </select>
              {!categoryId && (
                <input
                  type="text"
                  value={categoryName}
                  onChange={(e) => setCategoryName(e.target.value)}
                  placeholder="اسم الكاتجوري الجديدة"
                  className="mt-2 w-full rounded-lg border border-white/[0.1] bg-[#06080D] px-3 py-2 text-xs text-[#E2E8F0] outline-none focus:border-[#4F8BFF]"
                />
              )}
            </div>

            <div>
              <label className="mb-1.5 block text-xs font-medium text-[#CBD5E1]">
                قناة الإنشاء الصوتية (يدخلها العضو لإنشاء رومه)
              </label>
              <select
                value={hubChannelId}
                onChange={(e) => setHubChannelId(e.target.value)}
                className="w-full rounded-lg border border-white/[0.12] bg-[#06080D] px-3 py-2 text-xs text-[#F8FAFC] outline-none focus:border-[#4F8BFF]"
              >
                <option value="">إنشاء قناة صوتية جديدة تلقائياً</option>
                {voiceChannels.map((ch) => (
                  <option key={ch.id} value={ch.id}>
                    {ch.name}
                  </option>
                ))}
              </select>
              {!hubChannelId && (
                <input
                  type="text"
                  value={hubName}
                  onChange={(e) => setHubName(e.target.value)}
                  placeholder="مثال: اخترع رومك"
                  className="mt-2 w-full rounded-lg border border-white/[0.1] bg-[#06080D] px-3 py-2 text-xs text-[#E2E8F0] outline-none focus:border-[#4F8BFF]"
                />
              )}
            </div>

            <div>
              <div className="mb-1.5 flex items-center justify-between gap-2">
                <label className="text-xs font-medium text-[#CBD5E1]">
                  قالب اسم الروم الجديد
                </label>
                <div className="flex items-center gap-2 text-[11px]">
                  <button
                    type="button"
                    onClick={() => setNameTemplate('روم {name}')}
                    className="text-[#8BB8FF] hover:underline"
                  >
                    روم {'{name}'}
                  </button>
                  <span className="text-[#475569]">|</span>
                  <button
                    type="button"
                    onClick={() => setNameTemplate('room of {name}')}
                    className="text-[#8BB8FF] hover:underline"
                  >
                    room of {'{name}'}
                  </button>
                </div>
              </div>
              <input
                type="text"
                value={nameTemplate}
                onChange={(e) => setNameTemplate(e.target.value)}
                placeholder="روم {name} أو room of {name}"
                className="w-full rounded-lg border border-white/[0.12] bg-[#06080D] px-3 py-2 text-xs text-[#F8FAFC] outline-none focus:border-[#4F8BFF]"
              />
            </div>

            <label className="flex items-center gap-2.5 cursor-pointer select-none pt-1">
              <input
                type="checkbox"
                checked={lockChatByDefault}
                onChange={(e) => setLockChatByDefault(e.target.checked)}
                className="h-4 w-4 rounded border-white/20 bg-[#06080D] accent-[#4F8BFF]"
              />
              <span className="text-xs text-[#CBD5E1]">
                قفل شات الروم الصوتي افتراضياً عند إنشاء روم جديد
              </span>
            </label>
          </div>

          <div className="flex flex-col gap-2.5 border-t border-white/[0.08] pt-4">
            <button
              type="button"
              onClick={() => void handlePublishPanel()}
              disabled={publishing}
              className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-[#4F8BFF] px-4 py-2.5 text-xs font-semibold text-white transition-colors hover:bg-[#3B78F5] disabled:opacity-60"
            >
              {publishing ? (
                <RefreshCw className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Send className="h-3.5 w-3.5" />
              )}
              <span>
                {publishing
                  ? 'جاري التفعيل والتجهيز...'
                  : voiceConfig?.enabled
                    ? 'تحديث قناة الإنشاء وبطاقات الرومات النشطة'
                    : 'تجهيز وتفعيل قناة «اخترع رومك» في ديسكورد'}
              </span>
            </button>
            <button
              type="submit"
              disabled={saving}
              className="inline-flex w-full items-center justify-center gap-2 rounded-lg border border-white/[0.12] bg-[#111724] px-4 py-2 text-xs font-medium text-[#E2E8F0] hover:border-white/25 disabled:opacity-60"
            >
              <Check className="h-3.5 w-3.5" />
              <span>{saving ? 'جاري الحفظ...' : 'حفظ الإعدادات فقط'}</span>
            </button>
          </div>
        </form>

        {/* Live Card Preview Panel */}
        <div className="rounded-2xl border border-white/[0.08] bg-[#0B0F17] p-6 space-y-4 xl:col-span-7">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/[0.08] pb-3.5">
            <div>
              <h2 className="text-sm font-semibold text-[#F8FAFC]">
                معاينة البطاقات المصورة
              </h2>
              <p className="mt-0.5 text-xs text-[#94A3B8]">
                نفس البطاقة الحية التي تُرسل وتتحدث تلقائياً داخل كل روم صوتي
              </p>
            </div>
            <div className="flex items-center gap-1 rounded-lg border border-white/[0.08] bg-[#06080D] p-1">
              <button
                type="button"
                onClick={() => setPreviewTab('voice-panel')}
                className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                  previewTab === 'voice-panel'
                    ? 'bg-[#172136] text-white'
                    : 'text-[#94A3B8] hover:text-white'
                }`}
              >
                بطاقة داخل الروم
              </button>
              <button
                type="button"
                onClick={() => setPreviewTab('active-roles')}
                className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                  previewTab === 'active-roles'
                    ? 'bg-[#172136] text-white'
                    : 'text-[#94A3B8] hover:text-white'
                }`}
              >
                قائمة !الرولات النشطة
              </button>
            </div>
          </div>

          <div className="overflow-hidden rounded-xl border border-white/[0.08] bg-[#06080D]">
            <img
              key={`${previewTab}-${guildId}-${previewNonce}`}
              src={
                previewTab === 'voice-panel'
                  ? `/api/cards/voice-panel.png?guildId=${encodeURIComponent(guildId)}&v=${previewNonce}`
                  : `/api/cards/${encodeURIComponent(guildId)}/active-roles.png?v=${previewNonce}`
              }
              alt={
                previewTab === 'voice-panel'
                  ? 'معاينة بطاقة الروم الصوتي التفاعلية'
                  : 'صورة قائمة الرولات الخاصة النشطة'
              }
              className="w-full h-auto block"
            />
          </div>
        </div>
      </section>

      {/* Active Temp Voice Rooms List */}
      <section className="rounded-2xl border border-white/[0.08] bg-[#0B0F17] p-6 space-y-4">
        <div className="flex items-center justify-between gap-3 border-b border-white/[0.08] pb-3.5">
          <div className="flex items-center gap-2.5">
            <Volume2 className="h-4 w-4 text-[#8BB8FF]" />
            <h2 className="text-sm font-semibold text-[#F8FAFC]">
              الرومات الصوتية المؤقتة النشطة
            </h2>
          </div>
          <span className="font-mono-tabular text-xs text-[#94A3B8]">
            {activeRooms.length} روم
          </span>
        </div>

        {activeRooms.length === 0 ? (
          <div className="py-8 text-center text-xs text-[#94A3B8]">
            لا توجد رومات صوتية مؤقتة مفتوحة حالياً — بمجرد دخول أي عضو قناة «اخترع رومك» سيظهر رومه هنا مع بطاقته الحية داخل الروم.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-right text-xs">
              <thead>
                <tr className="border-b border-white/[0.06] text-[#64748B]">
                  <th className="pb-2.5 font-medium">اسم الروم</th>
                  <th className="pb-2.5 font-medium">المالك</th>
                  <th className="pb-2.5 font-medium">المدة</th>
                  <th className="pb-2.5 font-medium">الحد</th>
                  <th className="pb-2.5 font-medium">الحالة</th>
                  <th className="pb-2.5 font-medium">بلاك لست</th>
                  <th className="pb-2.5 text-left font-medium">إجراء</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/[0.05]">
                {activeRooms.map((room) => (
                  <tr key={room.channelId} className="hover:bg-white/[0.02]">
                    <td className="py-3 font-semibold text-[#F8FAFC]">{room.name}</td>
                    <td className="py-3 text-[#CBD5E1]">
                      {membersMap.get(room.ownerId) || room.ownerId}
                    </td>
                    <td className="py-3 text-[#8BB8FF]">
                      {formatElapsedClient(room.createdAt)}
                    </td>
                    <td className="py-3 font-mono-tabular text-[#94A3B8]">
                      {room.userLimit === 0 ? 'مفتوح' : room.userLimit}
                    </td>
                    <td className="py-3 text-[#CBD5E1]">
                      {[
                        room.locked ? 'مقفول' : 'مفتوح',
                        room.hidden ? 'مخفي' : 'ظاهر',
                        room.chatLocked ? 'الشات مقفل' : null,
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </td>
                    <td className="py-3 font-mono-tabular text-[#94A3B8]">
                      {room.blacklistUserIds.length}
                    </td>
                    <td className="py-3 text-left">
                      <button
                        type="button"
                        onClick={() => void handleDeleteRoom(room.channelId)}
                        disabled={deletingId === room.channelId}
                        className="inline-flex items-center gap-1 rounded-lg border border-rose-500/30 bg-rose-950/20 px-2.5 py-1.5 text-[11px] font-medium text-rose-200 hover:bg-rose-950/40 disabled:opacity-50"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                        <span>{deletingId === room.channelId ? 'جاري الحذف...' : 'حذف'}</span>
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
