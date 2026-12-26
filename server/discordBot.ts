import fs from 'node:fs';
import path from 'node:path';
import {
  ActionRowBuilder,
  AttachmentBuilder,
  AuditLogEvent,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  Client,
  GatewayIntentBits,
  Guild,
  ModalBuilder,
  PermissionFlagsBits,
  REST,
  Routes,
  SlashCommandBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
  UserSelectMenuBuilder,
  type ChatInputCommandInteraction,
  type GuildMember,
  type Message,
  type Role,
} from 'discord.js';
import {
  DUAL_COLOR_UNSUPPORTED_ERROR,
  hexToInt,
  intToHex,
  parseRoleColorInput,
} from './colorParser.ts';
import {
  isSafeImageUrl,
  renderActiveRolesListCardPng,
  renderMembersCardPng,
  renderNoticeCardPng,
  renderRoleAddedDmCardPng,
  renderRoleCardPng,
  type NoticeCardOptions,
} from './cardRenderer.ts';
import {
  cleanupOrphanedVoiceRooms,
  deleteVoiceRoomsLinkedToPrivateRole,
  handleVoicePanelButton,
  handleVoicePanelModal,
  handleVoicePanelRoleSelect,
  handleVoicePanelStringSelect,
  handleVoicePanelUserSelect,
  handleVoiceStateUpdate,
  refreshAllActiveVoiceRoomPanels,
  setupOrRefreshVoicePanel,
  startVoicePanelAutoResendLoop,
} from './voiceSystem.ts';
import {
  downloadDiscordAttachmentSafe,
  downloadSafeExternalImageBuffer,
  isLocalRoleIconUrl,
  normalizeRoleIconBufferForDiscord,
  readLocalIconBuffer,
} from './iconStorage.ts';
import {
  deletePrivateRole,
  findPrivateRoleById,
  findPrivateRoleByOwner,
  getOrCreateGuildConfig,
  getStore,
  persistStore,
  upsertPrivateRole,
  type GuildConfig,
  type PrivateRoleRecord,
  type RoleMemberInfo,
} from './store.ts';
import {
  extractDurationFromPrefixArgs,
  parseRoleDuration,
  validateRoleName,
} from './roleRules.ts';
import { getEffectiveBotCredentials } from './vault.ts';

export interface BotRuntimeStatus {
  configured: boolean;
  connected: boolean;
  botId: string | null;
  botUsername: string | null;
  botAvatarUrl: string | null;
  guildCount: number;
  lastError: string | null;
  loginStage: string;
  lastWsDebug: string | null;
  nextRetryInSeconds: number;
  intents: {
    messageContent: boolean;
    guildMembers: boolean;
  };
}

const globalBotState = globalThis as typeof globalThis & {
  __discordBotClient?: Client | null;
  __discordBotError?: string | null;
  __discordLoginStage?: string;
  __discordLastWsDebug?: string | null;
  __discordNextRetryAt?: number;
  __discordConsecutiveFailures?: number;
  __discordBotMessageRefs?: Map<string, { channelId: string; messageId: string }>;
  __discordBotIntents?: { messageContent: boolean; guildMembers: boolean };
  __discordIntentWatcher?: ReturnType<typeof setInterval> | null;
  __discordHealthWatchdog?: ReturnType<typeof setInterval> | null;
  __discordStartInFlight?: Promise<void> | null;
  __pendingIconUploads?: Map<string, { roleId: string; guildId: string; expiresAt: number }>;
};

const messageRefs = (globalBotState.__discordBotMessageRefs ??= new Map());
const pendingIconUploads = (globalBotState.__pendingIconUploads ??= new Map());
const PENDING_ICONS_FILE = path.resolve(process.cwd(), '.data/pending-icons.json');

function loadPendingIconsFromDisk(): void {
  try {
    if (!fs.existsSync(PENDING_ICONS_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(PENDING_ICONS_FILE, 'utf8')) as Record<
      string,
      { roleId: string; guildId: string; expiresAt: number }
    >;
    const now = Date.now();
    for (const [k, v] of Object.entries(raw)) {
      if (v && v.expiresAt > now) pendingIconUploads.set(k, v);
    }
  } catch {
    // Ignore corrupt pending file
  }
}

function savePendingIconsToDisk(): void {
  try {
    const dir = path.dirname(PENDING_ICONS_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const now = Date.now();
    const obj: Record<string, { roleId: string; guildId: string; expiresAt: number }> = {};
    for (const [k, v] of pendingIconUploads.entries()) {
      if (v.expiresAt > now) obj[k] = v;
    }
    fs.writeFileSync(PENDING_ICONS_FILE, JSON.stringify(obj), 'utf8');
  } catch {
    // Ignore disk write error
  }
}

loadPendingIconsFromDisk();

export function getBotClient(): Client | null {
  return globalBotState.__discordBotClient ?? null;
}

export function getBotStatus(): BotRuntimeStatus {
  const token = getEffectiveBotCredentials().botToken;
  const client = globalBotState.__discordBotClient;
  const user = client?.user;
  const nextRetryAt = globalBotState.__discordNextRetryAt ?? 0;
  const nextRetryInSeconds = nextRetryAt > Date.now() ? Math.ceil((nextRetryAt - Date.now()) / 1000) : 0;
  return {
    configured: Boolean(token && token.trim().length > 10),
    connected: Boolean(client && client.isReady() && user),
    botId: user?.id ?? null,
    botUsername: user ? `${user.username}` : null,
    botAvatarUrl: user ? user.displayAvatarURL({ size: 128 }) : null,
    guildCount: client?.guilds.cache.size ?? 0,
    lastError: globalBotState.__discordBotError ?? null,
    loginStage: globalBotState.__discordLoginStage ?? 'idle',
    lastWsDebug: globalBotState.__discordLastWsDebug ?? null,
    nextRetryInSeconds,
    intents: globalBotState.__discordBotIntents ?? {
      messageContent: false,
      guildMembers: false,
    },
  };
}

async function fetchDiscordApplicationIntents(
  token: string,
): Promise<{ messageContent: boolean; guildMembers: boolean } | null> {
  try {
    const res = await fetch('https://discord.com/api/v10/applications/@me', {
      headers: { Authorization: `Bot ${token.trim()}` },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      console.warn(`Discord REST /applications/@me check returned HTTP ${res.status}`);
      return null;
    }
    const data = (await res.json()) as { flags?: number };
    const flags = typeof data.flags === 'number' ? data.flags : 0;
    const messageContent = (flags & (1 << 18)) !== 0 || (flags & (1 << 19)) !== 0;
    const guildMembers = (flags & (1 << 14)) !== 0 || (flags & (1 << 15)) !== 0;
    return { messageContent, guildMembers };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`Discord REST /applications/@me check failed: ${msg}`);
    return null;
  }
}

interface GatewayPreflightResult {
  ok: boolean;
  status?: number;
  retryAfterMs?: number;
  errorMessage?: string;
}

async function fetchDiscordGatewayPreflight(token: string): Promise<GatewayPreflightResult> {
  try {
    const res = await fetch('https://discord.com/api/v10/gateway/bot', {
      headers: { Authorization: `Bot ${token.trim()}` },
      signal: AbortSignal.timeout(8000),
    });
    if (res.status === 401) {
      return {
        ok: false,
        status: 401,
        retryAfterMs: 300_000,
        errorMessage:
          'التوكن مرفوض من ديسكورد (401 Unauthorized) — أنشئ Reset Token جديد من Discord Developer Portal وضعه في DISCORD_BOT_TOKEN.',
      };
    }
    if (res.status === 429 || res.status === 403) {
      const retryHeader = Number(res.headers.get('retry-after') || '0');
      const retryMs = Number.isFinite(retryHeader) && retryHeader > 0
        ? Math.min(Math.ceil(retryHeader * 1000), 600_000)
        : 120_000;
      console.warn(`Discord /gateway/bot blocked with HTTP ${res.status} (retry-after: ${Math.round(retryMs / 1000)}s)`);
      return {
        ok: false,
        status: res.status,
        retryAfterMs: retryMs,
        errorMessage: `حظر أو تقييد مؤقت من ديسكورد/Cloudflare على آي بي الاستضافة (HTTP ${res.status}، إعادة المحاولة بعد ${Math.round(retryMs / 1000)}ث).`,
      };
    }
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        retryAfterMs: 60_000,
        errorMessage: `استجابة غير متوقعة من بوابة ديسكورد /gateway/bot (HTTP ${res.status}).`,
      };
    }
    const data = (await res.json()) as {
      url?: string;
      session_start_limit?: { remaining?: number; total?: number; reset_after?: number };
    };
    const remaining = data.session_start_limit?.remaining ?? '?';
    const total = data.session_start_limit?.total ?? '?';
    console.log(`Discord gateway preflight OK (sessions remaining: ${remaining}/${total}, url: ${data.url ?? 'wss'})`);
    return { ok: true, status: 200 };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`Discord /gateway/bot preflight failed: ${msg}`);
    return {
      ok: false,
      retryAfterMs: 60_000,
      errorMessage: `تعذر الوصول إلى بوابة ديسكورد (/gateway/bot): ${msg}`,
    };
  }
}

export function guildSupportsRoleIcons(guild: Guild): boolean {
  const features = guild.features as readonly string[];
  return features.includes('ROLE_ICONS') || guild.premiumTier >= 2;
}

export interface RoleIconApplyResult {
  ok: boolean;
  iconUrl: string | null;
  reason?: 'no_boost' | 'hierarchy' | 'invalid_image' | 'discord_error';
  errorMessage?: string;
}

export async function applyDiscordRoleIconDetailed(
  discordRole: Role,
  iconUrlOrBuffer: string | Buffer | null,
  fallbackCardIconUrl?: string | null,
): Promise<RoleIconApplyResult> {
  if (!iconUrlOrBuffer) {
    if (!discordRole.editable) {
      const hint = getBotHierarchyHint(discordRole.guild, discordRole);
      return {
        ok: false,
        iconUrl: discordRole.iconURL({ extension: 'png', size: 256 }) ?? null,
        reason: 'hierarchy',
        errorMessage: hint.message,
      };
    }
    await discordRole.setIcon(null).catch(() => null);
    return { ok: true, iconUrl: null };
  }

  let rawBuffer: Buffer | null = null;
  let cardFallbackUrl = fallbackCardIconUrl ?? null;

  if (Buffer.isBuffer(iconUrlOrBuffer)) {
    rawBuffer = iconUrlOrBuffer;
  } else if (isLocalRoleIconUrl(iconUrlOrBuffer)) {
    rawBuffer = readLocalIconBuffer(iconUrlOrBuffer);
    cardFallbackUrl = cardFallbackUrl ?? iconUrlOrBuffer;
  } else if (isSafeImageUrl(iconUrlOrBuffer)) {
    const downloaded = await downloadSafeExternalImageBuffer(iconUrlOrBuffer);
    if (downloaded) {
      rawBuffer = downloaded.buffer;
      cardFallbackUrl = cardFallbackUrl ?? downloaded.iconUrl;
    } else {
      return {
        ok: false,
        iconUrl: fallbackCardIconUrl ?? null,
        reason: 'invalid_image',
        errorMessage:
          'تعذر تحميل الصورة أو التحقق من صيغتها. تأكد أنها صورة PNG أو JPG أو WEBP صالحة وبحجم أقل من 3 ميجابايت.',
      };
    }
  }

  if (!rawBuffer) {
    return {
      ok: false,
      iconUrl: cardFallbackUrl,
      reason: 'invalid_image',
      errorMessage: 'لم يتم العثور على ملف صورة صالح للرول.',
    };
  }

  if (!discordRole.editable) {
    const hint = getBotHierarchyHint(discordRole.guild, discordRole);
    return {
      ok: false,
      iconUrl: cardFallbackUrl,
      reason: 'hierarchy',
      errorMessage: hint.message,
    };
  }

  if (!guildSupportsRoleIcons(discordRole.guild)) {
    return {
      ok: false,
      iconUrl: cardFallbackUrl,
      reason: 'no_boost',
      errorMessage:
        'السيرفر لا يدعم أيقونات الرولات لأن ديسكورد يشترط بوست لفل 2 (Boost Level 2) على الأقل لوضع أيقونة على الرول نفسه.',
    };
  }

  let normalizedBuf: Buffer;
  try {
    normalizedBuf = await normalizeRoleIconBufferForDiscord(rawBuffer);
  } catch (normErr) {
    console.warn('Role icon image normalization failed:', normErr);
    return {
      ok: false,
      iconUrl: cardFallbackUrl,
      reason: 'invalid_image',
      errorMessage:
        'تعذر تجهيز الصورة كأيقونة لرول ديسكورد. جرب صورة بصيغة PNG أو JPG واضحة.',
    };
  }

  try {
    const updatedRole = await discordRole.setIcon(normalizedBuf);
    await ensurePrivateRoleColorPriority(discordRole.guild, updatedRole);
    const cdnUrl =
      updatedRole.iconURL({ extension: 'png', size: 256 }) ??
      discordRole.iconURL({ extension: 'png', size: 256 }) ??
      cardFallbackUrl;
    return {
      ok: true,
      iconUrl: cdnUrl,
    };
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const code =
      typeof err === 'object' && err !== null && 'code' in err
        ? (err as { code?: number }).code
        : undefined;
    console.error(`Failed to set Discord role icon (${discordRole.id}):`, err);

    if (
      code === 50013 ||
      /missing permissions/i.test(rawMsg) ||
      /boost|premium|role_icons|tier/i.test(rawMsg)
    ) {
      return {
        ok: false,
        iconUrl: cardFallbackUrl,
        reason: 'no_boost',
        errorMessage:
          'رفض ديسكورد وضع الأيقونة على الرول؛ تأكد أن السيرفر وصل لبوست لفل 2 (Boost Level 2) وأن رتبة البوت أعلى من الرول ولديه صلاحية Manage Roles.',
      };
    }

    return {
      ok: false,
      iconUrl: cardFallbackUrl,
      reason: 'discord_error',
      errorMessage: `رفض ديسكورد تطبيق الأيقونة على الرول (${rawMsg}).`,
    };
  }
}

export async function applyDiscordRoleIcon(
  discordRole: Role,
  iconUrlOrLocal: string | null,
): Promise<string | null> {
  const res = await applyDiscordRoleIconDetailed(discordRole, iconUrlOrLocal, iconUrlOrLocal);
  return res.iconUrl;
}

export function guildSupportsDualColors(guild: Guild): boolean {
  const features = guild.features as readonly string[];
  return (
    features.includes('ENHANCED_ROLE_COLORS') ||
    features.includes('ROLE_COLORS')
  );
}

export async function ensurePrivateRoleColorPriority(
  guild: Guild,
  role: Role,
): Promise<void> {
  try {
    await guild.roles.fetch().catch(() => null);
    const botMember = (await guild.members.fetchMe().catch(() => null)) ?? guild.members.me;
    if (!botMember) return;
    const freshRole = guild.roles.cache.get(role.id) ?? role;
    const botHighestPos = botMember.roles.highest.position;
    if (botHighestPos <= 1 || !freshRole.editable) return;

    const targetPos = Math.max(1, botHighestPos - 1);
    if (freshRole.position < targetPos) {
      await freshRole
        .setPosition(targetPos, {
          reason: 'VELOR ROLE — Auto-raise private role directly below bot for color and icon priority',
        })
        .catch((err) => {
          console.warn(`Failed to auto-raise private role ${freshRole.id} to ${targetPos}:`, err);
        });
    }
  } catch {
    // Ignore non-critical role hierarchy adjustments
  }
}

function getBotHierarchyHint(
  guild: Guild,
  targetRole: Role,
): { title: string; message: string } {
  const botRoleName = guild.members.me?.roles.highest.name || 'VELOR ROLE';
  return {
    title: 'الرول مرتفع فوق رتبة البوت',
    message: `المشكلة بالضبط: رول «${targetRole.name}» مرتفع فوق ورول البوت «${botRoleName}» نازل تحته في الترتيب.\nحتى مع صلاحية Administrator، يمنع ديسكورد تعديل أو إعطاء أو سحب أي رول أعلى من رتبة البوت.\nافتح Server Settings > Roles واسحب رول البوت «${botRoleName}» فوق «${targetRole.name}».`,
  };
}

async function findHigherColoredRoleConflict(
  guild: Guild,
  targetRole: Role,
  ownerId: string,
): Promise<Role | null> {
  try {
    const ownerMember =
      guild.members.cache.get(ownerId) ?? (await guild.members.fetch(ownerId).catch(() => null));
    if (!ownerMember) return null;

    let highestConflict: Role | null = null;
    for (const r of ownerMember.roles.cache.values()) {
      if (r.id === guild.id || r.id === targetRole.id) continue;
      if (r.position <= targetRole.position) continue;
      const roleColorInt = r.colors?.primaryColor ?? r.color;
      if (!roleColorInt || roleColorInt === 0) continue;
      if (!highestConflict || r.position > highestConflict.position) {
        highestConflict = r;
      }
    }
    return highestConflict;
  } catch {
    return null;
  }
}

async function explainDiscordError(
  guild: Guild,
  err: unknown,
  context?: { roleId?: string | null; targetUserId?: string | null; isVoice?: boolean },
): Promise<{ title: string; message: string }> {
  const apiCode =
    typeof err === 'object' && err !== null && 'code' in err
      ? (err as { code?: unknown }).code
      : undefined;
  const rawErrMsg = err instanceof Error ? err.message : String(err || '');

  const botMember = (await guild.members.fetchMe().catch(() => null)) ?? guild.members.me;
  const botHighest = botMember?.roles.highest ?? null;
  const targetRole = context?.roleId
    ? ((await guild.roles.fetch(context.roleId).catch(() => null)) ?? guild.roles.cache.get(context.roleId) ?? null)
    : null;
  const targetMember = context?.targetUserId
    ? ((await guild.members.fetch(context.targetUserId).catch(() => null)) ??
        guild.members.cache.get(context.targetUserId) ??
        null)
    : null;

  if (apiCode === 50013 || /missing permissions/i.test(rawErrMsg)) {
    if (targetRole && (!targetRole.editable || (botHighest && targetRole.position >= botHighest.position))) {
      return getBotHierarchyHint(guild, targetRole);
    }
    if (targetMember && targetMember.id === guild.ownerId && context?.isVoice) {
      return {
        title: 'العضو هو أونر السيرفر',
        message: `المشكلة بالضبط: «${targetMember.displayName || targetMember.user.username}» هو أونر السيرفر، وديسكورد يمنع كتم أو سحب أو فصل الأونر في الرومات الصوتية.`,
      };
    }
    if (targetMember && botHighest && targetMember.roles.highest.position >= botHighest.position) {
      return {
        title: 'رتبة العضو مرتفعة فوق البوت',
        message: `المشكلة بالضبط: العضو «${targetMember.displayName || targetMember.user.username}» عنده رول «${targetMember.roles.highest.name}» مرتفع فوق ورول البوت «${botHighest.name}» نازل تحته.\nارفع رول البوت «${botHighest.name}» فوق «${targetMember.roles.highest.name}» في Server Settings > Roles.`,
      };
    }

    const missingPerms: string[] = [];
    if (botMember) {
      if (!botMember.permissions.has(PermissionFlagsBits.ManageRoles)) missingPerms.push('Manage Roles');
      if (!botMember.permissions.has(PermissionFlagsBits.ManageChannels)) missingPerms.push('Manage Channels');
      if (context?.isVoice) {
        if (!botMember.permissions.has(PermissionFlagsBits.MoveMembers)) missingPerms.push('Move Members');
        if (!botMember.permissions.has(PermissionFlagsBits.MuteMembers)) missingPerms.push('Mute Members');
      }
    }
    if (missingPerms.length > 0) {
      return {
        title: 'ينقص البوت صلاحية محددة',
        message: `المشكلة بالضبط: البوت ينقصه تفعيل الصلاحيات التالية: ${missingPerms.join(' · ')}.`,
      };
    }

    return {
      title: 'مشكلة ترتيب الرتب أو القناة في ديسكورد',
      message: context?.isVoice
        ? `رفض ديسكورد العملية (50013): القناة أو العضو المستهدف محمي أو يملك رتبة مرتفعة فوق رتبة البوت «${botHighest?.name || 'VELOR ROLE'}» النازلة تحته.\nتأكد أن رول البوت أعلى من رولات الأعضاء في Server Settings > Roles.`
        : `رفض ديسكورد العملية (50013): الرول أو العضو المستهدف مرتفع فوق ورول البوت «${botHighest?.name || 'VELOR ROLE'}» نازل تحته.\nارفع رول البوت لأعلى القائمة في Server Settings > Roles.`,
    };
  }

  if (apiCode === 50001) {
    return {
      title: 'تعذر الوصول للقناة',
      message: 'المشكلة بالضبط (50001): البوت لا يملك صلاحية دخول أو رؤية هذه القناة (View Channel / Send Messages).',
    };
  }
  if (apiCode === 30005) {
    return {
      title: 'امتلأ حد الرولات في السيرفر',
      message: 'المشكلة بالضبط (30005): وصل السيرفر للحد الأقصى للرولات في ديسكورد (250 رول). احذف رولاً غير مستخدم ثم أعد المحاولة.',
    };
  }
  if (apiCode === 10062 || apiCode === 40060) {
    return {
      title: 'انتهت مهلة التفاعل',
      message: 'المشكلة بالضبط: انتهت مهلة الرد السريع أو تم الضغط على الزر مرتين. اضغط الزر أو أعد إرسال الأمر من جديد.',
    };
  }

  const codeLabel = apiCode !== undefined ? ` (${String(apiCode)})` : '';
  const detail = rawErrMsg ? `\nالسبب الدقيق: ${rawErrMsg.slice(0, 240)}` : '';
  return {
    title: 'تعذر تنفيذ العملية',
    message: `حدث خطأ أثناء التنفيذ${codeLabel}.${detail}`,
  };
}

export async function applyDiscordRoleColor(
  guild: Guild,
  role: Role,
  primaryHex: string,
  secondaryHex: string | null,
): Promise<{ usedDualColor: boolean }> {
  const token = getEffectiveBotCredentials().botToken;
  const rawPrimaryInt = hexToInt(primaryHex);
  const safePrimaryInt = rawPrimaryInt === 0 ? 0x010101 : rawPrimaryInt;

  if (secondaryHex) {
    if (!guildSupportsDualColors(guild)) {
      return { usedDualColor: false };
    }
    const prevPrimaryInt = role.colors?.primaryColor ?? role.color ?? 0;
    const rawSecondaryInt = hexToInt(secondaryHex);
    const safeSecondaryInt = rawSecondaryInt === 0 ? 0x010101 : rawSecondaryInt;
    try {
      const updatedRole = await role.setColors({
        primaryColor: safePrimaryInt,
        secondaryColor: safeSecondaryInt,
      });
      if ((updatedRole.colors?.secondaryColor ?? 0) !== 0) {
        await ensurePrivateRoleColorPriority(guild, updatedRole);
        return { usedDualColor: true };
      }
      // If Discord silently ignored secondaryColor while mutating primaryColor, restore prior color
      if ((updatedRole.colors?.primaryColor ?? updatedRole.color ?? 0) !== prevPrimaryInt) {
        await updatedRole.setColor(prevPrimaryInt).catch(() => null);
      }
    } catch (err) {
      const code =
        typeof err === 'object' && err !== null && 'code' in err
          ? (err as { code?: unknown }).code
          : undefined;
      if (code === 50013) throw err;
      if (token) {
        try {
          const rest = new REST({ version: '10' }).setToken(token);
          const patched = (await rest.patch(Routes.guildRole(guild.id, role.id), {
            body: {
              colors: {
                primary_color: safePrimaryInt,
                secondary_color: safeSecondaryInt,
                tertiary_color: null,
              },
            },
          })) as { colors?: { secondary_color?: number | null } } | null;
          if ((patched?.colors?.secondary_color ?? 0) !== 0) {
            const refreshed = await guild.roles.fetch(role.id).catch(() => role);
            await ensurePrivateRoleColorPriority(guild, refreshed ?? role);
            return { usedDualColor: true };
          }
        } catch (restErr) {
          const restCode =
            typeof restErr === 'object' && restErr !== null && 'code' in restErr
              ? (restErr as { code?: unknown }).code
              : undefined;
          if (restCode === 50013) throw restErr;
          // Guild does not support dual role colors
        }
      }
    }
    // Never fall back to changing the role color when dual color was requested but unsupported
    return { usedDualColor: false };
  }

  let updatedSingleRole: Role = role;
  const shouldUseColorsObject =
    guildSupportsDualColors(guild) || (role.colors?.secondaryColor ?? 0) !== 0;
  if (shouldUseColorsObject) {
    try {
      updatedSingleRole = await role.edit({
        colors: {
          primaryColor: safePrimaryInt,
          secondaryColor: null,
          tertiaryColor: null,
        },
      });
    } catch (err) {
      const code =
        typeof err === 'object' && err !== null && 'code' in err
          ? (err as { code?: unknown }).code
          : undefined;
      if (code === 50013) throw err;
      updatedSingleRole = await role.setColor(safePrimaryInt);
    }
  } else {
    updatedSingleRole = await role.setColor(safePrimaryInt);
  }
  await ensurePrivateRoleColorPriority(guild, updatedSingleRole);
  return { usedDualColor: false };
}

export async function syncPrivateRoleFromDiscord(
  guild: Guild,
  roleId: string,
  options?: { removedMemberId?: string; addedMember?: RoleMemberInfo },
): Promise<PrivateRoleRecord | null> {
  const existing = findPrivateRoleById(guild.id, roleId);
  if (!existing) return null;

  const discordRole = guild.roles.cache.get(roleId) ?? (await guild.roles.fetch(roleId).catch(() => null));
  if (!discordRole) return existing;

  // Fetch members if needed (safe fallback if GuildMembers intent isn't enabled)
  try {
    if (guild.members.cache.size < guild.memberCount) {
      await guild.members.fetch({ time: 4000 }).catch(() => null);
    }
  } catch {
    // Ignore privileged intent fetch errors
  }

  let members: RoleMemberInfo[] = discordRole.members
    .filter((m) => m.id !== options?.removedMemberId)
    .map((m) => ({
      id: m.id,
      username: m.user.username,
      displayName: m.displayName,
      avatarUrl: m.user.displayAvatarURL({ extension: 'png', size: 128 }),
    }));

  if (options?.addedMember && !members.some((m) => m.id === options.addedMember?.id)) {
    members.push(options.addedMember);
  }

  if (members.length === 0 && existing.members.length > 0) {
    members = options?.removedMemberId
      ? existing.members.filter((m) => m.id !== options.removedMemberId)
      : existing.members;
  }

  members.sort((a, b) => {
    if (a.id === existing.ownerId && b.id !== existing.ownerId) return -1;
    if (b.id === existing.ownerId && a.id !== existing.ownerId) return 1;
    return (a.displayName || a.username).localeCompare(b.displayName || b.username, 'ar');
  });

  const ownerMember =
    guild.members.cache.get(existing.ownerId) ??
    (await guild.members.fetch(existing.ownerId).catch(() => null));

  const primaryColorInt = discordRole.colors?.primaryColor ?? discordRole.color;
  const hasColorsObject = discordRole.colors !== undefined && discordRole.colors !== null;
  const secondaryColorInt = discordRole.colors?.secondaryColor ?? null;

  const liveOwnerDisplayName =
    ownerMember
      ? (ownerMember.displayName || ownerMember.user.globalName || ownerMember.user.username).trim()
      : existing.ownerDisplayName;
  const liveOwnerUsername = ownerMember?.user.username ?? existing.ownerUsername;

  let syncedRoleName = discordRole.name;
  const defaultRoleMatch = syncedRoleName.match(/^role\s+of\s+(.+)$/i);
  if (defaultRoleMatch?.[1] && ownerMember) {
    const embeddedName = defaultRoleMatch[1].trim().toLowerCase();
    const prevNames = new Set(
      [existing.ownerDisplayName, existing.ownerUsername]
        .filter(Boolean)
        .map((n) => n.trim().toLowerCase()),
    );
    if (
      liveOwnerDisplayName &&
      embeddedName !== liveOwnerDisplayName.toLowerCase() &&
      prevNames.has(embeddedName)
    ) {
      const nextDefaultName = `role of ${liveOwnerDisplayName}`.slice(0, 80);
      if (discordRole.editable) {
        await discordRole
          .setName(
            nextDefaultName,
            buildVelorAuditReason(
              `Auto-synced owner display name to ${liveOwnerDisplayName}`,
              existing.ownerId,
              existing.expiresAt,
            ),
          )
          .catch(() => null);
        syncedRoleName = discordRole.name;
      } else {
        syncedRoleName = nextDefaultName;
      }
    }
  }

  const updated: PrivateRoleRecord = {
    ...existing,
    name: syncedRoleName,
    primaryColor: primaryColorInt ? intToHex(primaryColorInt) : existing.primaryColor,
    secondaryColor:
      secondaryColorInt && secondaryColorInt !== 0
        ? intToHex(secondaryColorInt)
        : hasColorsObject
          ? null
          : existing.secondaryColor,
    iconUrl: discordRole.iconURL({ extension: 'png', size: 256 }) || existing.iconUrl,
    ownerUsername: liveOwnerUsername,
    ownerDisplayName: liveOwnerDisplayName,
    ownerAvatarUrl:
      ownerMember?.user.displayAvatarURL({ extension: 'png', size: 128 }) ?? existing.ownerAvatarUrl,
    members,
    memberCount: members.length,
  };

  return upsertPrivateRole(updated);
}

export function buildVipRoleButtons(roleId: string): ActionRowBuilder<ButtonBuilder>[] {
  const row1 = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`pr_rename:${roleId}`)
      .setLabel('✏️ تغيير اسم الرول')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(`pr_color:${roleId}`)
      .setLabel('🎨 تغيير لون الرول')
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId(`pr_icon:${roleId}`)
      .setLabel('🖼️ تغيير صورة الرول')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(`pr_give:${roleId}`)
      .setLabel('➕ إعطاء الرول لعضو')
      .setStyle(ButtonStyle.Success),
  );

  const row2 = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`pr_members:${roleId}`)
      .setLabel('🧑‍🧑‍🧒‍🧒 عرض الأعضاء')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(`pr_remove:${roleId}`)
      .setLabel('➖ إزالة عضو')
      .setStyle(ButtonStyle.Danger),
  );

  return [row1, row2];
}

export async function refreshTrackedRoleMessage(
  guild: Guild,
  record: PrivateRoleRecord,
): Promise<void> {
  const ref = messageRefs.get(record.roleId) ?? record.lastCardMessage;
  if (!ref) return;
  try {
    const channel =
      guild.channels.cache.get(ref.channelId) ??
      (await guild.channels.fetch(ref.channelId).catch(() => null));
    if (!channel || !channel.isTextBased()) return;
    const msg = await channel.messages.fetch(ref.messageId).catch(() => null);
    if (!msg) return;
    const png = await renderRoleCardPng(record);
    const attachment = new AttachmentBuilder(png, {
      name: `role-${record.roleId}-v${record.cardVersion}.png`,
    });
    await msg.edit({
      content: '',
      files: [attachment],
      attachments: [],
      components: buildVipRoleButtons(record.roleId),
    });
  } catch (err) {
    console.error('Failed to refresh tracked role card message:', err);
  }
}

function hasGrantPermission(member: GuildMember, granterRoleId: string | null): boolean {
  if (member.id === member.guild.ownerId) return true;
  if (granterRoleId) {
    return member.roles.cache.has(granterRoleId);
  }
  return false;
}

function hasTransferPermission(member: GuildMember, cfg: GuildConfig): boolean {
  if (member.id === member.guild.ownerId) return true;
  if (cfg.transferAllowedUserIds?.includes(member.id)) return true;
  if (cfg.transferAllowedRoleIds?.some((rid) => member.roles.cache.has(rid))) return true;
  return false;
}

export function getProtectedGuildRoleNames(guild: Guild, granterRoleId: string | null): string[] {
  const names: string[] = [];
  for (const r of guild.roles.cache.values()) {
    if (r.id === guild.id) continue;
    const isAdminOrStaff =
      (granterRoleId && r.id === granterRoleId) ||
      r.permissions.has(PermissionFlagsBits.Administrator) ||
      r.permissions.has(PermissionFlagsBits.ManageGuild) ||
      r.permissions.has(PermissionFlagsBits.ManageRoles) ||
      r.permissions.has(PermissionFlagsBits.BanMembers) ||
      r.permissions.has(PermissionFlagsBits.KickMembers);
    if (isAdminOrStaff) names.push(r.name);
  }
  return names;
}

export function validateGuildRoleName(
  guild: Guild,
  cfg: GuildConfig,
  candidateName: string,
): { allowed: boolean; reason?: string } {
  return validateRoleName(candidateName, {
    extraBlockedWords: cfg.blockedNameWords,
    protectedGuildRoleNames: getProtectedGuildRoleNames(guild, cfg.granterRoleId),
  });
}

export async function revokePrivateRoleFromGuild(
  guild: Guild,
  record: PrivateRoleRecord,
  reason: string,
): Promise<boolean> {
  const discordRole = await guild.roles.fetch(record.roleId).catch(() => null);
  if (discordRole) {
    await discordRole.delete(reason);
  }
  await deleteVoiceRoomsLinkedToPrivateRole(guild, record.roleId, reason).catch(() => null);
  messageRefs.delete(record.roleId);
  return deletePrivateRole(guild.id, record.roleId);
}

export async function deleteSingleServerRole(
  guild: Guild,
  roleId: string,
  reason: string,
): Promise<{ ok: boolean; error?: string }> {
  if (roleId === guild.id) {
    return { ok: false, error: 'لا يمكن حذف رتبة @everyone.' };
  }
  const role = await guild.roles.fetch(roleId).catch(() => null);
  if (!role) {
    deletePrivateRole(guild.id, roleId);
    messageRefs.delete(roleId);
    await guild.roles.fetch().catch(() => null);
    return { ok: true };
  }
  if (role.managed) {
    return { ok: false, error: 'لا يمكن حذف رول بوت أو تكامل تلقائي (Managed Role).' };
  }
  if (!role.editable) {
    return { ok: false, error: 'تعذر حذف الرول لأن رتبته أعلى من أو مساوية لرتبة البوت.' };
  }
  await role.delete(reason);
  deletePrivateRole(guild.id, roleId);
  messageRefs.delete(roleId);
  await guild.roles.fetch().catch(() => null);
  return { ok: true };
}

export async function deleteAllServerRoles(
  guild: Guild,
  reason: string,
): Promise<{ deletedCount: number; skippedCount: number }> {
  const roles = await guild.roles.fetch();
  let deletedCount = 0;
  let skippedCount = 0;

  for (const role of roles.values()) {
    if (role.id === guild.id) continue;
    if (role.managed || !role.editable) {
      skippedCount++;
      continue;
    }
    try {
      await role.delete(reason);
      deletedCount++;
      if (findPrivateRoleById(guild.id, role.id)) {
        deletePrivateRole(guild.id, role.id);
      }
      messageRefs.delete(role.id);
    } catch {
      skippedCount++;
    }
  }

  // Keep all guild configuration settings intact (prefix, filter words, transfer allowlist, etc.)
  persistStore();
  await guild.roles.fetch().catch(() => null);
  return { deletedCount, skippedCount };
}

async function sweepExpiredPrivateRoles(client: Client): Promise<void> {
  if (!client.isReady()) return;
  const now = Date.now();
  const store = getStore();
  for (const [guildId, guildCfg] of Object.entries(store.guilds)) {
    const guild = client.guilds.cache.get(guildId);
    if (!guild) continue;
    for (const record of Object.values(guildCfg.privateRoles)) {
      if (!record.expiresAt) continue;
      const expMs = Date.parse(record.expiresAt);
      if (Number.isNaN(expMs) || now < expMs) continue;

      const lastMsg = record.lastCardMessage;
      try {
        await revokePrivateRoleFromGuild(guild, record, 'انتهت مدة صلاحية الرول الخاص تلقائياً');
      } catch (err) {
        console.warn(`Failed to auto-revoke expired private role ${record.roleId}:`, err);
        continue;
      }
      if (lastMsg) {
        try {
          const ch =
            guild.channels.cache.get(lastMsg.channelId) ??
            (await guild.channels.fetch(lastMsg.channelId).catch(() => null));
          if (ch && ch.isTextBased() && 'send' in ch) {
            const png = await renderNoticeCardPng({
              title: 'انتهت مدة الرول الخاص',
              subtitle: record.name,
              message: `انتهت مدة صلاحية رول «${record.name}» الخاص بـ ${record.ownerDisplayName || record.ownerUsername} وتم سحبه تلقائياً.`,
              tone: 'warning',
              avatarUrl: record.ownerAvatarUrl,
            });
            await ch.send({
              files: [new AttachmentBuilder(png, { name: `expired-${record.roleId}.png` })],
            });
          }
        } catch {
          // Ignore unreachable notification channel
        }
      }
    }
  }
}

function isPersonalRoleCandidate(role: Role, granterRoleId: string | null): boolean {
  if (role.managed || role.id === role.guild.id) return false;
  if (granterRoleId && role.id === granterRoleId) return false;
  if (
    role.permissions.has(PermissionFlagsBits.Administrator) ||
    role.permissions.has(PermissionFlagsBits.ManageGuild) ||
    role.permissions.has(PermissionFlagsBits.ManageRoles)
  ) {
    return false;
  }
  return true;
}

export function buildVelorAuditReason(
  baseReason: string,
  ownerId: string,
  expiresAt?: string | null,
): string {
  const parsedExp = expiresAt ? Date.parse(expiresAt) : 0;
  const expMs = Number.isFinite(parsedExp) && parsedExp > 0 ? Math.floor(parsedExp) : 0;
  const tag = `[VELOR o=${ownerId} exp=${expMs}]`;
  const cleanBase = baseReason.replace(/\[VELOR(?:_MEMBER)?[^\]]*\]/g, '').trim().slice(0, 440);
  return `${cleanBase} ${tag}`.trim();
}

export function parseVelorAuditTag(
  reason: string | null | undefined,
): { ownerId: string; expMs: number } | null {
  if (!reason) return null;
  const m = reason.match(/\[VELOR\s+o=(\d{16,22})(?:\s+exp=(\d+))?\]/);
  if (!m?.[1]) return null;
  const expMs = m[2] ? Number.parseInt(m[2], 10) : 0;
  return {
    ownerId: m[1],
    expMs: Number.isFinite(expMs) && expMs > 0 ? expMs : 0,
  };
}

export function buildVelorMemberGrantAuditReason(
  baseReason: string,
  ownerId: string,
  memberId: string,
  expiresAt?: string | null,
): string {
  const parsedExp = expiresAt ? Date.parse(expiresAt) : 0;
  const expMs = Number.isFinite(parsedExp) && parsedExp > 0 ? Math.floor(parsedExp) : 0;
  const tag = `[VELOR_MEMBER o=${ownerId} m=${memberId} exp=${expMs}]`;
  const cleanBase = baseReason.replace(/\[VELOR(?:_MEMBER)?[^\]]*\]/g, '').trim().slice(0, 410);
  return `${cleanBase} ${tag}`.trim();
}

export function parseVelorMemberGrantAuditTag(
  reason: string | null | undefined,
): { ownerId: string; memberId: string; expMs: number } | null {
  if (!reason) return null;
  const m = reason.match(/\[VELOR_MEMBER\s+o=(\d{16,22})\s+m=(\d{16,22})(?:\s+exp=(\d+))?\]/);
  if (!m?.[1] || !m?.[2]) return null;
  const expMs = m[3] ? Number.parseInt(m[3], 10) : 0;
  return {
    ownerId: m[1],
    memberId: m[2],
    expMs: Number.isFinite(expMs) && expMs > 0 ? expMs : 0,
  };
}

function buildMembersListFromRole(role: Role, ownerMember: GuildMember): RoleMemberInfo[] {
  const list: RoleMemberInfo[] = Array.from(role.members.values())
    .filter((m) => !m.user.bot)
    .map((m) => ({
      id: m.id,
      username: m.user.username,
      displayName: m.displayName,
      avatarUrl: m.user.displayAvatarURL({ extension: 'png', size: 128 }),
    }));
  if (!list.some((m) => m.id === ownerMember.id) && role.members.has(ownerMember.id)) {
    list.unshift({
      id: ownerMember.id,
      username: ownerMember.user.username,
      displayName: ownerMember.displayName,
      avatarUrl: ownerMember.user.displayAvatarURL({ extension: 'png', size: 128 }),
    });
  }
  list.sort((a, b) => {
    if (a.id === ownerMember.id && b.id !== ownerMember.id) return -1;
    if (b.id === ownerMember.id && a.id !== ownerMember.id) return 1;
    return (a.displayName || a.username).localeCompare(b.displayName || b.username, 'ar');
  });
  return list;
}

function buildRecoveredRoleRecord(
  guild: Guild,
  role: Role,
  ownerMember: GuildMember,
  expiresMs = 0,
): PrivateRoleRecord {
  const primaryInt = role.colors?.primaryColor ?? role.color;
  const secondaryInt = role.colors?.secondaryColor ?? null;
  const primaryHex = primaryInt && primaryInt !== 0 ? intToHex(primaryInt) : '#4F8BFF';
  const secondaryHex = secondaryInt && secondaryInt !== 0 ? intToHex(secondaryInt) : null;
  const members = buildMembersListFromRole(role, ownerMember);
  const expiresAt = expiresMs > 0 ? new Date(expiresMs).toISOString() : null;
  const ownerDisplay = (
    ownerMember.displayName ||
    ownerMember.user.globalName ||
    ownerMember.user.username
  ).trim();
  return upsertPrivateRole({
    roleId: role.id,
    guildId: guild.id,
    name: role.name,
    primaryColor: primaryHex,
    secondaryColor: secondaryHex,
    colorLabel: secondaryHex ? `${primaryHex} + ${secondaryHex}` : primaryHex,
    iconUrl: role.iconURL({ extension: 'png', size: 256 }),
    ownerId: ownerMember.id,
    ownerUsername: ownerMember.user.username,
    ownerDisplayName: ownerDisplay,
    ownerAvatarUrl: ownerMember.user.displayAvatarURL({ extension: 'png', size: 128 }),
    members,
    memberCount: Math.max(1, members.length),
    expiresAt,
    durationLabel: expiresAt ? 'مؤقت' : 'دائم',
    updatedAt: new Date().toISOString(),
    cardVersion: 1,
  });
}

export async function syncMemberProfileAcrossGuild(
  guild: Guild,
  member: GuildMember,
  previousNames: Array<string | null | undefined> = [],
): Promise<void> {
  if (member.user.bot) return;
  const guildCfg = getOrCreateGuildConfig(guild.id);
  const newDisplayName = (
    member.displayName ||
    member.user.globalName ||
    member.user.username
  ).trim();
  const newUsername = member.user.username;
  const newAvatarUrl = member.user.displayAvatarURL({ extension: 'png', size: 128 });

  const oldNameSet = new Set<string>();
  for (const n of previousNames) {
    const clean = n?.trim().toLowerCase();
    if (clean) oldNameSet.add(clean);
  }

  for (const record of Object.values(guildCfg.privateRoles)) {
    let changed = false;
    const nextRecord: PrivateRoleRecord = { ...record };

    if (record.ownerId === member.id) {
      if (record.ownerDisplayName) oldNameSet.add(record.ownerDisplayName.trim().toLowerCase());
      if (record.ownerUsername) oldNameSet.add(record.ownerUsername.trim().toLowerCase());

      if (
        record.ownerDisplayName !== newDisplayName ||
        record.ownerUsername !== newUsername ||
        record.ownerAvatarUrl !== newAvatarUrl
      ) {
        nextRecord.ownerDisplayName = newDisplayName;
        nextRecord.ownerUsername = newUsername;
        nextRecord.ownerAvatarUrl = newAvatarUrl;
        changed = true;
      }

      const defaultRoleMatch = record.name.match(/^role\s+of\s+(.+)$/i);
      if (defaultRoleMatch?.[1] && newDisplayName) {
        const embeddedOldName = defaultRoleMatch[1].trim().toLowerCase();
        if (embeddedOldName !== newDisplayName.toLowerCase() && oldNameSet.has(embeddedOldName)) {
          const nextDefaultRoleName = `role of ${newDisplayName}`.slice(0, 80);
          const discordRole =
            guild.roles.cache.get(record.roleId) ??
            (await guild.roles.fetch(record.roleId).catch(() => null));
          if (discordRole && discordRole.name !== nextDefaultRoleName) {
            if (discordRole.editable) {
              await discordRole
                .setName(
                  nextDefaultRoleName,
                  buildVelorAuditReason(
                    `Auto-synced owner display name to ${newDisplayName}`,
                    member.id,
                    record.expiresAt,
                  ),
                )
                .catch(() => null);
              nextRecord.name = discordRole.name;
            } else {
              nextRecord.name = nextDefaultRoleName;
            }
            changed = true;
          } else if (record.name !== nextDefaultRoleName) {
            nextRecord.name = nextDefaultRoleName;
            changed = true;
          }
        }
      }
    }

    const memberIdx = record.members.findIndex((m) => m.id === member.id);
    if (memberIdx !== -1) {
      const mInfo = record.members[memberIdx];
      if (
        mInfo.displayName !== newDisplayName ||
        mInfo.username !== newUsername ||
        mInfo.avatarUrl !== newAvatarUrl
      ) {
        const updatedMembers = [...record.members];
        updatedMembers[memberIdx] = {
          id: member.id,
          username: newUsername,
          displayName: newDisplayName,
          avatarUrl: newAvatarUrl,
        };
        nextRecord.members = updatedMembers;
        changed = true;
      }
    }

    if (changed) {
      const saved = upsertPrivateRole(nextRecord);
      await refreshTrackedRoleMessage(guild, saved).catch(() => null);
    }
  }
}

export async function resolveMemberFromPrefixArgs(
  guild: Guild,
  rawArgs: string,
): Promise<{ member: GuildMember | null; remaining: string }> {
  const trimmed = rawArgs.trim();
  if (!trimmed) return { member: null, remaining: '' };

  const mentionMatch = trimmed.match(/<@!?(\d{16,22})>/);
  if (mentionMatch?.[1]) {
    const member = await guild.members
      .fetch({ user: mentionMatch[1], force: true })
      .catch(() => guild.members.cache.get(mentionMatch[1]) ?? null);
    const remaining = trimmed.replace(mentionMatch[0], '').trim();
    return { member: member && !member.user.bot ? member : null, remaining };
  }

  const idMatch = trimmed.match(/\b(\d{16,22})\b/);
  if (idMatch?.[1]) {
    const member = await guild.members
      .fetch({ user: idMatch[1], force: true })
      .catch(() => guild.members.cache.get(idMatch[1]) ?? null);
    if (member && !member.user.bot) {
      return { member, remaining: trimmed.replace(idMatch[0], '').trim() };
    }
  }

  return { member: null, remaining: trimmed };
}

async function autoRecoverGuildPrivateRoles(guild: Guild): Promise<void> {
  try {
    await guild.roles.fetch().catch(() => null);
    const fetchedMembers = await guild.members.fetch({ time: 4000 }).catch(() => null);
    const hasFullMemberCache =
      (fetchedMembers !== null && fetchedMembers.size >= Math.max(1, guild.memberCount - 2)) ||
      guild.members.cache.size >= Math.max(1, guild.memberCount - 2);
    const guildCfg = getOrCreateGuildConfig(guild.id, {
      guildName: guild.name,
      guildIconUrl: guild.iconURL({ extension: 'png', size: 128 }),
      supportsDualColor: guildSupportsDualColors(guild),
    });

    const botId = guild.client.user?.id ?? null;

    interface RoleAuditHints {
      latestTag?: { ownerId: string; expMs: number; timestamp: number };
      createdByBot?: boolean;
      earliestBotAssigneeId?: string;
      earliestBotAssignTs?: number;
      hasMemberGrantLogs?: boolean;
    }

    const auditHints = new Map<string, RoleAuditHints>();
    const ensureHints = (rid: string): RoleAuditHints => {
      let h = auditHints.get(rid);
      if (!h) {
        h = {};
        auditHints.set(rid, h);
      }
      return h;
    };
    const recordTag = (rid: string, tag: { ownerId: string; expMs: number }, ts: number) => {
      const h = ensureHints(rid);
      if (!h.latestTag || ts >= h.latestTag.timestamp) {
        h.latestTag = { ...tag, timestamp: ts };
      }
    };

    // Inspect Discord Audit Logs (gracefully skipped if ViewAuditLog is disabled)
    const [createLogs, updateLogs, memberRoleLogs] = await Promise.all([
      guild.fetchAuditLogs({ limit: 100, type: AuditLogEvent.RoleCreate }).catch(() => null),
      guild.fetchAuditLogs({ limit: 100, type: AuditLogEvent.RoleUpdate }).catch(() => null),
      guild.fetchAuditLogs({ limit: 100, type: AuditLogEvent.MemberRoleUpdate }).catch(() => null),
    ]);

    if (createLogs) {
      for (const entry of createLogs.entries.values()) {
        const rid = entry.targetId;
        if (!rid) continue;
        const h = ensureHints(rid);
        const reasonStr = entry.reason || '';
        if (
          (botId && entry.executorId === botId) ||
          /Private VIP Role|VIP Roles Dashboard|\[VELOR/i.test(reasonStr)
        ) {
          h.createdByBot = true;
        }
        const tag = parseVelorAuditTag(entry.reason);
        if (tag) recordTag(rid, tag, entry.createdTimestamp);
      }
    }

    if (updateLogs) {
      for (const entry of updateLogs.entries.values()) {
        const rid = entry.targetId;
        if (!rid) continue;
        const tag = parseVelorAuditTag(entry.reason);
        if (tag) {
          const h = ensureHints(rid);
          h.createdByBot = true;
          recordTag(rid, tag, entry.createdTimestamp);
        }
      }
    }

    if (memberRoleLogs) {
      for (const entry of memberRoleLogs.entries.values()) {
        const targetUid = entry.targetId;
        if (!targetUid) continue;
        const addedRolesChange = entry.changes.find((c) => c.key === '$add');
        const removedRolesChange = entry.changes.find((c) => c.key === '$remove');
        const addedList = Array.isArray(addedRolesChange?.new)
          ? (addedRolesChange.new as Array<{ id?: string }>)
          : [];
        const removedList = Array.isArray(removedRolesChange?.new)
          ? (removedRolesChange.new as Array<{ id?: string }>)
          : [];
        const ownerTag = parseVelorAuditTag(entry.reason);
        const memberGrantTag = parseVelorMemberGrantAuditTag(entry.reason);
        const isExplicitMemberGrant =
          Boolean(memberGrantTag) ||
          /Granted private role access|Member Grant|Member Removed/i.test(entry.reason || '');

        for (const roleRef of addedList) {
          if (!roleRef?.id) continue;
          const h = ensureHints(roleRef.id);
          if (ownerTag) {
            h.createdByBot = true;
            recordTag(roleRef.id, ownerTag, entry.createdTimestamp);
          } else if (memberGrantTag) {
            h.createdByBot = true;
            h.hasMemberGrantLogs = true;
            recordTag(
              roleRef.id,
              { ownerId: memberGrantTag.ownerId, expMs: memberGrantTag.expMs },
              entry.createdTimestamp,
            );
          } else if (isExplicitMemberGrant) {
            h.hasMemberGrantLogs = true;
          }

          if (botId && entry.executorId === botId && !isExplicitMemberGrant) {
            h.createdByBot = true;
            if (
              h.earliestBotAssignTs === undefined ||
              entry.createdTimestamp < h.earliestBotAssignTs
            ) {
              h.earliestBotAssignTs = entry.createdTimestamp;
              h.earliestBotAssigneeId = targetUid;
            }
          }
        }

        for (const roleRef of removedList) {
          if (!roleRef?.id) continue;
          const h = ensureHints(roleRef.id);
          if (ownerTag) {
            h.createdByBot = true;
            recordTag(roleRef.id, ownerTag, entry.createdTimestamp);
          } else if (memberGrantTag) {
            h.createdByBot = true;
            h.hasMemberGrantLogs = true;
            recordTag(
              roleRef.id,
              { ownerId: memberGrantTag.ownerId, expMs: memberGrantTag.expMs },
              entry.createdTimestamp,
            );
          }
        }
      }
    }

    // Reconcile any existing stored private role whose ownerId contradicts the authoritative
    // Discord Audit Log User ID tag, and refresh live owner display names/usernames/avatars.
    for (const existing of Object.values(guildCfg.privateRoles)) {
      const hints = auditHints.get(existing.roleId);
      if (hints?.latestTag && hints.latestTag.ownerId !== existing.ownerId) {
        const trueOwner =
          guild.members.cache.get(hints.latestTag.ownerId) ??
          (await guild.members.fetch(hints.latestTag.ownerId).catch(() => null));
        if (trueOwner && !trueOwner.user.bot) {
          const trueDisplay = (
            trueOwner.displayName ||
            trueOwner.user.globalName ||
            trueOwner.user.username
          ).trim();
          upsertPrivateRole({
            ...existing,
            ownerId: trueOwner.id,
            ownerUsername: trueOwner.user.username,
            ownerDisplayName: trueDisplay,
            ownerAvatarUrl: trueOwner.user.displayAvatarURL({ extension: 'png', size: 128 }),
          });
        }
      }
    }

    const syncedMembers = new Set<string>();
    for (const record of Object.values(guildCfg.privateRoles)) {
      if (syncedMembers.has(record.ownerId)) continue;
      syncedMembers.add(record.ownerId);
      const liveOwner =
        guild.members.cache.get(record.ownerId) ??
        (await guild.members.fetch(record.ownerId).catch(() => null));
      if (liveOwner && !liveOwner.user.bot) {
        await syncMemberProfileAcrossGuild(guild, liveOwner, [
          record.ownerDisplayName,
          record.ownerUsername,
        ]).catch(() => null);
      }
    }

    for (const role of guild.roles.cache.values()) {
      if (guildCfg.privateRoles[role.id]) continue;
      if (!isPersonalRoleCandidate(role, guildCfg.granterRoleId)) continue;

      const hints = auditHints.get(role.id);
      const holders = Array.from(role.members.values()).filter((m) => !m.user.bot);
      let ownerMember: GuildMember | null = null;
      let recoveredExpMs = 0;

      // 1. Authoritative [VELOR o=... exp=...] / [VELOR_MEMBER o=...] audit tag
      if (hints?.latestTag) {
        recoveredExpMs = hints.latestTag.expMs;
        ownerMember =
          guild.members.cache.get(hints.latestTag.ownerId) ??
          (await guild.members.fetch(hints.latestTag.ownerId).catch(() => null));
        if (ownerMember?.user.bot) ownerMember = null;
      }

      // 2. Bot-created role without tag -> earliest direct owner assignment (excluding member grants)
      if (!ownerMember && hints?.createdByBot && hints.earliestBotAssigneeId) {
        const candidate =
          holders.find((m) => m.id === hints.earliestBotAssigneeId) ??
          (await guild.members.fetch(hints.earliestBotAssigneeId).catch(() => null));
        if (candidate && !candidate.user.bot) ownerMember = candidate;
      }

      // 3. Explicit "role of <name>" naming match
      if (!ownerMember && /^role\s+of\s+/i.test(role.name)) {
        const targetName = role.name.replace(/^role\s+of\s+/i, '').trim().toLowerCase();
        ownerMember =
          holders.find(
            (m) =>
              m.displayName.toLowerCase() === targetName ||
              m.user.username.toLowerCase() === targetName ||
              (m.user.globalName ? m.user.globalName.toLowerCase() === targetName : false),
          ) ?? (hasFullMemberCache && !hints?.hasMemberGrantLogs && holders.length === 1 ? holders[0] : null);
      }

      // 4. Single non-bot holder — ONLY allowed when full guild member cache is verified loaded
      //    and no non-owner member grant logs exist (prevents cold-cache recipient hijacking)
      const primaryColorInt = role.colors?.primaryColor ?? role.color;
      if (
        !ownerMember &&
        hasFullMemberCache &&
        !hints?.hasMemberGrantLogs &&
        holders.length === 1 &&
        (hints?.createdByBot || primaryColorInt !== 0 || Boolean(role.icon))
      ) {
        ownerMember = holders[0];
      }

      if (!ownerMember) continue;

      buildRecoveredRoleRecord(guild, role, ownerMember, recoveredExpMs);
    }
  } catch (err) {
    console.error('Auto-recover guild private roles warning:', err);
  }
}

async function recoverPrivateRoleForInteraction(
  guild: Guild,
  roleId: string,
  interaction?: {
    user?: { id: string };
    message?: {
      interaction?: { commandName?: string | null } | null;
      interactionMetadata?: { user?: { id: string } | null } | null;
      fetchReference?: () => Promise<Message>;
    } | null;
  },
  options?: { fastOnly?: boolean },
): Promise<PrivateRoleRecord | null> {
  const direct = findPrivateRoleById(guild.id, roleId);
  if (direct) return direct;

  if (!options?.fastOnly) {
    await autoRecoverGuildPrivateRoles(guild);
    const afterScan = findPrivateRoleById(guild.id, roleId);
    if (afterScan) return afterScan;
  }

  const guildCfg = getOrCreateGuildConfig(guild.id);
  const discordRole =
    guild.roles.cache.get(roleId) ?? (await guild.roles.fetch(roleId).catch(() => null));
  if (!discordRole || !isPersonalRoleCandidate(discordRole, guildCfg.granterRoleId)) {
    return null;
  }

  let hasFullMemberCache = guild.members.cache.size >= Math.max(1, guild.memberCount - 2);
  if (!options?.fastOnly && !hasFullMemberCache) {
    const fetched = await guild.members.fetch({ time: 4000 }).catch(() => null);
    hasFullMemberCache =
      (fetched !== null && fetched.size >= Math.max(1, guild.memberCount - 2)) ||
      guild.members.cache.size >= Math.max(1, guild.memberCount - 2);
  }

  const holders = Array.from(discordRole.members.values()).filter((m) => !m.user.bot);
  let verifiedOwner: GuildMember | null = null;
  let recoveredExpMs = 0;

  if (options?.fastOnly) {
    const [createLogs, updateLogs, memberRoleLogs] = await Promise.race([
      Promise.all([
        guild.fetchAuditLogs({ limit: 40, type: AuditLogEvent.RoleCreate }).catch(() => null),
        guild.fetchAuditLogs({ limit: 40, type: AuditLogEvent.RoleUpdate }).catch(() => null),
        guild.fetchAuditLogs({ limit: 40, type: AuditLogEvent.MemberRoleUpdate }).catch(() => null),
      ]),
      new Promise<[null, null, null]>((resolve) => setTimeout(() => resolve([null, null, null]), 1200)),
    ]);

    const newestTagRef: { current: { ownerId: string; expMs: number; ts: number } | null } = {
      current: null,
    };
    const considerTag = (ownerId: string, expMs: number, ts: number) => {
      if (!newestTagRef.current || ts >= newestTagRef.current.ts) {
        newestTagRef.current = { ownerId, expMs, ts };
      }
    };

    if (createLogs) {
      for (const entry of createLogs.entries.values()) {
        if (entry.targetId !== roleId) continue;
        const tag = parseVelorAuditTag(entry.reason);
        if (tag) considerTag(tag.ownerId, tag.expMs, entry.createdTimestamp);
      }
    }
    if (updateLogs) {
      for (const entry of updateLogs.entries.values()) {
        if (entry.targetId !== roleId) continue;
        const tag = parseVelorAuditTag(entry.reason);
        if (tag) considerTag(tag.ownerId, tag.expMs, entry.createdTimestamp);
      }
    }
    if (memberRoleLogs) {
      for (const entry of memberRoleLogs.entries.values()) {
        const ownerTag = parseVelorAuditTag(entry.reason);
        const memberGrantTag = parseVelorMemberGrantAuditTag(entry.reason);
        if (!ownerTag && !memberGrantTag) continue;
        const addedRolesChange = entry.changes.find((c) => c.key === '$add');
        const removedRolesChange = entry.changes.find((c) => c.key === '$remove');
        const addedList = Array.isArray(addedRolesChange?.new)
          ? (addedRolesChange.new as Array<{ id?: string }>)
          : [];
        const removedList = Array.isArray(removedRolesChange?.new)
          ? (removedRolesChange.new as Array<{ id?: string }>)
          : [];
        if (addedList.some((r) => r?.id === roleId) || removedList.some((r) => r?.id === roleId)) {
          if (ownerTag) considerTag(ownerTag.ownerId, ownerTag.expMs, entry.createdTimestamp);
          else if (memberGrantTag) {
            considerTag(memberGrantTag.ownerId, memberGrantTag.expMs, entry.createdTimestamp);
          }
        }
      }
    }

    const latestTag = newestTagRef.current;
    if (latestTag) {
      recoveredExpMs = latestTag.expMs;
      verifiedOwner =
        guild.members.cache.get(latestTag.ownerId) ??
        (await guild.members.fetch(latestTag.ownerId).catch(() => null));
      if (verifiedOwner?.user.bot) verifiedOwner = null;
    }
  }

  const fetchIfHoldsRole = async (uid: string | undefined | null): Promise<GuildMember | null> => {
    if (!uid) return null;
    const m = guild.members.cache.get(uid) ?? (await guild.members.fetch(uid).catch(() => null));
    if (!m || m.user.bot) return null;
    if (m.roles.cache.has(roleId) || holders.some((h) => h.id === m.id)) return m;
    return null;
  };

  if (!verifiedOwner && hasFullMemberCache && holders.length === 1) {
    verifiedOwner = holders[0];
  } else if (!verifiedOwner && interaction?.message) {
    const slashCmdName = interaction.message.interaction?.commandName;
    const slashMetaUserId =
      slashCmdName === 'رولي' || slashCmdName === 'my-role'
        ? interaction.message.interactionMetadata?.user?.id
        : undefined;
    verifiedOwner = await fetchIfHoldsRole(slashMetaUserId);
    if (!verifiedOwner && typeof interaction.message.fetchReference === 'function') {
      const refMsg = await interaction.message.fetchReference().catch(() => null);
      if (refMsg) {
        const refContent = refMsg.content.trim();
        const mentionedUser = refMsg.mentions.users.first();
        if (mentionedUser) {
          verifiedOwner = await fetchIfHoldsRole(mentionedUser.id);
        } else if (!/<@!?\d{16,22}>/.test(refContent)) {
          verifiedOwner = await fetchIfHoldsRole(refMsg.author.id);
        }
      }
    }
  }

  if (!verifiedOwner) return null;
  return buildRecoveredRoleRecord(guild, discordRole, verifiedOwner, recoveredExpMs);
}

async function findHeldNonOwnedPrivateRole(
  guild: Guild,
  userId: string,
): Promise<PrivateRoleRecord | null> {
  const guildCfg = getOrCreateGuildConfig(guild.id);
  const member =
    guild.members.cache.get(userId) ?? (await guild.members.fetch(userId).catch(() => null));
  for (const record of Object.values(guildCfg.privateRoles)) {
    if (record.ownerId === userId) continue;
    const inLiveCache = Boolean(member?.roles.cache.has(record.roleId));
    const inStoredMembers = record.members.some((m) => m.id === userId);
    if (inLiveCache || inStoredMembers) {
      return record;
    }
  }
  return null;
}

function isRoleOfMemberName(roleName: string, member: GuildMember): boolean {
  if (!/^role\s+of\s+/i.test(roleName)) return false;
  const targetName = roleName.replace(/^role\s+of\s+/i, '').trim().toLowerCase();
  if (!targetName) return false;
  return (
    member.displayName.toLowerCase() === targetName ||
    member.user.username.toLowerCase() === targetName ||
    (member.user.globalName ? member.user.globalName.toLowerCase() === targetName : false)
  );
}

export async function findOrRecoverPrivateRoleByOwner(
  guild: Guild,
  userId: string,
): Promise<PrivateRoleRecord | null> {
  const existing = findPrivateRoleByOwner(guild.id, userId);
  if (existing) {
    const liveRole =
      guild.roles.cache.get(existing.roleId) ??
      (await guild.roles.fetch(existing.roleId).catch(() => null));
    if (liveRole) return existing;
    deletePrivateRole(guild.id, existing.roleId);
    messageRefs.delete(existing.roleId);
  }

  await autoRecoverGuildPrivateRoles(guild);
  const afterGuildScan = findPrivateRoleByOwner(guild.id, userId);
  if (afterGuildScan) {
    const liveRole =
      guild.roles.cache.get(afterGuildScan.roleId) ??
      (await guild.roles.fetch(afterGuildScan.roleId).catch(() => null));
    if (liveRole) return afterGuildScan;
    deletePrivateRole(guild.id, afterGuildScan.roleId);
    messageRefs.delete(afterGuildScan.roleId);
  }

  const member = await guild.members.fetch(userId).catch(() => null);
  if (!member) return null;

  const fetchedAll = await guild.members.fetch({ time: 3500 }).catch(() => null);
  const hasFullMemberCache =
    (fetchedAll !== null && fetchedAll.size >= Math.max(1, guild.memberCount - 2)) ||
    guild.members.cache.size >= Math.max(1, guild.memberCount - 2);

  const guildCfg = getOrCreateGuildConfig(guild.id);
  const candidates = Array.from(member.roles.cache.values())
    .filter((r) => isPersonalRoleCandidate(r, guildCfg.granterRoleId))
    .filter((r) => !guildCfg.privateRoles[r.id])
    .filter((r) => {
      // Strictly never claim an unlinked role as owned by a member on a partial cache;
      // otherwise a recipient who was given a friend's role could gain ownership!
      if (isRoleOfMemberName(r.name, member)) return true;
      if (!hasFullMemberCache) return false;
      const holders = r.members.filter((m) => !m.user.bot).size;
      return holders === 1;
    })
    .sort((a, b) => {
      const aPref = isRoleOfMemberName(a.name, member) ? 0 : 1;
      const bPref = isRoleOfMemberName(b.name, member) ? 0 : 1;
      if (aPref !== bPref) return aPref - bPref;
      return a.members.size - b.members.size;
    });

  const best = candidates[0];
  if (!best) return null;

  return buildRecoveredRoleRecord(guild, best, member, 0);
}

function buildSlashCommands() {
  return [
    new SlashCommandBuilder()
      .setName('تعيين-المانح')
      .setDescription('تعيين الرتبة المخولة بإنشاء ومنح وحذف الرولات الخاصة في السيرفر (لأونر السيرفر فقط)')
      .addRoleOption((opt) =>
        opt.setName('الرتبة').setDescription('الرتبة التي تستطيع إنشاء ومنح وحذف الرولات الخاصة فقط').setRequired(true),
      ),
    new SlashCommandBuilder()
      .setName('تعيين-ناقل')
      .setDescription('تحديد أو إزالة الأشخاص أو الرتب المخولة بنقل ملكية الرولات (لأونر السيرفر فقط)')
      .addStringOption((opt) =>
        opt
          .setName('الإجراء')
          .setDescription('إضافة أو إزالة صلاحية نقل الملكية')
          .setRequired(true)
          .addChoices(
            { name: 'إضافة صلاحية النقل', value: 'add' },
            { name: 'إزالة صلاحية النقل', value: 'remove' },
            { name: 'عرض القائمة الحالية', value: 'list' },
          ),
      )
      .addUserOption((opt) =>
        opt.setName('العضو').setDescription('شخص محدد يُسمح له بنقل الملكية').setRequired(false),
      )
      .addRoleOption((opt) =>
        opt.setName('الرتبة').setDescription('رتبة محددة يُسمح لها بنقل الملكية').setRequired(false),
      ),
    new SlashCommandBuilder()
      .setName('رول')
      .setDescription('إنشاء رول خاص لعضو بمدة محددة وتعيينه مالكاً رسمياً (لرتبة المنح والأونر)')
      .addUserOption((opt) =>
        opt.setName('المالك').setDescription('العضو الذي سيُمنح الرول الخاص').setRequired(true),
      )
      .addStringOption((opt) =>
        opt
          .setName('المدة')
          .setDescription('مثال: 30m (دقيقة) | 30d (يوم) | 1mm (شهر) | أو 0 للدائم')
          .setRequired(true),
      )
      .addStringOption((opt) =>
        opt
          .setName('الاسم')
          .setDescription('اسم الرول (اختياري — الافتراضي: role of اسم العضو)')
          .setRequired(false),
      )
      .addStringOption((opt) =>
        opt
          .setName('اللون')
          .setDescription('كود هيكس (#4F8BFF) أو اسم لون (أحمر مزرق / أزرق وأحمر)')
          .setRequired(false),
      )
      .addAttachmentOption((opt) =>
        opt
          .setName('الصورة')
          .setDescription('ارفع صورة الرول مباشرة من جهازك (بدون رابط)')
          .setRequired(false),
      )
      .addStringOption((opt) =>
        opt.setName('رابط-الصورة').setDescription('أو رابط صورة الرول (HTTPS)').setRequired(false),
      ),
    new SlashCommandBuilder()
      .setName('إنشاء-رول')
      .setDescription('إنشاء رول خاص جديد بمدة صلاحية محددة وتعيين مالكه الرسمي')
      .addUserOption((opt) =>
        opt.setName('المالك').setDescription('مالك الرول الرسمي').setRequired(true),
      )
      .addStringOption((opt) =>
        opt
          .setName('المدة')
          .setDescription('مثال: 30m (دقيقة) | 30d (يوم) | 1mm (شهر) | أو 0 للدائم')
          .setRequired(true),
      )
      .addStringOption((opt) =>
        opt
          .setName('الاسم')
          .setDescription('اسم الرول (اختياري — الافتراضي: role of اسم راعي الرول)')
          .setRequired(false),
      )
      .addStringOption((opt) =>
        opt
          .setName('اللون')
          .setDescription('كود هيكس (#4F8BFF) أو اسم لون (أحمر مزرق / أزرق وأحمر)')
          .setRequired(false),
      )
      .addAttachmentOption((opt) =>
        opt
          .setName('الصورة')
          .setDescription('ارفع صورة الرول مباشرة من جهازك (بدون رابط)')
          .setRequired(false),
      )
      .addStringOption((opt) =>
        opt.setName('رابط-الصورة').setDescription('أو رابط صورة الرول (HTTPS)').setRequired(false),
      ),
    new SlashCommandBuilder()
      .setName('سحب-رول')
      .setDescription('سحب وحذف الرول الخاص من مالكه بالكامل (لأونر السيرفر فقط)')
      .addUserOption((opt) =>
        opt.setName('العضو').setDescription('مالك الرول المراد سحب وحذف روله الخاص').setRequired(true),
      ),
    new SlashCommandBuilder()
      .setName('حذف-رول')
      .setDescription('حذف رول خاص من السيرفر عبر العضو أو الرول (للمانحين فقط)')
      .addUserOption((opt) =>
        opt.setName('العضو').setDescription('مالك الرول الخاص المراد حذفه').setRequired(false),
      )
      .addRoleOption((opt) =>
        opt.setName('الرول').setDescription('أو اختر الرول الخاص المراد حذفه مباشرة').setRequired(false),
      ),
    new SlashCommandBuilder()
      .setName('نقل-ملكية')
      .setDescription('نقل ملكية رول خاص من عضو إلى عضو آخر (لأشخاص محددين والأونر فقط)')
      .addUserOption((opt) =>
        opt.setName('المالك-الحالي').setDescription('صاحب الرول الحالي').setRequired(true),
      )
      .addUserOption((opt) =>
        opt.setName('المالك-الجديد').setDescription('العضو الجديد الذي ستنتقل له الملكية').setRequired(true),
      ),
    new SlashCommandBuilder()
      .setName('ربط-رول')
      .setDescription('ربط رول موجود في السيرفر كرول خاص لعضو (لأونر السيرفر فقط)')
      .addRoleOption((opt) =>
        opt.setName('الرول').setDescription('الرول الموجود في السيرفر').setRequired(true),
      )
      .addUserOption((opt) =>
        opt.setName('المالك').setDescription('مالك الرول الرسمي').setRequired(true),
      ),
    new SlashCommandBuilder()
      .setName('رولي')
      .setDescription('عرض بطاقة رولك الخاص أو عرض صورة رول عضو آخر')
      .addUserOption((opt) =>
        opt
          .setName('العضو')
          .setDescription('اختياري: عرض صورة رول عضو آخر بدون أزرار تحكم')
          .setRequired(false),
      ),
    new SlashCommandBuilder()
      .setName('حذف-كل-الرولات')
      .setDescription('حذف جميع رولات السيرفر القابلة للحذف مع بقاء كافة الإعدادات (لأونر السيرفر فقط)'),
    new SlashCommandBuilder()
      .setName('الرولات')
      .setDescription('عرض بطاقة مرتبة بكل الرولات الخاصة النشطة وملاكها والوقت المتبقي'),
    new SlashCommandBuilder()
      .setName('إعداد-الرومات')
      .setDescription('حدد رومك الصوتي الأساسي لإنشاء الرومات تحته (أو أنشئ واحداً جديداً إذا لم تحدد روماً)')
      .addChannelOption((opt) =>
        opt
          .setName('الروم')
          .setDescription('اختر الروم الصوتي الموجود لديك ليصبح الأساسي مباشرة (بدون صنع روم جديد)')
          .addChannelTypes(ChannelType.GuildVoice)
          .setRequired(false),
      )
      .addStringOption((opt) =>
        opt
          .setName('قالب-الاسم')
          .setDescription('قالب تسمية الروم الجديد — مثال: روم {name} أو room of {name}')
          .setRequired(false),
      )
      .addBooleanOption((opt) =>
        opt
          .setName('قفل-الشات')
          .setDescription('قفل شات الروم الصوتي افتراضياً عند إنشائه؟')
          .setRequired(false),
      )
      .addStringOption((opt) =>
        opt
          .setName('اسم-الإنشاء')
          .setDescription('يُستخدم فقط إذا لم تختر روماً من الأعلى وتريد صنع روم جديد')
          .setRequired(false),
      )
      .addStringOption((opt) =>
        opt
          .setName('اسم-القسم')
          .setDescription('اسم الكاتجوري فقط عند صنع روم جديد')
          .setRequired(false),
      ),
  ];
}

async function registerSlashCommands(client: Client): Promise<void> {
  if (!client.application) return;
  const commands = buildSlashCommands();

  for (const guild of client.guilds.cache.values()) {
    try {
      await guild.commands.set(commands);
    } catch (err) {
      console.warn(`Guild slash registration warning (${guild.id}):`, err);
    }
  }

  // Clear global commands so there are no duplicates or 1-hour propagation lag
  await client.application.commands.set([]).catch(() => null);
}

async function sendRoleCardReply(
  target: Message | ChatInputCommandInteraction,
  guild: Guild,
  record: PrivateRoleRecord,
  options?: { viewOnly?: boolean },
): Promise<void> {
  const synced = (await syncPrivateRoleFromDiscord(guild, record.roleId)) ?? record;
  const png = await renderRoleCardPng(synced, { viewOnly: options?.viewOnly });
  const attachment = new AttachmentBuilder(png, {
    name: `role-${synced.roleId}-v${synced.cardVersion}.png`,
  });
  const components = options?.viewOnly ? [] : buildVipRoleButtons(synced.roleId);

  if ('author' in target) {
    const sent = await target.reply({
      files: [attachment],
      components,
    });
    if (!options?.viewOnly) {
      const ref = { channelId: sent.channelId, messageId: sent.id };
      messageRefs.set(synced.roleId, ref);
      upsertPrivateRole({ ...synced, lastCardMessage: ref });
    }
  } else {
    const sent = await target.editReply({
      content: '',
      files: [attachment],
      components,
    });
    if (!options?.viewOnly) {
      const ref = { channelId: sent.channelId, messageId: sent.id };
      messageRefs.set(synced.roleId, ref);
      upsertPrivateRole({ ...synced, lastCardMessage: ref });
    }
  }
}

async function replyWithNoticeCard(
  target: Message | ChatInputCommandInteraction | { isRepliable(): boolean; deferred?: boolean; replied?: boolean; reply: Function; editReply: Function },
  notice: NoticeCardOptions,
  options?: {
    ephemeral?: boolean;
    components?: ActionRowBuilder<ButtonBuilder | UserSelectMenuBuilder | StringSelectMenuBuilder>[];
  },
): Promise<void> {
  const png = await renderNoticeCardPng(notice);
  const attachment = new AttachmentBuilder(png, {
    name: `velor-notice-${Date.now()}.png`,
  });

  if ('author' in target) {
    await target.reply({
      files: [attachment],
      ...(options?.components ? { components: options.components } : {}),
    });
    return;
  }

  const payload = {
    content: '',
    embeds: [],
    files: [attachment],
    attachments: [],
    ...(options?.components ? { components: options.components } : { components: [] }),
  };

  if (target.deferred || target.replied) {
    await target.editReply(payload);
  } else {
    await target.reply({
      files: [attachment],
      ...(options?.components ? { components: options.components } : {}),
      ...(options?.ephemeral ? { ephemeral: true } : {}),
    });
  }
}

function buildMembersPaginationRows(
  roleId: string,
  currentPage: number,
  totalPages: number,
): ActionRowBuilder<ButtonBuilder>[] {
  if (totalPages <= 1) return [];
  const prevPage = Math.max(1, currentPage - 1);
  const nextPage = Math.min(totalPages, currentPage + 1);
  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`pr_members_prev:${roleId}:${prevPage}`)
        .setLabel('السابق')
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(currentPage <= 1),
      new ButtonBuilder()
        .setCustomId(`pr_members_info:${roleId}:${currentPage}`)
        .setLabel(`صفحة ${currentPage} من ${totalPages}`)
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(true),
      new ButtonBuilder()
        .setCustomId(`pr_members_next:${roleId}:${nextPage}`)
        .setLabel('التالي')
        .setStyle(ButtonStyle.Primary)
        .setDisabled(currentPage >= totalPages),
    ),
  ];
}

async function replyWithMembersCard(
  target: ChatInputCommandInteraction | { deferred?: boolean; replied?: boolean; reply: Function; editReply: Function },
  role: PrivateRoleRecord,
  page = 1,
  ephemeral = false,
): Promise<void> {
  const pageSize = 5;
  const totalPages = Math.max(1, Math.ceil(role.members.length / pageSize));
  const safePage = Math.min(Math.max(1, page), totalPages);
  const png = await renderMembersCardPng(role, { page: safePage, pageSize });
  const attachment = new AttachmentBuilder(png, {
    name: `role-members-${role.roleId}-p${safePage}-v${role.cardVersion}.png`,
  });
  const components = buildMembersPaginationRows(role.roleId, safePage, totalPages);

  if (target.deferred || target.replied) {
    await target.editReply({
      content: '',
      embeds: [],
      files: [attachment],
      attachments: [],
      components,
    });
  } else {
    await target.reply({
      content: '',
      files: [attachment],
      components,
      ephemeral,
    });
  }
}

export async function stopDiscordBot(preserveError = false): Promise<void> {
  if (globalBotState.__discordIntentWatcher) {
    clearInterval(globalBotState.__discordIntentWatcher);
    globalBotState.__discordIntentWatcher = null;
  }
  if (globalBotState.__discordBotClient) {
    try {
      await globalBotState.__discordBotClient.destroy();
    } catch {
      // Ignore cleanup errors
    }
    globalBotState.__discordBotClient = null;
  }
  if (!preserveError) {
    globalBotState.__discordBotError = null;
  }
}

function attachBotHandlers(client: Client): void {
  client.on('error', (err) => {
    console.error('Discord client error:', err);
    globalBotState.__discordBotError =
      err instanceof Error ? err.message : 'انقطع اتصال ديسكورد مؤقتاً — جاري إعادة المحاولة تلقائياً.';
  });

  client.on('shardError', (err, shardId) => {
    console.error(`Discord shard ${shardId} error:`, err.message);
    globalBotState.__discordBotError = err.message;
  });

  client.on('shardDisconnect', () => {
    console.warn('Discord shard disconnected — watchdog will auto-reconnect if needed.');
  });

  client.on('clientReady', async () => {
    console.log(`Discord bot ready as ${client.user?.tag}`);
    const token = getEffectiveBotCredentials().botToken;
    if (token) {
      await fetch('https://discord.com/api/v10/applications/@me', {
        method: 'PATCH',
        headers: {
          Authorization: `Bot ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          install_params: {
            scopes: ['bot', 'applications.commands'],
            permissions: '2440154128',
          },
          integration_types_config: {
            '0': {
              oauth2_install_params: {
                scopes: ['bot', 'applications.commands'],
                permissions: '2440154128',
              },
            },
          },
        }),
      }).catch(() => null);
    }
    for (const guild of client.guilds.cache.values()) {
      for (const ch of guild.channels.cache.values()) {
        if (
          ch.type === ChannelType.GuildText &&
          ch.name === 'velor-sync-db' &&
          typeof ch.topic === 'string' &&
          ch.topic.includes('VELOR_SYNC_V1')
        ) {
          await ch.delete('VELOR ROLE — إزالة قناة النسخة الاحتياطية بناءً على طلب المالك').catch(() => null);
        }
      }
      await autoRecoverGuildPrivateRoles(guild);
      const envGranterId = process.env.VELOR_GRANTER_ROLE_ID?.trim();
      if (envGranterId) {
        const cfg = getOrCreateGuildConfig(guild.id);
        if (!cfg.granterRoleId) {
          const granterRole =
            guild.roles.cache.get(envGranterId) ??
            (await guild.roles.fetch(envGranterId).catch(() => null));
          if (granterRole) {
            cfg.granterRoleId = granterRole.id;
            cfg.granterRoleName = granterRole.name;
            persistStore();
          }
        }
      }
      await cleanupOrphanedVoiceRooms(guild).catch(() => null);
    }
    await sweepExpiredPrivateRoles(client);
    startVoicePanelAutoResendLoop(client);
    try {
      await registerSlashCommands(client);
    } catch (err) {
      console.error('Slash command registration warning:', err);
    }
  });

  client.on('voiceStateUpdate', (oldState, newState) => {
    void handleVoiceStateUpdate(oldState, newState);
  });

  client.on('guildCreate', async (guild) => {
    getOrCreateGuildConfig(guild.id, {
      guildName: guild.name,
      guildIconUrl: guild.iconURL({ extension: 'png', size: 128 }),
      supportsDualColor: guildSupportsDualColors(guild),
    });
    await guild.commands.set(buildSlashCommands()).catch((err) => {
      console.warn(`Guild slash registration warning on join (${guild.id}):`, err);
    });
  });

  // Prefix commands: !رولي, !رول @user, and direct image attachment upload
  client.on('messageCreate', async (message) => {
    if (message.author.bot || !message.guild) return;

    try {
      const botMention = client.user ? `<@${client.user.id}>` : '';
      const botMentionNick = client.user ? `<@!${client.user.id}>` : '';
      let content = message.content.trim();
      if (botMention && content.startsWith(botMention)) {
        content = content.slice(botMention.length).trim();
      } else if (botMentionNick && content.startsWith(botMentionNick)) {
        content = content.slice(botMentionNick.length).trim();
      }

    const pendingKey = `${message.guild.id}:${message.channelId}:${message.author.id}`;
    const pendingUpload = pendingIconUploads.get(pendingKey);
    const hasPendingUpload = Boolean(pendingUpload && Date.now() <= pendingUpload.expiresAt);
    if (pendingUpload && Date.now() > pendingUpload.expiresAt) {
      pendingIconUploads.delete(pendingKey);
    }

    const guildCfg = getOrCreateGuildConfig(message.guild.id, {
      guildName: message.guild.name,
      guildIconUrl: message.guild.iconURL({ extension: 'png', size: 128 }),
      supportsDualColor: guildSupportsDualColors(message.guild),
    });

    if (message.attachments.size > 0 && hasPendingUpload && pendingUpload) {
      const imgAtt = message.attachments.find(
        (att) =>
          (att.contentType && att.contentType.startsWith('image/')) ||
          /\.(png|jpe?g|webp|gif)$/i.test(att.name || ''),
      );
      if (imgAtt) {
        const record = findPrivateRoleById(message.guild.id, pendingUpload.roleId);
        if (record && record.ownerId === message.author.id) {
          const discordRole = await message.guild.roles.fetch(record.roleId).catch(() => null);
          if (discordRole && !discordRole.editable) {
            const hierarchy = getBotHierarchyHint(message.guild, discordRole);
            await replyWithNoticeCard(message, {
              title: hierarchy.title,
              subtitle: record.name,
              message: hierarchy.message,
              tone: 'error',
              avatarUrl: message.author.displayAvatarURL({ extension: 'png', size: 128 }),
            });
            return;
          }
          pendingIconUploads.delete(pendingKey);
          savePendingIconsToDisk();
          const saved = await downloadDiscordAttachmentSafe(imgAtt.url);
          if (!saved) {
            await replyWithNoticeCard(message, {
              title: 'تعذر حفظ الصورة المرفوعة',
              subtitle: record.name,
              message: 'يرجى التأكد أن الملف المرفوع صورة صالحة بصيغة PNG أو JPG أو WEBP أو GIF وبحجم أقل من 3 ميجابايت.',
              tone: 'error',
              avatarUrl: message.author.displayAvatarURL({ extension: 'png', size: 128 }),
            });
            return;
          }
          let finalCardIconUrl = saved.iconUrl;
          let iconWarningMsg: string | null = null;
          if (discordRole) {
            const iconRes = await applyDiscordRoleIconDetailed(
              discordRole,
              saved.buffer,
              saved.iconUrl,
            );
            finalCardIconUrl = iconRes.iconUrl ?? saved.iconUrl;
            if (!iconRes.ok) {
              iconWarningMsg = iconRes.errorMessage ?? 'تعذر تطبيق الأيقونة على الرول في ديسكورد.';
            }
          }
          const updated = upsertPrivateRole({ ...record, iconUrl: finalCardIconUrl });
          await refreshTrackedRoleMessage(message.guild, updated);
          await sendRoleCardReply(message, message.guild, updated);
          if (iconWarningMsg) {
            await replyWithNoticeCard(message, {
              title: 'لم تُضف الأيقونة على الرول نفسه',
              subtitle: updated.name,
              message: `${iconWarningMsg}\nتم حفظ الصورة داخل بطاقة البوت فقط.`,
              tone: 'warning',
              avatarUrl: message.author.displayAvatarURL({ extension: 'png', size: 128 }),
            }).catch(() => null);
          }
          return;
        }
      }
    }

    const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const customPrefix = (guildCfg.commandPrefix || '!رولي').replace(/\s+/g, '');
    const prefixPattern = customPrefix ? `${escapeRegex(customPrefix)}|` : '';
    const explicitRolyRegex = new RegExp(
      `^(?:${prefixPattern}!رولي|!\\s*رولي|رولي!|!roly|!myrole)(?=$|\\s|<@)(?:\\s*([\\s\\S]*))?$`,
      'i',
    );
    const bareRolyMatch = content.match(/^رولي(?:\s+(<@!?\d{16,22}>))?\s*$/);
    const rolyMatch = content.match(explicitRolyRegex) || bareRolyMatch;

    if (rolyMatch) {
      const rolyArgs = (rolyMatch[1] || '').trim();

      if (rolyArgs) {
        const resolved = await resolveMemberFromPrefixArgs(message.guild, rolyArgs);
        const viewedMember = resolved.member;

        if (!viewedMember) {
          await replyWithNoticeCard(message, {
            title: 'تعذر العثور على العضو',
            subtitle: message.guild.name,
            message: 'يرجى منشن العضو بشكل مباشر أو كتابة الآيدي، مثل: !رولي @الاسم',
            tone: 'error',
            avatarUrl: message.author.displayAvatarURL({ extension: 'png', size: 128 }),
          });
          return;
        }

        const viewedRole = await findOrRecoverPrivateRoleByOwner(message.guild, viewedMember.id);
        if (!viewedRole) {
          const liveViewedName = (
            viewedMember.displayName ||
            viewedMember.user.globalName ||
            viewedMember.user.username
          ).trim();
          await replyWithNoticeCard(message, {
            title: 'لا يوجد رول خاص',
            subtitle: liveViewedName,
            message: `العضو ${liveViewedName} لا يمتلك رولاً خاصاً مسجلاً باسمه حالياً في هذا السيرفر.`,
            tone: 'info',
            avatarUrl: viewedMember.user.displayAvatarURL({ extension: 'png', size: 128 }),
          });
          return;
        }

        await syncMemberProfileAcrossGuild(message.guild, viewedMember, [
          viewedRole.ownerDisplayName,
          viewedRole.ownerUsername,
        ]).catch(() => null);
        const latestViewedRole = findPrivateRoleById(message.guild.id, viewedRole.roleId) ?? viewedRole;

        // Send only the clean PNG card without control buttons
        await sendRoleCardReply(message, message.guild, latestViewedRole, { viewOnly: true });
        return;
      }

      const ownedRole = await findOrRecoverPrivateRoleByOwner(message.guild, message.author.id);
      if (!ownedRole) {
        await replyWithNoticeCard(message, {
          title: 'ليس لديك رول خاص',
          subtitle: message.member?.displayName || message.author.username,
          message: 'لا يوجد لديك رول خاص مسجل باسمك حالياً في هذا السيرفر.',
          tone: 'info',
          avatarUrl: message.author.displayAvatarURL({ extension: 'png', size: 128 }),
        });
        return;
      }

      const freshSelfMember =
        (await message.guild.members.fetch({ user: message.author.id, force: true }).catch(() => null)) ??
        message.member;
      if (freshSelfMember) {
        await syncMemberProfileAcrossGuild(message.guild, freshSelfMember, [
          ownedRole.ownerDisplayName,
          ownedRole.ownerUsername,
        ]).catch(() => null);
      }
      const latestOwnedRole = findPrivateRoleById(message.guild.id, ownedRole.roleId) ?? ownedRole;
      const ownedDiscordRole = await message.guild.roles.fetch(latestOwnedRole.roleId).catch(() => null);
      if (ownedDiscordRole) {
        await ensurePrivateRoleColorPriority(message.guild, ownedDiscordRole);
      }

      await sendRoleCardReply(message, message.guild, latestOwnedRole);
      return;
    }

    const setGranterMatch = content.match(
      /^(?:!تعيين-المانح|!تعيين_المانح|!تعيين\s+المانح|!تحديد-المانح|!تحديد\s+المانح|!المانح|!مانح|!رتبة-المنح|!رتبة\s+المنح|تعيين-المانح!|!set-granter|!granter)(?=$|\s|<@&)(?:\s*([\s\S]*))?$/i,
    );
    if (setGranterMatch) {
      if (message.author.id !== message.guild.ownerId) {
        const ownerMember = await message.guild.members.fetch(message.guild.ownerId).catch(() => null);
        await replyWithNoticeCard(message, {
          title: 'صلاحية الأونر فقط',
          subtitle: message.guild.name,
          message: `عذراً، أمر تعيين الرتبة المانحة مخصص لأونر السيرفر فقط (${ownerMember?.displayName || 'Owner'}).`,
          tone: 'error',
          avatarUrl: message.author.displayAvatarURL({ extension: 'png', size: 128 }),
        });
        return;
      }

      const rawArg = (setGranterMatch[1] || '').trim();
      if (/^(?:إزالة|ازالة|حذف|مسح|بدون|clear|none|remove)$/i.test(rawArg)) {
        guildCfg.granterRoleId = null;
        guildCfg.granterRoleName = null;
        persistStore();
        await replyWithNoticeCard(message, {
          title: 'تمت إزالة رتبة المنح',
          subtitle: message.guild.name,
          message: 'تمت إزالة رتبة المنح المخصصة، وأصبح إنشاء ومنح الرولات الخاصة مقتصراً على أونر السيرفر فقط حتى تعيين رتبة جديدة.',
          tone: 'success',
          avatarUrl: message.author.displayAvatarURL({ extension: 'png', size: 128 }),
        });
        return;
      }

      let targetRole: Role | null = message.mentions.roles.first() ?? null;
      if (!targetRole && rawArg) {
        const roleIdMatch = rawArg.match(/<@&(\d{16,22})>/) || rawArg.match(/\b(\d{16,22})\b/);
        if (roleIdMatch?.[1]) {
          targetRole = await message.guild.roles.fetch(roleIdMatch[1]).catch(() => null);
        } else {
          await message.guild.roles.fetch().catch(() => null);
          const q = rawArg.replace(/^@/, '').trim().toLowerCase();
          targetRole =
            message.guild.roles.cache.find((r) => r.id !== message.guild!.id && r.name.toLowerCase() === q) ??
            message.guild.roles.cache.find((r) => r.id !== message.guild!.id && r.name.toLowerCase().includes(q)) ??
            null;
        }
      }

      if (!targetRole) {
        await replyWithNoticeCard(message, {
          title: 'تحديد الرتبة المانحة',
          subtitle: message.guild.name,
          message: 'يرجى منشن الرتبة أو كتابة اسمها، مثال: !تعيين-المانح @الرتبة\nأو اكتب !تعيين-المانح إزالة لإلغاء الرتبة المانحة الحالية.',
          tone: 'info',
          avatarUrl: message.author.displayAvatarURL({ extension: 'png', size: 128 }),
        });
        return;
      }

      if (targetRole.id === message.guild.id) {
        await replyWithNoticeCard(message, {
          title: 'رتبة غير صالحة',
          subtitle: message.guild.name,
          message: 'لا يمكن اختيار رتبة @everyone كرتبة مانحة للرولات الخاصة.',
          tone: 'error',
          avatarUrl: message.author.displayAvatarURL({ extension: 'png', size: 128 }),
        });
        return;
      }

      guildCfg.granterRoleId = targetRole.id;
      guildCfg.granterRoleName = targetRole.name;
      persistStore();
      await replyWithNoticeCard(message, {
        title: 'تم تعيين رتبة المنح بنجاح',
        subtitle: `الرتبة: ${targetRole.name}`,
        message: `أصبحت رتبة ${targetRole.name} مخولة بإنشاء ومنح وحذف الرولات الخاصة للأعضاء عبر !رول أو !حذف-رول أو /حذف-رول، وتم ربطها بلوحة التحكم.`,
        tone: 'success',
        avatarUrl: message.author.displayAvatarURL({ extension: 'png', size: 128 }),
      });
      return;
    }

    // Prefix: !تعيين-ناقل @العضو / @الرتبة (Owner only)
    const setTransferMatch = content.match(
      /^(?:!تعيين-ناقل|!تعيين_ناقل|!تعيين\s+ناقل|!ناقل|!نقل-صلاحية|!set-transfer)(?=$|\s|<@)(?:\s*([\s\S]*))?$/i,
    );
    if (setTransferMatch) {
      if (message.author.id !== message.guild.ownerId) {
        const ownerMember = await message.guild.members.fetch(message.guild.ownerId).catch(() => null);
        await replyWithNoticeCard(message, {
          title: 'صلاحية الأونر فقط',
          subtitle: message.guild.name,
          message: `تحديد الأشخاص أو الرتب المخولة بنقل ملكية الرولات مخصص لأونر السيرفر فقط (${ownerMember?.displayName || 'Owner'}).`,
          tone: 'error',
          avatarUrl: message.author.displayAvatarURL({ extension: 'png', size: 128 }),
        });
        return;
      }

      const rawArg = (setTransferMatch[1] || '').trim();
      const isRemove = /(?:^|\s)(?:إزالة|ازالة|حذف|مسح|remove|clear)(?=\s|$)/i.test(rawArg);
      const mentionedUser = message.mentions.members?.first() ?? null;
      const mentionedRole = message.mentions.roles.first() ?? null;

      guildCfg.transferAllowedUserIds ??= [];
      guildCfg.transferAllowedRoleIds ??= [];

      if (isRemove && !mentionedUser && !mentionedRole) {
        guildCfg.transferAllowedUserIds = [];
        guildCfg.transferAllowedRoleIds = [];
        persistStore();
        await replyWithNoticeCard(message, {
          title: 'تم تصفير قائمة النقل',
          subtitle: message.guild.name,
          message: 'تمت إزالة جميع الأشخاص والرتب من قائمة نقل الملكية، وأصبح النقل مقتصراً على أونر السيرفر فقط.',
          tone: 'success',
          avatarUrl: message.author.displayAvatarURL({ extension: 'png', size: 128 }),
        });
        return;
      }

      if (mentionedUser) {
        if (isRemove) {
          guildCfg.transferAllowedUserIds = guildCfg.transferAllowedUserIds.filter((id) => id !== mentionedUser.id);
          persistStore();
          await replyWithNoticeCard(message, {
            title: 'تمت إزالة صلاحية النقل',
            subtitle: mentionedUser.displayName,
            message: `تمت إزالة ${mentionedUser.displayName} من قائمة الأشخاص المخولين بنقل ملكية الرولات.`,
            tone: 'success',
            avatarUrl: mentionedUser.user.displayAvatarURL({ extension: 'png', size: 128 }),
          });
        } else {
          if (!guildCfg.transferAllowedUserIds.includes(mentionedUser.id)) {
            guildCfg.transferAllowedUserIds.push(mentionedUser.id);
          }
          persistStore();
          await replyWithNoticeCard(message, {
            title: 'تم تخويل العضو بنقل الملكية',
            subtitle: mentionedUser.displayName,
            message: `أصبح ${mentionedUser.displayName} مخولاً باستخدام !نقل @من @إلى وأمر /نقل-ملكية.`,
            tone: 'success',
            avatarUrl: mentionedUser.user.displayAvatarURL({ extension: 'png', size: 128 }),
          });
        }
        return;
      }

      if (mentionedRole) {
        if (mentionedRole.id === message.guild.id) {
          await replyWithNoticeCard(message, {
            title: 'رتبة غير صالحة',
            subtitle: message.guild.name,
            message: 'لا يمكن منح صلاحية نقل الملكية لرتبة @everyone.',
            tone: 'error',
            avatarUrl: message.author.displayAvatarURL({ extension: 'png', size: 128 }),
          });
          return;
        }
        if (isRemove) {
          guildCfg.transferAllowedRoleIds = guildCfg.transferAllowedRoleIds.filter((id) => id !== mentionedRole.id);
          persistStore();
          await replyWithNoticeCard(message, {
            title: 'تمت إزالة الرتبة من النقل',
            subtitle: mentionedRole.name,
            message: `تمت إزالة رتبة ${mentionedRole.name} من صلاحية نقل ملكية الرولات.`,
            tone: 'success',
            avatarUrl: message.author.displayAvatarURL({ extension: 'png', size: 128 }),
          });
        } else {
          if (!guildCfg.transferAllowedRoleIds.includes(mentionedRole.id)) {
            guildCfg.transferAllowedRoleIds.push(mentionedRole.id);
          }
          persistStore();
          await replyWithNoticeCard(message, {
            title: 'تم تخويل الرتبة بنقل الملكية',
            subtitle: mentionedRole.name,
            message: `أصبح حاملو رتبة ${mentionedRole.name} مخولين بنقل ملكية الرولات الخاصة عبر !نقل @من @إلى.`,
            tone: 'success',
            avatarUrl: message.author.displayAvatarURL({ extension: 'png', size: 128 }),
          });
        }
        return;
      }

      await replyWithNoticeCard(message, {
        title: 'تحديد المخولين بنقل الملكية',
        subtitle: message.guild.name,
        message: 'منشن العضو أو الرتبة لإضافتهم:\n!تعيين-ناقل @العضو  أو  !تعيين-ناقل @الرتبة\nوللإزالة: !تعيين-ناقل إزالة @العضو (أو إزالة للكل).',
        tone: 'info',
        avatarUrl: message.author.displayAvatarURL({ extension: 'png', size: 128 }),
      });
      return;
    }

    // Prefix: !حذف-رول @العضو أو @الرول (Granters only: delete a private role)
    const deleteRoleMatch = content.match(
      /^(?:!حذف-رول|!حذف_رول|!حذف\s+رول|حذف-رول!|!delete-role|!delrole)(?=$|\s|<@)(?:\s*([\s\S]*))?$/i,
    );
    if (deleteRoleMatch) {
      const caller = await message.guild.members.fetch(message.author.id).catch(() => null);
      if (!caller || !hasGrantPermission(caller, guildCfg.granterRoleId)) {
        const hintMsg = guildCfg.granterRoleName
          ? `عذراً، خيار حذف الرول مخصص للمانحين (${guildCfg.granterRoleName}) وأونر السيرفر فقط.`
          : 'عذراً، خيار حذف الرول مخصص للمانحين وأونر السيرفر فقط بعد تعيين رتبة المنح.';
        await replyWithNoticeCard(message, {
          title: 'مخصص للمانحين فقط',
          subtitle: message.guild.name,
          message: hintMsg,
          tone: 'error',
          avatarUrl: message.author.displayAvatarURL({ extension: 'png', size: 128 }),
        });
        return;
      }

      const argsText = (deleteRoleMatch[1] || '').trim();
      if (!argsText) {
        await replyWithNoticeCard(message, {
          title: 'حدد الرول أو العضو للحذف',
          subtitle: message.guild.name,
          message: 'يرجى منشن العضو مالك الرول أو منشن الرول نفسه، مثال:\n!حذف-رول @العضو  أو  !حذف-رول @الرول',
          tone: 'info',
          avatarUrl: message.author.displayAvatarURL({ extension: 'png', size: 128 }),
        });
        return;
      }

      const roleMentionMatch = argsText.match(/<@&(\d{16,22})>/);
      const userMentionMatch = argsText.match(/<@!?(\d{16,22})>/);
      const rawIdMatch = !roleMentionMatch && !userMentionMatch ? argsText.match(/^(\d{16,22})$/) : null;

      let targetRoleId: string | null = roleMentionMatch?.[1] ?? null;
      let targetMember: GuildMember | null = null;

      if (!targetRoleId && userMentionMatch?.[1]) {
        targetMember = await message.guild.members
          .fetch({ user: userMentionMatch[1], force: true })
          .catch(() => null);
      } else if (!targetRoleId && rawIdMatch?.[1]) {
        const candidateId = rawIdMatch[1];
        const fetchedRole = await message.guild.roles.fetch(candidateId).catch(() => null);
        if (fetchedRole) {
          targetRoleId = fetchedRole.id;
        } else {
          targetMember = await message.guild.members
            .fetch({ user: candidateId, force: true })
            .catch(() => null);
        }
      }

      if (targetRoleId) {
        const discordRole = await message.guild.roles.fetch(targetRoleId).catch(() => null);
        if (!discordRole) {
          await replyWithNoticeCard(message, {
            title: 'تعذر العثور على الرول',
            subtitle: message.guild.name,
            message: 'لم يتم العثور على هذا الرول داخل السيرفر.',
            tone: 'error',
            avatarUrl: message.author.displayAvatarURL({ extension: 'png', size: 128 }),
          });
          return;
        }
        if (discordRole.id === message.guild.id || discordRole.managed || discordRole.id === guildCfg.granterRoleId) {
          await replyWithNoticeCard(message, {
            title: 'لا يمكن حذف هذا الرول',
            subtitle: discordRole.name,
            message: 'لا يمكن حذف رول الإدارة أو رتبة المنح أو الرولات المدارة تلقائياً.',
            tone: 'error',
            avatarUrl: message.author.displayAvatarURL({ extension: 'png', size: 128 }),
          });
          return;
        }
        if (!discordRole.editable) {
          const hierarchy = getBotHierarchyHint(message.guild, discordRole);
          await replyWithNoticeCard(message, {
            title: hierarchy.title,
            subtitle: discordRole.name,
            message: hierarchy.message,
            tone: 'error',
            avatarUrl: message.author.displayAvatarURL({ extension: 'png', size: 128 }),
          });
          return;
        }

        const trackedRecord =
          findPrivateRoleById(message.guild.id, discordRole.id) ??
          (await recoverPrivateRoleForInteraction(message.guild, discordRole.id));
        if (!trackedRecord) {
          if (caller.id === message.guild.ownerId) {
            const delRes = await deleteSingleServerRole(
              message.guild,
              discordRole.id,
              `Role deleted via !حذف-رول by server owner ${message.author.username}`,
            );
            if (!delRes.ok) {
              await replyWithNoticeCard(message, {
                title: 'تعذر حذف الرول',
                subtitle: discordRole.name,
                message: delRes.error || 'تعذر حذف الرول المحدد.',
                tone: 'error',
                avatarUrl: message.author.displayAvatarURL({ extension: 'png', size: 128 }),
              });
              return;
            }
            await replyWithNoticeCard(message, {
              title: 'تم حذف الرول بنجاح',
              subtitle: discordRole.name,
              message: `تم حذف رول «${discordRole.name}» من السيرفر بنجاح.`,
              tone: 'success',
              avatarUrl: message.author.displayAvatarURL({ extension: 'png', size: 128 }),
            });
            return;
          }
          await replyWithNoticeCard(message, {
            title: 'يمكن حذف الرولات الخاصة فقط',
            subtitle: discordRole.name,
            message: `رول «${discordRole.name}» ليس رولاً خاصاً مسجلاً — يقتصر حذف المانحين على الرولات الخاصة فقط.`,
            tone: 'error',
            avatarUrl: message.author.displayAvatarURL({ extension: 'png', size: 128 }),
          });
          return;
        }

        await revokePrivateRoleFromGuild(
          message.guild,
          trackedRecord,
          `Private VIP role deleted via !حذف-رول by ${message.author.username}`,
        );
        await replyWithNoticeCard(message, {
          title: 'تم حذف الرول الخاص بنجاح',
          subtitle: trackedRecord.name,
          message: `تم حذف رول «${trackedRecord.name}» الخاص بـ ${trackedRecord.ownerDisplayName || trackedRecord.ownerUsername} من السيرفر بنجاح.`,
          tone: 'success',
          avatarUrl: message.author.displayAvatarURL({ extension: 'png', size: 128 }),
        });
        return;
      }

      if (!targetMember) {
        await replyWithNoticeCard(message, {
          title: 'تعذر العثور على العضو أو الرول',
          subtitle: message.guild.name,
          message: 'يرجى منشن العضو أو الرول أو كتابة الآيدي بشكل صحيح، مثال: !حذف-رول @العضو',
          tone: 'error',
          avatarUrl: message.author.displayAvatarURL({ extension: 'png', size: 128 }),
        });
        return;
      }

      const ownedRole = await findOrRecoverPrivateRoleByOwner(message.guild, targetMember.id);
      if (!ownedRole) {
        await replyWithNoticeCard(message, {
          title: 'لا يوجد رول خاص للحذف',
          subtitle: targetMember.displayName || targetMember.user.username,
          message: `العضو ${targetMember.displayName || targetMember.user.username} لا يمتلك رولاً خاصاً مسجلاً باسمه حالياً.`,
          tone: 'info',
          avatarUrl: targetMember.user.displayAvatarURL({ extension: 'png', size: 128 }),
        });
        return;
      }

      const ownedDiscordRole = await message.guild.roles.fetch(ownedRole.roleId).catch(() => null);
      if (ownedDiscordRole && !ownedDiscordRole.editable) {
        const hierarchy = getBotHierarchyHint(message.guild, ownedDiscordRole);
        await replyWithNoticeCard(message, {
          title: hierarchy.title,
          subtitle: ownedRole.name,
          message: hierarchy.message,
          tone: 'error',
          avatarUrl: message.author.displayAvatarURL({ extension: 'png', size: 128 }),
        });
        return;
      }

      await revokePrivateRoleFromGuild(
        message.guild,
        ownedRole,
        `Private VIP role deleted via !حذف-رول by ${message.author.username}`,
      );
      await replyWithNoticeCard(message, {
        title: 'تم حذف الرول الخاص بنجاح',
        subtitle: ownedRole.name,
        message: `تم حذف رول «${ownedRole.name}» من ${targetMember.displayName || targetMember.user.username} من السيرفر بنجاح.`,
        tone: 'success',
        avatarUrl: targetMember.user.displayAvatarURL({ extension: 'png', size: 128 }),
      });
      return;
    }

    // Prefix: !سحب @العضو (Remove member if targeting caller's own role member; otherwise revoke/delete owner's role — Owner only)
    const revokeMatch = content.match(
      /^(?:!سحب-رول|!سحب_رول|!سحب|سحب!|!revoke)(?=$|\s|<@)(?:\s*([\s\S]*))?$/i,
    );
    if (revokeMatch) {
      const caller = await message.guild.members.fetch(message.author.id).catch(() => null);
      const argsText = (revokeMatch[1] || '').trim();
      const resolvedRevoke = argsText
        ? await resolveMemberFromPrefixArgs(message.guild, argsText)
        : { member: null, remaining: '' };
      const targetMember = resolvedRevoke.member;

      // Safety: if caller owns a private role and target holds THAT role (and is not its owner),
      // remove ONLY the member from caller's role without deleting the role itself.
      if (caller && targetMember) {
        const callerOwned = await findOrRecoverPrivateRoleByOwner(message.guild, caller.id);
        if (
          callerOwned &&
          targetMember.id !== callerOwned.ownerId &&
          (targetMember.roles.cache.has(callerOwned.roleId) ||
            callerOwned.members.some((m) => m.id === targetMember?.id))
        ) {
          const discordRole = await message.guild.roles.fetch(callerOwned.roleId).catch(() => null);
          if (discordRole && targetMember.roles.cache.has(discordRole.id)) {
            if (!discordRole.editable) {
              const hierarchy = getBotHierarchyHint(message.guild, discordRole);
              await replyWithNoticeCard(message, {
                title: hierarchy.title,
                subtitle: callerOwned.name,
                message: hierarchy.message,
                tone: 'error',
                avatarUrl: message.author.displayAvatarURL({ extension: 'png', size: 128 }),
              });
              return;
            }
            await targetMember.roles.remove(
              discordRole,
              buildVelorMemberGrantAuditReason(
                `Private VIP Role Member Removed via !سحب by ${caller.user.username}`,
                callerOwned.ownerId,
                targetMember.id,
                callerOwned.expiresAt,
              ),
            );
            const synced =
              (await syncPrivateRoleFromDiscord(message.guild, callerOwned.roleId, {
                removedMemberId: targetMember.id,
              })) ?? callerOwned;
            await refreshTrackedRoleMessage(message.guild, synced);
            await replyWithNoticeCard(message, {
              title: 'تمت إزالة العضو من رولك',
              subtitle: synced.name,
              message: `تمت إزالة ${targetMember.displayName || targetMember.user.username} من رول «${synced.name}» فقط مع بقاء الرول كما هو.`,
              tone: 'success',
              avatarUrl: targetMember.user.displayAvatarURL({ extension: 'png', size: 128 }),
            });
            return;
          }
        }
      }

      if (!caller || caller.id !== message.guild.ownerId) {
        const ownerMember = await message.guild.members.fetch(message.guild.ownerId).catch(() => null);
        await replyWithNoticeCard(message, {
          title: 'صلاحية الأونر فقط',
          subtitle: message.guild.name,
          message: `عذراً، سحب وحذف الرولات الخاصة للناس مخصص لأونر السيرفر فقط (${ownerMember?.displayName || 'المالك'})، والمانح مصرح له بالمنح والإنشاء فقط.`,
          tone: 'error',
          avatarUrl: message.author.displayAvatarURL({ extension: 'png', size: 128 }),
        });
        return;
      }

      if (!argsText) {
        await replyWithNoticeCard(message, {
          title: 'منشن العضو مطلوب',
          subtitle: message.guild.name,
          message: 'يرجى منشن العضو المراد سحب روله الخاص، مثال: !سحب @العضو',
          tone: 'info',
          avatarUrl: message.author.displayAvatarURL({ extension: 'png', size: 128 }),
        });
        return;
      }

      if (!targetMember) {
        await replyWithNoticeCard(message, {
          title: 'تعذر العثور على العضو',
          subtitle: message.guild.name,
          message: 'لم يتم العثور على هذا العضو داخل السيرفر.',
          tone: 'error',
          avatarUrl: message.author.displayAvatarURL({ extension: 'png', size: 128 }),
        });
        return;
      }

      const ownedRole = await findOrRecoverPrivateRoleByOwner(message.guild, targetMember.id);
      if (!ownedRole) {
        const heldRole = await findHeldNonOwnedPrivateRole(message.guild, targetMember.id);
        await replyWithNoticeCard(message, {
          title: 'لا يوجد رول خاص للسحب',
          subtitle: targetMember.displayName || targetMember.user.username,
          message: heldRole
            ? `العضو ${targetMember.displayName || targetMember.user.username} لا يملك رولاً باسمه (هو فقط عضو في رول «${heldRole.name}» المملوك لـ ${heldRole.ownerDisplayName || heldRole.ownerUsername}).\nلإزالته من الرول فقط استخدم زر «إزالة عضو» في بطاقة !رولي.`
            : `العضو ${targetMember.displayName || targetMember.user.username} لا يمتلك رولاً خاصاً مسجلاً باسمه حالياً.`,
          tone: 'info',
          avatarUrl: targetMember.user.displayAvatarURL({ extension: 'png', size: 128 }),
        });
        return;
      }

      const ownedDiscordRole = await message.guild.roles.fetch(ownedRole.roleId).catch(() => null);
      if (ownedDiscordRole && !ownedDiscordRole.editable) {
        const hierarchy = getBotHierarchyHint(message.guild, ownedDiscordRole);
        await replyWithNoticeCard(message, {
          title: hierarchy.title,
          subtitle: ownedRole.name,
          message: hierarchy.message,
          tone: 'error',
          avatarUrl: message.author.displayAvatarURL({ extension: 'png', size: 128 }),
        });
        return;
      }

      await revokePrivateRoleFromGuild(
        message.guild,
        ownedRole,
        `Private VIP role revoked by ${message.author.username}`,
      );
      await replyWithNoticeCard(message, {
        title: 'تم سحب الرول الخاص بنجاح',
        subtitle: ownedRole.name,
        message: `تم سحب وحذف رول «${ownedRole.name}» من ${targetMember.displayName || targetMember.user.username} من السيرفر بنجاح.`,
        tone: 'success',
        avatarUrl: targetMember.user.displayAvatarURL({ extension: 'png', size: 128 }),
      });
      return;
    }

    // Prefix: !نقل @المالك_الحالي @المالك_الجديد (Restricted ownership transfer)
    const transferMatch = content.match(
      /^(?:!نقل-ملكية|!نقل_ملكية|!نقل\s+ملكية|!نقل|!تحويل|نقل!|!transfer)(?=$|\s|<@)(?:\s*([\s\S]*))?$/i,
    );
    if (transferMatch) {
      const caller = await message.guild.members.fetch(message.author.id).catch(() => null);
      if (!caller || !hasTransferPermission(caller, guildCfg)) {
        await replyWithNoticeCard(message, {
          title: 'غير مصرح لك بنقل الملكية',
          subtitle: message.guild.name,
          message: 'أمر نقل ملكية الرول مخصص لأونر السيرفر والأشخاص المحددين لنقل الملكية فقط (عبر /تعيين-ناقل أو لوحة التحكم).',
          tone: 'error',
          avatarUrl: message.author.displayAvatarURL({ extension: 'png', size: 128 }),
        });
        return;
      }

      const argsText = (transferMatch[1] || '').trim();
      const mentionIds = Array.from(argsText.matchAll(/<@!?(\d{16,22})>/g)).map((m) => m[1]);
      if (mentionIds.length < 2) {
        const rawIds = Array.from(argsText.matchAll(/\b(\d{16,22})\b/g)).map((m) => m[1]);
        for (const id of rawIds) {
          if (!mentionIds.includes(id)) mentionIds.push(id);
        }
      }

      if (mentionIds.length < 2) {
        await replyWithNoticeCard(message, {
          title: 'حدد المالك الحالي والجديد',
          subtitle: message.guild.name,
          message: 'يرجى منشن المالك الحالي ثم المالك الجديد، مثال:\n!نقل @المالك_الحالي @المالك_الجديد',
          tone: 'info',
          avatarUrl: message.author.displayAvatarURL({ extension: 'png', size: 128 }),
        });
        return;
      }

      const fromMember = await message.guild.members.fetch({ user: mentionIds[0], force: true }).catch(() => null);
      const toMember = await message.guild.members.fetch({ user: mentionIds[1], force: true }).catch(() => null);
      if (!fromMember || !toMember) {
        await replyWithNoticeCard(message, {
          title: 'تعذر العثور على أحد العضوين',
          subtitle: message.guild.name,
          message: 'تأكد من وجود المالك الحالي والمالك الجديد داخل السيرفر.',
          tone: 'error',
          avatarUrl: message.author.displayAvatarURL({ extension: 'png', size: 128 }),
        });
        return;
      }
      if (toMember.user.bot) {
        await replyWithNoticeCard(message, {
          title: 'إجراء غير متاح للبوتات',
          subtitle: toMember.displayName,
          message: 'لا يمكن نقل ملكية رول خاص إلى حساب بوت.',
          tone: 'error',
          avatarUrl: toMember.user.displayAvatarURL({ extension: 'png', size: 128 }),
        });
        return;
      }
      if (fromMember.id === toMember.id) {
        await replyWithNoticeCard(message, {
          title: 'نفس العضو',
          subtitle: fromMember.displayName,
          message: 'المالك الحالي والمالك الجديد متطابقان.',
          tone: 'warning',
          avatarUrl: fromMember.user.displayAvatarURL({ extension: 'png', size: 128 }),
        });
        return;
      }

      const sourceRole = await findOrRecoverPrivateRoleByOwner(message.guild, fromMember.id);
      if (!sourceRole) {
        await replyWithNoticeCard(message, {
          title: 'لا يوجد رول للنقل',
          subtitle: fromMember.displayName,
          message: `العضو ${fromMember.displayName} لا يمتلك رولاً خاصاً لنقل ملكيته.`,
          tone: 'error',
          avatarUrl: fromMember.user.displayAvatarURL({ extension: 'png', size: 128 }),
        });
        return;
      }

      const targetExisting = await findOrRecoverPrivateRoleByOwner(message.guild, toMember.id);
      if (targetExisting) {
        await syncMemberProfileAcrossGuild(message.guild, toMember, [
          targetExisting.ownerDisplayName,
          targetExisting.ownerUsername,
        ]).catch(() => null);
        const refreshedTarget =
          findPrivateRoleById(message.guild.id, targetExisting.roleId) ?? targetExisting;
        const targetDiscordRole = await message.guild.roles
          .fetch(refreshedTarget.roleId)
          .catch(() => null);
        if (targetDiscordRole) {
          const liveToName = (
            toMember.displayName ||
            toMember.user.globalName ||
            toMember.user.username
          ).trim();
          await replyWithNoticeCard(message, {
            title: 'لديه رول خاص بالفعل',
            subtitle: liveToName,
            message: `لا يمكن نقل الملكية لأن العضو ${liveToName} لديه رول خاص بالفعل:\n«${refreshedTarget.name}»\nاسحب روله أولاً أو اختر عضواً آخر.`,
            tone: 'warning',
            avatarUrl: toMember.user.displayAvatarURL({ extension: 'png', size: 128 }),
          });
          return;
        }
      }

      const discordRole = await message.guild.roles.fetch(sourceRole.roleId).catch(() => null);
      if (!discordRole) {
        await replyWithNoticeCard(message, {
          title: 'تعذر العثور على الرول',
          subtitle: sourceRole.name,
          message: 'لم يتم العثور على هذا الرول في إعدادات السيرفر.',
          tone: 'error',
          avatarUrl: message.author.displayAvatarURL({ extension: 'png', size: 128 }),
        });
        return;
      }
      if (!discordRole.editable) {
        const hierarchy = getBotHierarchyHint(message.guild, discordRole);
        await replyWithNoticeCard(message, {
          title: hierarchy.title,
          subtitle: sourceRole.name,
          message: hierarchy.message,
          tone: 'error',
          avatarUrl: message.author.displayAvatarURL({ extension: 'png', size: 128 }),
        });
        return;
      }

      const transferAuditReason = buildVelorAuditReason(
        `Private VIP role transferred from ${fromMember.user.username} to ${toMember.user.username}`,
        toMember.id,
        sourceRole.expiresAt,
      );
      if (!toMember.roles.cache.has(discordRole.id)) {
        await toMember.roles.add(discordRole, transferAuditReason);
      } else {
        await discordRole.edit({ name: discordRole.name, reason: transferAuditReason }).catch(() => null);
      }
      await fromMember.roles.remove(discordRole, transferAuditReason).catch(() => null);

      const transferred = upsertPrivateRole({
        ...sourceRole,
        ownerId: toMember.id,
        ownerUsername: toMember.user.username,
        ownerDisplayName: toMember.displayName,
        ownerAvatarUrl: toMember.user.displayAvatarURL({ extension: 'png', size: 128 }),
      });
      const synced = (await syncPrivateRoleFromDiscord(message.guild, transferred.roleId)) ?? transferred;
      await refreshTrackedRoleMessage(message.guild, synced);
      await replyWithNoticeCard(message, {
        title: 'تم نقل ملكية الرول بنجاح',
        subtitle: synced.name,
        message: `تم نقل ملكية رول «${synced.name}» من ${fromMember.displayName} إلى ${toMember.displayName} بنجاح.`,
        tone: 'success',
        avatarUrl: toMember.user.displayAvatarURL({ extension: 'png', size: 128 }),
      });
      return;
    }

    // Prefix: !حذف-كل-الرولات (Owner only with VIP confirmation card)
    const wipeMatch = content.match(
      /^(?:!حذف-كل-الرولات|!حذف_كل_الرولات|!مسح-كل-الرولات|!مسح-الرولات|!حذف-الرولات|!delete-all-roles)(?=$|\s)/i,
    );
    if (wipeMatch) {
      if (message.author.id !== message.guild.ownerId) {
        const ownerMember = await message.guild.members.fetch(message.guild.ownerId).catch(() => null);
        await replyWithNoticeCard(message, {
          title: 'صلاحية الأونر فقط',
          subtitle: message.guild.name,
          message: `عذراً، حذف كل رولات السيرفر متاح لأونر السيرفر فقط (${ownerMember?.displayName || 'المالك'}).`,
          tone: 'error',
          avatarUrl: message.author.displayAvatarURL({ extension: 'png', size: 128 }),
        });
        return;
      }

      const roles = await message.guild.roles.fetch();
      const deletableCount = roles.filter((r) => r.id !== message.guild!.id && !r.managed && r.editable).size;
      const png = await renderNoticeCardPng({
        title: 'تأكيد حذف كل رولات السيرفر',
        subtitle: message.guild.name,
        message: `سيتم حذف ${deletableCount} رول من السيرفر بشكل نهائي، مع الإبقاء على كافة إعدادات البوت وفلتر الأسماء وصلاحيات النقل. هل أنت متأكد؟`,
        tone: 'warning',
        avatarUrl: message.guild.iconURL({ extension: 'png', size: 128 }),
      });
      const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(`guild_wipe_confirm:${message.guild.ownerId}`)
          .setLabel('تأكيد حذف كل الرولات')
          .setStyle(ButtonStyle.Danger),
        new ButtonBuilder()
          .setCustomId(`guild_wipe_cancel:${message.guild.ownerId}`)
          .setLabel('إلغاء')
          .setStyle(ButtonStyle.Secondary),
      );
      await message.reply({
        files: [new AttachmentBuilder(png, { name: 'confirm-wipe-roles.png' })],
        components: [row],
      });
      return;
    }

    // Prefix: !الرولات — active private roles list PNG card
    if (/^(?:!الرولات|!رولات|!active-roles|!roles)(?=$|\s)/i.test(content)) {
      await autoRecoverGuildPrivateRoles(message.guild);
      const liveRoles = await message.guild.roles.fetch().catch(() => message.guild!.roles.cache);
      const guildCfg = getOrCreateGuildConfig(message.guild.id, {
        guildName: message.guild.name,
        guildIconUrl: message.guild.iconURL({ extension: 'png', size: 128 }),
        supportsDualColor: guildSupportsDualColors(message.guild),
      });
      for (const rid of Object.keys(guildCfg.privateRoles)) {
        if (liveRoles && !liveRoles.has(rid)) {
          deletePrivateRole(message.guild.id, rid);
          messageRefs.delete(rid);
        }
      }
      const rolesList = Object.values(guildCfg.privateRoles).sort((a, b) => b.memberCount - a.memberCount);
      const png = await renderActiveRolesListCardPng(
        message.guild.name,
        rolesList,
        message.guild.iconURL({ extension: 'png', size: 128 }),
      );
      await message.reply({
        files: [new AttachmentBuilder(png, { name: 'velor-active-roles.png' })],
      });
      return;
    }

    // Prefix: !إعداد-الرومات / !تحديد-الروم — bind an existing voice channel (mentioned, named, or caller's current VC)
    const voiceSetupPrefixMatch = content.match(
      /^(?:!إعداد-الرومات|!اعداد-الرومات|!إعداد_الرومات|!اعداد_الرومات|!تحديد-الروم|!تعيين-الروم|!setup-voice)(?=$|\s|<#)(?:\s*([\s\S]*))?$/i,
    );
    if (voiceSetupPrefixMatch) {
      if (message.author.id !== message.guild.ownerId) {
        const ownerMember = await message.guild.members.fetch(message.guild.ownerId).catch(() => null);
        await replyWithNoticeCard(message, {
          title: 'صلاحية الأونر فقط',
          subtitle: message.guild.name,
          message: `إعداد نظام الرومات الصوتية متاح لأونر السيرفر فقط (${ownerMember?.displayName || 'المالك'}).`,
          tone: 'error',
          avatarUrl: message.author.displayAvatarURL({ extension: 'png', size: 128 }),
        });
        return;
      }

      const rawArg = (voiceSetupPrefixMatch[1] || '').trim();
      await message.guild.channels.fetch().catch(() => null);
      let targetVoiceId: string | null = null;
      let targetCategoryId: string | null | undefined;

      if (rawArg) {
        const chMentionMatch = rawArg.match(/<#(\d{16,22})>/) || rawArg.match(/\b(\d{16,22})\b/);
        if (chMentionMatch?.[1]) {
          const matchedCh = message.guild.channels.cache.get(chMentionMatch[1]);
          if (matchedCh && matchedCh.type === ChannelType.GuildVoice) {
            targetVoiceId = matchedCh.id;
            targetCategoryId = matchedCh.parentId ?? null;
          }
        } else {
          const cleanQuery = rawArg.toLowerCase();
          const matchedByName =
            message.guild.channels.cache.find(
              (ch) => ch.type === ChannelType.GuildVoice && ch.name.trim().toLowerCase() === cleanQuery,
            ) ??
            message.guild.channels.cache.find(
              (ch) => ch.type === ChannelType.GuildVoice && ch.name.toLowerCase().includes(cleanQuery),
            );
          if (matchedByName && matchedByName.type === ChannelType.GuildVoice) {
            targetVoiceId = matchedByName.id;
            targetCategoryId = matchedByName.parentId ?? null;
          }
        }

        if (!targetVoiceId) {
          await replyWithNoticeCard(message, {
            title: 'لم يتم العثور على الروم الصوتي',
            subtitle: message.guild.name,
            message: `لم أجد روماً صوتياً باسم «${rawArg}».\nادخل داخل الروم الذي تريده واكتب !إعداد-الرومات مباشرة، أو استخدم /إعداد-الرومات واختر خيار «الروم».`,
            tone: 'warning',
            avatarUrl: message.author.displayAvatarURL({ extension: 'png', size: 128 }),
          });
          return;
        }
      } else {
        const callerMember = await message.guild.members.fetch(message.author.id).catch(() => null);
        const currentVc = callerMember?.voice?.channel;
        if (currentVc && currentVc.type === ChannelType.GuildVoice) {
          targetVoiceId = currentVc.id;
          targetCategoryId = currentVc.parentId ?? null;
        } else {
          await replyWithNoticeCard(message, {
            title: 'حدّد الروم الصوتي الأساسي',
            subtitle: message.guild.name,
            message: 'ادخل إلى الروم الصوتي الذي تريده أن يصبح أساسياً واكتب !إعداد-الرومات، أو اكتب !إعداد-الرومات متبوعاً باسم الروم أو منشنه، أو استخدم /إعداد-الرومات واختر خيار «الروم».',
            tone: 'info',
            badgeText: 'تحكم الروم',
            avatarUrl: message.author.displayAvatarURL({ extension: 'png', size: 128 }),
          });
          return;
        }
      }

      const setupRes = await setupOrRefreshVoicePanel(message.guild, {
        hubChannelId: targetVoiceId,
        categoryId: targetCategoryId,
        autoCreateMissing: false,
      });
      if (!setupRes.ok) {
        await replyWithNoticeCard(message, {
          title: 'تعذر تعيين الروم الصوتي',
          subtitle: message.guild.name,
          message: setupRes.error || 'تأكد من منح البوت صلاحية Manage Channels.',
          tone: 'error',
          avatarUrl: message.author.displayAvatarURL({ extension: 'png', size: 128 }),
        });
        return;
      }
      await replyWithNoticeCard(message, {
        title: 'تم تحديد الروم الأساسي للرومات',
        subtitle: message.guild.name,
        message: `تم اعتماد روم «${setupRes.hubChannelName}» كروم أساسي مباشر.\nعند دخول أي عضو إليه، يُنشأ رومه الخاص تحته مباشرة وتُجدَّد لوحة التحكم داخله كل دقيقة.`,
        tone: 'success',
        badgeText: 'تحكم الروم',
        avatarUrl: message.guild.iconURL({ extension: 'png', size: 128 }),
      });
      return;
    }

    const grantMatch = content.match(/^(?:!رول|!\s*رول|رول!|!role)(?=$|\s|<@)(?:\s*([\s\S]*))?$/i);
    if (!grantMatch) return;

    const caller = await message.guild.members.fetch(message.author.id).catch(() => null);
    if (!caller || !hasGrantPermission(caller, guildCfg.granterRoleId)) {
      const hintMsg = guildCfg.granterRoleName
        ? `عذراً، هذا الأمر مخصص لحاملي رتبة المنح (${guildCfg.granterRoleName}) وأونر السيرفر فقط.`
        : 'عذراً، هذا الأمر مخصص لأونر السيرفر أو لحاملي رتبة المنح بعد تعيينها بأمر !تعيين-المانح @الرتبة.';
      await replyWithNoticeCard(message, {
        title: 'غير مصرح لك بالمنح',
        subtitle: message.guild.name,
        message: hintMsg,
        tone: 'error',
        avatarUrl: message.author.displayAvatarURL({ extension: 'png', size: 128 }),
      });
      return;
    }

    const argsText = (grantMatch[1] || '').trim();
    if (!argsText) {
      await replyWithNoticeCard(message, {
        title: 'منشن العضو والمدة مطلوبان',
        subtitle: message.guild.name,
        message: 'يرجى منشن العضو ثم كتابة المدة، مثال:\n!رول @العضو 30d  (30 يوم)\n!رول @العضو 30m  (30 دقيقة)\n!رول @العضو 1mm  (شهر)\n!رول @العضو 0  (دائم بدون انتهاء)',
        tone: 'info',
        avatarUrl: message.author.displayAvatarURL({ extension: 'png', size: 128 }),
      });
      return;
    }

    const resolvedGrant = await resolveMemberFromPrefixArgs(message.guild, argsText);
    const targetMember = resolvedGrant.member;
    const remainingAfterMember = resolvedGrant.remaining;

    if (!targetMember) {
      await replyWithNoticeCard(message, {
        title: 'منشن العضو مطلوب',
        subtitle: message.guild.name,
        message: 'يرجى منشن العضو مباشرة @الاسم أو كتابة الآيدي متبوعاً بالمدة، مثال: !رول @العضو 0',
        tone: 'error',
        avatarUrl: message.author.displayAvatarURL({ extension: 'png', size: 128 }),
      });
      return;
    }
    if (targetMember.user.bot) {
      await replyWithNoticeCard(message, {
        title: 'إجراء غير متاح للبوتات',
        subtitle: targetMember.displayName,
        message: 'لا يمكن إنشاء أو منح رول خاص لحسابات البوتات.',
        tone: 'error',
        avatarUrl: targetMember.user.displayAvatarURL({ extension: 'png', size: 128 }),
      });
      return;
    }

    // Required duration check AFTER member mention
    const durationExtraction = extractDurationFromPrefixArgs(remainingAfterMember);
    if (!durationExtraction.found || !durationExtraction.result.valid) {
      await replyWithNoticeCard(message, {
        title: 'تعذر إنشاء الرول — المدة مطلوبة',
        subtitle: targetMember.displayName || targetMember.user.username,
        message:
          durationExtraction.result.error ||
          'تعذر إنشاء الرول، لازم تكتب مدة الصلاحية بعد منشن العضو (أو اكتب 0 للدائم).\nمثال: !رول @العضو 30d أو 30m أو 1mm أو 0',
        tone: 'error',
        avatarUrl: targetMember.user.displayAvatarURL({ extension: 'png', size: 128 }),
      });
      return;
    }

    const existingOwned = await findOrRecoverPrivateRoleByOwner(message.guild, targetMember.id);
    if (existingOwned) {
      await syncMemberProfileAcrossGuild(message.guild, targetMember, [
        existingOwned.ownerDisplayName,
        existingOwned.ownerUsername,
      ]).catch(() => null);
      const refreshedOwned =
        findPrivateRoleById(message.guild.id, existingOwned.roleId) ?? existingOwned;
      const existingDiscordRole = await message.guild.roles
        .fetch(refreshedOwned.roleId)
        .catch(() => null);
      if (existingDiscordRole) {
        const liveTargetName = (
          targetMember.displayName ||
          targetMember.user.globalName ||
          targetMember.user.username
        ).trim();
        await replyWithNoticeCard(message, {
          title: 'عنده رول خاص بالفعل',
          subtitle: liveTargetName,
          message: `العضو ${liveTargetName} يمتلك رولاً خاصاً بالفعل:\n«${refreshedOwned.name}»\nاسحب روله أولاً أو استخدم أمر النقل.`,
          tone: 'warning',
          avatarUrl: targetMember.user.displayAvatarURL({ extension: 'png', size: 128 }),
        });
        return;
      }
    }

    const extraName = durationExtraction.remainingName.trim();
    if (extraName) {
      const nameCheck = validateGuildRoleName(message.guild, guildCfg, extraName);
      if (!nameCheck.allowed) {
        await replyWithNoticeCard(message, {
          title: 'اسم الرول غير مسموح',
          subtitle: extraName,
          message: nameCheck.reason || 'هذا الاسم محظور أو مقلد لرتب الإدارة في السيرفر.',
          tone: 'error',
          avatarUrl: message.author.displayAvatarURL({ extension: 'png', size: 128 }),
        });
        return;
      }
    }

    const ownerDefaultName = (
      targetMember.displayName ||
      targetMember.user.globalName ||
      targetMember.user.username
    ).trim();
    const roleName = (extraName || `role of ${ownerDefaultName}`).slice(0, 80);

    try {
      const roleAuditReason = buildVelorAuditReason(
        `Private VIP Role (${durationExtraction.result.durationLabel}) granted by ${message.author.username} to ${targetMember.user.username}`,
        targetMember.id,
        durationExtraction.result.expiresAt,
      );
      const createdRole = await message.guild.roles.create({
        name: roleName,
        colors: { primaryColor: hexToInt('#4F8BFF') },
        reason: roleAuditReason,
      });
      await ensurePrivateRoleColorPriority(message.guild, createdRole);
      await targetMember.roles.add(createdRole, roleAuditReason);

      let finalIconUrl: string | null = null;
      let iconWarningMsg: string | null = null;
      const attachedImg = message.attachments.find(
        (att) =>
          (att.contentType && att.contentType.startsWith('image/')) ||
          /\.(png|jpe?g|webp|gif)$/i.test(att.name || ''),
      );
      if (attachedImg) {
        const saved = await downloadDiscordAttachmentSafe(attachedImg.url);
        if (saved) {
          const iconRes = await applyDiscordRoleIconDetailed(
            createdRole,
            saved.buffer,
            saved.iconUrl,
          );
          finalIconUrl = iconRes.iconUrl ?? saved.iconUrl;
          if (!iconRes.ok) {
            iconWarningMsg = iconRes.errorMessage ?? null;
          }
        }
      }

      const record = upsertPrivateRole({
        roleId: createdRole.id,
        guildId: message.guild.id,
        name: createdRole.name,
        primaryColor: '#4F8BFF',
        secondaryColor: null,
        colorLabel: 'أزرق لامع',
        iconUrl: finalIconUrl,
        ownerId: targetMember.id,
        ownerUsername: targetMember.user.username,
        ownerDisplayName: targetMember.displayName,
        ownerAvatarUrl: targetMember.user.displayAvatarURL({ extension: 'png', size: 128 }),
        members: [
          {
            id: targetMember.id,
            username: targetMember.user.username,
            displayName: targetMember.displayName,
            avatarUrl: targetMember.user.displayAvatarURL({ extension: 'png', size: 128 }),
          },
        ],
        memberCount: 1,
        expiresAt: durationExtraction.result.expiresAt,
        durationLabel: durationExtraction.result.durationLabel,
        updatedAt: new Date().toISOString(),
        cardVersion: 1,
      });

      await sendRoleCardReply(message, message.guild, record);
      if (iconWarningMsg) {
        await replyWithNoticeCard(message, {
          title: 'تنبيه أيقونة الرول',
          subtitle: record.name,
          message: `${iconWarningMsg}\nتم إنشاء الرول وحفظ الصورة في البطاقة فقط.`,
          tone: 'warning',
          avatarUrl: message.author.displayAvatarURL({ extension: 'png', size: 128 }),
        }).catch(() => null);
      }
    } catch (err) {
      console.error('Failed to grant role via !رول:', err);
      const info = await explainDiscordError(message.guild, err, {
        targetUserId: targetMember.id,
      });
      await replyWithNoticeCard(message, {
        title: info.title,
        subtitle: message.guild.name,
        message: info.message,
        tone: 'error',
        avatarUrl: message.author.displayAvatarURL({ extension: 'png', size: 128 }),
      }).catch(() => message.reply(`❌ **${info.title}**\n${info.message}`).catch(() => null));
    }
    } catch (outerErr) {
      console.error('Discord prefix command error:', outerErr);
      const info = await explainDiscordError(message.guild, outerErr, {
        targetUserId: message.mentions.users.first()?.id ?? null,
      });
      await replyWithNoticeCard(message, {
        title: info.title,
        subtitle: message.guild.name,
        message: info.message,
        tone: 'error',
        avatarUrl: message.author.displayAvatarURL({ extension: 'png', size: 128 }),
      }).catch(() => message.reply(`❌ **${info.title}**\n${info.message}`).catch(() => null));
    }
  });

  client.on('roleDelete', async (deletedRole) => {
    const record = findPrivateRoleById(deletedRole.guild.id, deletedRole.id);
    if (!record) return;
    await deleteVoiceRoomsLinkedToPrivateRole(
      deletedRole.guild,
      deletedRole.id,
      'تم حذف الرول الخاص من السيرفر',
    ).catch(() => null);
    messageRefs.delete(deletedRole.id);
    deletePrivateRole(deletedRole.guild.id, deletedRole.id);
  });

  // Auto-update card when a role's name, color, or icon is changed directly in Discord
  client.on('roleUpdate', async (oldRole, newRole) => {
    const record = findPrivateRoleById(newRole.guild.id, newRole.id);
    if (!record) return;
    if (
      oldRole.name === newRole.name &&
      oldRole.color === newRole.color &&
      oldRole.colors?.primaryColor === newRole.colors?.primaryColor &&
      oldRole.colors?.secondaryColor === newRole.colors?.secondaryColor &&
      oldRole.icon === newRole.icon
    ) {
      return;
    }
    const synced = await syncPrivateRoleFromDiscord(newRole.guild, newRole.id);
    if (synced) {
      await refreshTrackedRoleMessage(newRole.guild, synced);
    }
  });

  // Auto-update card when a member's roles, server display name, or avatar change
  client.on('guildMemberUpdate', async (oldMember, newMember) => {
    const oldSet = new Set(oldMember.roles.cache.keys());
    const newSet = new Set(newMember.roles.cache.keys());
    const changedRoleIds: string[] = [];

    for (const rid of newSet) {
      if (!oldSet.has(rid)) changedRoleIds.push(rid);
    }
    for (const rid of oldSet) {
      if (!newSet.has(rid)) changedRoleIds.push(rid);
    }

    for (const rid of changedRoleIds) {
      const record = findPrivateRoleById(newMember.guild.id, rid);
      if (!record) continue;
      const syncOpts = newSet.has(rid)
        ? {
            addedMember: {
              id: newMember.id,
              username: newMember.user.username,
              displayName: newMember.displayName,
              avatarUrl: newMember.user.displayAvatarURL({ extension: 'png', size: 128 }),
            },
          }
        : { removedMemberId: newMember.id };
      const synced = await syncPrivateRoleFromDiscord(newMember.guild, rid, syncOpts);
      if (synced) {
        await refreshTrackedRoleMessage(newMember.guild, synced);
      }
    }

    if (
      oldMember.displayName !== newMember.displayName ||
      oldMember.nickname !== newMember.nickname ||
      oldMember.avatar !== newMember.avatar ||
      oldMember.user.username !== newMember.user.username ||
      oldMember.user.globalName !== newMember.user.globalName
    ) {
      await syncMemberProfileAcrossGuild(newMember.guild, newMember, [
        oldMember.displayName,
        oldMember.nickname,
        oldMember.user.globalName,
        oldMember.user.username,
      ]).catch(() => null);
    }
  });

  // Propagate global Discord username / globalName / avatar changes to all tracked guilds
  client.on('userUpdate', async (oldUser, newUser) => {
    if (newUser.bot) return;
    if (
      oldUser.username === newUser.username &&
      oldUser.globalName === newUser.globalName &&
      oldUser.avatar === newUser.avatar
    ) {
      return;
    }
    for (const guild of client.guilds.cache.values()) {
      const member = await guild.members
        .fetch({ user: newUser.id, force: true })
        .catch(() => guild.members.cache.get(newUser.id) ?? null);
      if (member) {
        await syncMemberProfileAcrossGuild(guild, member, [
          oldUser.globalName,
          oldUser.username,
        ]).catch(() => null);
      }
    }
  });

  client.on('interactionCreate', async (interaction) => {
    if (!interaction.guild) return;
    const guild = interaction.guild;
    const guildCfg = getOrCreateGuildConfig(guild.id, {
      guildName: guild.name,
      guildIconUrl: guild.iconURL({ extension: 'png', size: 128 }),
      supportsDualColor: guildSupportsDualColors(guild),
    });

    try {
      // 1. Slash Commands
      if (interaction.isChatInputCommand()) {
        const cmd = interaction.commandName;

        if (cmd === 'تعيين-المانح' || cmd === 'تحديد-المانح' || cmd === 'set-granter') {
          await interaction.deferReply({ ephemeral: true });
          if (interaction.user.id !== guild.ownerId) {
            const ownerMember = await guild.members.fetch(guild.ownerId).catch(() => null);
            await replyWithNoticeCard(
              interaction,
              {
                title: 'صلاحية الأونر فقط',
                subtitle: guild.name,
                message: `عذراً، هذا الأمر مخصص لأونر السيرفر فقط (${ownerMember?.displayName || 'Owner'}).`,
                tone: 'error',
                avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
              },
              { ephemeral: true },
            );
            return;
          }
          const role =
            interaction.options.getRole('الرتبة') ?? interaction.options.getRole('role', true);
          if (role.id === guild.id) {
            await replyWithNoticeCard(
              interaction,
              {
                title: 'رتبة غير صالحة',
                subtitle: guild.name,
                message: 'لا يمكن اختيار رتبة @everyone كرتبة مانحة للرولات الخاصة.',
                tone: 'error',
                avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
              },
              { ephemeral: true },
            );
            return;
          }
          guildCfg.granterRoleId = role.id;
          guildCfg.granterRoleName = role.name;
          persistStore();
          await replyWithNoticeCard(
            interaction,
            {
              title: 'تم تعيين رتبة المنح بنجاح',
              subtitle: `الرتبة: ${role.name}`,
              message: `أصبحت رتبة ${role.name} مخولة بإنشاء ومنح وحذف الرولات الخاصة في السيرفر عبر !رول أو !حذف-رول أو /حذف-رول، وتم ربطها بالداشبورد.`,
              tone: 'success',
              avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
            },
            { ephemeral: true },
          );
          return;
        }

        if (cmd === 'تعيين-ناقل') {
          await interaction.deferReply({ ephemeral: true });
          if (interaction.user.id !== guild.ownerId) {
            const ownerMember = await guild.members.fetch(guild.ownerId).catch(() => null);
            await replyWithNoticeCard(
              interaction,
              {
                title: 'صلاحية الأونر فقط',
                subtitle: guild.name,
                message: `هذا الأمر مخصص لأونر السيرفر فقط (${ownerMember?.displayName || 'Owner'}).`,
                tone: 'error',
                avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
              },
              { ephemeral: true },
            );
            return;
          }

          const action = interaction.options.getString('الإجراء', true);
          const targetUser = interaction.options.getUser('العضو');
          const targetRole = interaction.options.getRole('الرتبة');
          guildCfg.transferAllowedUserIds ??= [];
          guildCfg.transferAllowedRoleIds ??= [];

          if (action === 'list') {
            const userNames: string[] = [];
            for (const uid of guildCfg.transferAllowedUserIds) {
              const m = await guild.members.fetch(uid).catch(() => null);
              userNames.push(m ? m.displayName : uid);
            }
            const roleNames: string[] = [];
            for (const rid of guildCfg.transferAllowedRoleIds) {
              const r = await guild.roles.fetch(rid).catch(() => null);
              roleNames.push(r ? r.name : rid);
            }
            const summaryLines = [
              'أونر السيرفر (مسموح دائماً)',
              userNames.length ? `الأشخاص المحددون: ${userNames.join('، ')}` : 'الأشخاص المحددون: لا يوجد',
              roleNames.length ? `الرتب المحددة: ${roleNames.join('، ')}` : 'الرتب المحددة: لا يوجد',
            ].join('\n');
            await replyWithNoticeCard(
              interaction,
              {
                title: 'المخولون بنقل الملكية',
                subtitle: guild.name,
                message: summaryLines,
                tone: 'info',
                avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
              },
              { ephemeral: true },
            );
            return;
          }

          if (!targetUser && !targetRole) {
            await replyWithNoticeCard(
              interaction,
              {
                title: 'حدد العضو أو الرتبة',
                subtitle: guild.name,
                message: 'يرجى اختيار العضو أو الرتبة في خيارات الأمر لإضافتها أو إزالتها من صلاحية نقل الملكية.',
                tone: 'warning',
                avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
              },
              { ephemeral: true },
            );
            return;
          }

          if (targetRole && targetRole.id === guild.id) {
            await replyWithNoticeCard(
              interaction,
              {
                title: 'رتبة غير صالحة',
                subtitle: guild.name,
                message: 'لا يمكن منح صلاحية نقل الملكية لرتبة @everyone.',
                tone: 'error',
                avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
              },
              { ephemeral: true },
            );
            return;
          }

          const changes: string[] = [];
          if (targetUser) {
            if (action === 'add') {
              if (!guildCfg.transferAllowedUserIds.includes(targetUser.id)) {
                guildCfg.transferAllowedUserIds.push(targetUser.id);
              }
              changes.push(`تمت إضافة ${targetUser.globalName || targetUser.username}`);
            } else {
              guildCfg.transferAllowedUserIds = guildCfg.transferAllowedUserIds.filter((id) => id !== targetUser.id);
              changes.push(`تمت إزالة ${targetUser.globalName || targetUser.username}`);
            }
          }
          if (targetRole) {
            if (action === 'add') {
              if (!guildCfg.transferAllowedRoleIds.includes(targetRole.id)) {
                guildCfg.transferAllowedRoleIds.push(targetRole.id);
              }
              changes.push(`تمت إضافة رتبة ${targetRole.name}`);
            } else {
              guildCfg.transferAllowedRoleIds = guildCfg.transferAllowedRoleIds.filter((id) => id !== targetRole.id);
              changes.push(`تمت إزالة رتبة ${targetRole.name}`);
            }
          }
          persistStore();
          await replyWithNoticeCard(
            interaction,
            {
              title: 'تم تحديث صلاحية نقل الملكية',
              subtitle: guild.name,
              message: changes.join(' و '),
              tone: 'success',
              avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
            },
            { ephemeral: true },
          );
          return;
        }

        if (cmd === 'سحب-رول') {
          const caller = await guild.members.fetch(interaction.user.id);
          const targetUser = interaction.options.getUser('العضو', true);
          const targetMember = await guild.members.fetch(targetUser.id).catch(() => null);

          if (caller.id !== guild.ownerId) {
            await interaction.deferReply({ ephemeral: true });
            const callerOwned = await findOrRecoverPrivateRoleByOwner(guild, interaction.user.id);
            if (
              callerOwned &&
              targetMember &&
              targetUser.id !== callerOwned.ownerId &&
              (targetMember.roles.cache.has(callerOwned.roleId) ||
                callerOwned.members.some((m) => m.id === targetUser.id))
            ) {
              const discordRole = await guild.roles.fetch(callerOwned.roleId).catch(() => null);
              if (discordRole && targetMember.roles.cache.has(discordRole.id)) {
                if (!discordRole.editable) {
                  const hierarchy = getBotHierarchyHint(guild, discordRole);
                  await replyWithNoticeCard(interaction, {
                    title: hierarchy.title,
                    subtitle: callerOwned.name,
                    message: hierarchy.message,
                    tone: 'error',
                    avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
                  });
                  return;
                }
                await targetMember.roles.remove(
                  discordRole,
                  buildVelorMemberGrantAuditReason(
                    `Private VIP Role Member Removed via /سحب-رول by ${caller.user.username}`,
                    callerOwned.ownerId,
                    targetMember.id,
                    callerOwned.expiresAt,
                  ),
                );
                const synced =
                  (await syncPrivateRoleFromDiscord(guild, callerOwned.roleId, {
                    removedMemberId: targetMember.id,
                  })) ?? callerOwned;
                await refreshTrackedRoleMessage(guild, synced);
                await replyWithNoticeCard(interaction, {
                  title: 'تمت إزالة العضو من رولك',
                  subtitle: synced.name,
                  message: `تمت إزالة ${targetMember.displayName || targetUser.username} من رول «${synced.name}» فقط مع بقاء الرول كما هو.`,
                  tone: 'success',
                  avatarUrl: targetUser.displayAvatarURL({ extension: 'png', size: 128 }),
                });
                return;
              }
            }

            const ownerMember = await guild.members.fetch(guild.ownerId).catch(() => null);
            await replyWithNoticeCard(interaction, {
              title: 'صلاحية الأونر فقط',
              subtitle: guild.name,
              message: `عذراً، سحب وحذف الرولات الخاصة للناس مخصص لأونر السيرفر فقط (${ownerMember?.displayName || 'المالك'})، والمانح مصرح له بالمنح والإنشاء فقط.`,
              tone: 'error',
              avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
            });
            return;
          }

          await interaction.deferReply();
          const callerOwned = await findOrRecoverPrivateRoleByOwner(guild, interaction.user.id);
          if (
            callerOwned &&
            targetMember &&
            targetUser.id !== callerOwned.ownerId &&
            (targetMember.roles.cache.has(callerOwned.roleId) ||
              callerOwned.members.some((m) => m.id === targetUser.id))
          ) {
            const discordRole = await guild.roles.fetch(callerOwned.roleId).catch(() => null);
            if (discordRole && targetMember.roles.cache.has(discordRole.id)) {
              if (!discordRole.editable) {
                const hierarchy = getBotHierarchyHint(guild, discordRole);
                await replyWithNoticeCard(interaction, {
                  title: hierarchy.title,
                  subtitle: callerOwned.name,
                  message: hierarchy.message,
                  tone: 'error',
                  avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
                });
                return;
              }
              await targetMember.roles.remove(
                discordRole,
                buildVelorMemberGrantAuditReason(
                  `Private VIP Role Member Removed via /سحب-رول by ${caller.user.username}`,
                  callerOwned.ownerId,
                  targetMember.id,
                  callerOwned.expiresAt,
                ),
              );
              const synced =
                (await syncPrivateRoleFromDiscord(guild, callerOwned.roleId, {
                  removedMemberId: targetMember.id,
                })) ?? callerOwned;
              await refreshTrackedRoleMessage(guild, synced);
              await replyWithNoticeCard(interaction, {
                title: 'تمت إزالة العضو من رولك',
                subtitle: synced.name,
                message: `تمت إزالة ${targetMember.displayName || targetUser.username} من رول «${synced.name}» فقط مع بقاء الرول كما هو.`,
                tone: 'success',
                avatarUrl: targetUser.displayAvatarURL({ extension: 'png', size: 128 }),
              });
              return;
            }
          }

          const ownedRole = await findOrRecoverPrivateRoleByOwner(guild, targetUser.id);
          if (!ownedRole) {
            const heldRole = await findHeldNonOwnedPrivateRole(guild, targetUser.id);
            await replyWithNoticeCard(interaction, {
              title: 'لا يوجد رول خاص للسحب',
              subtitle: targetMember?.displayName || targetUser.username,
              message: heldRole
                ? `العضو ${targetMember?.displayName || targetUser.username} لا يملك رولاً باسمه (هو فقط عضو في رول «${heldRole.name}» المملوك لـ ${heldRole.ownerDisplayName || heldRole.ownerUsername}).\nلإزالته من الرول فقط استخدم زر «إزالة عضو» في بطاقة !رولي.`
                : `العضو ${targetMember?.displayName || targetUser.username} لا يمتلك رولاً خاصاً مسجلاً باسمه حالياً.`,
              tone: 'info',
              avatarUrl: targetUser.displayAvatarURL({ extension: 'png', size: 128 }),
            });
            return;
          }

          const ownedDiscordRole = await guild.roles.fetch(ownedRole.roleId).catch(() => null);
          if (ownedDiscordRole && !ownedDiscordRole.editable) {
            const hierarchy = getBotHierarchyHint(guild, ownedDiscordRole);
            await replyWithNoticeCard(interaction, {
              title: hierarchy.title,
              subtitle: ownedRole.name,
              message: hierarchy.message,
              tone: 'error',
              avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
            });
            return;
          }

          await revokePrivateRoleFromGuild(
            guild,
            ownedRole,
            `Private VIP role revoked via /سحب-رول by ${interaction.user.username}`,
          );
          await replyWithNoticeCard(interaction, {
            title: 'تم سحب الرول الخاص بنجاح',
            subtitle: ownedRole.name,
            message: `تم سحب وحذف رول «${ownedRole.name}» من ${targetMember?.displayName || targetUser.username} بنجاح.`,
            tone: 'success',
            avatarUrl: targetUser.displayAvatarURL({ extension: 'png', size: 128 }),
          });
          return;
        }

        if (cmd === 'حذف-رول') {
          const caller = await guild.members.fetch(interaction.user.id);
          if (!hasGrantPermission(caller, guildCfg.granterRoleId)) {
            await interaction.deferReply({ ephemeral: true });
            const hintMsg = guildCfg.granterRoleName
              ? `عذراً، خيار حذف الرول مخصص للمانحين (${guildCfg.granterRoleName}) وأونر السيرفر فقط.`
              : 'عذراً، خيار حذف الرول مخصص للمانحين وأونر السيرفر فقط بعد تعيين رتبة المنح.';
            await replyWithNoticeCard(
              interaction,
              {
                title: 'مخصص للمانحين فقط',
                subtitle: guild.name,
                message: hintMsg,
                tone: 'error',
                avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
              },
              { ephemeral: true },
            );
            return;
          }

          await interaction.deferReply();
          const targetUser = interaction.options.getUser('العضو');
          const targetRoleOpt = interaction.options.getRole('الرول');

          if (!targetUser && !targetRoleOpt) {
            await replyWithNoticeCard(interaction, {
              title: 'حدد العضو أو الرول',
              subtitle: guild.name,
              message: 'يرجى اختيار العضو مالك الرول أو اختيار الرول الخاص المراد حذفه.',
              tone: 'warning',
              avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
            });
            return;
          }

          if (targetRoleOpt) {
            const discordRole = await guild.roles.fetch(targetRoleOpt.id).catch(() => null);
            if (!discordRole) {
              await replyWithNoticeCard(interaction, {
                title: 'تعذر العثور على الرول',
                subtitle: guild.name,
                message: 'لم يتم العثور على الرول المحدد داخل السيرفر.',
                tone: 'error',
                avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
              });
              return;
            }
            if (
              discordRole.id === guild.id ||
              discordRole.managed ||
              discordRole.id === guildCfg.granterRoleId
            ) {
              await replyWithNoticeCard(interaction, {
                title: 'لا يمكن حذف هذا الرول',
                subtitle: discordRole.name,
                message: 'لا يمكن حذف رول الإدارة أو رتبة المنح أو الرولات المدارة تلقائياً.',
                tone: 'error',
                avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
              });
              return;
            }
            if (!discordRole.editable) {
              const hierarchy = getBotHierarchyHint(guild, discordRole);
              await replyWithNoticeCard(interaction, {
                title: hierarchy.title,
                subtitle: discordRole.name,
                message: hierarchy.message,
                tone: 'error',
                avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
              });
              return;
            }

            const trackedRecord =
              findPrivateRoleById(guild.id, discordRole.id) ??
              (await recoverPrivateRoleForInteraction(guild, discordRole.id));
            if (!trackedRecord) {
              if (caller.id === guild.ownerId) {
                const delRes = await deleteSingleServerRole(
                  guild,
                  discordRole.id,
                  `Role deleted via /حذف-رول by server owner ${interaction.user.username}`,
                );
                if (!delRes.ok) {
                  await replyWithNoticeCard(interaction, {
                    title: 'تعذر حذف الرول',
                    subtitle: discordRole.name,
                    message: delRes.error || 'تعذر حذف الرول المحدد.',
                    tone: 'error',
                    avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
                  });
                  return;
                }
                await replyWithNoticeCard(interaction, {
                  title: 'تم حذف الرول بنجاح',
                  subtitle: discordRole.name,
                  message: `تم حذف رول «${discordRole.name}» من السيرفر بنجاح.`,
                  tone: 'success',
                  avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
                });
                return;
              }
              await replyWithNoticeCard(interaction, {
                title: 'يمكن حذف الرولات الخاصة فقط',
                subtitle: discordRole.name,
                message: `رول «${discordRole.name}» ليس رولاً خاصاً مسجلاً — يقتصر حذف المانحين على الرولات الخاصة فقط.`,
                tone: 'error',
                avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
              });
              return;
            }

            await revokePrivateRoleFromGuild(
              guild,
              trackedRecord,
              `Private VIP role deleted via /حذف-رول by ${interaction.user.username}`,
            );
            await replyWithNoticeCard(interaction, {
              title: 'تم حذف الرول الخاص بنجاح',
              subtitle: trackedRecord.name,
              message: `تم حذف رول «${trackedRecord.name}» الخاص بـ ${trackedRecord.ownerDisplayName || trackedRecord.ownerUsername} من السيرفر بنجاح.`,
              tone: 'success',
              avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
            });
            return;
          }

          const resolvedUser = targetUser!;
          const targetMember = await guild.members
            .fetch({ user: resolvedUser.id, force: true })
            .catch(() => null);
          const ownedRole = await findOrRecoverPrivateRoleByOwner(guild, resolvedUser.id);
          if (!ownedRole) {
            const liveTargetName =
              targetMember?.displayName || resolvedUser.globalName || resolvedUser.username;
            await replyWithNoticeCard(interaction, {
              title: 'لا يوجد رول خاص للحذف',
              subtitle: liveTargetName,
              message: `العضو ${liveTargetName} لا يمتلك رولاً خاصاً مسجلاً باسمه حالياً.`,
              tone: 'info',
              avatarUrl: resolvedUser.displayAvatarURL({ extension: 'png', size: 128 }),
            });
            return;
          }

          const ownedDiscordRole = await guild.roles.fetch(ownedRole.roleId).catch(() => null);
          if (ownedDiscordRole && !ownedDiscordRole.editable) {
            const hierarchy = getBotHierarchyHint(guild, ownedDiscordRole);
            await replyWithNoticeCard(interaction, {
              title: hierarchy.title,
              subtitle: ownedRole.name,
              message: hierarchy.message,
              tone: 'error',
              avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
            });
            return;
          }

          await revokePrivateRoleFromGuild(
            guild,
            ownedRole,
            `Private VIP role deleted via /حذف-رول by ${interaction.user.username}`,
          );
          await replyWithNoticeCard(interaction, {
            title: 'تم حذف الرول الخاص بنجاح',
            subtitle: ownedRole.name,
            message: `تم حذف رول «${ownedRole.name}» من ${targetMember?.displayName || resolvedUser.globalName || resolvedUser.username} بنجاح.`,
            tone: 'success',
            avatarUrl: resolvedUser.displayAvatarURL({ extension: 'png', size: 128 }),
          });
          return;
        }

        if (cmd === 'نقل-ملكية') {
          const caller = await guild.members.fetch(interaction.user.id);
          if (!hasTransferPermission(caller, guildCfg)) {
            await interaction.deferReply({ ephemeral: true });
            await replyWithNoticeCard(
              interaction,
              {
                title: 'غير مصرح لك بنقل الملكية',
                subtitle: guild.name,
                message: 'أمر نقل ملكية الرول مخصص لأونر السيرفر والأشخاص المحددين لنقل الملكية فقط.',
                tone: 'error',
                avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
              },
              { ephemeral: true },
            );
            return;
          }

          await interaction.deferReply();
          const fromUser = interaction.options.getUser('المالك-الحالي', true);
          const toUser = interaction.options.getUser('المالك-الجديد', true);
          if (toUser.bot) {
            await replyWithNoticeCard(interaction, {
              title: 'إجراء غير متاح للبوتات',
              subtitle: toUser.username,
              message: 'لا يمكن نقل ملكية رول خاص إلى حساب بوت.',
              tone: 'error',
              avatarUrl: toUser.displayAvatarURL({ extension: 'png', size: 128 }),
            });
            return;
          }
          if (fromUser.id === toUser.id) {
            await replyWithNoticeCard(interaction, {
              title: 'نفس العضو',
              subtitle: fromUser.username,
              message: 'المالك الحالي والمالك الجديد متطابقان.',
              tone: 'warning',
              avatarUrl: fromUser.displayAvatarURL({ extension: 'png', size: 128 }),
            });
            return;
          }

          const fromMember = await guild.members.fetch({ user: fromUser.id, force: true }).catch(() => null);
          const toMember = await guild.members.fetch({ user: toUser.id, force: true }).catch(() => null);
          if (!fromMember || !toMember) {
            await replyWithNoticeCard(interaction, {
              title: 'تعذر العثور على أحد العضوين',
              subtitle: guild.name,
              message: 'تأكد من وجود المالك الحالي والمالك الجديد داخل السيرفر.',
              tone: 'error',
              avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
            });
            return;
          }

          const sourceRole = await findOrRecoverPrivateRoleByOwner(guild, fromMember.id);
          if (!sourceRole) {
            await replyWithNoticeCard(interaction, {
              title: 'لا يوجد رول للنقل',
              subtitle: fromMember.displayName,
              message: `العضو ${fromMember.displayName} لا يمتلك رولاً خاصاً لنقل ملكيته.`,
              tone: 'error',
              avatarUrl: fromUser.displayAvatarURL({ extension: 'png', size: 128 }),
            });
            return;
          }

          const targetExisting = await findOrRecoverPrivateRoleByOwner(guild, toMember.id);
          if (targetExisting) {
            await syncMemberProfileAcrossGuild(guild, toMember, [
              targetExisting.ownerDisplayName,
              targetExisting.ownerUsername,
            ]).catch(() => null);
            const refreshedTarget =
              findPrivateRoleById(guild.id, targetExisting.roleId) ?? targetExisting;
            const targetDiscordRole = await guild.roles
              .fetch(refreshedTarget.roleId)
              .catch(() => null);
            if (targetDiscordRole) {
              const liveToName = (
                toMember.displayName ||
                toMember.user.globalName ||
                toUser.username
              ).trim();
              await replyWithNoticeCard(interaction, {
                title: 'لديه رول خاص بالفعل',
                subtitle: liveToName,
                message: `لا يمكن نقل الملكية لأن العضو ${liveToName} لديه رول خاص بالفعل:\n«${refreshedTarget.name}»\nاسحب روله أولاً أو اختر عضواً آخر.`,
                tone: 'warning',
                avatarUrl: toUser.displayAvatarURL({ extension: 'png', size: 128 }),
              });
              return;
            }
          }

          const discordRole = await guild.roles.fetch(sourceRole.roleId).catch(() => null);
          if (!discordRole) {
            await replyWithNoticeCard(interaction, {
              title: 'تعذر العثور على الرول',
              subtitle: sourceRole.name,
              message: 'لم يتم العثور على الرول داخل إعدادات السيرفر.',
              tone: 'error',
              avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
            });
            return;
          }
          if (!discordRole.editable) {
            const hierarchy = getBotHierarchyHint(guild, discordRole);
            await replyWithNoticeCard(interaction, {
              title: hierarchy.title,
              subtitle: sourceRole.name,
              message: hierarchy.message,
              tone: 'error',
              avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
            });
            return;
          }

          const transferAuditReason = buildVelorAuditReason(
            `Private VIP role transferred via /نقل-ملكية from ${fromMember.user.username} to ${toMember.user.username}`,
            toMember.id,
            sourceRole.expiresAt,
          );
          if (!toMember.roles.cache.has(discordRole.id)) {
            await toMember.roles.add(discordRole, transferAuditReason);
          } else {
            await discordRole.edit({ name: discordRole.name, reason: transferAuditReason }).catch(() => null);
          }
          await fromMember.roles.remove(discordRole, transferAuditReason).catch(() => null);

          const transferred = upsertPrivateRole({
            ...sourceRole,
            ownerId: toMember.id,
            ownerUsername: toMember.user.username,
            ownerDisplayName: toMember.displayName,
            ownerAvatarUrl: toMember.user.displayAvatarURL({ extension: 'png', size: 128 }),
          });
          const synced = (await syncPrivateRoleFromDiscord(guild, transferred.roleId)) ?? transferred;
          await refreshTrackedRoleMessage(guild, synced);
          await replyWithNoticeCard(interaction, {
            title: 'تم نقل ملكية الرول بنجاح',
            subtitle: synced.name,
            message: `تم نقل ملكية رول «${synced.name}» من ${fromMember.displayName} إلى ${toMember.displayName} بنجاح.`,
            tone: 'success',
            avatarUrl: toMember.user.displayAvatarURL({ extension: 'png', size: 128 }),
          });
          return;
        }

        if (cmd === 'الرولات') {
          await interaction.deferReply();
          await autoRecoverGuildPrivateRoles(guild);
          const liveRoles = await guild.roles.fetch().catch(() => guild.roles.cache);
          const guildCfg = getOrCreateGuildConfig(guild.id, {
            guildName: guild.name,
            guildIconUrl: guild.iconURL({ extension: 'png', size: 128 }),
            supportsDualColor: guildSupportsDualColors(guild),
          });
          for (const rid of Object.keys(guildCfg.privateRoles)) {
            if (liveRoles && !liveRoles.has(rid)) {
              deletePrivateRole(guild.id, rid);
              messageRefs.delete(rid);
            }
          }
          const rolesList = Object.values(guildCfg.privateRoles).sort(
            (a, b) => b.memberCount - a.memberCount,
          );
          const png = await renderActiveRolesListCardPng(
            guild.name,
            rolesList,
            guild.iconURL({ extension: 'png', size: 128 }),
          );
          await interaction.editReply({
            content: '',
            files: [new AttachmentBuilder(png, { name: 'velor-active-roles.png' })],
          });
          return;
        }

        if (cmd === 'إعداد-الرومات') {
          if (interaction.user.id !== guild.ownerId) {
            await interaction.deferReply({ ephemeral: true });
            const ownerMember = await guild.members.fetch(guild.ownerId).catch(() => null);
            await replyWithNoticeCard(
              interaction,
              {
                title: 'صلاحية الأونر فقط',
                subtitle: guild.name,
                message: `إعداد نظام الرومات الصوتية متاح لأونر السيرفر فقط (${ownerMember?.displayName || 'المالك'}).`,
                tone: 'error',
                avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
              },
              { ephemeral: true },
            );
            return;
          }

          await interaction.deferReply({ ephemeral: true });
          const selectedRoom = interaction.options.getChannel('الروم');
          const hubName = interaction.options.getString('اسم-الإنشاء') || undefined;
          const categoryName = interaction.options.getString('اسم-القسم') || undefined;
          const nameTemplate = interaction.options.getString('قالب-الاسم') || undefined;
          const lockChatOpt = interaction.options.getBoolean('قفل-الشات');

          const setupRes = await setupOrRefreshVoicePanel(guild, {
            hubChannelId: selectedRoom ? selectedRoom.id : undefined,
            categoryId:
              selectedRoom && 'parentId' in selectedRoom ? (selectedRoom.parentId ?? null) : undefined,
            hubName,
            categoryName,
            nameTemplate,
            lockChatByDefault: lockChatOpt === null ? undefined : lockChatOpt,
            autoCreateMissing: selectedRoom ? false : true,
          });
          if (!setupRes.ok) {
            await replyWithNoticeCard(interaction, {
              title: 'تعذر إعداد الرومات الصوتية',
              subtitle: guild.name,
              message: setupRes.error || 'تأكد من منح البوت صلاحية Manage Channels.',
              tone: 'error',
              avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
            });
            return;
          }
          await replyWithNoticeCard(interaction, {
            title: selectedRoom ? 'تم تحديد الروم الأساسي بنجاح' : 'تم تجهيز نظام الرومات الصوتية',
            subtitle: guild.name,
            message: `الروم الأساسي: «${setupRes.hubChannelName}»\nعند دخول أي عضو إليه، يُنشأ رومه الخاص تحته مباشرة وتُرسل داخله لوحة التحكم التلقائية وتُجدَّد كل دقيقة.`,
            tone: 'success',
            badgeText: 'تحكم الروم',
            avatarUrl: guild.iconURL({ extension: 'png', size: 128 }),
          });
          return;
        }

        if (cmd === 'حذف-كل-الرولات') {
          if (interaction.user.id !== guild.ownerId) {
            await interaction.deferReply({ ephemeral: true });
            const ownerMember = await guild.members.fetch(guild.ownerId).catch(() => null);
            await replyWithNoticeCard(
              interaction,
              {
                title: 'صلاحية الأونر فقط',
                subtitle: guild.name,
                message: `عذراً، حذف كل رولات السيرفر متاح لأونر السيرفر فقط (${ownerMember?.displayName || 'المالك'}).`,
                tone: 'error',
                avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
              },
              { ephemeral: true },
            );
            return;
          }

          await interaction.deferReply();
          const roles = await guild.roles.fetch();
          const deletableCount = roles.filter((r) => r.id !== guild.id && !r.managed && r.editable).size;
          const png = await renderNoticeCardPng({
            title: 'تأكيد حذف كل رولات السيرفر',
            subtitle: guild.name,
            message: `سيتم حذف ${deletableCount} رول من السيرفر بشكل نهائي، مع الإبقاء على كافة إعدادات البوت وفلتر الأسماء وصلاحيات النقل. هل أنت متأكد؟`,
            tone: 'warning',
            avatarUrl: guild.iconURL({ extension: 'png', size: 128 }),
          });
          const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
            new ButtonBuilder()
              .setCustomId(`guild_wipe_confirm:${guild.ownerId}`)
              .setLabel('تأكيد حذف كل الرولات')
              .setStyle(ButtonStyle.Danger),
            new ButtonBuilder()
              .setCustomId(`guild_wipe_cancel:${guild.ownerId}`)
              .setLabel('إلغاء')
              .setStyle(ButtonStyle.Secondary),
          );
          await interaction.editReply({
            files: [new AttachmentBuilder(png, { name: 'confirm-wipe-roles.png' })],
            components: [row],
          });
          return;
        }

        if (cmd === 'رول' || cmd === 'إنشاء-رول' || cmd === 'create-private-role') {
          const caller = await guild.members.fetch(interaction.user.id);
          if (!hasGrantPermission(caller, guildCfg.granterRoleId)) {
            await interaction.deferReply({ ephemeral: true });
            const hintMsg = guildCfg.granterRoleName
              ? `عذراً، إنشاء الرولات الخاصة مخصص لحاملي رتبة المنح (${guildCfg.granterRoleName}) وأونر السيرفر فقط.`
              : 'عذراً، هذا الأمر مخصص لأونر السيرفر أو لحاملي رتبة المنح بعد تعيينها بأمر /تعيين-المانح.';
            await replyWithNoticeCard(
              interaction,
              {
                title: 'غير مصرح لك بالمنح',
                subtitle: guild.name,
                message: hintMsg,
                tone: 'error',
                avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
              },
              { ephemeral: true },
            );
            return;
          }

          await interaction.deferReply();
          const ownerUser =
            interaction.options.getUser('المالك') ?? interaction.options.getUser('owner', true);
          if (ownerUser.bot) {
            await replyWithNoticeCard(interaction, {
              title: 'إجراء غير متاح للبوتات',
              subtitle: ownerUser.username,
              message: 'لا يمكن إنشاء أو منح رول خاص لحسابات البوتات.',
              tone: 'error',
              avatarUrl: ownerUser.displayAvatarURL({ extension: 'png', size: 128 }),
            });
            return;
          }

          const durationInput =
            interaction.options.getString('المدة') ??
            interaction.options.getString('duration') ??
            '';
          const parsedDuration = parseRoleDuration(durationInput);
          if (!parsedDuration.valid) {
            await replyWithNoticeCard(interaction, {
              title: 'صيغة المدة غير صحيحة',
              subtitle: ownerUser.globalName || ownerUser.username,
              message: parsedDuration.error || 'لازم تكتب مدة صالحة مثل: 30m، 30d، 1mm، أو 0 للدائم.',
              tone: 'error',
              avatarUrl: ownerUser.displayAvatarURL({ extension: 'png', size: 128 }),
            });
            return;
          }

          const ownerMember = await guild.members.fetch({ user: ownerUser.id, force: true });
          const providedName = (
            interaction.options.getString('الاسم') ?? interaction.options.getString('name')
          )?.trim();
          if (providedName) {
            const nameCheck = validateGuildRoleName(guild, guildCfg, providedName);
            if (!nameCheck.allowed) {
              await replyWithNoticeCard(interaction, {
                title: 'اسم الرول غير مسموح',
                subtitle: providedName,
                message: nameCheck.reason || 'هذا الاسم محظور أو مقلد لرتب الإدارة.',
                tone: 'error',
                avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
              });
              return;
            }
          }

          const existingOwned = await findOrRecoverPrivateRoleByOwner(guild, ownerUser.id);
          if (existingOwned) {
            await syncMemberProfileAcrossGuild(guild, ownerMember, [
              existingOwned.ownerDisplayName,
              existingOwned.ownerUsername,
            ]).catch(() => null);
            const refreshedOwned =
              findPrivateRoleById(guild.id, existingOwned.roleId) ?? existingOwned;
            const existingDiscordRole = await guild.roles.fetch(refreshedOwned.roleId).catch(() => null);
            if (existingDiscordRole) {
              const liveOwnerName = (
                ownerMember.displayName ||
                ownerMember.user.globalName ||
                ownerUser.username
              ).trim();
              await replyWithNoticeCard(interaction, {
                title: 'عنده رول خاص بالفعل',
                subtitle: liveOwnerName,
                message: `العضو ${liveOwnerName} يمتلك رولاً خاصاً بالفعل:\n«${refreshedOwned.name}»\nاسحب روله أولاً أو استخدم أمر النقل.`,
                tone: 'warning',
                avatarUrl: ownerUser.displayAvatarURL({ extension: 'png', size: 128 }),
              });
              return;
            }
          }

          const ownerDefaultName = (
            ownerMember.displayName ||
            ownerUser.globalName ||
            ownerUser.username
          ).trim();
          const roleName = (providedName || `role of ${ownerDefaultName}`).slice(0, 80);
          const colorInput =
            interaction.options.getString('اللون') ??
            interaction.options.getString('color') ??
            '#4F8BFF';
          const imageAttachment =
            interaction.options.getAttachment('الصورة') ??
            interaction.options.getAttachment('image');
          const iconInput =
            interaction.options.getString('رابط-الصورة') ??
            interaction.options.getString('icon');

          const parsedColor = parseRoleColorInput(colorInput);
          if (!parsedColor.valid) {
            await replyWithNoticeCard(interaction, {
              title: 'لون غير صالح',
              subtitle: roleName,
              message: parsedColor.error || 'صيغة اللون المدخلة غير صالحة.',
              tone: 'error',
              avatarUrl: ownerUser.displayAvatarURL({ extension: 'png', size: 128 }),
            });
            return;
          }
          const primaryHex = parsedColor.primaryHex;
          const secondaryHex = parsedColor.secondaryHex;
          if (secondaryHex && !guildSupportsDualColors(guild)) {
            await replyWithNoticeCard(interaction, {
              title: 'السيرفر لا يدعم اللونين',
              subtitle: `اللون المطلوب: ${parsedColor.labelAr}`,
              message: DUAL_COLOR_UNSUPPORTED_ERROR,
              tone: 'warning',
              avatarUrl: ownerUser.displayAvatarURL({ extension: 'png', size: 128 }),
            });
            return;
          }
          const rawPrimaryInt = hexToInt(primaryHex);
          const safePrimaryInt = rawPrimaryInt === 0 ? 0x010101 : rawPrimaryInt;

          const roleAuditReason = buildVelorAuditReason(
            `Private VIP Role (${parsedDuration.durationLabel}) owned by ${ownerUser.username}`,
            ownerUser.id,
            parsedDuration.expiresAt,
          );
          const createdRole = await guild.roles.create({
            name: roleName,
            colors: { primaryColor: safePrimaryInt },
            reason: roleAuditReason,
          });
          await ensurePrivateRoleColorPriority(guild, createdRole);

          if (secondaryHex) {
            const { usedDualColor } = await applyDiscordRoleColor(
              guild,
              createdRole,
              primaryHex,
              secondaryHex,
            );
            if (!usedDualColor) {
              await createdRole.delete('Guild does not support dual role colors').catch(() => null);
              await replyWithNoticeCard(interaction, {
                title: 'السيرفر لا يدعم اللونين',
                subtitle: `اللون المطلوب: ${parsedColor.labelAr}`,
                message: DUAL_COLOR_UNSUPPORTED_ERROR,
                tone: 'warning',
                avatarUrl: ownerUser.displayAvatarURL({ extension: 'png', size: 128 }),
              });
              return;
            }
          }

          let finalIconUrl: string | null = null;
          let iconWarningMsg: string | null = null;
          if (imageAttachment) {
            const saved = await downloadDiscordAttachmentSafe(imageAttachment.url);
            if (saved) {
              const iconRes = await applyDiscordRoleIconDetailed(
                createdRole,
                saved.buffer,
                saved.iconUrl,
              );
              finalIconUrl = iconRes.iconUrl ?? saved.iconUrl;
              if (!iconRes.ok) {
                iconWarningMsg = iconRes.errorMessage ?? null;
              }
            } else {
              iconWarningMsg =
                'تعذر قراءة الصورة المرفقة؛ تأكد أنها PNG أو JPG أو WEBP وبحجم أقل من 3 ميجابايت.';
            }
          } else if (iconInput && isSafeImageUrl(iconInput)) {
            const iconRes = await applyDiscordRoleIconDetailed(createdRole, iconInput, iconInput);
            finalIconUrl = iconRes.iconUrl;
            if (!iconRes.ok) {
              iconWarningMsg = iconRes.errorMessage ?? null;
            }
          }

          await ownerMember.roles.add(createdRole, roleAuditReason);

          const record = upsertPrivateRole({
            roleId: createdRole.id,
            guildId: guild.id,
            name: createdRole.name,
            primaryColor: primaryHex,
            secondaryColor: secondaryHex,
            colorLabel: parsedColor.valid ? parsedColor.labelAr : primaryHex,
            iconUrl: finalIconUrl,
            ownerId: ownerUser.id,
            ownerUsername: ownerUser.username,
            ownerDisplayName: ownerMember.displayName,
            ownerAvatarUrl: ownerUser.displayAvatarURL({ extension: 'png', size: 128 }),
            members: [
              {
                id: ownerMember.id,
                username: ownerUser.username,
                displayName: ownerMember.displayName,
                avatarUrl: ownerUser.displayAvatarURL({ extension: 'png', size: 128 }),
              },
            ],
            memberCount: 1,
            expiresAt: parsedDuration.expiresAt,
            durationLabel: parsedDuration.durationLabel,
            updatedAt: new Date().toISOString(),
            cardVersion: 1,
          });

          await sendRoleCardReply(interaction, guild, record);
          if (iconWarningMsg) {
            const warnPng = await renderNoticeCardPng({
              title: 'تنبيه أيقونة الرول',
              subtitle: record.name,
              message: `${iconWarningMsg}\nتم إنشاء الرول بنجاح${finalIconUrl ? ' مع حفظ الصورة داخل البطاقة' : ''}.`,
              tone: 'warning',
              avatarUrl: ownerUser.displayAvatarURL({ extension: 'png', size: 128 }),
            });
            await interaction
              .followUp({
                files: [new AttachmentBuilder(warnPng, { name: 'velor-icon-warning.png' })],
                ephemeral: true,
              })
              .catch(() => null);
          }
          return;
        }

        if (cmd === 'ربط-رول' || cmd === 'link-private-role') {
          if (interaction.user.id !== guild.ownerId) {
            await interaction.deferReply({ ephemeral: true });
            const ownerMember = await guild.members.fetch(guild.ownerId).catch(() => null);
            await replyWithNoticeCard(
              interaction,
              {
                title: 'صلاحية الأونر فقط',
                subtitle: guild.name,
                message: `عذراً، ربط الرولات الخاصة مخصص لأونر السيرفر فقط (${ownerMember?.displayName || 'المالك'})، والمانح مصرح له بالمنح والإنشاء فقط.`,
                tone: 'error',
                avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
              },
              { ephemeral: true },
            );
            return;
          }

          await interaction.deferReply();
          const targetRole =
            interaction.options.getRole('الرول') ?? interaction.options.getRole('role', true);
          const ownerUser =
            interaction.options.getUser('المالك') ?? interaction.options.getUser('owner', true);
          if (ownerUser.bot) {
            await replyWithNoticeCard(interaction, {
              title: 'إجراء غير متاح للبوتات',
              subtitle: ownerUser.username,
              message: 'لا يمكن ربط رول خاص بحساب بوت.',
              tone: 'error',
              avatarUrl: ownerUser.displayAvatarURL({ extension: 'png', size: 128 }),
            });
            return;
          }
          const fullRole = await guild.roles.fetch(targetRole.id);
          if (!fullRole) {
            await replyWithNoticeCard(interaction, {
              title: 'تعذر العثور على الرول',
              subtitle: guild.name,
              message: 'لم يتم العثور على الرول المحدد داخل السيرفر.',
              tone: 'error',
              avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
            });
            return;
          }
          if (!fullRole.editable) {
            const hierarchy = getBotHierarchyHint(guild, fullRole);
            await replyWithNoticeCard(interaction, {
              title: hierarchy.title,
              subtitle: fullRole.name,
              message: hierarchy.message,
              tone: 'error',
              avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
            });
            return;
          }

          const ownerMember = await guild.members.fetch({ user: ownerUser.id, force: true }).catch(() => null);
          if (!ownerMember) {
            await replyWithNoticeCard(interaction, {
              title: 'تعذر العثور على العضو',
              subtitle: guild.name,
              message: 'تأكد من وجود العضو المختار داخل السيرفر.',
              tone: 'error',
              avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
            });
            return;
          }

          const existingOwned = await findOrRecoverPrivateRoleByOwner(guild, ownerUser.id);
          if (existingOwned) {
            await syncMemberProfileAcrossGuild(guild, ownerMember, [
              existingOwned.ownerDisplayName,
              existingOwned.ownerUsername,
            ]).catch(() => null);
            const refreshedOwned =
              findPrivateRoleById(guild.id, existingOwned.roleId) ?? existingOwned;
            const existingDiscordRole = await guild.roles
              .fetch(refreshedOwned.roleId)
              .catch(() => null);
            if (existingDiscordRole) {
              const liveOwnerName = (
                ownerMember.displayName ||
                ownerMember.user.globalName ||
                ownerUser.username
              ).trim();
              await replyWithNoticeCard(interaction, {
                title: 'لديه رول خاص بالفعل',
                subtitle: liveOwnerName,
                message: `لا يمكن ربط الرول لأن العضو ${liveOwnerName} لديه رول خاص بالفعل:\n«${refreshedOwned.name}»\nاسحب روله أولاً أو اختر عضواً آخر.`,
                tone: 'warning',
                avatarUrl: ownerUser.displayAvatarURL({ extension: 'png', size: 128 }),
              });
              return;
            }
          }

          const trackedRole = findPrivateRoleById(guild.id, fullRole.id);
          if (trackedRole && trackedRole.ownerId !== ownerUser.id) {
            await replyWithNoticeCard(interaction, {
              title: 'الرول مملوك لعضو آخر',
              subtitle: fullRole.name,
              message: `لا يمكن ربط رول «${fullRole.name}» لأنه مسجل بالفعل كرول خاص لـ ${trackedRole.ownerDisplayName || trackedRole.ownerUsername}. استخدم أمر النقل بدلاً من الربط.`,
              tone: 'warning',
              avatarUrl: ownerUser.displayAvatarURL({ extension: 'png', size: 128 }),
            });
            return;
          }
          const linkAuditReason = buildVelorAuditReason(
            `Private VIP role linked via /ربط-رول to ${ownerUser.username}`,
            ownerUser.id,
            null,
          );
          if (!ownerMember.roles.cache.has(fullRole.id)) {
            await ownerMember.roles.add(fullRole, linkAuditReason);
          } else {
            await fullRole.edit({ name: fullRole.name, reason: linkAuditReason }).catch(() => null);
          }
          await ensurePrivateRoleColorPriority(guild, fullRole);

          const primaryColorInt = fullRole.colors?.primaryColor ?? fullRole.color;
          const secondaryColorInt = fullRole.colors?.secondaryColor ?? null;
          const colorHex = primaryColorInt ? intToHex(primaryColorInt) : '#4F8BFF';
          const secondaryHex = secondaryColorInt && secondaryColorInt !== 0 ? intToHex(secondaryColorInt) : null;
          const record = upsertPrivateRole({
            roleId: fullRole.id,
            guildId: guild.id,
            name: fullRole.name,
            primaryColor: colorHex,
            secondaryColor: secondaryHex,
            colorLabel: secondaryHex ? `${colorHex} + ${secondaryHex}` : colorHex,
            iconUrl: fullRole.iconURL({ extension: 'png', size: 256 }),
            ownerId: ownerUser.id,
            ownerUsername: ownerUser.username,
            ownerDisplayName: ownerMember.displayName,
            ownerAvatarUrl: ownerUser.displayAvatarURL({ extension: 'png', size: 128 }),
            members: fullRole.members.map((m) => ({
              id: m.id,
              username: m.user.username,
              displayName: m.displayName,
              avatarUrl: m.user.displayAvatarURL({ extension: 'png', size: 128 }),
            })),
            memberCount: Math.max(1, fullRole.members.size),
            updatedAt: new Date().toISOString(),
            cardVersion: 1,
          });

          await sendRoleCardReply(interaction, guild, record);
          return;
        }

        if (cmd === 'رولي' || cmd === 'my-role') {
          await interaction.deferReply();
          const targetUser = interaction.options.getUser('العضو');
          if (targetUser && targetUser.id !== interaction.user.id) {
            const targetMember = await guild.members
              .fetch({ user: targetUser.id, force: true })
              .catch(() => null);
            const targetRole = await findOrRecoverPrivateRoleByOwner(guild, targetUser.id);
            if (!targetRole) {
              const liveTargetName =
                targetMember?.displayName || targetUser.globalName || targetUser.username;
              await replyWithNoticeCard(interaction, {
                title: 'لا يوجد رول خاص',
                subtitle: liveTargetName,
                message: `العضو ${liveTargetName} لا يمتلك رولاً خاصاً مسجلاً باسمه حالياً في هذا السيرفر.`,
                tone: 'info',
                avatarUrl: targetUser.displayAvatarURL({ extension: 'png', size: 128 }),
              });
              return;
            }
            if (targetMember) {
              await syncMemberProfileAcrossGuild(guild, targetMember, [
                targetRole.ownerDisplayName,
                targetRole.ownerUsername,
              ]).catch(() => null);
            }
            const latestTargetRole = findPrivateRoleById(guild.id, targetRole.roleId) ?? targetRole;
            await sendRoleCardReply(interaction, guild, latestTargetRole, { viewOnly: true });
            return;
          }

          const ownedRole = await findOrRecoverPrivateRoleByOwner(guild, interaction.user.id);
          if (!ownedRole) {
            await replyWithNoticeCard(interaction, {
              title: 'ليس لديك رول خاص',
              subtitle: interaction.user.globalName || interaction.user.username,
              message: 'لا يوجد لديك رول خاص مسجل باسمك حالياً في هذا السيرفر.',
              tone: 'info',
              avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
            });
            return;
          }
          const selfMember = await guild.members
            .fetch({ user: interaction.user.id, force: true })
            .catch(() => null);
          if (selfMember) {
            await syncMemberProfileAcrossGuild(guild, selfMember, [
              ownedRole.ownerDisplayName,
              ownedRole.ownerUsername,
            ]).catch(() => null);
          }
          const latestOwnedRole = findPrivateRoleById(guild.id, ownedRole.roleId) ?? ownedRole;
          const ownedDiscordRole = await guild.roles.fetch(latestOwnedRole.roleId).catch(() => null);
          if (ownedDiscordRole) {
            await ensurePrivateRoleColorPriority(guild, ownedDiscordRole);
          }
          await sendRoleCardReply(interaction, guild, latestOwnedRole);
          return;
        }
      }

      // 2. Voice Panel Buttons, VIP Buttons & Owner Wipe Confirmation
      if (interaction.isButton()) {
        if (interaction.customId.startsWith('vc_')) {
          await handleVoicePanelButton(interaction, guild);
          return;
        }
        const [action, targetId, extraArg] = interaction.customId.split(':');
        if (!targetId) return;

        if (action === 'guild_wipe_confirm' || action === 'guild_wipe_cancel') {
          if (interaction.user.id !== guild.ownerId) {
            await replyWithNoticeCard(
              interaction,
              {
                title: 'صلاحية الأونر فقط',
                subtitle: guild.name,
                message: 'هذه الأزرار مخصصة لأونر السيرفر فقط.',
                tone: 'error',
                avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
              },
              { ephemeral: true },
            );
            return;
          }

          if (action === 'guild_wipe_cancel') {
            const png = await renderNoticeCardPng({
              title: 'تم إلغاء الحذف',
              subtitle: guild.name,
              message: 'تم إلغاء عملية حذف رولات السيرفر ولم يتم حذف أي رول.',
              tone: 'info',
              avatarUrl: guild.iconURL({ extension: 'png', size: 128 }),
            });
            await interaction.update({
              files: [new AttachmentBuilder(png, { name: 'wipe-cancelled.png' })],
              components: [],
            });
            return;
          }

          await interaction.deferUpdate();
          const result = await deleteAllServerRoles(
            guild,
            `All deletable server roles wiped by owner ${interaction.user.username} (settings preserved)`,
          );
          const summary =
            result.skippedCount > 0
              ? `تم حذف ${result.deletedCount} رول بنجاح مع الإبقاء على كافة الإعدادات (تم تخطي ${result.skippedCount} رول بوت/أعلى من البوت).`
              : `تم حذف ${result.deletedCount} رول بنجاح مع الإبقاء على كافة الإعدادات المحفوظة.`;
          const png = await renderNoticeCardPng({
            title: 'تم حذف رولات السيرفر بنجاح',
            subtitle: guild.name,
            message: summary,
            tone: 'success',
            avatarUrl: guild.iconURL({ extension: 'png', size: 128 }),
          });
          await interaction.editReply({
            files: [new AttachmentBuilder(png, { name: 'wipe-done.png' })],
            components: [],
          });
          return;
        }

        const roleId = targetId;
        const isModalButton =
          action === 'pr_rename' || action === 'pr_color' || action === 'pr_icon_url';
        const record = await recoverPrivateRoleForInteraction(
          guild,
          roleId,
          interaction,
          isModalButton ? { fastOnly: true } : undefined,
        );
        if (!record) {
          if (action === 'pr_members' || action === 'pr_members_prev' || action === 'pr_members_next') {
            const rawRole = await guild.roles.fetch(roleId).catch(() => null);
            if (rawRole) {
              if (action === 'pr_members') await interaction.deferReply();
              else await interaction.deferUpdate();
              await guild.members.fetch({ time: 4000 }).catch(() => null);
              const rawMembers: RoleMemberInfo[] = Array.from(rawRole.members.values())
                .filter((m) => !m.user.bot)
                .map((m) => ({
                  id: m.id,
                  username: m.user.username,
                  displayName: m.displayName,
                  avatarUrl: m.user.displayAvatarURL({ extension: 'png', size: 128 }),
                }));
              const pInt = rawRole.colors?.primaryColor ?? rawRole.color;
              const sInt = rawRole.colors?.secondaryColor ?? null;
              const pHex = pInt ? intToHex(pInt) : '#4F8BFF';
              const sHex = sInt && sInt !== 0 ? intToHex(sInt) : null;
              const tempViewRecord: PrivateRoleRecord = {
                roleId: rawRole.id,
                guildId: guild.id,
                name: rawRole.name,
                primaryColor: pHex,
                secondaryColor: sHex,
                colorLabel: pHex,
                iconUrl: rawRole.iconURL({ extension: 'png', size: 256 }),
                ownerId: rawMembers[0]?.id ?? '',
                ownerUsername: rawMembers[0]?.username ?? guild.name,
                ownerDisplayName: rawMembers[0]?.displayName ?? rawRole.name,
                ownerAvatarUrl: rawMembers[0]?.avatarUrl ?? guild.iconURL({ extension: 'png', size: 128 }),
                members: rawMembers,
                memberCount: rawMembers.length,
                updatedAt: new Date().toISOString(),
                cardVersion: 1,
              };
              const requestedPage =
                action === 'pr_members' ? 1 : Number.parseInt(extraArg || '1', 10) || 1;
              await replyWithMembersCard(interaction, tempViewRecord, requestedPage, false);
              return;
            }
          }
          await replyWithNoticeCard(
            interaction,
            {
              title: 'الرول غير مسجل',
              subtitle: guild.name,
              message: 'لم يعد هذا الرول مسجلاً كرول خاص في هذا السيرفر.',
              tone: 'error',
              avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
            },
            { ephemeral: true },
          );
          return;
        }

        if (action === 'pr_members') {
          await interaction.deferReply();
          const synced = (await syncPrivateRoleFromDiscord(guild, roleId)) ?? record;
          await replyWithMembersCard(interaction, synced, 1, false);
          return;
        }

        if (action === 'pr_members_info') {
          await interaction.deferUpdate();
          return;
        }

        if (action === 'pr_members_prev' || action === 'pr_members_next') {
          await interaction.deferUpdate();
          const synced = (await syncPrivateRoleFromDiscord(guild, roleId)) ?? record;
          const requestedPage = Number.parseInt(extraArg || '1', 10) || 1;
          await replyWithMembersCard(interaction, synced, requestedPage, false);
          return;
        }

        // Strict ownership check for mutations
        if (interaction.user.id !== record.ownerId) {
          await replyWithNoticeCard(
            interaction,
            {
              title: 'الزر لمالك الرول فقط',
              subtitle: record.name,
              message: `هذا الزر مخصص لمالك الرول الرسمي فقط (${record.ownerDisplayName || record.ownerUsername}).`,
              tone: 'warning',
              avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
            },
            { ephemeral: true },
          );
          return;
        }

        const ref = { channelId: interaction.channelId, messageId: interaction.message.id };
        messageRefs.set(roleId, ref);
        if (
          !record.lastCardMessage ||
          record.lastCardMessage.messageId !== ref.messageId
        ) {
          upsertPrivateRole({ ...record, lastCardMessage: ref });
        }

        if (action === 'pr_rename') {
          const modal = new ModalBuilder()
            .setCustomId(`pr_rename_modal:${roleId}`)
            .setTitle('تغيير اسم الرول الخاص');
          const input = new TextInputBuilder()
            .setCustomId('new_name')
            .setLabel('اسم الرول الجديد')
            .setStyle(TextInputStyle.Short)
            .setMaxLength(80)
            .setValue((record.name || '').trim().slice(0, 80) || 'role')
            .setRequired(true);
          modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input));
          await interaction.showModal(modal);
          return;
        }

        if (action === 'pr_color') {
          const canUseDual = guildSupportsDualColors(guild);
          const modal = new ModalBuilder()
            .setCustomId(`pr_color_modal:${roleId}`)
            .setTitle('تغيير لون الرول');
          const input = new TextInputBuilder()
            .setCustomId('new_color')
            .setLabel(
              canUseDual
                ? 'كود هيكس أو اسم اللون أو لونين'
                : 'كود هيكس أو اسم اللون المطلوب',
            )
            .setStyle(TextInputStyle.Short)
            .setMaxLength(100)
            .setPlaceholder(
              canUseDual
                ? 'مثال: #FF0000 أو أبيض مزرق أو أحمر وأبيض'
                : 'مثال: #FF0000 أو أبيض مزرق أو أحمر مسود لامع',
            )
            .setRequired(true);
          modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input));
          await interaction.showModal(modal);
          return;
        }

        if (action === 'pr_icon') {
          await interaction.deferReply({ ephemeral: true });
          const pendingKey = `${guild.id}:${interaction.channelId}:${interaction.user.id}`;
          pendingIconUploads.set(pendingKey, {
            roleId,
            guildId: guild.id,
            expiresAt: Date.now() + 300_000,
          });
          savePendingIconsToDisk();
          const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
            new ButtonBuilder()
              .setCustomId(`pr_icon_url:${roleId}`)
              .setLabel('إدخال رابط (اختياري)')
              .setStyle(ButtonStyle.Secondary),
            new ButtonBuilder()
              .setCustomId(`pr_icon_clear:${roleId}`)
              .setLabel('إزالة الصورة')
              .setStyle(ButtonStyle.Danger),
          );
          const hasMsgIntent = Boolean(globalBotState.__discordBotIntents?.messageContent);
          await replyWithNoticeCard(
            interaction,
            {
              title: 'تغيير صورة الرول',
              subtitle: record.name,
              message: hasMsgIntent
                ? 'أرسل الصورة الآن في هذه القناة (بدون رابط) خلال 5 دقائق وسيتم تعيينها للرول وتحديث البطاقة فوراً — أو استخدم الأزرار بالأسفل.'
                : 'اضغط على «إدخال رابط (اختياري)» لإضافة رابط صورة مباشر أو «إزالة الصورة» للعودة للافتراضية.',
              tone: 'info',
              avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
            },
            { ephemeral: true, components: [row] },
          );
          return;
        }

        if (action === 'pr_icon_url') {
          const modal = new ModalBuilder()
            .setCustomId(`pr_icon_modal:${roleId}`)
            .setTitle('تغيير صورة الرول (عبر رابط)');
          const input = new TextInputBuilder()
            .setCustomId('new_icon')
            .setLabel('رابط الصورة المباشر (HTTPS)')
            .setStyle(TextInputStyle.Short)
            .setPlaceholder('https://...')
            .setRequired(true);
          modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input));
          await interaction.showModal(modal);
          return;
        }

        if (action === 'pr_icon_clear') {
          await interaction.deferReply({ ephemeral: true });
          const discordRole = await guild.roles.fetch(roleId).catch(() => null);
          if (discordRole && !discordRole.editable) {
            const hierarchy = getBotHierarchyHint(guild, discordRole);
            await replyWithNoticeCard(interaction, {
              title: hierarchy.title,
              subtitle: record.name,
              message: hierarchy.message,
              tone: 'error',
              avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
            });
            return;
          }
          if (discordRole) {
            await applyDiscordRoleIcon(discordRole, null);
          }
          const updated = upsertPrivateRole({ ...record, iconUrl: null });
          await refreshTrackedRoleMessage(guild, updated);
          await replyWithNoticeCard(interaction, {
            title: 'تمت إزالة الصورة المخصصة',
            subtitle: updated.name,
            message: 'تمت العودة للأيقونة الافتراضية وتحديث بطاقة الرول بنجاح.',
            tone: 'success',
            avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
          });
          return;
        }

        if (action === 'pr_give') {
          await interaction.deferReply({ ephemeral: true });
          const select = new UserSelectMenuBuilder()
            .setCustomId(`pr_give_select:${roleId}`)
            .setPlaceholder('اختر العضو لمنحه الرول الخاص')
            .setMinValues(1)
            .setMaxValues(1);
          await replyWithNoticeCard(
            interaction,
            {
              title: 'منح الرول لعضو',
              subtitle: record.name,
              message: `اختر العضو من القائمة بالأسفل لمنحه رول ${record.name}.`,
              tone: 'info',
              avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
            },
            {
              ephemeral: true,
              components: [new ActionRowBuilder<UserSelectMenuBuilder>().addComponents(select)],
            },
          );
          return;
        }

        if (action === 'pr_remove') {
          await interaction.deferReply({ ephemeral: true });
          const synced = (await syncPrivateRoleFromDiscord(guild, roleId)) ?? record;
          const freshRole = await guild.roles.fetch(roleId).catch(() => null);
          const mergedMap = new Map<string, RoleMemberInfo>();
          for (const m of synced.members) {
            if (m.id !== synced.ownerId) mergedMap.set(m.id, m);
          }
          if (freshRole) {
            for (const m of freshRole.members.values()) {
              if (!m.user.bot && m.id !== synced.ownerId) {
                mergedMap.set(m.id, {
                  id: m.id,
                  username: m.user.username,
                  displayName: m.displayName,
                  avatarUrl: m.user.displayAvatarURL({ extension: 'png', size: 128 }),
                });
              }
            }
          }
          const removable = Array.from(mergedMap.values()).slice(0, 25);

          if (removable.length > 0) {
            const select = new StringSelectMenuBuilder()
              .setCustomId(`pr_remove_select:${roleId}`)
              .setPlaceholder('اختر العضو لإزالة الرول منه فقط')
              .addOptions(
                removable.map((m) => {
                  const safeLabel = (m.displayName || m.username || m.id).trim().slice(0, 90) || 'عضو';
                  const safeDesc = (m.username ? `@${m.username}` : 'عضو في الرول').trim().slice(0, 90) || 'عضو';
                  return {
                    label: safeLabel,
                    description: safeDesc,
                    value: m.id,
                  };
                }),
              );
            await replyWithNoticeCard(
              interaction,
              {
                title: 'إزالة الرول من عضو',
                subtitle: synced.name,
                message: `اختر الشخص الذي تريد إزالة رول «${synced.name}» منه فقط (سيبقى الرول موجوداً ولن يُحذف).`,
                tone: 'info',
                avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
              },
              {
                ephemeral: true,
                components: [new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select)],
              },
            );
            return;
          }

          if (synced.memberCount > 1) {
            const userSelect = new UserSelectMenuBuilder()
              .setCustomId(`pr_remove_user_select:${roleId}`)
              .setPlaceholder('اختر الشخص لإزالة الرول منه فقط')
              .setMinValues(1)
              .setMaxValues(1);
            await replyWithNoticeCard(
              interaction,
              {
                title: 'إزالة الرول من عضو',
                subtitle: synced.name,
                message: `اختر الشخص من القائمة بالأسفل لإزالة رول «${synced.name}» منه فقط (سيبقى الرول موجوداً ولن يُحذف).`,
                tone: 'info',
                avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
              },
              {
                ephemeral: true,
                components: [new ActionRowBuilder<UserSelectMenuBuilder>().addComponents(userSelect)],
              },
            );
            return;
          }

          await replyWithNoticeCard(
            interaction,
            {
              title: 'لا يوجد أعضاء للإزالة',
              subtitle: synced.name,
              message: 'لا يوجد أعضاء آخرون في هذا الرول غير مالك الرول الرسمي.',
              tone: 'info',
              avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
            },
            { ephemeral: true },
          );
          return;
        }
      }

      // 3. Modals
      if (interaction.isModalSubmit()) {
        if (
          await handleVoicePanelModal(interaction, guild, (n) => {
            const check = validateGuildRoleName(guild, getOrCreateGuildConfig(guild.id), n);
            return { valid: check.allowed, error: check.reason };
          })
        ) {
          return;
        }
        const [modalType, roleId] = interaction.customId.split(':');
        if (!roleId) return;
        const record = await recoverPrivateRoleForInteraction(guild, roleId, interaction);
        if (!record || interaction.user.id !== record.ownerId) {
          await replyWithNoticeCard(
            interaction,
            {
              title: 'غير مصرح لك بالتعديل',
              subtitle: record?.name || guild.name,
              message: 'تعديل هذا الرول مخصص لمالكه الرسمي فقط.',
              tone: 'error',
              avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
            },
            { ephemeral: true },
          );
          return;
        }

        const discordRole = await guild.roles.fetch(roleId).catch(() => null);
        if (!discordRole) {
          await replyWithNoticeCard(
            interaction,
            {
              title: 'تعذر العثور على الرول',
              subtitle: record.name,
              message: 'لم يتم العثور على الرول داخل إعدادات السيرفر.',
              tone: 'error',
              avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
            },
            { ephemeral: true },
          );
          return;
        }

        if (modalType === 'pr_rename_modal') {
          const newName = interaction.fields.getTextInputValue('new_name').trim().slice(0, 80);
          if (!newName) {
            await replyWithNoticeCard(
              interaction,
              {
                title: 'الاسم غير صالح',
                subtitle: record.name,
                message: 'يرجى كتابة اسم صالح للرول.',
                tone: 'error',
                avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
              },
              { ephemeral: true },
            );
            return;
          }
          const nameCheck = validateGuildRoleName(guild, guildCfg, newName);
          if (!nameCheck.allowed) {
            await replyWithNoticeCard(
              interaction,
              {
                title: 'اسم الرول غير مسموح',
                subtitle: newName,
                message: nameCheck.reason || 'هذا الاسم محظور أو مقلد لرتب الإدارة في السيرفر.',
                tone: 'error',
                avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
              },
              { ephemeral: true },
            );
            return;
          }
          if (!discordRole.editable) {
            const hierarchy = getBotHierarchyHint(guild, discordRole);
            await replyWithNoticeCard(
              interaction,
              {
                title: hierarchy.title,
                subtitle: record.name,
                message: hierarchy.message,
                tone: 'error',
                avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
              },
              { ephemeral: true },
            );
            return;
          }
          await interaction.deferReply({ ephemeral: true });
          await discordRole.setName(newName);
          const updated = upsertPrivateRole({ ...record, name: newName });
          await refreshTrackedRoleMessage(guild, updated);
          await replyWithNoticeCard(interaction, {
            title: 'تم تغيير اسم الرول',
            subtitle: updated.name,
            message: `تم تحديث اسم رولك الخاص إلى «${newName}» وإعادة توليد البطاقة بنجاح.`,
            tone: 'success',
            avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
          });
          return;
        }

        if (modalType === 'pr_color_modal') {
          const rawColor = interaction.fields.getTextInputValue('new_color').trim();
          const parsed = parseRoleColorInput(rawColor);
          if (!parsed.valid) {
            await replyWithNoticeCard(
              interaction,
              {
                title: 'لون غير صالح',
                subtitle: record.name,
                message: parsed.error || 'صيغة اللون المدخلة غير صالحة.',
                tone: 'error',
                avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
              },
              { ephemeral: true },
            );
            return;
          }
          if (!discordRole.editable) {
            const hierarchy = getBotHierarchyHint(guild, discordRole);
            await replyWithNoticeCard(
              interaction,
              {
                title: hierarchy.title,
                subtitle: record.name,
                message: hierarchy.message,
                tone: 'error',
                avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
              },
              { ephemeral: true },
            );
            return;
          }
          await interaction.deferReply({ ephemeral: true });
          const { usedDualColor } = await applyDiscordRoleColor(
            guild,
            discordRole,
            parsed.primaryHex,
            parsed.secondaryHex,
          );
          if (parsed.secondaryHex && !usedDualColor) {
            await replyWithNoticeCard(interaction, {
              title: 'السيرفر لا يدعم اللونين',
              subtitle: `اللون المطلوب: ${parsed.labelAr}`,
              message: DUAL_COLOR_UNSUPPORTED_ERROR,
              tone: 'warning',
              avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
            });
            return;
          }
          const updated = upsertPrivateRole({
            ...record,
            primaryColor: parsed.primaryHex,
            secondaryColor: parsed.secondaryHex,
            colorLabel: parsed.labelAr,
          });
          await refreshTrackedRoleMessage(guild, updated);
          const freshRole = await guild.roles.fetch(roleId).catch(() => discordRole);
          const blockingRole = freshRole
            ? await findHigherColoredRoleConflict(guild, freshRole, record.ownerId)
            : null;
          if (blockingRole) {
            await replyWithNoticeCard(interaction, {
              title: 'تم حفظ اللون — تنبيه ترتيب الرول',
              subtitle: `${parsed.labelAr} (${parsed.primaryHex}${parsed.secondaryHex ? ` + ${parsed.secondaryHex}` : ''})`,
              message: `تم تطبيق اللون على رول «${updated.name}»، لكن لون اسمك في الشات قد يظهر بلون رول «${blockingRole.name}» لأنه مرتفع فوق ورولك «${updated.name}» نازل تحته في الترتيب.\nالحل: ارفع رول «${updated.name}» فوق «${blockingRole.name}» أو شِل اللون من «${blockingRole.name}» في Server Settings > Roles.`,
              tone: 'warning',
              avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
            });
          } else {
            await replyWithNoticeCard(interaction, {
              title: 'تم تحديث لون الرول',
              subtitle: `${parsed.labelAr} (${parsed.primaryHex}${parsed.secondaryHex ? ` + ${parsed.secondaryHex}` : ''})`,
              message: 'تم تطبيق اللون الجديد على الرول ورفع ترتيبه ليظهر على الاسم وتحديث بطاقتك بنجاح.',
              tone: 'success',
              avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
            });
          }
          return;
        }

        if (modalType === 'pr_icon_modal') {
          const iconUrl = interaction.fields.getTextInputValue('new_icon').trim();
          if (!isSafeImageUrl(iconUrl)) {
            await replyWithNoticeCard(
              interaction,
              {
                title: 'رابط غير صالح',
                subtitle: record.name,
                message: 'يرجى إدخال رابط صورة HTTPS مباشر وصالح.',
                tone: 'error',
                avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
              },
              { ephemeral: true },
            );
            return;
          }
          if (!discordRole.editable) {
            const hierarchy = getBotHierarchyHint(guild, discordRole);
            await replyWithNoticeCard(
              interaction,
              {
                title: hierarchy.title,
                subtitle: record.name,
                message: hierarchy.message,
                tone: 'error',
                avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
              },
              { ephemeral: true },
            );
            return;
          }
          await interaction.deferReply({ ephemeral: true });
          const iconRes = await applyDiscordRoleIconDetailed(discordRole, iconUrl, iconUrl);
          if (!iconRes.ok && iconRes.reason === 'invalid_image') {
            await replyWithNoticeCard(interaction, {
              title: 'تعذر استخدام الصورة',
              subtitle: record.name,
              message: iconRes.errorMessage || 'الرابط لا يشير إلى صورة صالحة.',
              tone: 'error',
              avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
            });
            return;
          }
          const updated = upsertPrivateRole({
            ...record,
            iconUrl: iconRes.iconUrl ?? iconUrl,
          });
          await refreshTrackedRoleMessage(guild, updated);
          if (!iconRes.ok) {
            await replyWithNoticeCard(interaction, {
              title: 'لم تُضف الأيقونة على الرول نفسه',
              subtitle: updated.name,
              message: `${iconRes.errorMessage || 'تعذر تطبيق الأيقونة على الرول في ديسكورد.'}\nتم حفظ الصورة داخل بطاقة البوت فقط.`,
              tone: 'warning',
              avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
            });
          } else {
            await replyWithNoticeCard(interaction, {
              title: 'تم تحديث صورة الرول',
              subtitle: updated.name,
              message: 'تم تطبيق الصورة كأيقونة للرول في ديسكورد وتحديث بطاقتك بنجاح.',
              tone: 'success',
              avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
            });
          }
          return;
        }
      }

      // 4. Select Menus (Voice Controls, Give / Remove member)
      if (interaction.isRoleSelectMenu()) {
        if (await handleVoicePanelRoleSelect(interaction, guild)) {
          return;
        }
      }

      if (interaction.isUserSelectMenu()) {
        if (await handleVoicePanelUserSelect(interaction, guild)) {
          return;
        }
        const [menuType, roleId] = interaction.customId.split(':');
        if (menuType === 'pr_remove_user_select' && roleId) {
          const record = await recoverPrivateRoleForInteraction(guild, roleId, interaction);
          if (!record || interaction.user.id !== record.ownerId) {
            await replyWithNoticeCard(
              interaction,
              {
                title: 'غير مصرح لك بهذا الإجراء',
                subtitle: record?.name || guild.name,
                message: 'إزالة الأعضاء مخصصة لمالك الرول الرسمي فقط.',
                tone: 'error',
                avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
              },
              { ephemeral: true },
            );
            return;
          }

          const targetUserId = interaction.values[0];
          if (targetUserId === record.ownerId) {
            await replyWithNoticeCard(
              interaction,
              {
                title: 'لا يمكن إزالة المالك',
                subtitle: record.name,
                message: 'لا يمكن إزالة مالك الرول الرسمي من روله الخاص.',
                tone: 'error',
                avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
              },
              { ephemeral: true },
            );
            return;
          }

          await interaction.deferUpdate();
          const discordRole = await guild.roles.fetch(roleId).catch(() => null);
          const targetMember = await guild.members.fetch(targetUserId).catch(() => null);
          if (!discordRole || !targetMember) {
            await replyWithNoticeCard(interaction, {
              title: 'تعذر العثور على العضو أو الرول',
              subtitle: record.name,
              message: 'لم يتم العثور على العضو المختار أو الرول في السيرفر.',
              tone: 'error',
              avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
            });
            return;
          }

          if (!targetMember.roles.cache.has(discordRole.id)) {
            await replyWithNoticeCard(interaction, {
              title: 'العضو لا يملك هذا الرول',
              subtitle: record.name,
              message: `العضو ${targetMember.displayName || targetMember.user.username} لا يحمل رول «${record.name}» حالياً.`,
              tone: 'info',
              avatarUrl: targetMember.user.displayAvatarURL({ extension: 'png', size: 128 }),
            });
            return;
          }

          if (!discordRole.editable) {
            const hierarchy = getBotHierarchyHint(guild, discordRole);
            await replyWithNoticeCard(interaction, {
              title: hierarchy.title,
              subtitle: record.name,
              message: hierarchy.message,
              tone: 'error',
              avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
            });
            return;
          }

          await targetMember.roles.remove(
            discordRole,
            buildVelorMemberGrantAuditReason(
              `Private VIP Role Member Removed by owner ${interaction.user.username}`,
              record.ownerId,
              targetMember.id,
              record.expiresAt,
            ),
          );
          const synced =
            (await syncPrivateRoleFromDiscord(guild, roleId, {
              removedMemberId: targetMember.id,
            })) ?? record;
          await refreshTrackedRoleMessage(guild, synced);
          await replyWithNoticeCard(interaction, {
            title: 'تمت إزالة الرول من العضو',
            subtitle: synced.name,
            message: `تمت إزالة رول «${synced.name}» من ${targetMember.displayName || targetMember.user.username} فقط مع بقاء الرول كما هو وتحديث البطاقة.`,
            tone: 'success',
            avatarUrl: targetMember.user.displayAvatarURL({ extension: 'png', size: 128 }),
          });
          return;
        }

        if (menuType !== 'pr_give_select' || !roleId) return;
        const record = await recoverPrivateRoleForInteraction(guild, roleId, interaction);
        if (!record || interaction.user.id !== record.ownerId) {
          await replyWithNoticeCard(
            interaction,
            {
              title: 'غير مصرح لك بهذا الإجراء',
              subtitle: record?.name || guild.name,
              message: 'منح هذا الرول مخصص لمالكه الرسمي فقط.',
              tone: 'error',
              avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
            },
            { ephemeral: true },
          );
          return;
        }

        const targetUserId = interaction.values[0];
        await interaction.deferUpdate();
        const discordRole = await guild.roles.fetch(roleId).catch(() => null);
        const targetMember = await guild.members.fetch(targetUserId).catch(() => null);
        if (!discordRole || !targetMember) {
          await replyWithNoticeCard(interaction, {
            title: 'تعذر العثور على العضو أو الرول',
            subtitle: record.name,
            message: 'لم يتم العثور على العضو المختار أو الرول في السيرفر.',
            tone: 'error',
            avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
          });
          return;
        }

        if (targetMember.roles.cache.has(discordRole.id)) {
          await replyWithNoticeCard(interaction, {
            title: 'عنده الرول بالفعل',
            subtitle: targetMember.displayName || targetMember.user.username,
            message: `العضو ${targetMember.displayName || targetMember.user.username} يمتلك هذا الرول بالفعل:\n«${record.name}»`,
            tone: 'warning',
            avatarUrl: targetMember.user.displayAvatarURL({ extension: 'png', size: 128 }),
          });
          return;
        }

        if (!discordRole.editable) {
          const hierarchy = getBotHierarchyHint(guild, discordRole);
          await replyWithNoticeCard(interaction, {
            title: hierarchy.title,
            subtitle: record.name,
            message: hierarchy.message,
            tone: 'error',
            avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
          });
          return;
        }

        await targetMember.roles.add(
          discordRole,
          buildVelorMemberGrantAuditReason(
            `Private VIP Role Member Grant by owner ${interaction.user.username} to ${targetMember.user.username}`,
            record.ownerId,
            targetMember.id,
            record.expiresAt,
          ),
        );
        await ensurePrivateRoleColorPriority(guild, discordRole);
        const roleIconFromDiscord = discordRole.iconURL({ extension: 'png', size: 256 });
        const synced =
          (await syncPrivateRoleFromDiscord(guild, roleId, {
            addedMember: {
              id: targetMember.id,
              username: targetMember.user.username,
              displayName: targetMember.displayName,
              avatarUrl: targetMember.user.displayAvatarURL({ extension: 'png', size: 128 }),
            },
          })) ?? record;
        const enrichedRole: PrivateRoleRecord =
          !synced.iconUrl && roleIconFromDiscord
            ? upsertPrivateRole({ ...synced, iconUrl: roleIconFromDiscord })
            : synced;
        await refreshTrackedRoleMessage(guild, enrichedRole);

        let dmDelivered = false;
        if (!targetMember.user.bot) {
          try {
            const dmPng = await renderRoleAddedDmCardPng(enrichedRole, {
              guildName: guild.name,
              addedMemberDisplayName:
                targetMember.displayName || targetMember.user.globalName || targetMember.user.username,
              addedMemberUsername: targetMember.user.username,
              addedMemberAvatarUrl: targetMember.displayAvatarURL({ extension: 'png', size: 256 }),
              addedByDisplayName:
                enrichedRole.ownerDisplayName || enrichedRole.ownerUsername || interaction.user.username,
              roleIconUrl: roleIconFromDiscord || enrichedRole.iconUrl,
            });
            await targetMember.send({
              files: [new AttachmentBuilder(dmPng, { name: `velor-role-added-${enrichedRole.roleId}.png` })],
            });
            dmDelivered = true;
          } catch {
            dmDelivered = false;
          }
        }

        await replyWithNoticeCard(interaction, {
          title: 'تم منح الرول بنجاح',
          subtitle: enrichedRole.name,
          message: targetMember.user.bot
            ? `تم منح رول ${enrichedRole.name} إلى ${targetMember.displayName || targetMember.user.username} وتحديث البطاقة.`
            : dmDelivered
              ? `تم منح رول ${enrichedRole.name} إلى ${targetMember.displayName || targetMember.user.username}، وتم إرسال بطاقة الإشعار له بالخاص.`
              : `تم منح رول ${enrichedRole.name} إلى ${targetMember.displayName || targetMember.user.username} وتحديث البطاقة (العضو مغلق رسائل الخاص).`,
          tone: 'success',
          avatarUrl: targetMember.user.displayAvatarURL({ extension: 'png', size: 128 }),
        });
        return;
      }

      if (interaction.isStringSelectMenu()) {
        if (await handleVoicePanelStringSelect(interaction, guild)) {
          return;
        }
        const [menuType, roleId] = interaction.customId.split(':');
        if (menuType !== 'pr_remove_select' || !roleId) return;
        const record = await recoverPrivateRoleForInteraction(guild, roleId, interaction);
        if (!record || interaction.user.id !== record.ownerId) {
          await replyWithNoticeCard(
            interaction,
            {
              title: 'غير مصرح لك بهذا الإجراء',
              subtitle: record?.name || guild.name,
              message: 'إزالة الأعضاء مخصصة لمالك الرول الرسمي فقط.',
              tone: 'error',
              avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
            },
            { ephemeral: true },
          );
          return;
        }

        const targetUserId = interaction.values[0];
        if (targetUserId === record.ownerId) {
          await replyWithNoticeCard(
            interaction,
            {
              title: 'لا يمكن إزالة المالك',
              subtitle: record.name,
              message: 'لا يمكن إزالة مالك الرول الرسمي من روله الخاص.',
              tone: 'error',
              avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
            },
            { ephemeral: true },
          );
          return;
        }

        await interaction.deferUpdate();
        const discordRole = await guild.roles.fetch(roleId).catch(() => null);
        const targetMember = await guild.members.fetch(targetUserId).catch(() => null);
        if (!discordRole || !targetMember) {
          await replyWithNoticeCard(interaction, {
            title: 'تعذر العثور على العضو أو الرول',
            subtitle: record.name,
            message: 'لم يتم العثور على العضو المختار أو الرول في السيرفر.',
            tone: 'error',
            avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
          });
          return;
        }

        if (!discordRole.editable) {
          const hierarchy = getBotHierarchyHint(guild, discordRole);
          await replyWithNoticeCard(interaction, {
            title: hierarchy.title,
            subtitle: record.name,
            message: hierarchy.message,
            tone: 'error',
            avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
          });
          return;
        }

        await targetMember.roles.remove(
          discordRole,
          buildVelorMemberGrantAuditReason(
            `Private VIP Role Member Removed by owner ${interaction.user.username}`,
            record.ownerId,
            targetMember.id,
            record.expiresAt,
          ),
        );
        const synced =
          (await syncPrivateRoleFromDiscord(guild, roleId, {
            removedMemberId: targetMember.id,
          })) ?? record;
        await refreshTrackedRoleMessage(guild, synced);
        await replyWithNoticeCard(interaction, {
          title: 'تمت إزالة العضو من الرول',
          subtitle: synced.name,
          message: `تمت إزالة ${targetMember.displayName || targetMember.user.username} من رول «${synced.name}» فقط مع بقاء الرول كما هو وتحديث البطاقة.`,
          tone: 'success',
          avatarUrl: targetMember.user.displayAvatarURL({ extension: 'png', size: 128 }),
        });
        return;
      }
    } catch (err) {
      const isVoiceInteraction =
        (interaction.isButton() && interaction.customId.startsWith('vc_')) ||
        (interaction.isModalSubmit() &&
          (interaction.customId.startsWith('vc_rename_modal:') ||
            interaction.customId.startsWith('vc_limit_modal:'))) ||
        (interaction.isUserSelectMenu() && interaction.customId.startsWith('vc_')) ||
        (interaction.isRoleSelectMenu() && interaction.customId.startsWith('vc_')) ||
        (interaction.isStringSelectMenu() && interaction.customId.startsWith('vc_')) ||
        (interaction.isChatInputCommand() && interaction.commandName === 'إعداد-الرومات');

      console.error('Discord interaction error:', err);

      if (interaction.isRepliable()) {
        const customIdRoleId =
          'customId' in interaction && typeof interaction.customId === 'string' && interaction.customId.includes(':')
            ? interaction.customId.split(':')[1]
            : null;
        const selectedUserId =
          interaction.isUserSelectMenu() && interaction.values?.[0]
            ? interaction.values[0]
            : interaction.isStringSelectMenu() && interaction.customId.startsWith('pr_remove_select:') && interaction.values?.[0]
              ? interaction.values[0]
              : interaction.isChatInputCommand()
                ? (interaction.options.getUser('العضو')?.id ?? null)
                : null;
        const selectedRoleId =
          interaction.isRoleSelectMenu() && interaction.values?.[0]
            ? interaction.values[0]
            : interaction.isChatInputCommand()
              ? (interaction.options.getRole('الرول')?.id ?? null)
              : null;

        const info = await explainDiscordError(guild, err, {
          roleId: selectedRoleId || customIdRoleId,
          targetUserId: selectedUserId,
          isVoice: isVoiceInteraction,
        });

        try {
          await replyWithNoticeCard(
            interaction,
            {
              title: info.title,
              subtitle: guild.name,
              message: info.message,
              tone: 'error',
              avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
            },
            { ephemeral: true },
          );
        } catch {
          const fallbackText = `❌ **${info.title}**\n${info.message}`;
          if (interaction.deferred || interaction.replied) {
            await interaction.editReply({ content: fallbackText }).catch(() => null);
          } else {
            await interaction.reply({ content: fallbackText, ephemeral: true }).catch(() => null);
          }
        }
      }
    }
  });
}

function ensureHealthWatchdog(): void {
  if (globalBotState.__discordHealthWatchdog) return;
  globalBotState.__discordHealthWatchdog = setInterval(() => {
    const token = getEffectiveBotCredentials().botToken;
    if (!token || token.trim().length < 10) return;
    const client = globalBotState.__discordBotClient;
    if (!client || !client.isReady()) {
      const nextRetryAt = globalBotState.__discordNextRetryAt ?? 0;
      if (nextRetryAt > Date.now() || globalBotState.__discordStartInFlight) {
        return;
      }
      console.log('Watchdog detected disconnected bot — triggering auto-reconnect...');
      void startDiscordBot();
      return;
    }
    void sweepExpiredPrivateRoles(client);
    void refreshAllActiveVoiceRoomPanels(client);
  }, 30_000);
}

export function ensureBotConnected(): void {
  const token = getEffectiveBotCredentials().botToken;
  if (!token || token.trim().length < 10) return;
  const client = globalBotState.__discordBotClient;
  if (!client || !client.isReady()) {
    const nextRetryAt = globalBotState.__discordNextRetryAt ?? 0;
    if (nextRetryAt > Date.now() || globalBotState.__discordStartInFlight) {
      return;
    }
    void startDiscordBot();
  }
}

export async function startDiscordBot(): Promise<void> {
  if (globalBotState.__discordStartInFlight) {
    return globalBotState.__discordStartInFlight;
  }

  const run = (async () => {
    const token = getEffectiveBotCredentials().botToken;
    if (!token || token.trim().length < 10) {
      globalBotState.__discordLoginStage = 'missing_token';
      globalBotState.__discordBotError =
        'لم يتم العثور على DISCORD_BOT_TOKEN — أضفه في متغيرات البيئة لتشغيل البوت.';
      await stopDiscordBot(true);
      return;
    }

    await stopDiscordBot(true);
    ensureHealthWatchdog();
    globalBotState.__discordLoginStage = 'checking_rest';

    const liveIntents = await fetchDiscordApplicationIntents(token);
    if (liveIntents) {
      globalBotState.__discordBotIntents = liveIntents;
    }

    globalBotState.__discordLoginStage = 'checking_gateway';
    const preflight = await fetchDiscordGatewayPreflight(token);
    if (!preflight.ok) {
      globalBotState.__discordLoginStage = 'failed';
      globalBotState.__discordBotError = preflight.errorMessage ?? 'فشل فحص بوابة ديسكورد.';
      globalBotState.__discordConsecutiveFailures = (globalBotState.__discordConsecutiveFailures ?? 0) + 1;
      const cooldown = preflight.retryAfterMs ?? 60_000;
      globalBotState.__discordNextRetryAt = Date.now() + cooldown;
      return;
    }

    const allTiers: Array<{
      intents: GatewayIntentBits[];
      includesMessageContent: boolean;
      warning: string | null;
    }> = [
      {
        intents: [
          GatewayIntentBits.Guilds,
          GatewayIntentBits.GuildMessages,
          GatewayIntentBits.MessageContent,
          GatewayIntentBits.GuildMembers,
          GatewayIntentBits.GuildVoiceStates,
        ],
        includesMessageContent: true,
        warning: null,
      },
      {
        intents: [
          GatewayIntentBits.Guilds,
          GatewayIntentBits.GuildMessages,
          GatewayIntentBits.MessageContent,
          GatewayIntentBits.GuildVoiceStates,
        ],
        includesMessageContent: true,
        warning:
          'البوت متصل — يُنصح بتفعيل Server Members Intent من تبويب Bot لمزامنة كافة الأعضاء.',
      },
      {
        intents: [
          GatewayIntentBits.Guilds,
          GatewayIntentBits.GuildMessages,
          GatewayIntentBits.GuildMembers,
          GatewayIntentBits.GuildVoiceStates,
        ],
        includesMessageContent: false,
        warning:
          'تنبيه ديسكورد: خيار Message Content Intent ما زال غير مفعل (أو لم يُضغط Save Changes) في بوابة مطوري ديسكورد > Bot — فعّله واضغط Save Changes وسيعمل !رولي تلقائياً خلال ثوانٍ.',
      },
      {
        intents: [
          GatewayIntentBits.Guilds,
          GatewayIntentBits.GuildMessages,
          GatewayIntentBits.GuildVoiceStates,
        ],
        includesMessageContent: false,
        warning:
          'البوت متصل بوضع أساسي — فعّل Message Content Intent و Server Members Intent من تبويب Bot في بوابة مطوري ديسكورد واضغط Save Changes.',
      },
    ];

    const intentTiers =
      liveIntents && !liveIntents.messageContent
        ? allTiers.filter((t) => !t.includesMessageContent)
        : allTiers;

    for (const tier of intentTiers) {
      const client = new Client({
        intents: tier.intents,
        rest: {
          timeout: 12_000,
          rejectOnRateLimit: (data) => data.global || data.timeToReset > 15_000,
        },
      });
      const onLoginDebug = (info: string) => {
        const sanitized = info.replace(token.trim(), '[REDACTED]');
        globalBotState.__discordLastWsDebug = sanitized.slice(0, 180);
        if (
          sanitized.includes('[WS') ||
          sanitized.includes('429') ||
          sanitized.includes('rate') ||
          sanitized.includes('Identifying') ||
          sanitized.includes('Session') ||
          sanitized.includes('Shard')
        ) {
          console.log(`[discord-debug] ${sanitized}`);
        }
      };
      client.on('debug', onLoginDebug);
      attachBotHandlers(client);
      try {
        globalBotState.__discordLoginStage = 'connecting_ws';
        console.log('Connecting Discord bot...');
        await Promise.race([
          client.login(token.trim()),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('Discord WebSocket gateway timed out after 35s (host IP rate-limit or blocked WS)')), 35_000),
          ),
        ]);
        client.off('debug', onLoginDebug);
        console.log('Discord bot gateway authenticated.');
        globalBotState.__discordBotClient = client;
        globalBotState.__discordBotError = tier.warning;
        globalBotState.__discordLoginStage = 'ready';
        globalBotState.__discordConsecutiveFailures = 0;
        globalBotState.__discordNextRetryAt = 0;

        if (!tier.includesMessageContent) {
          globalBotState.__discordIntentWatcher = setInterval(async () => {
            const check = await fetchDiscordApplicationIntents(token);
            if (check) {
              globalBotState.__discordBotIntents = check;
              if (check.messageContent) {
                console.log('Message Content Intent detected ON in Discord — upgrading connection!');
                void startDiscordBot();
              }
            }
          }, 25_000);
        }
        return;
      } catch (err) {
        client.off('debug', onLoginDebug);
        await client.destroy().catch(() => null);
        const msg = err instanceof Error ? err.message : 'فشل تسجيل دخول البوت';
        if (msg.toLowerCase().includes('disallowed intents')) {
          continue;
        }
        globalBotState.__discordLoginStage = 'failed';
        globalBotState.__discordBotError = msg;
        globalBotState.__discordBotClient = null;
        const failures = (globalBotState.__discordConsecutiveFailures ?? 0) + 1;
        globalBotState.__discordConsecutiveFailures = failures;
        const backoffMs = Math.min(45_000 * failures, 180_000);
        globalBotState.__discordNextRetryAt = Date.now() + backoffMs;
        console.error(`Discord bot login failed (retry in ${Math.round(backoffMs / 1000)}s):`, msg);
        return;
      }
    }

    globalBotState.__discordLoginStage = 'failed';
    globalBotState.__discordBotError =
      'يرجى تفعيل Message Content Intent و Server Members Intent من تبويب Bot في بوابة مطوري ديسكورد.';
    globalBotState.__discordBotClient = null;
    globalBotState.__discordNextRetryAt = Date.now() + 60_000;
  })();

  globalBotState.__discordStartInFlight = run;
  try {
    await run;
  } finally {
    if (globalBotState.__discordStartInFlight === run) {
      globalBotState.__discordStartInFlight = null;
    }
  }
}

export function getStoreSummary() {
  return getStore();
}
