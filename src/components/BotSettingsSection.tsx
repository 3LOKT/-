import { useEffect, useRef, useState } from 'react';
import {
  Check,
  Cloud,
  Copy,
  Download,
  ExternalLink,
  KeyRound,
  Lock,
  Pencil,
  Radio,
  RefreshCw,
  RotateCcw,
  Shield,
  Terminal,
  Upload,
} from 'lucide-react';
import type { DashboardState } from '../types';

interface BotSettingsSectionProps {
  state: DashboardState;
  cloudUser: { uid: string; email: string | null; displayName: string | null } | null;
  cloudStatus: 'idle' | 'syncing' | 'synced' | 'error';
  onCloudSignIn: () => Promise<void>;
  onCloudSignOut: () => Promise<void>;
  onRefreshState: () => Promise<void>;
  onNotice: (msg: string) => void;
  onError: (msg: string) => void;
}

export function BotSettingsSection({
  state,
  cloudUser,
  cloudStatus,
  onCloudSignIn,
  onCloudSignOut,
  onRefreshState,
  onNotice,
  onError,
}: BotSettingsSectionProps) {
  const allSaved =
    state.credentials.hasClientId &&
    state.credentials.hasClientSecret &&
    state.credentials.hasBotToken;

  const [editingKeys, setEditingKeys] = useState(!allSaved);
  const [clientId, setClientId] = useState(state.credentials.clientId || '');
  const [clientSecret, setClientSecret] = useState('');
  const [botToken, setBotToken] = useState('');
  const [saving, setSaving] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (state.credentials.clientId) {
      setClientId(state.credentials.clientId);
    }
  }, [state.credentials.clientId]);

  useEffect(() => {
    if (allSaved) {
      setEditingKeys(false);
    }
  }, [allSaved]);

  const callbackUrl =
    typeof window !== 'undefined' ? `${window.location.origin}/auth/callback` : '/auth/callback';
  const healthUrl =
    typeof window !== 'undefined' ? `${window.location.origin}/api/health` : '/api/health';

  const copyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey(null), 1800);
    } catch {
      // Ignore clipboard error
    }
  };

  const handleSaveCredentials = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const payload: Record<string, string> = {};
      if (clientId.trim()) payload.clientId = clientId.trim();
      if (clientSecret.trim()) payload.clientSecret = clientSecret.trim();
      if (botToken.trim()) payload.botToken = botToken.trim();

      if (Object.keys(payload).length === 0) {
        throw new Error('يرجى إدخال قيمة واحدة على الأقل للحفظ أو التحديث.');
      }

      const res = await fetch('/api/bot/credentials', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify(payload),
      });
      const data = (await res.json()) as {
        ok?: boolean;
        error?: string;
        bot?: { connected: boolean; botUsername: string | null; lastError: string | null };
      };
      if (!res.ok) {
        throw new Error(data.error || 'تعذر حفظ بيانات البوت');
      }

      setClientSecret('');
      setBotToken('');
      setEditingKeys(false);
      await onRefreshState();

      if (data.bot?.lastError) {
        onError(`تم حفظ البيانات، ولكن هناك تنبيه اتصال: ${data.bot.lastError}`);
      } else if (data.bot?.connected) {
        onNotice(`تم حفظ البيانات وتشغيل البوت (${data.bot.botUsername}) بنجاح.`);
      } else {
        onNotice('تم حفظ بيانات البوت وتشفيرها على الخادم بنجاح.');
      }
    } catch (err) {
      onError(err instanceof Error ? err.message : 'خطأ أثناء حفظ البيانات');
    } finally {
      setSaving(false);
    }
  };

  const handleReconnectBot = async () => {
    setReconnecting(true);
    try {
      const res = await fetch('/api/bot/reconnect', {
        method: 'POST',
        credentials: 'include',
      });
      const data = (await res.json()) as {
        ok?: boolean;
        error?: string;
        bot?: { connected: boolean; botUsername: string | null; lastError: string | null };
      };
      if (!res.ok) throw new Error(data.error || 'تعذر إعادة الاتصال بالبوت');
      await onRefreshState();
      if (data.bot?.lastError) {
        onError(`محاولة الاتصال انتهت بملاحظة: ${data.bot.lastError}`);
      } else if (data.bot?.connected) {
        onNotice(`تم إعادة اتصال البوت (${data.bot.botUsername}) بنجاح.`);
      } else {
        onNotice('لم يتم العثور على Bot Token متصل بعد.');
      }
    } catch (err) {
      onError(err instanceof Error ? err.message : 'تعذر إعادة الاتصال');
    } finally {
      setReconnecting(false);
    }
  };

  const handleResetVault = async () => {
    setClearing(true);
    try {
      const res = await fetch('/api/bot/credentials', {
        method: 'DELETE',
        credentials: 'include',
      });
      if (!res.ok) throw new Error('تعذر مسح البيانات المحفوظة');
      setClientId(state.credentials.source.clientId === 'env' ? state.credentials.clientId || '' : '');
      setClientSecret('');
      setBotToken('');
      setEditingKeys(true);
      await onRefreshState();
      onNotice('تم مسح المفاتيح المحفوظة محلياً.');
    } catch (err) {
      onError(err instanceof Error ? err.message : 'خطأ أثناء المسح');
    } finally {
      setClearing(false);
    }
  };

  const handleImportBackup = async (file: File) => {
    try {
      const text = await file.text();
      const json = JSON.parse(text) as unknown;
      const res = await fetch('/api/backup/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify(json),
      });
      const data = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok) throw new Error(data.error || 'ملف النسخة الاحتياطية غير صالح');
      await onRefreshState();
      onNotice('تم استرجاع نسخة الإعدادات والرولات الخاصة بنجاح.');
    } catch (err) {
      onError(err instanceof Error ? err.message : 'تعذر قراءة ملف النسخة الاحتياطية');
    }
  };

  const renderSourceStatus = (src: 'env' | 'vault' | 'none', extra?: string | null) => {
    if (src === 'env') {
      return (
        <span className="text-[11px] font-medium text-emerald-400">
          مثبّت في Secrets (دائم)
        </span>
      );
    }
    if (src === 'vault') {
      return (
        <span className="text-[11px] font-medium text-[#8BB8FF]">
          محفوظ ومشفّر {extra ? `(${extra})` : ''}
        </span>
      );
    }
    return <span className="text-[11px] text-[#64748B]">غير مضاف بعد</span>;
  };

  const hasAnyVault =
    state.credentials.source.botToken === 'vault' ||
    state.credentials.source.clientSecret === 'vault' ||
    state.credentials.source.clientId === 'vault';

  return (
    <div className="space-y-6">
      {/* Cloud Sync Banner (Firebase Firestore) */}
      <section className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-white/[0.08] bg-[#0B0F17] px-6 py-5">
        <div className="flex items-start gap-3.5">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-white/[0.1] bg-[#111827] text-[#8BB8FF]">
            <Cloud className="h-5 w-5" />
          </div>
          <div>
            <div className="flex items-center gap-2.5">
              <h2 className="text-sm font-semibold text-[#F8FAFC]">
                الحفظ السحابي الدائم لإعدادات السيرفرات والرولات (Firebase)
              </h2>
              {cloudUser && (
                <span className="text-[11px] font-medium text-emerald-400">
                  {cloudStatus === 'syncing'
                    ? 'جاري المزامنة...'
                    : cloudStatus === 'error'
                      ? 'تعذرت المزامنة'
                      : 'متزامن سحابياً'}
                </span>
              )}
            </div>
            <p className="mt-1 text-xs leading-relaxed text-[#94A3B8]">
              {cloudUser
                ? `يتم حفظ رتب المنح، الرولات الخاصة، وإعدادات الاستوديو تلقائياً على حساب (${cloudUser.email || cloudUser.displayName}) ولن تختفي عند إعادة تشغيل البوت.`
                : 'سجّل بحساب جوجل مرة واحدة لحفظ إعدادات السيرفرات والرولات الخاصة و Client ID سحابياً واسترجاعها تلقائياً بعد أي إعادة تشغيل.'}
            </p>
          </div>
        </div>

        {cloudUser ? (
          <button
            type="button"
            onClick={() => void onCloudSignOut()}
            className="rounded-lg border border-white/[0.12] bg-[#111724] px-4 py-2 text-xs font-medium text-[#E2E8F0] hover:border-white/25 whitespace-nowrap"
          >
            فصل المزامنة السحابية
          </button>
        ) : (
          <button
            type="button"
            onClick={() => void onCloudSignIn()}
            className="rounded-lg bg-[#4F8BFF] px-4 py-2 text-xs font-semibold text-white hover:bg-[#3B78F5] whitespace-nowrap"
          >
            تفعيل الحفظ السحابي (Google)
          </button>
        )}
      </section>

      <div className="grid grid-cols-1 gap-6 xl:grid-cols-12">
        {/* Persistent Credentials Vault Card */}
        <section className="rounded-2xl border border-white/[0.08] bg-[#0B0F17] p-6 space-y-5 xl:col-span-7">
          <div className="flex flex-wrap items-start justify-between gap-4 border-b border-white/[0.08] pb-4">
            <div className="flex items-start gap-3">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-white/[0.1] bg-[#111827] text-[#8BB8FF]">
                <KeyRound className="h-5 w-5" />
              </div>
              <div>
                <h2 className="text-base font-semibold text-[#F8FAFC]">
                  بيانات البوت والربط الدائم
                </h2>
                <p className="mt-1 text-xs leading-relaxed text-[#94A3B8]">
                  القيم محفوظة ومشفّرة على الخادم؛ ولضمان بقائها حتى لو أُعيد بناء الحاوية بالكامل
                  أضفها أيضاً في <strong>Settings &gt; Secrets</strong>.
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {state.credentials.hasBotToken && (
                <button
                  type="button"
                  onClick={() => void handleReconnectBot()}
                  disabled={reconnecting}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-white/[0.12] bg-[#111724] px-3 py-2 text-xs font-medium text-[#E2E8F0] hover:border-white/25 disabled:opacity-50 whitespace-nowrap"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${reconnecting ? 'animate-spin' : ''}`} />
                  <span>إعادة اتصال</span>
                </button>
              )}

              {state.bot.inviteUrl && (
                <>
                  <a
                    href={state.bot.inviteUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 rounded-lg border border-white/[0.12] bg-[#111724] px-3.5 py-2 text-xs font-medium text-[#E2E8F0] transition-colors hover:border-white/25 whitespace-nowrap shrink-0"
                  >
                    <ExternalLink className="h-3.5 w-3.5" />
                    <span>دعوة البوت للسيرفر</span>
                  </a>
                  <button
                    type="button"
                    onClick={() => void copyText('invite', state.bot.inviteUrl || '')}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-white/[0.12] bg-[#111724] px-3 py-2 text-xs font-medium text-[#E2E8F0] hover:border-white/25 whitespace-nowrap shrink-0"
                  >
                    {copiedKey === 'invite' ? (
                      <Check className="h-3.5 w-3.5 text-emerald-400" />
                    ) : (
                      <Copy className="h-3.5 w-3.5" />
                    )}
                    <span>{copiedKey === 'invite' ? 'تم النسخ' : 'نسخ رابط الدعوة'}</span>
                  </button>
                </>
              )}
            </div>
          </div>

          {/* Locked Saved Summary View */}
          {allSaved && !editingKeys ? (
            <div className="space-y-4">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div className="rounded-xl border border-white/[0.08] bg-[#06080D] p-3.5">
                  <div className="text-[11px] text-[#64748B]">Discord Client ID</div>
                  <div
                    dir="ltr"
                    className="mt-1.5 truncate font-mono-tabular text-xs font-medium text-[#E2E8F0]"
                  >
                    {state.credentials.clientId}
                  </div>
                  <div className="mt-1.5">{renderSourceStatus(state.credentials.source.clientId)}</div>
                </div>

                <div className="rounded-xl border border-white/[0.08] bg-[#06080D] p-3.5">
                  <div className="text-[11px] text-[#64748B]">Discord Client Secret</div>
                  <div
                    dir="ltr"
                    className="mt-1.5 font-mono-tabular text-xs font-medium text-[#E2E8F0]"
                  >
                    ••••••••••••••••••••
                  </div>
                  <div className="mt-1.5">
                    {renderSourceStatus(state.credentials.source.clientSecret)}
                  </div>
                </div>

                <div className="rounded-xl border border-white/[0.08] bg-[#06080D] p-3.5">
                  <div className="text-[11px] text-[#64748B]">Discord Bot Token</div>
                  <div
                    dir="ltr"
                    className="mt-1.5 truncate font-mono-tabular text-xs font-medium text-[#E2E8F0]"
                  >
                    {state.credentials.botTokenHint || '••••••••••••'}
                  </div>
                  <div className="mt-1.5">
                    {renderSourceStatus(
                      state.credentials.source.botToken,
                      state.credentials.botTokenHint,
                    )}
                  </div>
                </div>
              </div>

              {state.bot.intents && (
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div
                    className={`rounded-lg border px-3 py-2 text-xs ${
                      state.bot.intents.messageContent
                        ? 'border-emerald-500/25 bg-emerald-950/20 text-emerald-200'
                        : 'border-amber-500/35 bg-amber-950/25 text-amber-200'
                    }`}
                  >
                    <div className="font-semibold">
                      Message Content Intent (!رولي بدون منشن)
                    </div>
                    <div className="mt-0.5 text-[11px] opacity-90">
                      {state.bot.intents.messageContent
                        ? 'مفعّل — أمر !رولي يعمل مباشرة'
                        : 'مغلق في ديسكورد — فعّله من بوابة ديسكورد > Bot واضغط Save Changes'}
                    </div>
                  </div>
                  <div
                    className={`rounded-lg border px-3 py-2 text-xs ${
                      state.bot.intents.guildMembers
                        ? 'border-emerald-500/25 bg-emerald-950/20 text-emerald-200'
                        : 'border-amber-500/35 bg-amber-950/25 text-amber-200'
                    }`}
                  >
                    <div className="font-semibold">Server Members Intent (مزامنة الأعضاء)</div>
                    <div className="mt-0.5 text-[11px] opacity-90">
                      {state.bot.intents.guildMembers
                        ? 'مفعّل — كافة الأعضاء متزامنون'
                        : 'يُنصح بتفعيله من بوابة ديسكورد > Bot'}
                    </div>
                  </div>
                </div>
              )}

              {state.bot.lastError && (
                <div className="rounded-lg border border-amber-500/30 bg-amber-950/25 px-3.5 py-2.5 text-xs text-amber-200">
                  تنبيه البوت: {state.bot.lastError}
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                <div className="flex items-center gap-2 text-[11px] text-emerald-400">
                  <Lock className="h-3.5 w-3.5" />
                  <span>
                    البيانات مقفلة ومحفوظة{' '}
                    {state.bot.botUsername ? `— متصل كـ ${state.bot.botUsername}` : ''}
                  </span>
                </div>

                <div className="flex items-center gap-2">
                  {hasAnyVault && (
                    <button
                      type="button"
                      onClick={handleResetVault}
                      disabled={clearing}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-white/[0.1] px-3 py-2 text-xs font-medium text-[#94A3B8] hover:border-rose-500/40 hover:text-rose-200 disabled:opacity-50"
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                      <span>مسح</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setEditingKeys(true)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-white/[0.12] bg-[#111724] px-4 py-2 text-xs font-medium text-[#E2E8F0] hover:border-white/25"
                  >
                    <Pencil className="h-3.5 w-3.5" />
                    <span>تعديل المفاتيح</span>
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <form onSubmit={handleSaveCredentials} className="space-y-4">
              <div>
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <label className="text-xs font-medium text-[#CBD5E1]">Discord Client ID</label>
                  {renderSourceStatus(state.credentials.source.clientId)}
                </div>
                <input
                  type="text"
                  dir="ltr"
                  value={clientId}
                  onChange={(e) => setClientId(e.target.value)}
                  placeholder="مثال: 123456789012345678"
                  className="w-full rounded-lg border border-white/[0.12] bg-[#06080D] px-3.5 py-2.5 font-mono-tabular text-xs text-white outline-none focus:border-[#4F8BFF]"
                />
              </div>

              <div>
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <label className="text-xs font-medium text-[#CBD5E1]">
                    Discord Client Secret
                  </label>
                  {renderSourceStatus(state.credentials.source.clientSecret)}
                </div>
                <input
                  type="password"
                  dir="ltr"
                  value={clientSecret}
                  onChange={(e) => setClientSecret(e.target.value)}
                  autoComplete="new-password"
                  placeholder={
                    state.credentials.hasClientSecret
                      ? 'محفوظ بالفعل — اتركه فارغاً للإبقاء على القيمة الحالية'
                      : 'أدخل Client Secret من بوابة ديسكورد'
                  }
                  className="w-full rounded-lg border border-white/[0.12] bg-[#06080D] px-3.5 py-2.5 font-mono-tabular text-xs text-white outline-none focus:border-[#4F8BFF]"
                />
              </div>

              <div>
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <label className="text-xs font-medium text-[#CBD5E1]">Discord Bot Token</label>
                  {renderSourceStatus(
                    state.credentials.source.botToken,
                    state.credentials.botTokenHint,
                  )}
                </div>
                <input
                  type="password"
                  dir="ltr"
                  value={botToken}
                  onChange={(e) => setBotToken(e.target.value)}
                  autoComplete="new-password"
                  placeholder={
                    state.credentials.hasBotToken
                      ? 'محفوظ بالفعل — اتركه فارغاً للإبقاء على التوكن الحالي'
                      : 'أدخل Bot Token من تبويب Bot في ديسكورد'
                  }
                  className="w-full rounded-lg border border-white/[0.12] bg-[#06080D] px-3.5 py-2.5 font-mono-tabular text-xs text-white outline-none focus:border-[#4F8BFF]"
                />
              </div>

              {state.bot.lastError && (
                <div className="rounded-lg border border-amber-500/30 bg-amber-950/25 px-3.5 py-2.5 text-xs text-amber-200">
                  ملاحظة اتصال البوت: {state.bot.lastError}
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
                <div className="flex items-center gap-2 text-[11px] text-[#64748B]">
                  <Lock className="h-3.5 w-3.5" />
                  <span>الأسرار تبقى على الخادم ولا تُرسل للمتصفح أبداً</span>
                </div>

                <div className="flex items-center gap-2">
                  {allSaved && (
                    <button
                      type="button"
                      onClick={() => setEditingKeys(false)}
                      className="rounded-lg border border-white/[0.1] px-3.5 py-2 text-xs font-medium text-[#94A3B8] hover:text-white"
                    >
                      إلغاء
                    </button>
                  )}

                  <button
                    type="submit"
                    disabled={saving}
                    className="rounded-lg bg-[#4F8BFF] px-5 py-2 text-xs font-semibold text-white transition-colors hover:bg-[#3B78F5] disabled:opacity-50 whitespace-nowrap"
                  >
                    {saving ? 'جاري الحفظ والتشغيل...' : 'حفظ وتشغيل البوت'}
                  </button>
                </div>
              </div>
            </form>
          )}

          {/* Permanent Secrets Quick Copy Table */}
          <div className="rounded-xl border border-white/[0.08] bg-[#06080D] p-4 space-y-3">
            <div className="text-xs font-semibold text-[#E2E8F0]">
              أسماء المتغيرات في AI Studio Secrets (للتثبيت الدائم عند إعادة بناء الخادم)
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              {[
                { key: 'DISCORD_CLIENT_ID', active: state.credentials.source.clientId === 'env' },
                {
                  key: 'DISCORD_CLIENT_SECRET',
                  active: state.credentials.source.clientSecret === 'env',
                },
                { key: 'DISCORD_BOT_TOKEN', active: state.credentials.source.botToken === 'env' },
              ].map((item) => (
                <button
                  key={item.key}
                  type="button"
                  onClick={() => void copyText(item.key, item.key)}
                  className="flex items-center justify-between gap-2 rounded-lg border border-white/[0.08] bg-[#0B0F17] px-3 py-2 text-left transition-colors hover:border-white/25"
                >
                  <code dir="ltr" className="truncate font-mono-tabular text-[11px] text-[#CBD5E1]">
                    {item.key}
                  </code>
                  <span className="shrink-0 text-[10px]">
                    {copiedKey === item.key ? (
                      <Check className="h-3.5 w-3.5 text-emerald-400" />
                    ) : item.active ? (
                      <span className="text-emerald-400">مفعل</span>
                    ) : (
                      <Copy className="h-3.5 w-3.5 text-[#64748B]" />
                    )}
                  </span>
                </button>
              ))}
            </div>
          </div>
        </section>

        {/* OAuth Callback + Backup Card */}
        <div className="space-y-6 xl:col-span-5">
          <section className="rounded-2xl border border-white/[0.08] bg-[#0B0F17] p-6 space-y-4">
            <div className="flex items-center gap-2.5">
              <Shield className="h-4 w-4 text-[#8BB8FF]" />
              <h3 className="text-sm font-semibold text-[#F8FAFC]">
                روابط إعادة التوجيه (OAuth2 Redirect)
              </h3>
            </div>
            <p className="text-xs leading-relaxed text-[#94A3B8]">
              أضف هذا الرابط داخل تبويب <strong>OAuth2 &gt; Redirects</strong> في تطبيق ديسكورد،
              وفعّل خياري <strong>Message Content Intent</strong> و{' '}
              <strong>Server Members Intent</strong>.
            </p>
            <div className="flex items-center justify-between gap-2 rounded-lg border border-white/[0.1] bg-[#06080D] px-3 py-2.5">
              <code dir="ltr" className="truncate font-mono-tabular text-[11px] text-[#8BB8FF]">
                {callbackUrl}
              </code>
              <button
                type="button"
                onClick={() => void copyText('cb', callbackUrl)}
                className="inline-flex items-center gap-1 text-[11px] font-medium text-[#CBD5E1] hover:text-white shrink-0"
              >
                {copiedKey === 'cb' ? (
                  <Check className="h-3.5 w-3.5 text-emerald-400" />
                ) : (
                  <Copy className="h-3.5 w-3.5" />
                )}
                <span>{copiedKey === 'cb' ? 'تم النسخ' : 'نسخ'}</span>
              </button>
            </div>
          </section>

          <section className="rounded-2xl border border-white/[0.08] bg-[#0B0F17] p-6 space-y-4">
            <h3 className="text-sm font-semibold text-[#F8FAFC]">
              النسخ الاحتياطي لإعدادات السيرفر والرولات
            </h3>
            <p className="text-xs leading-relaxed text-[#94A3B8]">
              صدّر أو استورد إعدادات رتب المنح وقائمة الرولات الخاصة في ملف JSON احتياطي في أي
              وقت.
            </p>
            <div className="flex flex-wrap gap-2.5">
              <a
                href="/api/project/export.zip"
                download="velor-vip-roles-bot.zip"
                className="inline-flex items-center gap-2 rounded-lg bg-[#4F8BFF] px-4 py-2 text-xs font-semibold text-white hover:bg-[#3B78F5]"
              >
                <Download className="h-3.5 w-3.5" />
                <span>تحميل المشروع كامل (ZIP)</span>
              </a>

              <a
                href="/api/backup/export"
                download="vip-roles-backup.json"
                className="inline-flex items-center gap-2 rounded-lg border border-white/[0.12] bg-[#111724] px-4 py-2 text-xs font-medium text-[#E2E8F0] hover:border-white/25"
              >
                <Download className="h-3.5 w-3.5" />
                <span>تصدير نسخة احتياطية</span>
              </a>

              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex items-center gap-2 rounded-lg border border-white/[0.12] bg-[#111724] px-4 py-2 text-xs font-medium text-[#E2E8F0] hover:border-white/25"
              >
                <Upload className="h-3.5 w-3.5" />
                <span>استيراد نسخة</span>
              </button>
              <input
                ref={fileInputRef}
                type="file"
                accept="application/json"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) void handleImportBackup(file);
                  e.target.value = '';
                }}
              />
            </div>
          </section>
        </div>
      </div>

      {/* 24/7 Free Hosting & Keep-Alive Guide */}
      <section className="rounded-2xl border border-white/[0.08] bg-[#0B0F17] p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/[0.08] pb-3">
          <div className="flex items-center gap-2.5">
            <Radio className="h-4 w-4 text-emerald-400" />
            <h3 className="text-sm font-semibold text-[#F8FAFC]">
              تشغيل البوت 24/7 بدون انقطاع (استضافة مجانية)
            </h3>
          </div>
          <span
            className={`text-[11px] font-medium ${
              state.credentials.source.botToken === 'env'
                ? 'text-emerald-400'
                : 'text-amber-300'
            }`}
          >
            {state.credentials.source.botToken === 'env'
              ? 'جاهز للتشغيل الدائم (Secrets مفعّلة)'
              : 'ملاحظة: أضف المفاتيح في Settings > Secrets لكي لا يضيع التوكن بعد السكون'}
          </span>
        </div>

        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          <div className="rounded-xl border border-white/[0.08] bg-[#06080D] p-4 space-y-2.5">
            <div className="text-xs font-semibold text-[#F8FAFC]">
              الطريقة المجانية الأسرع (رابط التطبيق المنشور + UptimeRobot)
            </div>
            <ol className="list-decimal list-inside space-y-1.5 text-xs leading-relaxed text-[#94A3B8]">
              <li>
                أضف <code className="font-mono-tabular text-[#CBD5E1]">DISCORD_CLIENT_ID</code> و{' '}
                <code className="font-mono-tabular text-[#CBD5E1]">DISCORD_CLIENT_SECRET</code> و{' '}
                <code className="font-mono-tabular text-[#CBD5E1]">DISCORD_BOT_TOKEN</code> في{' '}
                <strong>Settings &gt; Secrets</strong>.
              </li>
              <li>
                اضغط زر <strong>Share / Publish</strong> لفتح رابط التطبيق الدائم ثم افتحه وانسخ
                رابط الفحص أدناه.
              </li>
              <li>
                أضف رابط الفحص في موقع مراقبة مجاني مثل{' '}
                <a
                  href="https://uptimerobot.com"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-[#8BB8FF] hover:underline"
                >
                  UptimeRobot.com
                </a>{' '}
                (كل 5 دقائق) ليبقى السيرفر والبوت صاحياً 24/7 مجاناً بدون سكون.
              </li>
            </ol>
          </div>

          <div className="rounded-xl border border-white/[0.08] bg-[#06080D] p-4 space-y-3 flex flex-col justify-between">
            <div className="space-y-1.5">
              <div className="text-xs font-semibold text-[#F8FAFC]">
                رابط فحص التشغيل التلقائي كل 5 دقائق (Keep-Alive URL)
              </div>
              <p className="text-[11px] leading-relaxed text-[#94A3B8]">
                ينبض الخادم داخلياً كل <strong>5 دقائق</strong> للتحقق من اتصال البوت وتنشيطه، كما
                يدعم هذا الرابط طلبات <code className="font-mono-tabular">GET/HEAD</code> لاستقبال
                النبض الخارجي كل 5 دقائق من UptimeRobot أو ملف{' '}
                <code className="font-mono-tabular text-[#CBD5E1]">
                  .github/workflows/keep-alive.yml
                </code>{' '}
                المرفق بالمشروع (بعد إضافة سر{' '}
                <code className="font-mono-tabular text-[#CBD5E1]">KEEPALIVE_URL</code>). وملف{' '}
                <code className="font-mono-tabular text-[#CBD5E1]">render.yaml</code> جاهز للرفع
                المجاني على <strong>Render.com</strong>.
              </p>
            </div>
            <div className="flex items-center justify-between gap-2 rounded-lg border border-white/[0.1] bg-[#0B0F17] px-3 py-2.5">
              <code dir="ltr" className="truncate font-mono-tabular text-[11px] text-emerald-300">
                {healthUrl}
              </code>
              <button
                type="button"
                onClick={() => void copyText('health', healthUrl)}
                className="inline-flex items-center gap-1 text-[11px] font-medium text-[#CBD5E1] hover:text-white shrink-0"
              >
                {copiedKey === 'health' ? (
                  <Check className="h-3.5 w-3.5 text-emerald-400" />
                ) : (
                  <Copy className="h-3.5 w-3.5" />
                )}
                <span>{copiedKey === 'health' ? 'تم النسخ' : 'نسخ'}</span>
              </button>
            </div>
          </div>
        </div>
      </section>

      {/* Slash & Prefix Commands Reference */}
      <section className="rounded-2xl border border-white/[0.08] bg-[#0B0F17] p-6 space-y-4">
        <div className="flex items-center gap-2.5 border-b border-white/[0.08] pb-3">
          <Terminal className="h-4 w-4 text-[#8BB8FF]" />
          <h3 className="text-sm font-semibold text-[#F8FAFC]">مرجع أوامر البوت في السيرفر</h3>
        </div>
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {[
            {
              cmd: '!رولي / !Roly',
              desc: 'يعرض بطاقة رولك الخاص مع أزرار VIP للتعديل وإدارة الأعضاء',
            },
            {
              cmd: '!Roly @العضو / !رولي @العضو',
              desc: 'يعرض صورة الرول الخاص بالعضو المذكور فقط بدون أزرار تحكم',
            },
            {
              cmd: '!رول @العضو <المدة>',
              desc: 'ينشئ رولاً خاصاً بالمدة المطلوبة (30m دقيقة، 30d يوم، 1mm شهر، أو 0 دائم)',
            },
            {
              cmd: '/رول أو /إنشاء-رول',
              desc: 'ينشئ رولاً خاصاً لعضو بمدة صلاحية مطلوبة (0 للدائم) — للمانح والأونر فقط',
            },
            {
              cmd: '!حذف-رول @العضو / /حذف-رول',
              desc: 'يحذف الرول الخاص المحدد من السيرفر — للمانحين والأونر فقط',
            },
            {
              cmd: '!سحب @العضو / /سحب-رول',
              desc: 'يسحب الرول الخاص من مالكه ويحذفه من السيرفر — لأونر السيرفر فقط',
            },
            {
              cmd: '!نقل @من @إلى / /نقل-ملكية',
              desc: 'ينقل ملكية الرول الخاص من عضو لآخر — للأونر والأشخاص المخوّلين فقط',
            },
            {
              cmd: '!تعيين-ناقل / /تعيين-ناقل',
              desc: 'يحدد الأشخاص أو الرتب المخوّلة بنقل الملكية — لأونر السيرفر فقط',
            },
            {
              cmd: '!تعيين-المانح / /تعيين-المانح',
              desc: 'يعين رتبة المنح المخوّلة بإنشاء ومنح وحذف الرولات الخاصة — لأونر السيرفر فقط',
            },
            {
              cmd: '/رولي [العضو]',
              desc: 'يعرض بطاقة رولك مع الأزرار، أو صورة رول عضو آخر عند تحديده',
            },
            {
              cmd: '!حذف-كل-الرولات / /حذف-كل-الرولات',
              desc: 'يحذف جميع رولات السيرفر القابلة للحذف مع إبقاء كافة الإعدادات — للأونر فقط',
            },
            {
              cmd: '!الرولات / /الرولات',
              desc: 'يعرض بطاقة مصورة مرتبة بكل الرولات الخاصة النشطة وملاكها والمدة المتبقية',
            },
            {
              cmd: '!إعداد-الرومات / /إعداد-الرومات',
              desc: 'يجهز قناة «اخترع رومك» — تُرسل بطاقة التفاصيل والمدة والأزرار الـ 15 تلقائياً داخل كل روم يُنشأ (للأونر)',
            },
          ].map((item) => (
            <div
              key={item.cmd}
              className="flex items-center justify-between gap-4 rounded-xl border border-white/[0.06] bg-[#06080D] px-4 py-3"
            >
              <code
                dir="ltr"
                className="font-mono-tabular text-xs font-semibold text-[#8BB8FF] whitespace-nowrap shrink-0"
              >
                {item.cmd}
              </code>
              <span className="text-xs text-[#CBD5E1] text-right">{item.desc}</span>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
