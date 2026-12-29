import { useState } from 'react';
import { AlertTriangle, RefreshCw, Trash2, X } from 'lucide-react';
import type { DashboardState, ServerRoleItem } from '../types';

interface ServerRolesSectionProps {
  state: DashboardState;
  granterRoleId: string;
  setGranterRoleId: (id: string) => void;
  commandPrefix: string;
  setCommandPrefix: (prefix: string) => void;
  transferAllowedUserIds: string[];
  setTransferAllowedUserIds: (ids: string[]) => void;
  transferAllowedRoleIds: string[];
  setTransferAllowedRoleIds: (ids: string[]) => void;
  blockedNameWordsText: string;
  setBlockedNameWordsText: (val: string) => void;
  savingGranter: boolean;
  syncing: boolean;
  wipingRoles: boolean;
  onSaveGranter: (e: React.FormEvent) => Promise<void>;
  onSyncGuild: () => Promise<void>;
  onWipeAllRoles: () => Promise<void>;
  onDeleteServerRole: (role: ServerRoleItem) => Promise<void>;
  onManagePrivateRole: (roleId: string) => void;
  onConvertExistingRole: (role: ServerRoleItem) => void;
  onGoToSettings: () => void;
}

export function ServerRolesSection({
  state,
  granterRoleId,
  setGranterRoleId,
  commandPrefix,
  setCommandPrefix,
  transferAllowedUserIds,
  setTransferAllowedUserIds,
  transferAllowedRoleIds,
  setTransferAllowedRoleIds,
  blockedNameWordsText,
  setBlockedNameWordsText,
  savingGranter,
  syncing,
  wipingRoles,
  onSaveGranter,
  onSyncGuild,
  onWipeAllRoles,
  onDeleteServerRole,
  onManagePrivateRole,
  onConvertExistingRole,
  onGoToSettings,
}: ServerRolesSectionProps) {
  const [roleSearch, setRoleSearch] = useState('');
  const [filterKind, setFilterKind] = useState<'all' | 'private' | 'standard'>('all');
  const [transferUserToAdd, setTransferUserToAdd] = useState('');
  const [transferRoleToAdd, setTransferRoleToAdd] = useState('');
  const [confirmWipeOpen, setConfirmWipeOpen] = useState(false);
  const [confirmSingleRoleId, setConfirmSingleRoleId] = useState<string | null>(null);

  const activeGuild = state.activeGuild;
  if (!activeGuild) {
    return (
      <div className="rounded-[12px] border border-dashed border-white/[0.12] bg-[#101521]/75 backdrop-blur-sm p-10 text-center space-y-3">
        <h2 className="text-base font-semibold text-white">
          لا يوجد سيرفر متصل للمزامنة حالياً
        </h2>
        <p className="mx-auto max-w-lg text-xs leading-relaxed text-[#9fb0cc]">
          أضف بيانات البوت واحفظها في قسم &laquo;بيانات البوت والربط&raquo;، ثم ادعُ البوت إلى
          سيرفرك لتظهر جميع الرولات هنا تلقائياً.
        </p>
        <div className="pt-2">
          <button
            type="button"
            onClick={onGoToSettings}
            className="btn-cobalt-solid rounded-[8px] px-5 py-2 text-xs font-bold"
          >
            فتح بيانات البوت والربط
          </button>
        </div>
      </div>
    );
  }

  const filteredRoles = activeGuild.serverRoles.filter((r) => {
    const matchesSearch = r.name.toLowerCase().includes(roleSearch.trim().toLowerCase());
    if (!matchesSearch) return false;
    const isPrivate = Boolean(activeGuild.config.privateRoles[r.id]);
    if (filterKind === 'private') return isPrivate;
    if (filterKind === 'standard') return !isPrivate && !r.managed;
    return true;
  });

  const deletablePrivateRolesCount = activeGuild.serverRoles.filter(
    (r) => Boolean(activeGuild.config.privateRoles[r.id]) && !r.managed,
  ).length;

  const addTransferUser = (uid: string) => {
    if (!uid || transferAllowedUserIds.includes(uid)) return;
    setTransferAllowedUserIds([...transferAllowedUserIds, uid]);
    setTransferUserToAdd('');
  };

  const addTransferRole = (rid: string) => {
    if (!rid || transferAllowedRoleIds.includes(rid)) return;
    setTransferAllowedRoleIds([...transferAllowedRoleIds, rid]);
    setTransferRoleToAdd('');
  };

  return (
    <div className="space-y-6">
      <section className="rounded-[12px] border border-white/[0.08] bg-[#101521]/75 backdrop-blur-sm p-6 space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-white/[0.08] pb-4">
          <div>
            <h2 className="text-base font-semibold text-white">
              رتبة المنح وصلاحيات النقل وفلتر الأسماء
            </h2>
            <p className="mt-1 text-xs text-[#9fb0cc]">
              حدد رتبة المنح، والأشخاص/الرتب المخولين بنقل ملكية الرولات، والكلمات المحظورة في
              أسماء الرولات الخاصة
            </p>
          </div>
          <button
            type="button"
            onClick={onSyncGuild}
            disabled={syncing}
            className="inline-flex items-center gap-2 rounded-[8px] border border-white/[0.12] bg-white/[0.04] px-4 py-2 text-xs font-medium text-[#eaf0fa] transition-colors hover:border-[#2e6ff2]/45 disabled:opacity-50 whitespace-nowrap"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${syncing ? 'animate-spin' : ''}`} />
            <span>{syncing ? 'جاري المزامنة...' : 'مزامنة من ديسكورد'}</span>
          </button>
        </div>

        <form onSubmit={onSaveGranter} className="space-y-5">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label className="mb-1.5 block text-xs font-medium text-[#eaf0fa]">
                رتبة المنح المعتمدة (تتزامن مع /تعيين-المانح)
              </label>
              <select
                value={granterRoleId}
                onChange={(e) => setGranterRoleId(e.target.value)}
                className="w-full rounded-[8px] border border-white/[0.1] bg-[#090e18] px-3.5 py-2.5 text-xs text-white outline-none focus:border-[#2e6ff2]"
              >
                <option value="">الأونر فقط (بدون رتبة مخصصة)</option>
                {granterRoleId && !activeGuild.serverRoles.some((r) => r.id === granterRoleId) && (
                  <option value={granterRoleId}>
                    {activeGuild.config.granterRoleName || granterRoleId} (غير موجودة بالسيرفر حالياً)
                  </option>
                )}
                {activeGuild.serverRoles.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="mb-1.5 block text-xs font-medium text-[#eaf0fa]">
                أمر عرض البطاقة في الشات
              </label>
              <input
                type="text"
                value={commandPrefix}
                onChange={(e) => setCommandPrefix(e.target.value)}
                className="w-full rounded-[8px] border border-white/[0.1] bg-[#090e18] px-3.5 py-2.5 font-mono-tabular text-xs text-white outline-none focus:border-[#2e6ff2]"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2 border-t border-white/[0.06] pt-4">
            <div className="space-y-2">
              <label className="block text-xs font-medium text-[#eaf0fa]">
                أشخاص محددون لنقل الملكية (إلى جانب الأونر — يتزامن مع /تعيين-ناقل)
              </label>
              <div className="flex gap-2">
                <select
                  value={transferUserToAdd}
                  onChange={(e) => addTransferUser(e.target.value)}
                  className="flex-1 rounded-[8px] border border-white/[0.1] bg-[#090e18] px-3 py-2 text-xs text-white outline-none focus:border-[#2e6ff2]"
                >
                  <option value="">+ اختر عضواً لإضافته...</option>
                  {activeGuild.serverMembers
                    .filter((m) => !transferAllowedUserIds.includes(m.id))
                    .map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.displayName} (@{m.username})
                      </option>
                    ))}
                </select>
              </div>
              {transferAllowedUserIds.length > 0 && (
                <div className="flex flex-wrap gap-1.5 pt-1">
                  {transferAllowedUserIds.map((uid) => {
                    const member = activeGuild.serverMembers.find((m) => m.id === uid);
                    return (
                      <button
                        key={uid}
                        type="button"
                        onClick={() =>
                          setTransferAllowedUserIds(
                            transferAllowedUserIds.filter((id) => id !== uid),
                          )
                        }
                        className="inline-flex items-center gap-1.5 rounded-[8px] border border-[#2e6ff2]/35 bg-[#131d31] px-2.5 py-1 text-[11px] text-[#eaf0fa] hover:border-rose-400/60"
                        title="إزالة من مخوّلي النقل"
                      >
                        <span>{member ? member.displayName : uid}</span>
                        <span className="text-rose-300">×</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="space-y-2">
              <label className="block text-xs font-medium text-[#eaf0fa]">
                رتب محددة لنقل الملكية (اختياري)
              </label>
              <div className="flex gap-2">
                <select
                  value={transferRoleToAdd}
                  onChange={(e) => addTransferRole(e.target.value)}
                  className="flex-1 rounded-[8px] border border-white/[0.1] bg-[#090e18] px-3 py-2 text-xs text-white outline-none focus:border-[#2e6ff2]"
                >
                  <option value="">+ اختر رتبة لإضافتها...</option>
                  {activeGuild.serverRoles
                    .filter((r) => !transferAllowedRoleIds.includes(r.id))
                    .map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.name}
                      </option>
                    ))}
                </select>
              </div>
              {transferAllowedRoleIds.length > 0 && (
                <div className="flex flex-wrap gap-1.5 pt-1">
                  {transferAllowedRoleIds.map((rid) => {
                    const role = activeGuild.serverRoles.find((r) => r.id === rid);
                    return (
                      <button
                        key={rid}
                        type="button"
                        onClick={() =>
                          setTransferAllowedRoleIds(
                            transferAllowedRoleIds.filter((id) => id !== rid),
                          )
                        }
                        className="inline-flex items-center gap-1.5 rounded-[8px] border border-[#2e6ff2]/35 bg-[#131d31] px-2.5 py-1 text-[11px] text-[#eaf0fa] hover:border-rose-400/60"
                        title="إزالة الرتبة"
                      >
                        <span>{role ? role.name : rid}</span>
                        <span className="text-rose-300">×</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-4 sm:items-end border-t border-white/[0.06] pt-4">
            <div className="sm:col-span-3">
              <label className="mb-1.5 block text-xs font-medium text-[#eaf0fa]">
                فلتر أسماء الرولات — كلمات محظورة إضافية (افصل بفاصلة ،)
              </label>
              <input
                type="text"
                value={blockedNameWordsText}
                onChange={(e) => setBlockedNameWordsText(e.target.value)}
                placeholder="مثال: كوين، كلان محظور، vip مزيف (أسماء الإدارة والأونر محظورة تلقائياً)"
                className="w-full rounded-[8px] border border-white/[0.1] bg-[#090e18] px-3.5 py-2.5 text-xs text-white outline-none focus:border-[#2e6ff2]"
              />
            </div>

            <div className="flex justify-end">
              <button
                type="submit"
                disabled={savingGranter}
                className="w-full btn-cobalt-solid rounded-[8px] px-5 py-2.5 text-xs font-semibold disabled:opacity-50 whitespace-nowrap"
              >
                {savingGranter ? 'جاري الحفظ...' : 'حفظ إعدادات السيرفر'}
              </button>
            </div>
          </div>
        </form>
      </section>

      <section className="rounded-[12px] border border-white/[0.08] bg-[#101521]/75 backdrop-blur-sm p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-1 rounded-[8px] border border-white/[0.08] bg-[#090e18] p-1">
            {[
              { id: 'all', label: `الكل (${activeGuild.serverRoles.length})` },
              {
                id: 'private',
                label: `الخاصة (${Object.keys(activeGuild.config.privateRoles).length})`,
              },
              { id: 'standard', label: 'رولات السيرفر' },
            ].map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => setFilterKind(item.id as 'all' | 'private' | 'standard')}
                className={`rounded-[8px] px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                  filterKind === item.id
                    ? 'bg-[#2e6ff2]/[0.16] text-[#60a5fa]'
                    : 'text-[#9fb0cc] hover:text-white'
                }`}
              >
                {item.label}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2.5 w-full sm:w-auto">
            <input
              type="search"
              value={roleSearch}
              onChange={(e) => setRoleSearch(e.target.value)}
              placeholder="ابحث باسم الرول..."
              className="flex-1 sm:w-56 rounded-[8px] border border-white/[0.1] bg-[#090e18] px-3.5 py-2 text-xs text-white outline-none focus:border-[#2e6ff2]"
            />
            <button
              type="button"
              onClick={() => setConfirmWipeOpen(true)}
              disabled={wipingRoles || deletablePrivateRolesCount === 0}
              className="inline-flex items-center gap-1.5 rounded-[8px] border border-red-500/30 bg-rose-950/30 px-3.5 py-2 text-xs font-semibold text-rose-200 transition-colors hover:bg-rose-900/45 disabled:opacity-45 whitespace-nowrap"
            >
              <Trash2 className="h-3.5 w-3.5" />
              <span>حذف الرولات الخاصة</span>
            </button>
          </div>
        </div>

        <div className="overflow-x-auto rounded-[10px] border border-white/[0.08]">
          <table className="w-full text-right text-xs">
            <thead className="border-b border-white/[0.08] bg-[#090e18] text-[#9fb0cc]">
              <tr>
                <th className="px-4 py-3 font-medium">اسم الرول</th>
                <th className="px-4 py-3 font-medium">اللون</th>
                <th className="px-4 py-3 font-medium">الترتيب</th>
                <th className="px-4 py-3 font-medium">الأعضاء</th>
                <th className="px-4 py-3 font-medium">الحالة</th>
                <th className="px-4 py-3 font-medium text-left">إجراء</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/[0.05] bg-[#101521]/75 backdrop-blur-sm">
              {filteredRoles.map((sr) => {
                const isPrivate = Boolean(activeGuild.config.privateRoles[sr.id]);
                const isGranter = activeGuild.config.granterRoleId === sr.id;
                const confirmingSingle = confirmSingleRoleId === sr.id;
                return (
                  <tr key={sr.id} className="transition-colors hover:bg-white/[0.02]">
                    <td className="px-4 py-3 font-medium text-[#eaf0fa]">
                      <div className="flex items-center gap-2.5">
                        <span
                          className="h-3 w-3 shrink-0 rounded-full border border-white/25"
                          style={{ backgroundColor: sr.colorHex }}
                        />
                        <span>{sr.name}</span>
                      </div>
                    </td>
                    <td className="px-4 py-3 font-mono-tabular text-[#9fb0cc]">{sr.colorHex}</td>
                    <td className="px-4 py-3 font-mono-tabular text-[#9fb0cc]">{sr.position}</td>
                    <td className="px-4 py-3 font-mono-tabular text-[#eaf0fa]">{sr.memberCount}</td>
                    <td className="px-4 py-3 text-[#9fb0cc]">
                      {isPrivate
                        ? 'رول خاص VIP'
                        : isGranter
                          ? 'رتبة المنح'
                          : sr.managed
                            ? 'تكامل / بوت'
                            : 'رول عادي'}
                    </td>
                    <td className="px-4 py-3 text-left">
                      <div className="inline-flex items-center gap-3 justify-end">
                        {isPrivate ? (
                          <button
                            type="button"
                            onClick={() => onManagePrivateRole(sr.id)}
                            className="font-medium text-[#60a5fa] hover:underline whitespace-nowrap"
                          >
                            فتح الإدارة
                          </button>
                        ) : !sr.managed ? (
                          <button
                            type="button"
                            onClick={() => onConvertExistingRole(sr)}
                            className="font-medium text-[#eaf0fa] hover:text-white hover:underline whitespace-nowrap"
                          >
                            تحويل لرول خاص
                          </button>
                        ) : (
                          <span className="text-[#64748b]">—</span>
                        )}

                        {isPrivate &&
                          !sr.managed &&
                          !isGranter &&
                          (confirmingSingle ? (
                            <span className="inline-flex items-center gap-1.5">
                              <button
                                type="button"
                                onClick={async () => {
                                  setConfirmSingleRoleId(null);
                                  await onDeleteServerRole(sr);
                                }}
                                className="rounded bg-rose-600 px-2 py-0.5 text-[11px] font-semibold text-white hover:bg-rose-500 whitespace-nowrap"
                              >
                                تأكيد الحذف
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmSingleRoleId(null)}
                                className="text-[11px] text-[#9fb0cc] hover:text-white"
                              >
                                إلغاء
                              </button>
                            </span>
                          ) : (
                            <button
                              type="button"
                              onClick={() => setConfirmSingleRoleId(sr.id)}
                              title="حذف هذا الرول الخاص"
                              className="rounded p-1 text-[#9fb0cc] transition-colors hover:bg-rose-500/15 hover:text-rose-300"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          ))}
                      </div>
                    </td>
                  </tr>
                );
              })}
              {filteredRoles.length === 0 && (
                <tr>
                  <td colSpan={6} className="px-4 py-10 text-center text-[#9fb0cc]">
                    لا توجد رولات مطابقة للبحث.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      {confirmWipeOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-md rounded-[12px] border border-red-500/30 bg-[#101521]/75 backdrop-blur-sm p-6 shadow-2xl space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2.5 text-rose-300">
                <AlertTriangle className="h-5 w-5 shrink-0" />
                <h3 className="text-base font-semibold text-white">
                  تأكيد حذف جميع الرولات الخاصة
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setConfirmWipeOpen(false)}
                className="rounded-[8px] p-1 text-[#9fb0cc] hover:bg-white/[0.06] hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <p className="text-xs leading-relaxed text-[#eaf0fa]">
              سيتم حذف جميع الرولات الخاصة فقط من سيرفر{' '}
              <strong className="text-white">{activeGuild.config.guildName}</strong> ({deletablePrivateRolesCount}{' '}
              رول خاص)، ولن يتم حذف أي رولات أخرى في السيرفر مع الإبقاء التام على كافة إعداداتك
              المحفوظة.
            </p>
            <p className="text-[11px] text-[#9fb0cc]">
              ملاحظة: رولات السيرفر العادية ورتب الإدارة والرتب الأعلى من البوت لن تتأثر نهائياً
              وسيتم الإبقاء عليها كما هي.
            </p>

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setConfirmWipeOpen(false)}
                disabled={wipingRoles}
                className="rounded-[8px] border border-white/[0.12] px-4 py-2 text-xs font-medium text-[#eaf0fa] hover:bg-white/[0.05]"
              >
                إلغاء
              </button>
              <button
                type="button"
                disabled={wipingRoles}
                onClick={async () => {
                  await onWipeAllRoles();
                  setConfirmWipeOpen(false);
                }}
                className="rounded-[8px] bg-rose-600 px-5 py-2 text-xs font-semibold text-white hover:bg-rose-500 disabled:opacity-50"
              >
                {wipingRoles ? 'جاري حذف الرولات الخاصة...' : 'نعم، احذف الرولات الخاصة'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
