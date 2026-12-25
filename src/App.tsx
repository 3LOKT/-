import { onAuthStateChanged, type User as FirebaseUser } from 'firebase/auth';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  Cloud,
  Crown,
  ExternalLink,
  Image as ImageIcon,
  Link2,
  LogOut,
  Plus,
  RefreshCw,
  Sliders,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { BotSettingsSection } from './components/BotSettingsSection';
import { RoleCardStudio } from './components/RoleCardStudio';
import { ServerRolesSection } from './components/ServerRolesSection';
import { Sidebar } from './components/Sidebar';
import { VoiceRoomsSection } from './components/VoiceRoomsSection';
import { auth, signInWithGoogleCloud, signOutGoogleCloud } from './firebase';
import { loadCloudWorkspace, syncDashboardToCloud } from './lib/cloudSync';
import { isTrustedOAuthOrigin } from './lib/oauthOrigin';
import type {
  DashboardSection,
  DashboardState,
  ParsedColorResult,
  PrivateRoleRecord,
  ServerRoleItem,
} from './types';

const SECTION_LABELS: Record<DashboardSection, { title: string; subtitle: string }> = {
  overview: {
    title: 'لوحة القيادة',
    subtitle: 'ملخص حالة البوت والسيرفر والوصول السريع إلى نظام الرولات الخاصة',
  },
  'server-roles': {
    title: 'رولات السيرفر والمنح',
    subtitle: 'مزامنة رولات السيرفر تلقائياً وتحديد رتبة المنح المعتمدة',
  },
  'private-roles': {
    title: 'إدارة الرولات الخاصة',
    subtitle: 'إنشاء وتعديل الرولات الخاصة وملاكها وأعضائها مع تحديث البطاقة فورياً',
  },
  'voice-rooms': {
    title: 'الرومات الصوتية التلقائية',
    subtitle: 'إعداد قناة «اخترع رومك» وإرسال بطاقة التفاصيل والمدة والأزرار داخل كل روم تلقائياً',
  },
  studio: {
    title: 'استوديو بطاقة !رولي',
    subtitle: 'معاينة وتجربة أزرار !رولي وتوليد البطاقة الفاخرة باللونين أو الهيكس',
  },
  'bot-settings': {
    title: 'بيانات البوت والربط',
    subtitle: 'حفظ بيانات البوت بشكل مشفّر ودائم مع إدارة النسخ الاحتياطي',
  },
};

export default function App() {
  const [section, setSection] = useState<DashboardSection>('overview');
  const [state, setState] = useState<DashboardState | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [syncing, setSyncing] = useState(false);

  const [selectedRoleId, setSelectedRoleId] = useState<string | null>(null);
  const [granterRoleId, setGranterRoleId] = useState('');
  const [commandPrefix, setCommandPrefix] = useState('!رولي');
  const [transferAllowedUserIds, setTransferAllowedUserIds] = useState<string[]>([]);
  const [transferAllowedRoleIds, setTransferAllowedRoleIds] = useState<string[]>([]);
  const [blockedNameWordsText, setBlockedNameWordsText] = useState('');
  const [savingGranter, setSavingGranter] = useState(false);
  const [wipingRoles, setWipingRoles] = useState(false);
  const syncedConfigGuildIdRef = useRef<string | null>(null);

  // Create / Link Private Role Modal State
  const [createModalOpen, setCreateModalOpen] = useState(false);
  const [createMode, setCreateMode] = useState<'new' | 'existing'>('new');
  const [newRoleName, setNewRoleName] = useState('');
  const [newRoleColor, setNewRoleColor] = useState('#4F8BFF');
  const [newRoleColorPreview, setNewRoleColorPreview] = useState<ParsedColorResult | null>(null);
  const [newRoleIcon, setNewRoleIcon] = useState('');
  const [newRoleIconUploading, setNewRoleIconUploading] = useState(false);
  const [newRoleDuration, setNewRoleDuration] = useState('0');
  const [newRoleExistingId, setNewRoleExistingId] = useState('');
  const [newRoleOwnerId, setNewRoleOwnerId] = useState('');
  const [creatingRole, setCreatingRole] = useState(false);
  const createIconInputRef = useRef<HTMLInputElement | null>(null);

  // Sandbox Owner Editor State
  const [sandboxOwnerDisplay, setSandboxOwnerDisplay] = useState('');
  const [sandboxOwnerUser, setSandboxOwnerUser] = useState('');

  const [cloudAuthReady, setCloudAuthReady] = useState(false);
  const [cloudUser, setCloudUser] = useState<FirebaseUser | null>(null);
  const [cloudStatus, setCloudStatus] = useState<'idle' | 'syncing' | 'synced' | 'error'>('idle');
  const hydratedUidRef = useRef<string | null>(null);
  const lastCloudFingerprintRef = useRef<string>('');

  const popupRef = useRef<Window | null>(null);
  const pollTimerRef = useRef<number | null>(null);

  const fetchState = useCallback(async () => {
    try {
      const res = await fetch('/api/dashboard/state', { credentials: 'include' });
      if (!res.ok) throw new Error('تعذر تحميل بيانات لوحة التحكم');
      const data = (await res.json()) as DashboardState;
      setState(data);
      setError(null);
      if (data.activeGuild) {
        if (syncedConfigGuildIdRef.current !== data.activeGuild.config.guildId) {
          syncedConfigGuildIdRef.current = data.activeGuild.config.guildId;
          setGranterRoleId(data.activeGuild.config.granterRoleId || '');
          setCommandPrefix(data.activeGuild.config.commandPrefix || '!رولي');
          setTransferAllowedUserIds(data.activeGuild.config.transferAllowedUserIds || []);
          setTransferAllowedRoleIds(data.activeGuild.config.transferAllowedRoleIds || []);
          setBlockedNameWordsText((data.activeGuild.config.blockedNameWords || []).join('، '));
        }
        const privKeys = Object.keys(data.activeGuild.config.privateRoles);
        if (
          privKeys.length > 0 &&
          (!selectedRoleId || !data.activeGuild.config.privateRoles[selectedRoleId])
        ) {
          setSelectedRoleId(privKeys[0]);
        }
      }
      setSandboxOwnerDisplay((prev) => prev || data.sandboxRole.ownerDisplayName);
      setSandboxOwnerUser((prev) => prev || data.sandboxRole.ownerUsername);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'خطأ في الاتصال بالخادم');
    } finally {
      setLoading(false);
    }
  }, [selectedRoleId]);

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, (user) => {
      setCloudUser(user);
      setCloudAuthReady(true);
      if (!user) {
        hydratedUidRef.current = null;
        lastCloudFingerprintRef.current = '';
        setCloudStatus('idle');
      }
    });
    return unsubscribe;
  }, []);

  useEffect(() => {
    void fetchState();
  }, [fetchState]);

  useEffect(() => {
    if (!cloudAuthReady || !cloudUser) return;
    if (hydratedUidRef.current === cloudUser.uid) return;
    hydratedUidRef.current = cloudUser.uid;

    let cancelled = false;
    const restoreFromCloud = async () => {
      setCloudStatus('syncing');
      try {
        const backup = await loadCloudWorkspace(cloudUser);
        if (cancelled) return;
        const hasCloudData =
          Object.keys(backup.guilds).length > 0 ||
          Boolean(backup.sandboxRole) ||
          Boolean(backup.discordClientId);

        if (hasCloudData) {
          await fetch('/api/backup/import', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'include',
            body: JSON.stringify(backup),
          });
          if (!cancelled) {
            await fetchState();
          }
        }
        if (!cancelled) setCloudStatus('synced');
      } catch {
        if (!cancelled) setCloudStatus('error');
      }
    };
    void restoreFromCloud();
    return () => {
      cancelled = true;
    };
  }, [cloudAuthReady, cloudUser, fetchState]);

  useEffect(() => {
    if (!cloudAuthReady || !cloudUser || !state) return;
    const fingerprint = JSON.stringify({
      activeGuildId: state.activeGuildId,
      clientId: state.credentials.clientId,
      activeConfig: state.activeGuild?.config ?? null,
      guildConfigs: state.guildConfigs ?? null,
      sandbox: {
        name: state.sandboxRole.name,
        primaryColor: state.sandboxRole.primaryColor,
        secondaryColor: state.sandboxRole.secondaryColor,
        colorLabel: state.sandboxRole.colorLabel,
        iconUrl: state.sandboxRole.iconUrl,
        ownerDisplayName: state.sandboxRole.ownerDisplayName,
        ownerUsername: state.sandboxRole.ownerUsername,
      },
    });
    if (fingerprint === lastCloudFingerprintRef.current) return;

    const timer = window.setTimeout(async () => {
      setCloudStatus('syncing');
      try {
        await syncDashboardToCloud(cloudUser, state);
        lastCloudFingerprintRef.current = fingerprint;
        setCloudStatus('synced');
      } catch {
        setCloudStatus('error');
      }
    }, 1200);
    return () => window.clearTimeout(timer);
  }, [cloudAuthReady, cloudUser, state]);

  useEffect(() => {
    const keepAliveTimer = window.setInterval(() => {
      void fetch('/api/health', { method: 'HEAD', credentials: 'include' }).catch(() => null);
    }, 5 * 60 * 1000);
    return () => window.clearInterval(keepAliveTimer);
  }, []);

  useEffect(() => {
    if (section === 'studio' || section === 'bot-settings') return;
    const timer = window.setInterval(() => {
      void fetchState();
    }, 5000);
    return () => window.clearInterval(timer);
  }, [fetchState, section]);

  const stopPolling = () => {
    if (pollTimerRef.current !== null) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  };

  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      if (!isTrustedOAuthOrigin(event.origin)) return;
      if (!popupRef.current || event.source !== popupRef.current) return;
      if (event.data?.type === 'OAUTH_AUTH_SUCCESS') {
        stopPolling();
        popupRef.current = null;
        setConnecting(false);
        setNotice('تم ربط حساب ديسكورد بنجاح ومزامنة السيرفرات.');
        void fetchState();
      } else if (event.data?.type === 'OAUTH_AUTH_ERROR') {
        stopPolling();
        popupRef.current = null;
        setConnecting(false);
        setError(event.data.error || 'تعذر إتمام تسجيل الدخول عبر ديسكورد');
      }
    };
    window.addEventListener('message', handleMessage);
    return () => {
      window.removeEventListener('message', handleMessage);
      stopPolling();
    };
  }, [fetchState]);

  useEffect(() => {
    if (!createModalOpen || createMode !== 'new') return;
    const timer = window.setTimeout(async () => {
      try {
        const res = await fetch('/api/color/parse', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ input: newRoleColor }),
        });
        if (res.ok) {
          setNewRoleColorPreview((await res.json()) as ParsedColorResult);
        }
      } catch {
        // Ignore transient color preview error
      }
    }, 150);
    return () => window.clearTimeout(timer);
  }, [newRoleColor, createModalOpen, createMode]);

  const handleDiscordLogin = async () => {
    setError(null);
    setConnecting(true);
    try {
      const res = await fetch('/api/auth/url', { credentials: 'include' });
      const data = (await res.json()) as { url?: string; error?: string };
      if (!res.ok || !data.url) {
        throw new Error(data.error || 'يرجى إضافة Client ID في قسم بيانات البوت والربط أولاً.');
      }

      const popup = window.open(data.url, 'discord_oauth_popup', 'width=560,height=720');
      if (!popup) {
        setConnecting(false);
        setError('يرجى السماح بالنوافذ المنبثقة (Popups) لإتمام ربط حساب ديسكورد.');
        return;
      }

      popupRef.current = popup;
      stopPolling();
      pollTimerRef.current = window.setInterval(async () => {
        if (!popup.closed) return;
        stopPolling();
        popupRef.current = null;
        setConnecting(false);
        try {
          const statusRes = await fetch('/api/auth/status', { credentials: 'include' });
          if (statusRes.ok) {
            const st = (await statusRes.json()) as { connected: boolean };
            if (st.connected) void fetchState();
          }
        } catch {
          // Ignore transient status error
        }
      }, 500);
    } catch (err) {
      setConnecting(false);
      setError(err instanceof Error ? err.message : 'تعذر بدء الربط');
    }
  };

  const handleLogout = async () => {
    await fetch('/api/auth/logout', { method: 'POST', credentials: 'include' });
    setNotice('تم تسجيل الخروج من حساب ديسكورد.');
    await fetchState();
  };

  const handleCloudSignIn = async () => {
    setError(null);
    try {
      await signInWithGoogleCloud();
      setNotice('تم تفعيل الحفظ السحابي الدائم (Firebase) ومزامنة بياناتك.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'تعذر تسجيل الدخول السحابي');
    }
  };

  const handleCloudSignOut = async () => {
    await signOutGoogleCloud();
    setNotice('تم فصل المزامنة السحابية.');
  };

  const handleSelectGuild = async (guildId: string) => {
    await fetch(`/api/guilds/${encodeURIComponent(guildId)}/select`, {
      method: 'POST',
      credentials: 'include',
    });
    setSelectedRoleId(null);
    await fetchState();
  };

  const handleSyncGuild = async () => {
    if (!state?.activeGuildId) return;
    setSyncing(true);
    setError(null);
    try {
      const res = await fetch(`/api/guilds/${encodeURIComponent(state.activeGuildId)}/sync`, {
        method: 'POST',
        credentials: 'include',
      });
      const data = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok) throw new Error(data.error || 'فشلت مزامنة السيرفر');
      setNotice('تمت مزامنة كافة الرولات والأعضاء من السيرفر بنجاح.');
      await fetchState();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'خطأ في المزامنة');
    } finally {
      setSyncing(false);
    }
  };

  const handleSaveGranter = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!state?.activeGuildId || !state.activeGuild) return;
    setSavingGranter(true);
    try {
      const matchedRole = state.activeGuild.serverRoles.find((r) => r.id === granterRoleId);
      const blockedNameWords = blockedNameWordsText
        .split(/[,،\n]+/)
        .map((w) => w.trim())
        .filter(Boolean);
      const res = await fetch(`/api/guilds/${encodeURIComponent(state.activeGuildId)}/granter`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          granterRoleId: granterRoleId || null,
          granterRoleName: matchedRole?.name || null,
          commandPrefix,
          blockedNameWords,
          transferAllowedUserIds,
          transferAllowedRoleIds,
        }),
      });
      if (!res.ok) throw new Error('تعذر حفظ إعدادات السيرفر');
      syncedConfigGuildIdRef.current = null;
      setNotice('تم حفظ رتبة المنح وصلاحيات النقل وفلتر الأسماء.');
      await fetchState();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'خطأ أثناء الحفظ');
    } finally {
      setSavingGranter(false);
    }
  };

  const handleCreateOrLinkRole = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!state?.activeGuildId) return;
    setCreatingRole(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/guilds/${encodeURIComponent(state.activeGuildId)}/private-roles`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify(
            createMode === 'existing'
              ? {
                  existingRoleId: newRoleExistingId,
                  ownerId: newRoleOwnerId,
                  durationInput: newRoleDuration.trim() || '0',
                }
              : {
                  name: newRoleName,
                  colorInput: newRoleColor,
                  iconUrl: newRoleIcon.trim() || undefined,
                  ownerId: newRoleOwnerId,
                  durationInput: newRoleDuration.trim() || '0',
                },
          ),
        },
      );
      const data = (await res.json()) as { ok?: boolean; role?: PrivateRoleRecord; error?: string };
      if (!res.ok || !data.role) throw new Error(data.error || 'تعذر إنشاء الرول الخاص');
      setCreateModalOpen(false);
      setNewRoleName('');
      setNewRoleIcon('');
      setNewRoleDuration('0');
      setSelectedRoleId(data.role.roleId);
      setSection('private-roles');
      setNotice(`تم ربط الرول الخاص "${data.role.name}" بنجاح.`);
      await fetchState();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'فشل إنشاء الرول');
    } finally {
      setCreatingRole(false);
    }
  };

  const handleUploadNewRoleIcon = async (file: File) => {
    setError(null);
    if (file.size > 3 * 1024 * 1024) {
      setError('حجم الصورة يجب أن يكون أقل من 3 ميجابايت.');
      return;
    }
    setNewRoleIconUploading(true);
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
      if (!res.ok || !data.iconUrl) throw new Error(data.error || 'تعذر رفع الصورة');
      setNewRoleIcon(data.iconUrl);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'فشل رفع الصورة');
    } finally {
      setNewRoleIconUploading(false);
    }
  };

  const handleDeletePrivateRole = async (roleId: string, deleteFromDiscord = false) => {
    if (!state?.activeGuildId) return;
    const query = deleteFromDiscord ? '?deleteDiscordRole=true' : '';
    const res = await fetch(
      `/api/guilds/${encodeURIComponent(state.activeGuildId)}/private-roles/${encodeURIComponent(roleId)}${query}`,
      { method: 'DELETE', credentials: 'include' },
    );
    if (res.ok) {
      setNotice(
        deleteFromDiscord
          ? 'تم سحب الرول الخاص وحذفه من ديسكورد نهائياً.'
          : 'تم إلغاء ربط الرول من قائمة الرولات الخاصة.',
      );
      setSelectedRoleId(null);
      await fetchState();
    }
  };

  const handleWipeAllRoles = async () => {
    if (!state?.activeGuildId) return;
    setWipingRoles(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/guilds/${encodeURIComponent(state.activeGuildId)}/roles`,
        { method: 'DELETE', credentials: 'include' },
      );
      const data = (await res.json()) as {
        ok?: boolean;
        deletedCount?: number;
        skippedCount?: number;
        error?: string;
      };
      if (!res.ok) throw new Error(data.error || 'تعذر حذف رولات السيرفر');
      setSelectedRoleId(null);
      setNotice(
        data.skippedCount && data.skippedCount > 0
          ? `تم حذف ${data.deletedCount ?? 0} رول بنجاح مع الإبقاء على كافة الإعدادات (تم تخطي ${data.skippedCount} رول محمي/تلقائي).`
          : `تم حذف ${data.deletedCount ?? 0} رول بنجاح مع الإبقاء على كافة الإعدادات المحفوظة.`,
      );
      await fetchState();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'فشل حذف رولات السيرفر');
    } finally {
      setWipingRoles(false);
    }
  };

  const handleDeleteServerRole = async (serverRole: ServerRoleItem) => {
    if (!state?.activeGuildId) return;
    setError(null);
    try {
      const res = await fetch(
        `/api/guilds/${encodeURIComponent(state.activeGuildId)}/roles/${encodeURIComponent(serverRole.id)}`,
        { method: 'DELETE', credentials: 'include' },
      );
      const data = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok) throw new Error(data.error || 'تعذر حذف الرول');
      if (selectedRoleId === serverRole.id) setSelectedRoleId(null);
      setNotice(`تم حذف رول «${serverRole.name}» من السيرفر مع الإبقاء على الإعدادات.`);
      await fetchState();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'تعذر حذف الرول');
    }
  };

  const openConvertExistingModal = (serverRole: ServerRoleItem) => {
    setCreateMode('existing');
    setNewRoleExistingId(serverRole.id);
    if (state?.activeGuild?.serverMembers[0]) {
      setNewRoleOwnerId(state.activeGuild.serverMembers[0].id);
    }
    setCreateModalOpen(true);
  };

  const activeGuild = state?.activeGuild ?? null;
  const privateRolesList = activeGuild ? Object.values(activeGuild.config.privateRoles) : [];
  const totalPrivateMembers = privateRolesList.reduce((acc, r) => acc + r.memberCount, 0);
  const currentEditedRole =
    (selectedRoleId && activeGuild?.config.privateRoles[selectedRoleId]) ||
    privateRolesList[0] ||
    null;

  const sectionMeta = SECTION_LABELS[section];

  return (
    <div className="min-h-screen bg-[#06080D] text-[#E6ECF5] lg:flex">
      {/* Right RTL Navigation Sidebar */}
      {state && (
        <Sidebar
          activeSection={section}
          onSelectSection={setSection}
          state={state}
          onSelectGuild={(gid) => void handleSelectGuild(gid)}
        />
      )}

      {/* Main Content Shell */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Contextual Breadcrumb Header */}
        <header className="sticky top-0 z-30 flex items-center justify-between gap-6 border-b border-white/[0.08] bg-[#06080D]/90 px-6 py-4 backdrop-blur-md">
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-xs text-[#64748B]">
              <span>لوحة التحكم</span>
              <span aria-hidden="true">/</span>
              <span className="text-[#CBD5E1]">{sectionMeta.title}</span>
            </div>
            <h1 className="mt-0.5 truncate text-base font-semibold text-[#F8FAFC]">
              {sectionMeta.title}
            </h1>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            {cloudAuthReady && (
              <button
                type="button"
                onClick={() =>
                  cloudUser ? setSection('bot-settings') : void handleCloudSignIn()
                }
                className="hidden sm:inline-flex items-center gap-1.5 rounded-lg border border-white/[0.1] bg-[#0B0F17] px-3 py-2 text-xs font-medium text-[#CBD5E1] transition-colors hover:border-white/25 hover:text-white whitespace-nowrap"
              >
                <Cloud
                  className={`h-3.5 w-3.5 ${
                    cloudUser ? 'text-emerald-400' : 'text-[#8BB8FF]'
                  }`}
                />
                <span>{cloudUser ? 'سحابة مفعلة' : 'حفظ سحابي'}</span>
              </button>
            )}

            {activeGuild && (
              <button
                type="button"
                onClick={handleSyncGuild}
                disabled={syncing}
                className="hidden sm:inline-flex items-center gap-1.5 rounded-lg border border-white/[0.1] bg-[#0B0F17] px-3 py-2 text-xs font-medium text-[#CBD5E1] transition-colors hover:border-white/25 hover:text-white disabled:opacity-50 whitespace-nowrap"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${syncing ? 'animate-spin' : ''}`} />
                <span>مزامنة</span>
              </button>
            )}

            {state?.oauthConnected && state.user ? (
              <div className="flex items-center gap-2.5">
                {state.user.avatarUrl ? (
                  <img
                    src={state.user.avatarUrl}
                    alt={state.user.displayName}
                    className="h-7 w-7 rounded-full border border-white/20 object-cover"
                    referrerPolicy="no-referrer"
                  />
                ) : (
                  <div className="flex h-7 w-7 items-center justify-center rounded-full bg-[#141C2B] text-xs font-semibold">
                    {state.user.displayName.slice(0, 1)}
                  </div>
                )}
                <span className="hidden md:inline text-xs font-medium text-[#E2E8F0] whitespace-nowrap">
                  {state.user.displayName}
                </span>
                <button
                  type="button"
                  onClick={handleLogout}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-white/[0.1] bg-[#0B0F17] px-3 py-1.5 text-xs font-medium text-[#CBD5E1] hover:border-white/25 hover:text-white whitespace-nowrap"
                >
                  <LogOut className="h-3.5 w-3.5" />
                  <span>خروج</span>
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={handleDiscordLogin}
                disabled={connecting}
                className="inline-flex items-center gap-2 rounded-lg bg-[#4F8BFF] px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-[#3B78F5] disabled:opacity-60 whitespace-nowrap"
              >
                <Link2 className="h-3.5 w-3.5" />
                <span>{connecting ? 'جاري الربط...' : 'ربط حساب ديسكورد'}</span>
              </button>
            )}
          </div>
        </header>

        {/* Main Viewport */}
        <main className="mx-auto w-full max-w-[1280px] flex-1 space-y-6 px-6 py-7">
          {error && (
            <div
              role="alert"
              className="flex items-center justify-between gap-4 rounded-xl border border-rose-500/35 bg-rose-950/30 px-4 py-3 text-sm text-rose-200"
            >
              <span>{error}</span>
              <button
                type="button"
                onClick={() => setError(null)}
                className="text-rose-300 hover:text-white"
                aria-label="إغلاق التنبيه"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          )}

          {notice && (
            <div
              role="status"
              className="flex items-center justify-between gap-4 rounded-xl border border-emerald-500/30 bg-emerald-950/25 px-4 py-3 text-sm text-emerald-200"
            >
              <span>{notice}</span>
              <button
                type="button"
                onClick={() => setNotice(null)}
                className="text-emerald-300 hover:text-white"
                aria-label="إغلاق التنبيه"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          )}

          {loading && !state ? (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
              {[1, 2, 3, 4].map((n) => (
                <div
                  key={n}
                  className="h-24 animate-pulse rounded-xl border border-white/[0.06] bg-[#0B0F17]"
                />
              ))}
            </div>
          ) : null}

          {/* SECTION 1: OVERVIEW */}
          {state && section === 'overview' && (
            <div className="space-y-6">
              {!state.credentials.hasBotToken && (
                <div
                  role="status"
                  className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-amber-500/35 bg-amber-950/25 px-5 py-4"
                >
                  <div className="space-y-1">
                    <div className="text-sm font-semibold text-amber-200">
                      البوت متوقف حالياً — التوكن غير مثبت في Secrets
                    </div>
                    <p className="text-xs leading-relaxed text-amber-100/80">
                      عند سكون خادم المعاينة يتم مسح الملفات المؤقتة. أضف المفاتيح في{' '}
                      <strong>Settings &gt; Secrets</strong> ثم فعّل <strong>Share + UptimeRobot</strong>{' '}
                      أو ارفع ملف الـ ZIP على استضافة دائمة ليبقى البوت شغالاً 24/7.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setSection('bot-settings')}
                    className="rounded-lg bg-amber-400 px-4 py-2 text-xs font-semibold text-[#06080D] hover:bg-amber-300 whitespace-nowrap shrink-0"
                  >
                    إعداد التشغيل الدائم الآن
                  </button>
                </div>
              )}

              {/* 4-Column KPI Strip */}
              <section className="grid grid-cols-2 gap-4 lg:grid-cols-4">
                <div className="rounded-xl border border-white/[0.08] bg-[#0B0F17] p-5">
                  <div className="text-xs text-[#94A3B8]">الرولات الخاصة المربوطة</div>
                  <div className="mt-2 font-mono-tabular text-2xl font-bold text-[#F8FAFC]">
                    {privateRolesList.length}
                  </div>
                </div>
                <div className="rounded-xl border border-white/[0.08] bg-[#0B0F17] p-5">
                  <div className="text-xs text-[#94A3B8]">إجمالي حاملي الرولات</div>
                  <div className="mt-2 font-mono-tabular text-2xl font-bold text-[#F8FAFC]">
                    {totalPrivateMembers}
                  </div>
                </div>
                <div className="rounded-xl border border-white/[0.08] bg-[#0B0F17] p-5">
                  <div className="text-xs text-[#94A3B8]">رتبة المنح المعتمدة</div>
                  <div className="mt-2 truncate text-base font-semibold text-[#E2E8F0]">
                    {activeGuild?.config.granterRoleName || 'لم تُحدد بعد'}
                  </div>
                </div>
                <div className="rounded-xl border border-white/[0.08] bg-[#0B0F17] p-5">
                  <div className="text-xs text-[#94A3B8]">حالة حفظ بيانات البوت</div>
                  <div className="mt-2 text-base font-semibold text-[#F8FAFC]">
                    {state.credentials.hasBotToken
                      ? state.bot.connected
                        ? 'محفوظ ومتصل'
                        : 'محفوظ (جاري الاتصال)'
                      : 'بانتظار الإدخال'}
                  </div>
                </div>
              </section>

              {/* Hero Split + Live Card Preview */}
              <section className="grid grid-cols-1 items-stretch gap-6 lg:grid-cols-12">
                <div className="flex flex-col justify-between rounded-2xl border border-white/[0.08] bg-[#0B0F17] p-6 sm:p-8 lg:col-span-7">
                  <div className="space-y-3">
                    <p className="text-xs font-medium text-[#8BB8FF]">
                      مركز التحكم الموحد للرولات الخاصة
                    </p>
                    <h2 className="text-2xl font-bold leading-snug text-[#F8FAFC] [text-wrap:balance]">
                      إدارة رولات النخبة وأمر{' '}
                      <span className="font-mono-tabular text-[#8BB8FF]">!رولي</span> باحترافية
                    </h2>
                    <p className="text-sm leading-relaxed text-[#94A3B8]">
                      تم تقسيم لوحة التحكم إلى أقسام مستقلة: مزامنة رولات السيرفر ورتبة المنح،
                      إدارة الرولات الخاصة وأعضائها، استوديو البطاقة التفاعلي، وحفظ بيانات البوت
                      بشكل مشفّر ودائم.
                    </p>
                  </div>

                  <div className="mt-6 grid grid-cols-1 gap-3 border-t border-white/[0.06] pt-5 sm:grid-cols-2">
                    <button
                      type="button"
                      onClick={() => setSection('bot-settings')}
                      className="flex items-center justify-between rounded-xl border border-white/[0.1] bg-[#111724] px-4 py-3 text-right text-xs font-medium text-[#E2E8F0] transition-colors hover:border-[#4F8BFF]/50"
                    >
                      <span>
                        {state.credentials.hasBotToken
                          ? 'إدارة بيانات البوت المحفوظة'
                          : 'إدخال وحفظ بيانات البوت'}
                      </span>
                      <ArrowLeft className="h-4 w-4 text-[#8BB8FF]" />
                    </button>

                    <button
                      type="button"
                      onClick={() => setSection('studio')}
                      className="flex items-center justify-between rounded-xl bg-[#4F8BFF] px-4 py-3 text-right text-xs font-semibold text-white transition-colors hover:bg-[#3B78F5]"
                    >
                      <span>تجربة استوديو !رولي</span>
                      <Sliders className="h-4 w-4" />
                    </button>
                  </div>
                </div>

                <div className="overflow-hidden rounded-2xl border border-white/[0.08] bg-[#0B0F17] lg:col-span-5">
                  <img
                    src={`/api/cards/${encodeURIComponent(
                      currentEditedRole ? currentEditedRole.guildId : state.sandboxRole.guildId,
                    )}/${encodeURIComponent(
                      currentEditedRole ? currentEditedRole.roleId : state.sandboxRole.roleId,
                    )}.png?v=${
                      currentEditedRole
                        ? currentEditedRole.cardVersion
                        : state.sandboxRole.cardVersion
                    }`}
                    alt="بطاقة الرول الخاص"
                    className="h-full w-full object-cover"
                    referrerPolicy="no-referrer"
                  />
                </div>
              </section>

              {/* Quick Division Cards */}
              <section className="grid grid-cols-1 gap-4 md:grid-cols-3">
                <div className="flex flex-col justify-between rounded-xl border border-white/[0.08] bg-[#0B0F17] p-5">
                  <div className="space-y-1.5">
                    <h3 className="text-sm font-semibold text-[#F8FAFC]">
                      01. مزامنة رولات السيرفر
                    </h3>
                    <p className="text-xs leading-relaxed text-[#94A3B8]">
                      استعرض كل رولات السيرفر الحية، حدد رتبة المنح المعتمدة، وحوّل أي رول إلى
                      رول خاص بنقرة واحدة.
                    </p>
                  </div>
                  <div className="mt-4 pt-3 border-t border-white/[0.06] flex items-center justify-between">
                    <button
                      type="button"
                      onClick={() => setSection('server-roles')}
                      className="text-xs font-medium text-[#8BB8FF] hover:underline"
                    >
                      فتح قسم الرولات
                    </button>
                    {state.bot.inviteUrl && (
                      <a
                        href={state.bot.inviteUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 text-xs text-[#94A3B8] hover:text-white"
                      >
                        <span>دعوة البوت</span>
                        <ExternalLink className="h-3 w-3" />
                      </a>
                    )}
                  </div>
                </div>

                <div className="flex flex-col justify-between rounded-xl border border-white/[0.08] bg-[#0B0F17] p-5">
                  <div className="space-y-1.5">
                    <h3 className="text-sm font-semibold text-[#F8FAFC]">
                      02. إدارة الرولات الخاصة
                    </h3>
                    <p className="text-xs leading-relaxed text-[#94A3B8]">
                      أنشئ رولات خاصة جديدة بمالك محدد، وعدّل الاسم واللون (هيكس أو وصف عربي)
                      والصورة والأعضاء.
                    </p>
                  </div>
                  <div className="mt-4 pt-3 border-t border-white/[0.06]">
                    <button
                      type="button"
                      onClick={() => setSection('private-roles')}
                      className="text-xs font-medium text-[#8BB8FF] hover:underline"
                    >
                      إدارة الرولات ({privateRolesList.length})
                    </button>
                  </div>
                </div>

                <div className="flex flex-col justify-between rounded-xl border border-white/[0.08] bg-[#0B0F17] p-5">
                  <div className="space-y-1.5">
                    <h3 className="text-sm font-semibold text-[#F8FAFC]">
                      03. حفظ دائم للبيانات
                    </h3>
                    <p className="text-xs leading-relaxed text-[#94A3B8]">
                      بيانات البوت وربط OAuth محفوظة ومشفّرة على الخادم مع دعم تصدير واستيراد
                      النسخ الاحتياطية.
                    </p>
                  </div>
                  <div className="mt-4 pt-3 border-t border-white/[0.06]">
                    <button
                      type="button"
                      onClick={() => setSection('bot-settings')}
                      className="text-xs font-medium text-[#8BB8FF] hover:underline"
                    >
                      فتح بيانات البوت
                    </button>
                  </div>
                </div>
              </section>
            </div>
          )}

          {/* SECTION 2: SERVER ROLES SYNC & GRANTER */}
          {state && section === 'server-roles' && (
            <ServerRolesSection
              state={state}
              granterRoleId={granterRoleId}
              setGranterRoleId={setGranterRoleId}
              commandPrefix={commandPrefix}
              setCommandPrefix={setCommandPrefix}
              transferAllowedUserIds={transferAllowedUserIds}
              setTransferAllowedUserIds={setTransferAllowedUserIds}
              transferAllowedRoleIds={transferAllowedRoleIds}
              setTransferAllowedRoleIds={setTransferAllowedRoleIds}
              blockedNameWordsText={blockedNameWordsText}
              setBlockedNameWordsText={setBlockedNameWordsText}
              savingGranter={savingGranter}
              syncing={syncing}
              wipingRoles={wipingRoles}
              onSaveGranter={handleSaveGranter}
              onSyncGuild={handleSyncGuild}
              onWipeAllRoles={handleWipeAllRoles}
              onDeleteServerRole={handleDeleteServerRole}
              onManagePrivateRole={(rid) => {
                setSelectedRoleId(rid);
                setSection('private-roles');
              }}
              onConvertExistingRole={openConvertExistingModal}
              onGoToSettings={() => setSection('bot-settings')}
            />
          )}

          {/* SECTION 3: PRIVATE ROLES MANAGER */}
          {state && section === 'private-roles' && (
            <div className="space-y-6">
              <div className="flex flex-wrap items-center justify-between gap-4">
                <p className="text-xs text-[#94A3B8]">{sectionMeta.subtitle}</p>
                {activeGuild && (
                  <button
                    type="button"
                    onClick={() => {
                      setCreateMode('new');
                      setNewRoleOwnerId(activeGuild.serverMembers[0]?.id || '');
                      setCreateModalOpen(true);
                    }}
                    className="inline-flex items-center gap-2 rounded-lg bg-[#4F8BFF] px-4 py-2 text-xs font-semibold text-white hover:bg-[#3B78F5] whitespace-nowrap shrink-0"
                  >
                    <Plus className="h-4 w-4" />
                    <span>إنشاء رول خاص جديد</span>
                  </button>
                )}
              </div>

              {!activeGuild || privateRolesList.length === 0 ? (
                <div className="rounded-2xl border border-white/[0.08] bg-[#0B0F17] p-10 text-center space-y-4">
                  <Crown className="mx-auto h-8 w-8 text-[#8BB8FF]" />
                  <h2 className="text-base font-semibold text-[#F8FAFC]">
                    {activeGuild
                      ? 'لا توجد رولات خاصة مربوطة في هذا السيرفر بعد'
                      : 'السيرفر غير متصل — يمكنك تجربة الاستوديو التفاعلي'}
                  </h2>
                  <p className="mx-auto max-w-md text-xs text-[#94A3B8]">
                    {activeGuild
                      ? 'أنشئ أول رول خاص مباشرة من الزر أعلاه أو استخدم أمر /إنشاء-رول داخل ديسكورد.'
                      : 'احفظ بيانات البوت واربط سيرفرك لإدارة الرولات الحقيقية، أو افتح استوديو !رولي لتجربة البطاقة.'}
                  </p>
                  <div className="flex justify-center gap-3">
                    {activeGuild ? (
                      <button
                        type="button"
                        onClick={() => {
                          setCreateMode('new');
                          setNewRoleOwnerId(activeGuild.serverMembers[0]?.id || '');
                          setCreateModalOpen(true);
                        }}
                        className="rounded-lg bg-[#4F8BFF] px-5 py-2 text-xs font-semibold text-white hover:bg-[#3B78F5]"
                      >
                        إنشاء أول رول خاص
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setSection('studio')}
                        className="rounded-lg bg-[#4F8BFF] px-5 py-2 text-xs font-semibold text-white hover:bg-[#3B78F5]"
                      >
                        الانتقال إلى استوديو !رولي
                      </button>
                    )}
                  </div>
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
                  <div className="space-y-2 lg:col-span-4">
                    {privateRolesList.map((pr) => {
                      const isSelected = currentEditedRole?.roleId === pr.roleId;
                      return (
                        <div
                          key={pr.roleId}
                          className={`flex items-center justify-between gap-3 rounded-xl border p-4 transition-colors ${
                            isSelected
                              ? 'border-[#4F8BFF]/60 bg-[#11192A]'
                              : 'border-white/[0.08] bg-[#0B0F17] hover:border-white/[0.16]'
                          }`}
                        >
                          <button
                            type="button"
                            onClick={() => setSelectedRoleId(pr.roleId)}
                            className="flex flex-1 items-center gap-3 text-right min-w-0"
                          >
                            <span
                              className="h-4 w-4 rounded-full shrink-0 border border-white/30"
                              style={{
                                background: pr.secondaryColor
                                  ? `linear-gradient(135deg, ${pr.primaryColor} 50%, ${pr.secondaryColor} 50%)`
                                  : pr.primaryColor,
                              }}
                            />
                            <div className="min-w-0 flex-1">
                              <div className="truncate text-sm font-semibold text-[#F8FAFC]">
                                {pr.name}
                              </div>
                              <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-[#94A3B8]">
                                <span className="truncate">@{pr.ownerUsername}</span>
                                <span aria-hidden="true">·</span>
                                <span className="font-mono-tabular shrink-0">
                                  {pr.memberCount} عضو
                                </span>
                                <span aria-hidden="true">·</span>
                                <span className="shrink-0 text-[#8BB8FF]">
                                  {pr.durationLabel || 'دائم'}
                                </span>
                              </div>
                            </div>
                          </button>

                          <button
                            type="button"
                            onClick={() => void handleDeletePrivateRole(pr.roleId, true)}
                            title="سحب الرول وحذفه من ديسكورد"
                            className="rounded-lg p-1.5 text-[#64748B] transition-colors hover:bg-rose-500/10 hover:text-rose-300"
                          >
                            <Trash2 className="h-4 w-4" />
                          </button>
                        </div>
                      );
                    })}
                  </div>

                  <div className="lg:col-span-8">
                    {currentEditedRole && (
                      <RoleCardStudio
                        role={currentEditedRole}
                        isSandbox={false}
                        supportsDualColor={activeGuild.config.supportsDualColor}
                        serverMembers={activeGuild.serverMembers}
                        onUpdated={() => void fetchState()}
                      />
                    )}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* SECTION 4: INTERACTIVE !رولي STUDIO */}
          {state && section === 'studio' && (
            <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
              <div className="lg:col-span-8">
                <RoleCardStudio
                  role={state.sandboxRole}
                  isSandbox={true}
                  supportsDualColor={true}
                  serverMembers={[]}
                  onUpdated={(updated) =>
                    setState((prev) => (prev ? { ...prev, sandboxRole: updated } : prev))
                  }
                />
              </div>

              <aside className="space-y-5 lg:col-span-4">
                <div className="rounded-2xl border border-white/[0.08] bg-[#0B0F17] p-6 space-y-4">
                  <h3 className="text-sm font-semibold text-[#F8FAFC]">تخصيص مالك المعاينة</h3>
                  <p className="text-xs leading-relaxed text-[#94A3B8]">
                    جرّب تغيير اسم مالك الرول لمعاينة ظهوره داخل البطاقة، واضغط على الأزرار أسفل
                    الصورة لتجربة تجربة ديسكورد الحقيقية.
                  </p>

                  <form
                    onSubmit={async (e) => {
                      e.preventDefault();
                      const res = await fetch('/api/sandbox/role', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                          ownerDisplayName: sandboxOwnerDisplay,
                          ownerUsername: sandboxOwnerUser,
                        }),
                      });
                      if (res.ok) {
                        const d = (await res.json()) as { role: PrivateRoleRecord };
                        setState((prev) => (prev ? { ...prev, sandboxRole: d.role } : prev));
                        setNotice('تم تحديث بيانات مالك المعاينة على البطاقة.');
                      }
                    }}
                    className="space-y-3"
                  >
                    <div>
                      <label className="mb-1 block text-xs text-[#CBD5E1]">اسم مالك الرول</label>
                      <input
                        type="text"
                        value={sandboxOwnerDisplay}
                        onChange={(e) => setSandboxOwnerDisplay(e.target.value)}
                        className="w-full rounded-lg border border-white/[0.12] bg-[#06080D] px-3 py-2 text-xs text-white outline-none focus:border-[#4F8BFF]"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-xs text-[#CBD5E1]">اليوزر في ديسكورد</label>
                      <input
                        type="text"
                        value={sandboxOwnerUser}
                        onChange={(e) => setSandboxOwnerUser(e.target.value)}
                        dir="ltr"
                        className="w-full rounded-lg border border-white/[0.12] bg-[#06080D] px-3 py-2 font-mono-tabular text-xs text-white outline-none focus:border-[#4F8BFF]"
                      />
                    </div>
                    <button
                      type="submit"
                      className="w-full rounded-lg border border-white/[0.12] bg-[#111724] py-2 text-xs font-medium text-[#E2E8F0] hover:border-white/25"
                    >
                      تحديث اسم المالك في البطاقة
                    </button>
                  </form>
                </div>

                <div className="rounded-2xl border border-white/[0.08] bg-[#0B0F17] p-6 space-y-3">
                  <h3 className="text-sm font-semibold text-[#F8FAFC]">أمثلة الألوان الذكية</h3>
                  <ul className="space-y-2 text-xs text-[#94A3B8]">
                    <li className="flex items-center justify-between">
                      <span>كود هيكس مباشر</span>
                      <code className="font-mono-tabular text-[#8BB8FF]">#4F8BFF</code>
                    </li>
                    <li className="flex items-center justify-between">
                      <span>درجات عربية مركبة</span>
                      <span className="text-[#E2E8F0]">أحمر لامع · أزرق ملكي</span>
                    </li>
                    <li className="flex items-center justify-between">
                      <span>تدرج ثنائي (لونين)</span>
                      <span className="text-[#E2E8F0]">أزرق وأحمر · أحمر مزرق</span>
                    </li>
                  </ul>
                </div>
              </aside>
            </div>
          )}

          {/* SECTION 4: TEMP VOICE ROOMS & CONTROL PANEL */}
          {state && section === 'voice-rooms' && (
            <VoiceRoomsSection
              state={state}
              onRefreshState={fetchState}
              onNotice={(m) => {
                setError(null);
                setNotice(m);
              }}
              onError={(m) => {
                setNotice(null);
                setError(m);
              }}
            />
          )}

          {/* SECTION 5: BOT SETTINGS & PERSISTENT VAULT */}
          {state && section === 'bot-settings' && (
            <BotSettingsSection
              state={state}
              cloudUser={
                cloudUser
                  ? {
                      uid: cloudUser.uid,
                      email: cloudUser.email,
                      displayName: cloudUser.displayName,
                    }
                  : null
              }
              cloudStatus={cloudStatus}
              onCloudSignIn={handleCloudSignIn}
              onCloudSignOut={handleCloudSignOut}
              onRefreshState={fetchState}
              onNotice={(m) => {
                setError(null);
                setNotice(m);
              }}
              onError={(m) => {
                setNotice(null);
                setError(m);
              }}
            />
          )}
        </main>
      </div>

      {/* Create / Link Private Role Modal */}
      {createModalOpen && activeGuild && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-lg rounded-2xl border border-white/[0.12] bg-[#0B0F17] p-6 shadow-2xl">
            <div className="mb-5 flex items-center justify-between border-b border-white/[0.08] pb-3">
              <h3 className="text-base font-semibold text-[#F8FAFC]">
                {createMode === 'new' ? 'إنشاء رول خاص جديد في السيرفر' : 'ربط رول موجود كرول خاص'}
              </h3>
              <button
                type="button"
                onClick={() => setCreateModalOpen(false)}
                className="rounded-lg p-1.5 text-[#94A3B8] hover:bg-white/[0.06] hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="mb-4 flex gap-1 rounded-lg border border-white/[0.06] bg-[#06080D] p-1">
              <button
                type="button"
                onClick={() => setCreateMode('new')}
                className={`flex-1 rounded-md py-1.5 text-xs font-medium transition-colors ${
                  createMode === 'new' ? 'bg-[#172136] text-white' : 'text-[#94A3B8]'
                }`}
              >
                إنشاء رول جديد
              </button>
              <button
                type="button"
                onClick={() => setCreateMode('existing')}
                className={`flex-1 rounded-md py-1.5 text-xs font-medium transition-colors ${
                  createMode === 'existing' ? 'bg-[#172136] text-white' : 'text-[#94A3B8]'
                }`}
              >
                اختيار رول موجود
              </button>
            </div>

            <form onSubmit={handleCreateOrLinkRole} className="space-y-4">
              {createMode === 'new' ? (
                <>
                  <div>
                    <label className="mb-1.5 block text-xs font-medium text-[#CBD5E1]">
                      اسم الرول الخاص (اختياري)
                    </label>
                    <input
                      type="text"
                      value={newRoleName}
                      onChange={(e) => setNewRoleName(e.target.value)}
                      maxLength={80}
                      className="w-full rounded-lg border border-white/[0.12] bg-[#06080D] px-3.5 py-2.5 text-sm text-white outline-none focus:border-[#4F8BFF]"
                      placeholder={(() => {
                        const selectedOwner = activeGuild.serverMembers.find(
                          (m) => m.id === newRoleOwnerId,
                        );
                        return selectedOwner
                          ? `اتركه فارغاً ليصبح: role of ${selectedOwner.displayName}`
                          : 'اتركه فارغاً ليصبح: role of (اسم راعي الرول)';
                      })()}
                    />
                  </div>
                  <div>
                    <label className="mb-1.5 block text-xs font-medium text-[#CBD5E1]">
                      لون الرول (هيكس أو وصف عربي، مثل: أبيض مزرق أو أحمر مسود لامع)
                    </label>
                    <input
                      type="text"
                      value={newRoleColor}
                      onChange={(e) => setNewRoleColor(e.target.value)}
                      className="w-full rounded-lg border border-white/[0.12] bg-[#06080D] px-3.5 py-2.5 text-sm text-white outline-none focus:border-[#4F8BFF]"
                      placeholder="#4F8BFF أو أبيض مزرق أو أحمر مسود لامع"
                    />
                    {newRoleColorPreview && (
                      <div className="mt-2 flex items-center justify-between rounded-lg border border-white/[0.08] bg-[#06080D] px-3 py-2 text-xs">
                        <div className="flex items-center gap-2">
                          <span
                            className="h-4 w-4 rounded-full border border-white/30"
                            style={{
                              background: newRoleColorPreview.secondaryHex
                                ? `linear-gradient(135deg, ${newRoleColorPreview.primaryHex} 50%, ${newRoleColorPreview.secondaryHex} 50%)`
                                : newRoleColorPreview.primaryHex,
                            }}
                          />
                          <span className="text-[#CBD5E1]">
                            {newRoleColorPreview.valid
                              ? newRoleColorPreview.labelAr
                              : newRoleColorPreview.error}
                          </span>
                        </div>
                        {newRoleColorPreview.valid && (
                          <span className="font-mono-tabular text-[#64748B]">
                            {newRoleColorPreview.primaryHex}
                          </span>
                        )}
                      </div>
                    )}
                    {!activeGuild.config.supportsDualColor && newRoleColorPreview?.isDual && (
                      <div className="mt-2 rounded-lg border border-amber-500/35 bg-amber-950/25 px-3 py-2 text-xs text-amber-200">
                        ما يمديك تحط لونين لأن السيرفر ما يدعم ميزة اللونين المشتركة أو ما عنده
                        بوستات كافية حالياً. اكتب لوناً واحداً مثل: أبيض مزرق أو أحمر مسود لامع.
                      </div>
                    )}
                  </div>
                  <div className="space-y-2">
                    <label className="block text-xs font-medium text-[#CBD5E1]">
                      صورة الرول (اختياري — ارفع صورة مباشرة بدون رابط)
                    </label>
                    <input
                      ref={createIconInputRef}
                      type="file"
                      accept="image/png,image/jpeg,image/webp,image/gif"
                      className="hidden"
                      onChange={(e) => {
                        const file = e.target.files?.[0];
                        if (file) void handleUploadNewRoleIcon(file);
                        e.target.value = '';
                      }}
                    />
                    <div className="flex items-center gap-3 rounded-xl border border-dashed border-white/[0.14] bg-[#06080D] p-3">
                      {newRoleIcon ? (
                        <img
                          src={newRoleIcon}
                          alt="معاينة صورة الرول"
                          className="h-10 w-10 rounded-lg border border-white/20 object-cover shrink-0"
                          referrerPolicy="no-referrer"
                        />
                      ) : (
                        <div className="flex h-10 w-10 items-center justify-center rounded-lg border border-white/10 bg-[#111724] text-[#8BB8FF] shrink-0">
                          <ImageIcon className="h-4 w-4" />
                        </div>
                      )}
                      <button
                        type="button"
                        disabled={newRoleIconUploading}
                        onClick={() => createIconInputRef.current?.click()}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-[#172136] px-3 py-1.5 text-xs font-medium text-[#E2E8F0] hover:bg-[#1E2B45] disabled:opacity-50"
                      >
                        <Upload className="h-3.5 w-3.5 text-[#8BB8FF]" />
                        <span>
                          {newRoleIconUploading ? 'جاري الرفع...' : 'اختيار صورة من الجهاز'}
                        </span>
                      </button>
                      {newRoleIcon && (
                        <button
                          type="button"
                          onClick={() => setNewRoleIcon('')}
                          className="text-xs text-[#94A3B8] hover:text-rose-300"
                        >
                          مسح
                        </button>
                      )}
                    </div>
                    <input
                      type="text"
                      dir="ltr"
                      value={newRoleIcon}
                      onChange={(e) => setNewRoleIcon(e.target.value)}
                      className="w-full rounded-lg border border-white/[0.12] bg-[#06080D] px-3.5 py-2 font-mono-tabular text-xs text-white outline-none focus:border-[#4F8BFF]"
                      placeholder="أو رابط HTTPS اختياري"
                    />
                  </div>
                </>
              ) : (
                <div>
                  <label className="mb-1.5 block text-xs font-medium text-[#CBD5E1]">
                    اختر الرول من السيرفر
                  </label>
                  <select
                    value={newRoleExistingId}
                    onChange={(e) => setNewRoleExistingId(e.target.value)}
                    required
                    className="w-full rounded-lg border border-white/[0.12] bg-[#06080D] px-3.5 py-2.5 text-sm text-white outline-none focus:border-[#4F8BFF]"
                  >
                    <option value="">-- اختر رولاً --</option>
                    {activeGuild.serverRoles
                      .filter((r) => !r.managed)
                      .map((r) => (
                        <option key={r.id} value={r.id}>
                          {r.name}
                        </option>
                      ))}
                  </select>
                </div>
              )}

              <div>
                <label className="mb-1.5 block text-xs font-medium text-[#CBD5E1]">
                  مدة صلاحية الرول (30m دقيقة · 30d يوم · 1mm شهر · 0 للدائم)
                </label>
                <input
                  type="text"
                  dir="ltr"
                  value={newRoleDuration}
                  onChange={(e) => setNewRoleDuration(e.target.value)}
                  required
                  placeholder="0 للدائم أو 30m أو 30d أو 1mm"
                  className="w-full rounded-lg border border-white/[0.12] bg-[#06080D] px-3.5 py-2.5 font-mono-tabular text-sm text-white outline-none focus:border-[#4F8BFF]"
                />
              </div>

              <div>
                <label className="mb-1.5 block text-xs font-medium text-[#CBD5E1]">
                  مالك الرول الرسمي (الوحيد المخول بالتعديل)
                </label>
                <select
                  value={newRoleOwnerId}
                  onChange={(e) => setNewRoleOwnerId(e.target.value)}
                  required
                  className="w-full rounded-lg border border-white/[0.12] bg-[#06080D] px-3.5 py-2.5 text-sm text-white outline-none focus:border-[#4F8BFF]"
                >
                  <option value="">-- اختر مالك الرول --</option>
                  {activeGuild.serverMembers.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.displayName} (@{m.username})
                    </option>
                  ))}
                </select>
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setCreateModalOpen(false)}
                  className="rounded-lg border border-white/[0.1] px-4 py-2 text-xs font-medium text-[#CBD5E1] hover:bg-white/[0.05]"
                >
                  إلغاء
                </button>
                <button
                  type="submit"
                  disabled={
                    creatingRole ||
                    (createMode === 'new' &&
                      !activeGuild.config.supportsDualColor &&
                      Boolean(newRoleColorPreview?.isDual))
                  }
                  className="rounded-lg bg-[#4F8BFF] px-5 py-2 text-xs font-semibold text-white hover:bg-[#3B78F5] disabled:opacity-50"
                >
                  {creatingRole ? 'جاري التنفيذ...' : 'تأكيد وحفظ'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
