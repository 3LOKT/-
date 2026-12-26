import 'dotenv/config';
import dns from 'node:dns';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

dns.setDefaultResultOrder('ipv4first');
import express from 'express';
import cookieParser from 'cookie-parser';
import {
  DUAL_COLOR_UNSUPPORTED_ERROR,
  hexToInt,
  intToHex,
  parseRoleColorInput,
} from './server/colorParser.ts';
import { ChannelType } from 'discord.js';
import {
  isSafeImageUrl,
  renderActiveRolesListCardPng,
  renderRoleCardPng,
  renderTempVoiceRoomCardPng,
} from './server/cardRenderer.ts';
import {
  applyDiscordRoleColor,
  applyDiscordRoleIconDetailed,
  buildVelorAuditReason,
  buildVelorMemberGrantAuditReason,
  deleteAllServerRoles,
  deleteSingleServerRole,
  ensureBotConnected,
  ensurePrivateRoleColorPriority,
  findOrRecoverPrivateRoleByOwner,
  getBotClient,
  getBotStatus,
  guildSupportsDualColors,
  refreshTrackedRoleMessage,
  revokePrivateRoleFromGuild,
  startDiscordBot,
  syncPrivateRoleFromDiscord,
  validateGuildRoleName,
} from './server/discordBot.ts';
import { deleteTempVoiceRoomById, setupOrRefreshVoicePanel } from './server/voiceSystem.ts';
import { parseRoleDuration } from './server/roleRules.ts';
import { resolveLocalIconPath, saveBase64DataUrl } from './server/iconStorage.ts';
import { getKeepAliveStatus, startKeepAlivePulse } from './server/keepAlive.ts';
import { buildProjectZipBuffer } from './server/zipBuilder.ts';
import {
  SESSION_COOKIE_NAME,
  STATE_COOKIE_NAME,
  consumeOAuthState,
  createOAuthState,
  deleteOAuthSession,
  getOAuthSession,
  getRedirectUri,
  isAllowedRequestOrigin,
  renderOAuthCallbackHtml,
  saveOAuthSession,
  type DiscordUserGuild,
  type DiscordUserProfile,
} from './server/oauthHelpers.ts';
import {
  deletePrivateRole,
  findPrivateRoleById,
  getOrCreateGuildConfig,
  getStore,
  getVoiceConfig,
  persistStore,
  updateVoiceConfig,
  upsertPrivateRole,
  type PrivateRoleRecord,
} from './server/store.ts';
import {
  clearVaultCredentials,
  getCredentialStatus,
  getEffectiveBotCredentials,
  saveBotCredentials,
} from './server/vault.ts';

const DISCORD_AUTHORIZE_URL = 'https://discord.com/oauth2/authorize';
const DISCORD_TOKEN_URL = 'https://discord.com/api/oauth2/token';
const DISCORD_API_BASE = 'https://discord.com/api/v10';
const DISCORD_SCOPE = 'identify guilds';

const isBotOnlyMode =
  process.env['BOT_ONLY'] === 'true' ||
  process.env['BOT_ONLY'] === '1' ||
  (process.env['RENDER'] === 'true' && process.env['BOT_ONLY'] !== 'false');

const app = express();
app.set('trust proxy', 1);

function registerDashboardRoutes(): void {
app.use('/api/uploads/role-icon', express.json({ limit: '5mb' }));
app.use(express.json({ limit: '1mb' }));
app.use(cookieParser());

const BASE_COOKIE_OPTIONS = {
  httpOnly: true,
  secure: true,
  sameSite: 'none' as const,
  path: '/',
};

const STATE_COOKIE_BASE = {
  httpOnly: true,
  secure: true,
  sameSite: 'none' as const,
  path: '/auth/callback',
};

function hasGuildAdminPerm(guild: DiscordUserGuild): boolean {
  if (guild.owner) return true;
  try {
    const perms = BigInt(guild.permissions);
    const ADMINISTRATOR = BigInt(0x8);
    const MANAGE_GUILD = BigInt(0x20);
    const MANAGE_ROLES = BigInt(0x10000000);
    return (
      (perms & ADMINISTRATOR) !== BigInt(0) ||
      (perms & MANAGE_GUILD) !== BigInt(0) ||
      (perms & MANAGE_ROLES) !== BigInt(0)
    );
  } catch {
    return false;
  }
}

function getDiscordAvatarUrl(user: DiscordUserProfile): string | null {
  if (!user.avatar) return null;
  const ext = user.avatar.startsWith('a_') ? 'gif' : 'png';
  return `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.${ext}?size=128`;
}

function getGuildIconUrl(guild: DiscordUserGuild): string | null {
  if (!guild.icon) return null;
  return `https://cdn.discordapp.com/icons/${guild.id}/${guild.icon}.png?size=128`;
}

function buildBotInviteUrl(): string | null {
  const clientId = getEffectiveBotCredentials().clientId || getBotStatus().botId;
  if (!clientId) return null;
  // Permissions include ManageChannels, Connect, Speak, MuteMembers, MoveMembers for Join-to-Create voice rooms
  const permissions = '2440154128';
  return `https://discord.com/oauth2/authorize?client_id=${encodeURIComponent(clientId)}&permissions=${permissions}&integration_type=0&scope=bot%20applications.commands`;
}

// 1. OAuth Endpoints
app.get('/api/auth/url', (_req, res) => {
  const { clientId } = getEffectiveBotCredentials();
  if (!clientId) {
    res.status(500).json({
      error: 'يرجى إدخال Client ID في قسم بيانات البوت والربط أو في Secrets.',
    });
    return;
  }

  const { state, nonce } = createOAuthState();
  res.cookie(STATE_COOKIE_NAME, nonce, {
    ...STATE_COOKIE_BASE,
    maxAge: 10 * 60 * 1000,
  });

  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: getRedirectUri('/auth/callback'),
    response_type: 'code',
    scope: DISCORD_SCOPE,
    state,
    prompt: 'consent',
  });
  res.json({ url: `${DISCORD_AUTHORIZE_URL}?${params.toString()}` });
});

app.get(['/auth/callback', '/auth/callback/'], async (req, res) => {
  const error = typeof req.query['error'] === 'string' ? req.query['error'] : undefined;
  const code = typeof req.query['code'] === 'string' ? req.query['code'] : undefined;
  const state = typeof req.query['state'] === 'string' ? req.query['state'] : undefined;
  const stateNonce = req.cookies?.[STATE_COOKIE_NAME] as string | undefined;

  res.clearCookie(STATE_COOKIE_NAME, STATE_COOKIE_BASE);

  if (error || !code || !consumeOAuthState(state, stateNonce)) {
    res.status(400).type('html').send(renderOAuthCallbackHtml(false, error || 'Invalid OAuth state'));
    return;
  }

  try {
    const { clientId, clientSecret } = getEffectiveBotCredentials();
    const tokenResp = await fetch(DISCORD_TOKEN_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: clientId,
        client_secret: clientSecret,
        code,
        redirect_uri: getRedirectUri('/auth/callback'),
      }),
    });

    const tokenData = (await tokenResp.json()) as { access_token?: string; error?: string };
    if (!tokenResp.ok || !tokenData.access_token) {
      throw new Error(tokenData.error || 'Token exchange failed');
    }

    const [userRes, guildsRes] = await Promise.all([
      fetch(`${DISCORD_API_BASE}/users/@me`, {
        headers: { Authorization: `Bearer ${tokenData.access_token}` },
      }),
      fetch(`${DISCORD_API_BASE}/users/@me/guilds`, {
        headers: { Authorization: `Bearer ${tokenData.access_token}` },
      }),
    ]);

    if (!userRes.ok) {
      throw new Error('Failed to load Discord user profile');
    }

    const user = (await userRes.json()) as DiscordUserProfile;
    const guilds = guildsRes.ok ? ((await guildsRes.json()) as DiscordUserGuild[]) : [];

    const sessionId = crypto.randomBytes(32).toString('hex');
    saveOAuthSession(sessionId, {
      accessToken: tokenData.access_token,
      user,
      guilds,
    });

    res.cookie(SESSION_COOKIE_NAME, sessionId, {
      ...BASE_COOKIE_OPTIONS,
      maxAge: 7 * 24 * 60 * 60 * 1000,
    });
    res.type('html').send(renderOAuthCallbackHtml(true));
  } catch (err) {
    console.error('Discord OAuth callback error:', err);
    res.status(500).type('html').send(renderOAuthCallbackHtml(false, 'Token exchange failed'));
  }
});

app.get('/api/auth/status', (req, res) => {
  const sid = req.cookies?.[SESSION_COOKIE_NAME] as string | undefined;
  const session = getOAuthSession(sid);
  res.json({
    connected: Boolean(session),
    user: session
      ? {
          id: session.user.id,
          username: session.user.username,
          displayName: session.user.global_name || session.user.username,
          avatarUrl: getDiscordAvatarUrl(session.user),
        }
      : null,
  });
});

app.post('/api/auth/logout', (req, res) => {
  if (!isAllowedRequestOrigin(req.headers.origin)) {
    res.status(403).json({ error: 'Forbidden origin' });
    return;
  }
  const sid = req.cookies?.[SESSION_COOKIE_NAME] as string | undefined;
  deleteOAuthSession(sid);
  res.clearCookie(SESSION_COOKIE_NAME, BASE_COOKIE_OPTIONS);
  res.json({ ok: true });
});

// 2. Dashboard State & Live Discord Guilds/Roles Sync
app.get('/api/dashboard/state', async (req, res) => {
  const sid = req.cookies?.[SESSION_COOKIE_NAME] as string | undefined;
  const session = getOAuthSession(sid);
  const botStatus = getBotStatus();
  const botClient = getBotClient();
  const store = getStore();

  const creds = getEffectiveBotCredentials();
  const oauthConfigured = Boolean(creds.clientId && creds.clientSecret);

  // Build available guilds list (from user's admin guilds + bot guilds)
  const guildMap = new Map<
    string,
    {
      id: string;
      name: string;
      iconUrl: string | null;
      botPresent: boolean;
      supportsDualColor: boolean;
      memberCount: number;
    }
  >();

  if (session) {
    for (const g of session.guilds) {
      if (!hasGuildAdminPerm(g)) continue;
      const liveGuild = botClient?.guilds.cache.get(g.id);
      guildMap.set(g.id, {
        id: g.id,
        name: liveGuild?.name ?? g.name,
        iconUrl: liveGuild?.iconURL({ extension: 'png', size: 128 }) ?? getGuildIconUrl(g),
        botPresent: Boolean(liveGuild),
        supportsDualColor: liveGuild ? guildSupportsDualColors(liveGuild) : false,
        memberCount: liveGuild?.memberCount ?? 0,
      });
    }
  } else if (botClient?.isReady()) {
    // Also expose bot's guilds count metadata without leaking private server details until signed in
    // If OAuth is not configured yet but bot token IS configured, expose bot guilds for direct setup
    if (!oauthConfigured) {
      for (const liveGuild of botClient.guilds.cache.values()) {
        guildMap.set(liveGuild.id, {
          id: liveGuild.id,
          name: liveGuild.name,
          iconUrl: liveGuild.iconURL({ extension: 'png', size: 128 }),
          botPresent: true,
          supportsDualColor: guildSupportsDualColors(liveGuild),
          memberCount: liveGuild.memberCount,
        });
      }
    }
  }

  const guilds = Array.from(guildMap.values());
  let activeGuildId = store.selectedGuildId;
  if (!activeGuildId || !guildMap.has(activeGuildId)) {
    const firstWithBot = guilds.find((g) => g.botPresent) ?? guilds[0];
    activeGuildId = firstWithBot?.id ?? null;
  }

  type ServerRoleDto = {
    id: string;
    name: string;
    colorHex: string;
    position: number;
    managed: boolean;
    memberCount: number;
    iconUrl: string | null;
  };

  type ServerMemberDto = {
    id: string;
    username: string;
    displayName: string;
    avatarUrl: string | null;
  };

  type ServerChannelDto = {
    id: string;
    name: string;
    type: 'voice' | 'text' | 'category';
    parentId: string | null;
    position: number;
  };

  let activeGuildData: {
    config: ReturnType<typeof getOrCreateGuildConfig>;
    serverRoles: ServerRoleDto[];
    serverMembers: ServerMemberDto[];
    serverChannels: ServerChannelDto[];
  } | null = null;

  if (activeGuildId && guildMap.has(activeGuildId)) {
    const liveGuild = botClient?.guilds.cache.get(activeGuildId);
    const meta = guildMap.get(activeGuildId)!;
    const config = getOrCreateGuildConfig(activeGuildId, {
      guildName: meta.name,
      guildIconUrl: meta.iconUrl,
      supportsDualColor: meta.supportsDualColor,
    });

    const serverRoles: ServerRoleDto[] = [];
    const serverMembers: ServerMemberDto[] = [];
    const serverChannels: ServerChannelDto[] = [];

    if (liveGuild) {
      const rolesSorted = Array.from(liveGuild.roles.cache.values())
        .filter((r) => r.id !== liveGuild.id)
        .sort((a, b) => b.position - a.position);

      for (const r of rolesSorted) {
        serverRoles.push({
          id: r.id,
          name: r.name,
          colorHex: r.color ? intToHex(r.color) : '#94A3B8',
          position: r.position,
          managed: r.managed,
          memberCount: r.members.size,
          iconUrl: r.iconURL({ extension: 'png', size: 128 }),
        });
      }

      for (const m of liveGuild.members.cache.values()) {
        if (m.user.bot) continue;
        serverMembers.push({
          id: m.id,
          username: m.user.username,
          displayName: m.displayName,
          avatarUrl: m.user.displayAvatarURL({ extension: 'png', size: 128 }),
        });
      }

      for (const ch of liveGuild.channels.cache.values()) {
        if (ch.type === ChannelType.GuildVoice) {
          serverChannels.push({
            id: ch.id,
            name: ch.name,
            type: 'voice',
            parentId: ch.parentId ?? null,
            position: ch.position,
          });
        } else if (ch.type === ChannelType.GuildText) {
          serverChannels.push({
            id: ch.id,
            name: ch.name,
            type: 'text',
            parentId: ch.parentId ?? null,
            position: ch.position,
          });
        } else if (ch.type === ChannelType.GuildCategory) {
          serverChannels.push({
            id: ch.id,
            name: ch.name,
            type: 'category',
            parentId: null,
            position: ch.position,
          });
        }
      }
      serverChannels.sort((a, b) => a.position - b.position);
    }

    activeGuildData = {
      config,
      serverRoles,
      serverMembers: serverMembers.slice(0, 100),
      serverChannels,
    };
  }

  res.json({
    oauthConfigured,
    oauthConnected: Boolean(session),
    user: session
      ? {
          id: session.user.id,
          username: session.user.username,
          displayName: session.user.global_name || session.user.username,
          avatarUrl: getDiscordAvatarUrl(session.user),
        }
      : null,
    bot: {
      ...botStatus,
      inviteUrl: buildBotInviteUrl(),
    },
    guilds,
    guildConfigs: store.guilds,
    activeGuildId,
    activeGuild: activeGuildData,
    sandboxRole: store.sandboxRole,
    credentials: getCredentialStatus(),
    callbackPaths: {
      origin: process.env['APP_URL'] || '',
    },
  });
});

function authorizeGuildMutation(
  req: express.Request,
  res: express.Response,
  guildId: string,
): boolean {
  const creds = getEffectiveBotCredentials();
  const oauthConfigured = Boolean(creds.clientId && creds.clientSecret);
  const sid = req.cookies?.[SESSION_COOKIE_NAME] as string | undefined;
  const session = getOAuthSession(sid);

  if (req.headers.origin && !isAllowedRequestOrigin(req.headers.origin)) {
    res.status(403).json({ error: 'Forbidden origin' });
    return false;
  }

  if (oauthConfigured) {
    if (!session) {
      res.status(401).json({ error: 'يرجى تسجيل الدخول بحساب ديسكورد أولاً.' });
      return false;
    }
    const targetGuild = session.guilds.find((g) => g.id === guildId);
    if (!targetGuild || !hasGuildAdminPerm(targetGuild)) {
      res.status(403).json({ error: 'لا تملك صلاحية إدارة هذا السيرفر.' });
      return false;
    }
  }
  return true;
}

app.post('/api/guilds/:guildId/select', (req, res) => {
  const guildId = req.params['guildId'];
  if (!authorizeGuildMutation(req, res, guildId)) return;
  const store = getStore();
  store.selectedGuildId = guildId;
  persistStore();
  res.json({ ok: true, selectedGuildId: guildId });
});

app.post('/api/guilds/:guildId/sync', async (req, res) => {
  const guildId = req.params['guildId'];
  if (!authorizeGuildMutation(req, res, guildId)) return;

  const botClient = getBotClient();
  const liveGuild = botClient?.guilds.cache.get(guildId);
  if (!liveGuild) {
    res.status(404).json({ error: 'البوت غير موجود في هذا السيرفر بعد.' });
    return;
  }

  try {
    await liveGuild.roles.fetch().catch(() => null);
    await liveGuild.members.fetch({ time: 4000 }).catch(() => null);
    const cfg = getOrCreateGuildConfig(guildId, {
      guildName: liveGuild.name,
      guildIconUrl: liveGuild.iconURL({ extension: 'png', size: 128 }),
      supportsDualColor: guildSupportsDualColors(liveGuild),
    });
    for (const roleId of Object.keys(cfg.privateRoles)) {
      const liveRole = liveGuild.roles.cache.get(roleId) ?? (await liveGuild.roles.fetch(roleId).catch(() => null));
      if (liveRole) {
        await ensurePrivateRoleColorPriority(liveGuild, liveRole);
      }
      await syncPrivateRoleFromDiscord(liveGuild, roleId);
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'فشل التحديث' });
  }
});

app.post('/api/guilds/:guildId/granter', (req, res) => {
  const guildId = req.params['guildId'];
  if (!authorizeGuildMutation(req, res, guildId)) return;

  const {
    granterRoleId,
    granterRoleName,
    commandPrefix,
    blockedNameWords,
    transferAllowedUserIds,
    transferAllowedRoleIds,
  } = req.body as {
    granterRoleId?: string | null;
    granterRoleName?: string | null;
    commandPrefix?: string;
    blockedNameWords?: string[];
    transferAllowedUserIds?: string[];
    transferAllowedRoleIds?: string[];
  };
  const cfg = getOrCreateGuildConfig(guildId);
  if (granterRoleId !== undefined) cfg.granterRoleId = granterRoleId || null;
  if (granterRoleName !== undefined) cfg.granterRoleName = granterRoleName || null;
  if (typeof commandPrefix === 'string' && commandPrefix.trim()) {
    cfg.commandPrefix = commandPrefix.trim().slice(0, 20);
  }
  if (Array.isArray(blockedNameWords)) {
    cfg.blockedNameWords = blockedNameWords
      .map((w) => (typeof w === 'string' ? w.trim().slice(0, 50) : ''))
      .filter(Boolean);
  }
  if (Array.isArray(transferAllowedUserIds)) {
    cfg.transferAllowedUserIds = transferAllowedUserIds
      .map((id) => (typeof id === 'string' ? id.trim() : ''))
      .filter((id) => /^\d{16,22}$/.test(id));
  }
  if (Array.isArray(transferAllowedRoleIds)) {
    cfg.transferAllowedRoleIds = transferAllowedRoleIds
      .map((id) => (typeof id === 'string' ? id.trim() : ''))
      .filter((id) => /^\d{16,22}$/.test(id));
  }
  persistStore();
  res.json({ ok: true, config: cfg });
});

app.post('/api/guilds/:guildId/private-roles', async (req, res) => {
  const guildId = req.params['guildId'];
  if (!authorizeGuildMutation(req, res, guildId)) return;

  const botClient = getBotClient();
  const liveGuild = botClient?.guilds.cache.get(guildId);
  if (!liveGuild) {
    res.status(400).json({ error: 'يجب إضافة البوت إلى السيرفر أولاً.' });
    return;
  }

  const { existingRoleId, name, colorInput, iconUrl, ownerId, durationInput } = req.body as {
    existingRoleId?: string;
    name?: string;
    colorInput?: string;
    iconUrl?: string;
    ownerId?: string;
    durationInput?: string;
  };

  if (!ownerId) {
    res.status(400).json({ error: 'يرجى تحديد مالك الرول.' });
    return;
  }

  const guildCfg = getOrCreateGuildConfig(guildId);
  const parsedDuration = parseRoleDuration(
    typeof durationInput === 'string' && durationInput.trim() ? durationInput.trim() : '0',
  );
  if (!parsedDuration.valid) {
    res.status(400).json({ error: parsedDuration.error || 'مدة صلاحية الرول غير صالحة.' });
    return;
  }

  try {
    const ownerMember = await liveGuild.members.fetch({ user: ownerId, force: true });
    if (ownerMember.user.bot) {
      res.status(400).json({ error: 'لا يمكن إنشاء أو ربط رول خاص بحساب بوت.' });
      return;
    }
    const existingOwned = await findOrRecoverPrivateRoleByOwner(liveGuild, ownerMember.id);
    if (existingOwned) {
      const existingDiscordRole = await liveGuild.roles.fetch(existingOwned.roleId).catch(() => null);
      if (existingDiscordRole) {
        const liveOwnerName = (
          ownerMember.displayName ||
          ownerMember.user.globalName ||
          ownerMember.user.username
        ).trim();
        res.status(400).json({
          error: `لا يمكن إنشاء أو ربط الرول لأن العضو ${liveOwnerName} لديه رول خاص بالفعل («${existingOwned.name}»).`,
        });
        return;
      }
      deletePrivateRole(guildId, existingOwned.roleId);
    }
    if (existingRoleId) {
      const trackedRole = findPrivateRoleById(guildId, existingRoleId);
      if (trackedRole && trackedRole.ownerId !== ownerMember.id) {
        res.status(400).json({
          error: `رول «${trackedRole.name}» مملوك بالفعل للعضو ${trackedRole.ownerDisplayName || trackedRole.ownerUsername} — استخدم نقل الملكية بدلاً من الربط.`,
        });
        return;
      }
    }
    let discordRole = existingRoleId ? await liveGuild.roles.fetch(existingRoleId).catch(() => null) : null;
    const parsedColor = parseRoleColorInput(colorInput || '#4F8BFF');

    const roleAuditReason = buildVelorAuditReason(
      `VIP Roles Dashboard (${parsedDuration.durationLabel}) for ${ownerMember.user.username}`,
      ownerMember.id,
      parsedDuration.expiresAt,
    );

    let resolvedCardIconUrl: string | null = null;
    if (!discordRole) {
      if (!parsedColor.valid) {
        res.status(400).json({ error: parsedColor.error || 'لون غير صالح.' });
        return;
      }
      if (parsedColor.secondaryHex && !guildSupportsDualColors(liveGuild)) {
        res.status(400).json({ error: DUAL_COLOR_UNSUPPORTED_ERROR });
        return;
      }
      const trimmedName = name?.trim() || '';
      if (trimmedName) {
        const nameCheck = validateGuildRoleName(liveGuild, guildCfg, trimmedName);
        if (!nameCheck.allowed) {
          res.status(400).json({ error: nameCheck.reason || 'اسم الرول غير مسموح.' });
          return;
        }
      }
      const ownerDefaultName = (
        ownerMember.displayName ||
        ownerMember.user.globalName ||
        ownerMember.user.username
      ).trim();
      const finalRoleName = (trimmedName || `role of ${ownerDefaultName}`).slice(0, 80);
      const rawPrimaryInt = hexToInt(parsedColor.primaryHex);
      const safePrimaryInt = rawPrimaryInt === 0 ? 0x010101 : rawPrimaryInt;
      discordRole = await liveGuild.roles.create({
        name: finalRoleName,
        colors: { primaryColor: safePrimaryInt },
        reason: roleAuditReason,
      });
      await ensurePrivateRoleColorPriority(liveGuild, discordRole);
      if (parsedColor.secondaryHex) {
        const { usedDualColor } = await applyDiscordRoleColor(
          liveGuild,
          discordRole,
          parsedColor.primaryHex,
          parsedColor.secondaryHex,
        );
        if (!usedDualColor) {
          await discordRole.delete('Guild does not support dual role colors').catch(() => null);
          res.status(400).json({ error: DUAL_COLOR_UNSUPPORTED_ERROR });
          return;
        }
      }
      if (iconUrl && isSafeImageUrl(iconUrl)) {
        const iconRes = await applyDiscordRoleIconDetailed(discordRole, iconUrl, iconUrl);
        resolvedCardIconUrl = iconRes.iconUrl ?? iconUrl;
      }
    } else {
      if (ownerMember.roles.cache.has(discordRole.id)) {
        await discordRole.edit({ name: discordRole.name, reason: roleAuditReason }).catch(() => null);
      }
      await ensurePrivateRoleColorPriority(liveGuild, discordRole);
    }

    if (!ownerMember.roles.cache.has(discordRole.id)) {
      await ownerMember.roles.add(discordRole, roleAuditReason);
    }

    const primaryInt = discordRole.colors?.primaryColor ?? discordRole.color;
    const colorHex = primaryInt ? intToHex(primaryInt) : parsedColor.primaryHex;
    const members = discordRole.members.map((m) => ({
      id: m.id,
      username: m.user.username,
      displayName: m.displayName,
      avatarUrl: m.user.displayAvatarURL({ extension: 'png', size: 128 }),
    }));
    if (!members.some((m) => m.id === ownerMember.id)) {
      members.unshift({
        id: ownerMember.id,
        username: ownerMember.user.username,
        displayName: ownerMember.displayName,
        avatarUrl: ownerMember.user.displayAvatarURL({ extension: 'png', size: 128 }),
      });
    }

    const record = upsertPrivateRole({
      roleId: discordRole.id,
      guildId,
      name: discordRole.name,
      primaryColor: parsedColor.valid && !existingRoleId ? parsedColor.primaryHex : colorHex,
      secondaryColor: parsedColor.valid ? parsedColor.secondaryHex : null,
      colorLabel: parsedColor.valid && !existingRoleId ? parsedColor.labelAr : colorHex,
      iconUrl:
        discordRole.iconURL({ extension: 'png', size: 256 }) ||
        resolvedCardIconUrl ||
        (iconUrl && isSafeImageUrl(iconUrl) ? iconUrl : null),
      ownerId: ownerMember.id,
      ownerUsername: ownerMember.user.username,
      ownerDisplayName: ownerMember.displayName,
      ownerAvatarUrl: ownerMember.user.displayAvatarURL({ extension: 'png', size: 128 }),
      members,
      memberCount: members.length,
      updatedAt: new Date().toISOString(),
      expiresAt: parsedDuration.expiresAt,
      durationLabel: parsedDuration.durationLabel,
      cardVersion: 1,
    });

    res.json({ ok: true, role: record });
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'تعذر إنشاء أو ربط الرول في ديسكورد.',
    });
  }
});

app.patch('/api/guilds/:guildId/private-roles/:roleId', async (req, res) => {
  const guildId = req.params['guildId'];
  const roleId = req.params['roleId'];
  if (!authorizeGuildMutation(req, res, guildId)) return;

  const existing = findPrivateRoleById(guildId, roleId);
  if (!existing) {
    res.status(404).json({ error: 'الرول غير مسجل كرول خاص.' });
    return;
  }

  const botClient = getBotClient();
  const liveGuild = botClient?.guilds.cache.get(guildId);
  if (!liveGuild) {
    res.status(404).json({ error: 'البوت غير متصل بهذا السيرفر.' });
    return;
  }

  const discordRole = await liveGuild.roles.fetch(roleId).catch(() => null);
  if (!discordRole) {
    res.status(404).json({ error: 'تعذر العثور على الرول في السيرفر.' });
    return;
  }

  const { name, colorInput, iconUrl, ownerId, durationInput, addMemberId, removeMemberId } =
    req.body as {
      name?: string;
      colorInput?: string;
      iconUrl?: string | null;
      ownerId?: string;
      durationInput?: string;
      addMemberId?: string;
      removeMemberId?: string;
    };

  const guildCfg = getOrCreateGuildConfig(guildId);

  try {
    let updated: PrivateRoleRecord = { ...existing };

    if (!discordRole.editable) {
      const botName = liveGuild.members.me?.roles.highest.name || 'VELOR ROLE';
      res.status(403).json({
        error: `رول «${discordRole.name}» مرتفع فوق ورول البوت «${botName}» نازل تحته في إعدادات الرتب. ارفع رول البوت فوقه أولاً.`,
      });
      return;
    }

    if (typeof name === 'string' && name.trim() && name.trim() !== existing.name) {
      const cleanName = name.trim().slice(0, 80);
      const nameCheck = validateGuildRoleName(liveGuild, guildCfg, cleanName);
      if (!nameCheck.allowed) {
        res.status(400).json({ error: nameCheck.reason || 'اسم الرول غير مسموح.' });
        return;
      }
      await discordRole.setName(cleanName);
      updated.name = cleanName;
    }

    let durationChanged = false;
    if (typeof durationInput === 'string' && durationInput.trim()) {
      const parsedDuration = parseRoleDuration(durationInput.trim());
      if (!parsedDuration.valid) {
        res.status(400).json({ error: parsedDuration.error || 'مدة صلاحية الرول غير صالحة.' });
        return;
      }
      updated.expiresAt = parsedDuration.expiresAt;
      updated.durationLabel = parsedDuration.durationLabel;
      durationChanged = true;
    }

    if (typeof colorInput === 'string' && colorInput.trim()) {
      const parsed = parseRoleColorInput(colorInput);
      if (!parsed.valid) {
        res.status(400).json({ error: parsed.error || 'لون غير صالح.' });
        return;
      }
      const { usedDualColor } = await applyDiscordRoleColor(
        liveGuild,
        discordRole,
        parsed.primaryHex,
        parsed.secondaryHex,
      );
      if (parsed.secondaryHex && !usedDualColor) {
        res.status(400).json({ error: DUAL_COLOR_UNSUPPORTED_ERROR });
        return;
      }
      updated.primaryColor = parsed.primaryHex;
      updated.secondaryColor = parsed.secondaryHex;
      updated.colorLabel = parsed.labelAr;
    }

    if (iconUrl !== undefined) {
      if (iconUrl && !isSafeImageUrl(iconUrl)) {
        res.status(400).json({ error: 'صورة الرول يجب أن تكون ملفاً مرفوعاً أو رابط HTTPS صالحاً.' });
        return;
      }
      const iconRes = await applyDiscordRoleIconDetailed(discordRole, iconUrl || null, iconUrl || null);
      if (!iconRes.ok && iconRes.reason === 'invalid_image') {
        res.status(400).json({ error: iconRes.errorMessage || 'صورة الرول غير صالحة.' });
        return;
      }
      updated.iconUrl = iconRes.iconUrl ?? (iconUrl || null);
    }

    if (ownerId && ownerId !== existing.ownerId) {
      const newOwner = await liveGuild.members.fetch({ user: ownerId, force: true });
      if (newOwner.user.bot) {
        res.status(400).json({ error: 'لا يمكن نقل ملكية رول خاص إلى حساب بوت.' });
        return;
      }
      const targetExisting = await findOrRecoverPrivateRoleByOwner(liveGuild, newOwner.id);
      if (targetExisting) {
        const targetDiscordRole = await liveGuild.roles.fetch(targetExisting.roleId).catch(() => null);
        if (targetDiscordRole) {
          const liveNewOwnerName = (
            newOwner.displayName ||
            newOwner.user.globalName ||
            newOwner.user.username
          ).trim();
          res.status(400).json({
            error: `لا يمكن نقل الملكية لأن العضو ${liveNewOwnerName} لديه رول خاص بالفعل («${targetExisting.name}»).`,
          });
          return;
        }
        deletePrivateRole(guildId, targetExisting.roleId);
      }
      const oldOwner = await liveGuild.members.fetch(existing.ownerId).catch(() => null);
      const transferAuditReason = buildVelorAuditReason(
        `Private VIP role transferred via Dashboard to ${newOwner.user.username}`,
        newOwner.id,
        updated.expiresAt,
      );
      if (!newOwner.roles.cache.has(discordRole.id)) {
        await newOwner.roles.add(discordRole, transferAuditReason);
      } else {
        await discordRole.edit({ name: discordRole.name, reason: transferAuditReason }).catch(() => null);
      }
      if (oldOwner && oldOwner.roles.cache.has(discordRole.id)) {
        await oldOwner.roles.remove(discordRole, transferAuditReason).catch(() => null);
      }
      updated.ownerId = newOwner.id;
      updated.ownerUsername = newOwner.user.username;
      updated.ownerDisplayName = newOwner.displayName;
      updated.ownerAvatarUrl = newOwner.user.displayAvatarURL({ extension: 'png', size: 128 });
    } else if (durationChanged) {
      const durationAuditReason = buildVelorAuditReason(
        `Private VIP role duration updated via Dashboard (${updated.durationLabel || 'محدث'})`,
        updated.ownerId,
        updated.expiresAt,
      );
      await discordRole.edit({ name: discordRole.name, reason: durationAuditReason }).catch(() => null);
    }

    if (addMemberId) {
      const member = await liveGuild.members.fetch(addMemberId);
      await member.roles.add(
        discordRole,
        buildVelorMemberGrantAuditReason(
          `Private VIP Role Member Grant via Dashboard to ${member.user.username}`,
          updated.ownerId,
          member.id,
          updated.expiresAt,
        ),
      );
      await ensurePrivateRoleColorPriority(liveGuild, discordRole);
    }

    if (removeMemberId) {
      if (removeMemberId === updated.ownerId) {
        res.status(400).json({ error: 'لا يمكن إزالة مالك الرول الرسمي.' });
        return;
      }
      const member = await liveGuild.members.fetch(removeMemberId);
      await member.roles.remove(
        discordRole,
        buildVelorMemberGrantAuditReason(
          `Private VIP Role Member Removed via Dashboard from ${member.user.username}`,
          updated.ownerId,
          member.id,
          updated.expiresAt,
        ),
      );
    }

    upsertPrivateRole(updated);
    const synced = (await syncPrivateRoleFromDiscord(liveGuild, roleId)) ?? updated;
    await refreshTrackedRoleMessage(liveGuild, synced);
    res.json({ ok: true, role: synced });
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'فشل تعديل الرول في ديسكورد.',
    });
  }
});

app.delete('/api/guilds/:guildId/private-roles/:roleId', async (req, res) => {
  const guildId = req.params['guildId'];
  const roleId = req.params['roleId'];
  if (!authorizeGuildMutation(req, res, guildId)) return;

  const deleteFromDiscord = req.query['deleteDiscordRole'] === 'true';
  if (deleteFromDiscord) {
    const existing = findPrivateRoleById(guildId, roleId);
    const botClient = getBotClient();
    const liveGuild = botClient?.guilds.cache.get(guildId);
    if (existing && liveGuild) {
      const ok = await revokePrivateRoleFromGuild(
        liveGuild,
        existing,
        'تم سحب الرول الخاص وحذفه من لوحة التحكم',
      );
      res.json({ ok, deletedFromDiscord: true });
      return;
    }
  }

  const deleted = deletePrivateRole(guildId, roleId);
  res.json({ ok: deleted, deletedFromDiscord: false });
});

app.delete('/api/guilds/:guildId/roles', async (req, res) => {
  const guildId = req.params['guildId'];
  if (!authorizeGuildMutation(req, res, guildId)) return;

  const botClient = getBotClient();
  const liveGuild = botClient?.guilds.cache.get(guildId);
  if (!liveGuild) {
    res.status(400).json({ error: 'البوت غير متصل بهذا السيرفر حالياً.' });
    return;
  }

  try {
    const result = await deleteAllServerRoles(
      liveGuild,
      'All deletable server roles wiped via Dashboard (settings preserved)',
    );
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'تعذر حذف رولات السيرفر.',
    });
  }
});

app.delete('/api/guilds/:guildId/roles/:roleId', async (req, res) => {
  const guildId = req.params['guildId'];
  const roleId = req.params['roleId'];
  if (!authorizeGuildMutation(req, res, guildId)) return;

  const botClient = getBotClient();
  const liveGuild = botClient?.guilds.cache.get(guildId);
  if (!liveGuild) {
    res.status(400).json({ error: 'البوت غير متصل بهذا السيرفر حالياً.' });
    return;
  }

  try {
    const result = await deleteSingleServerRole(
      liveGuild,
      roleId,
      'Single server role deleted via Dashboard',
    );
    if (!result.ok) {
      res.status(400).json({ error: result.error || 'تعذر حذف هذا الرول.' });
      return;
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'تعذر حذف الرول من السيرفر.',
    });
  }
});

// 2b. Join-to-Create Temp Voice Rooms & Control Panel Endpoints
app.get('/api/guilds/:guildId/voice-config', (req, res) => {
  const guildId = req.params['guildId'];
  const cfg = getOrCreateGuildConfig(guildId);
  res.json({
    voiceConfig: getVoiceConfig(guildId),
    activeVoiceRooms: Object.values(cfg.activeVoiceRooms || {}),
  });
});

app.post('/api/guilds/:guildId/voice-config', (req, res) => {
  const guildId = req.params['guildId'];
  if (!authorizeGuildMutation(req, res, guildId)) return;

  const body = req.body as {
    enabled?: boolean;
    hubChannelId?: string | null;
    panelChannelId?: string | null;
    categoryId?: string | null;
    nameTemplate?: string;
    lockChatByDefault?: boolean;
  };

  const patch: Record<string, unknown> = {};
  if (typeof body.enabled === 'boolean') patch.enabled = body.enabled;
  if (body.hubChannelId !== undefined) patch.hubChannelId = body.hubChannelId || null;
  if (body.panelChannelId !== undefined) patch.panelChannelId = body.panelChannelId || null;
  if (body.categoryId !== undefined) patch.categoryId = body.categoryId || null;
  if (typeof body.nameTemplate === 'string' && body.nameTemplate.trim()) {
    patch.nameTemplate = body.nameTemplate.trim().slice(0, 60);
  }
  if (typeof body.lockChatByDefault === 'boolean') patch.lockChatByDefault = body.lockChatByDefault;

  const saved = updateVoiceConfig(guildId, patch);
  res.json({ ok: true, voiceConfig: saved });
});

app.post('/api/guilds/:guildId/voice-panel/publish', async (req, res) => {
  const guildId = req.params['guildId'];
  if (!authorizeGuildMutation(req, res, guildId)) return;

  const botClient = getBotClient();
  const liveGuild = botClient?.guilds.cache.get(guildId);
  if (!liveGuild) {
    res.status(400).json({ error: 'البوت غير متصل بهذا السيرفر حالياً.' });
    return;
  }

  const body = (req.body || {}) as {
    hubName?: string;
    panelName?: string;
    categoryName?: string;
    hubChannelId?: string | null;
    panelChannelId?: string | null;
    categoryId?: string | null;
    nameTemplate?: string;
    lockChatByDefault?: boolean;
    autoCreateMissing?: boolean;
  };

  try {
    const result = await setupOrRefreshVoicePanel(liveGuild, {
      hubName: body.hubName,
      panelName: body.panelName,
      categoryName: body.categoryName,
      hubChannelId: body.hubChannelId,
      panelChannelId: body.panelChannelId,
      categoryId: body.categoryId,
      nameTemplate: body.nameTemplate,
      lockChatByDefault: body.lockChatByDefault,
      autoCreateMissing: body.autoCreateMissing !== false,
    });
    if (!result.ok) {
      res.status(400).json({ error: result.error || 'تعذر تجهيز غرفة التحكم.' });
      return;
    }
    res.json(result);
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'تعذر نشر لوحة التحكم في ديسكورد.',
    });
  }
});

app.delete('/api/guilds/:guildId/voice-rooms/:channelId', async (req, res) => {
  const guildId = req.params['guildId'];
  const channelId = req.params['channelId'];
  if (!authorizeGuildMutation(req, res, guildId)) return;

  const botClient = getBotClient();
  const liveGuild = botClient?.guilds.cache.get(guildId);
  if (!liveGuild) {
    res.status(400).json({ error: 'البوت غير متصل بهذا السيرفر حالياً.' });
    return;
  }

  try {
    await deleteTempVoiceRoomById(liveGuild, channelId, 'VELOR ROLE — حذف يدوي من لوحة التحكم');
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'تعذر حذف الروم الصوتي.',
    });
  }
});

// 3. Sandbox Card Studio & !رولي Simulator Endpoints
app.post('/api/sandbox/role', (req, res) => {
  if (req.headers.origin && !isAllowedRequestOrigin(req.headers.origin)) {
    res.status(403).json({ error: 'Forbidden origin' });
    return;
  }

  const current = getStore().sandboxRole;
  const { name, colorInput, iconUrl, ownerDisplayName, ownerUsername, addMemberName, removeMemberId } =
    req.body as {
      name?: string;
      colorInput?: string;
      iconUrl?: string | null;
      ownerDisplayName?: string;
      ownerUsername?: string;
      addMemberName?: string;
      removeMemberId?: string;
    };

  let next = { ...current, members: [...current.members] };

  if (typeof name === 'string' && name.trim()) {
    next.name = name.trim().slice(0, 60);
  }

  if (typeof colorInput === 'string' && colorInput.trim()) {
    const parsed = parseRoleColorInput(colorInput);
    if (!parsed.valid) {
      res.status(400).json({ error: parsed.error || 'لون غير صالح' });
      return;
    }
    next.primaryColor = parsed.primaryHex;
    next.secondaryColor = parsed.secondaryHex;
    next.colorLabel = parsed.labelAr;
  }

  if (iconUrl !== undefined) {
    if (iconUrl && !isSafeImageUrl(iconUrl)) {
      res.status(400).json({ error: 'رابط الصورة يجب أن يكون HTTPS صالحاً أو من أيقونات النظام.' });
      return;
    }
    next.iconUrl = iconUrl || null;
  }

  if (typeof ownerDisplayName === 'string' && ownerDisplayName.trim()) {
    next.ownerDisplayName = ownerDisplayName.trim().slice(0, 40);
  }
  if (typeof ownerUsername === 'string' && ownerUsername.trim()) {
    next.ownerUsername = ownerUsername.trim().replace(/^@/, '').slice(0, 32);
  }

  if (typeof addMemberName === 'string' && addMemberName.trim()) {
    const clean = addMemberName.trim().slice(0, 32);
    const id = `${Date.now()}`;
    next.members.push({
      id,
      username: clean.toLowerCase().replace(/\s+/g, '_'),
      displayName: clean,
      avatarUrl: null,
    });
  }

  if (removeMemberId) {
    if (removeMemberId === next.ownerId) {
      res.status(400).json({ error: 'لا يمكن إزالة مالك الرول الرسمي.' });
      return;
    }
    next.members = next.members.filter((m) => m.id !== removeMemberId);
  }

  const saved = upsertPrivateRole(next);
  res.json({ ok: true, role: saved });
});

// 4. Persistent Bot Credentials & Backup Endpoints
app.get('/api/bot/credentials', (_req, res) => {
  res.json({
    credentials: getCredentialStatus(),
    bot: {
      ...getBotStatus(),
      inviteUrl: buildBotInviteUrl(),
    },
  });
});

app.post('/api/bot/credentials', async (req, res) => {
  if (req.headers.origin && !isAllowedRequestOrigin(req.headers.origin)) {
    res.status(403).json({ error: 'Forbidden origin' });
    return;
  }

  const { clientId, clientSecret, botToken } = req.body as {
    clientId?: string;
    clientSecret?: string;
    botToken?: string;
  };

  if (clientId && clientId.trim() && !/^\d{16,22}$/.test(clientId.trim())) {
    res.status(400).json({ error: 'صيغة Client ID غير صحيحة (يجب أن تكون أرقاماً من ديسكورد).' });
    return;
  }

  if (botToken && botToken.trim() && /\s/.test(botToken.trim())) {
    res.status(400).json({ error: 'توكن البوت لا يجب أن يحتوي على مسافات.' });
    return;
  }

  const credentials = saveBotCredentials({
    clientId: typeof clientId === 'string' ? clientId : undefined,
    clientSecret: typeof clientSecret === 'string' ? clientSecret : undefined,
    botToken: typeof botToken === 'string' ? botToken : undefined,
  });

  if (typeof botToken === 'string' && botToken.trim()) {
    await startDiscordBot();
  }

  res.json({
    ok: true,
    credentials,
    bot: {
      ...getBotStatus(),
      inviteUrl: buildBotInviteUrl(),
    },
  });
});

app.post('/api/bot/reconnect', async (req, res) => {
  if (req.headers.origin && !isAllowedRequestOrigin(req.headers.origin)) {
    res.status(403).json({ error: 'Forbidden origin' });
    return;
  }
  await startDiscordBot();
  res.json({
    ok: true,
    credentials: getCredentialStatus(),
    bot: {
      ...getBotStatus(),
      inviteUrl: buildBotInviteUrl(),
    },
  });
});

app.delete('/api/bot/credentials', async (req, res) => {
  if (req.headers.origin && !isAllowedRequestOrigin(req.headers.origin)) {
    res.status(403).json({ error: 'Forbidden origin' });
    return;
  }
  const credentials = clearVaultCredentials();
  await startDiscordBot();
  res.json({
    ok: true,
    credentials,
    bot: {
      ...getBotStatus(),
      inviteUrl: buildBotInviteUrl(),
    },
  });
});

app.get('/api/project/export.zip', (_req, res) => {
  try {
    const zipBuf = buildProjectZipBuffer();
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="velor-vip-roles-bot.zip"');
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    res.send(zipBuf);
  } catch (err) {
    console.error('Project ZIP export error:', err);
    res.status(500).json({ error: 'تعذر إنشاء ملف ZIP للمشروع.' });
  }
});

app.get('/api/backup/export', (_req, res) => {
  const store = getStore();
  res.setHeader('Content-Disposition', 'attachment; filename="vip-roles-backup.json"');
  res.json({
    exportedAt: new Date().toISOString(),
    selectedGuildId: store.selectedGuildId,
    discordClientId: getEffectiveBotCredentials().clientId || null,
    guilds: store.guilds,
    sandboxRole: store.sandboxRole,
  });
});

app.post('/api/backup/import', (req, res) => {
  if (req.headers.origin && !isAllowedRequestOrigin(req.headers.origin)) {
    res.status(403).json({ error: 'Forbidden origin' });
    return;
  }
  const payload = req.body as {
    selectedGuildId?: string | null;
    discordClientId?: string | null;
    guilds?: ReturnType<typeof getStore>['guilds'];
    sandboxRole?: Partial<PrivateRoleRecord> | null;
  };
  if (!payload || typeof payload !== 'object' || typeof payload.guilds !== 'object') {
    res.status(400).json({ error: 'ملف النسخة الاحتياطية غير صالح.' });
    return;
  }
  const store = getStore();
  if (payload.guilds) {
    for (const [gid, gcfg] of Object.entries(payload.guilds)) {
      if (gcfg && typeof gcfg === 'object' && gcfg.guildId === gid) {
        const existing = store.guilds[gid];
        const mergedRoles: Record<string, PrivateRoleRecord> = {};
        const cloudRoles = gcfg.privateRoles || {};
        const localRoles = existing?.privateRoles || {};

        for (const [rid, cloudRole] of Object.entries(cloudRoles)) {
          if (cloudRole && typeof cloudRole === 'object') {
            mergedRoles[rid] = cloudRole;
          }
        }
        for (const [rid, localRole] of Object.entries(localRoles)) {
          const cloudRole = mergedRoles[rid];
          if (!cloudRole) {
            mergedRoles[rid] = localRole;
          } else {
            mergedRoles[rid] = {
              ...cloudRole,
              ...localRole,
              expiresAt: localRole.expiresAt ?? cloudRole.expiresAt ?? null,
              durationLabel: localRole.durationLabel ?? cloudRole.durationLabel ?? null,
              colorLabel:
                localRole.colorLabel && !localRole.colorLabel.startsWith('#')
                  ? localRole.colorLabel
                  : cloudRole.colorLabel || localRole.colorLabel,
              lastCardMessage: localRole.lastCardMessage ?? cloudRole.lastCardMessage ?? null,
              members: localRole.members.length > 0 ? localRole.members : cloudRole.members || [],
            };
          }
        }

        store.guilds[gid] = {
          ...gcfg,
          ...(existing || {}),
          granterRoleId: existing?.granterRoleId || gcfg.granterRoleId || null,
          granterRoleName: existing?.granterRoleName || gcfg.granterRoleName || null,
          commandPrefix:
            existing?.commandPrefix && existing.commandPrefix !== '!رولي'
              ? existing.commandPrefix
              : gcfg.commandPrefix || existing?.commandPrefix || '!رولي',
          blockedNameWords:
            existing?.blockedNameWords && existing.blockedNameWords.length > 0
              ? existing.blockedNameWords
              : gcfg.blockedNameWords || [],
          transferAllowedUserIds:
            existing?.transferAllowedUserIds && existing.transferAllowedUserIds.length > 0
              ? existing.transferAllowedUserIds
              : gcfg.transferAllowedUserIds || [],
          transferAllowedRoleIds:
            existing?.transferAllowedRoleIds && existing.transferAllowedRoleIds.length > 0
              ? existing.transferAllowedRoleIds
              : gcfg.transferAllowedRoleIds || [],
          voiceConfig:
            existing?.voiceConfig?.hubChannelId
              ? existing.voiceConfig
              : gcfg.voiceConfig || existing?.voiceConfig,
          privateRoles: mergedRoles,
        };
      }
    }
  }
  if (payload.selectedGuildId !== undefined && !store.selectedGuildId) {
    store.selectedGuildId = payload.selectedGuildId;
  }
  if (payload.sandboxRole && typeof payload.sandboxRole === 'object') {
    store.sandboxRole = {
      ...store.sandboxRole,
      ...payload.sandboxRole,
      members: payload.sandboxRole.members ?? store.sandboxRole.members,
    };
  }
  if (
    typeof payload.discordClientId === 'string' &&
    /^\d{16,22}$/.test(payload.discordClientId.trim()) &&
    !getEffectiveBotCredentials().clientId
  ) {
    saveBotCredentials({ clientId: payload.discordClientId.trim() });
  }
  persistStore();
  res.json({ ok: true });
});

// 5. Direct Image Upload & Local Serving (no external URL required)
app.post('/api/uploads/role-icon', (req, res) => {
  if (req.headers.origin && !isAllowedRequestOrigin(req.headers.origin)) {
    res.status(403).json({ error: 'Forbidden origin' });
    return;
  }
  const { dataUrl } = req.body as { dataUrl?: string };
  if (typeof dataUrl !== 'string' || !dataUrl.trim()) {
    res.status(400).json({ error: 'يرجى اختيار ملف صورة أولاً.' });
    return;
  }
  try {
    const saved = saveBase64DataUrl(dataUrl);
    res.json({ ok: true, iconUrl: saved.iconUrl });
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : 'تعذر حفظ الصورة المرفوعة.',
    });
  }
});

app.get('/api/role-icons/:filename', (req, res) => {
  const filename = req.params['filename'];
  const info = resolveLocalIconPath(filename);
  if (!info) {
    res.status(404).send('Icon not found');
    return;
  }
  res.setHeader('Content-Type', info.mime);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.sendFile(info.filePath);
});

// 6. Live Color Parser Preview Endpoint
app.post('/api/color/parse', (req, res) => {
  const { input } = req.body as { input?: string };
  const parsed = parseRoleColorInput(typeof input === 'string' ? input : '');
  res.json(parsed);
});

// 7. Dynamic Role Card & Live Voice Room PNG Image Endpoints
app.get('/api/cards/voice-panel.png', async (req, res) => {
  const guildId = typeof req.query['guildId'] === 'string' ? req.query['guildId'] : null;
  const botClient = getBotClient();
  const liveGuild = guildId ? botClient?.guilds.cache.get(guildId) : null;
  const cfg = guildId ? getOrCreateGuildConfig(guildId) : null;
  const activeRooms = cfg ? Object.values(cfg.activeVoiceRooms || {}) : [];
  const sampleRoom = activeRooms[0];

  try {
    if (sampleRoom) {
      const owner = liveGuild
        ? liveGuild.members.cache.get(sampleRoom.ownerId) ??
          (await liveGuild.members.fetch(sampleRoom.ownerId).catch(() => null))
        : null;
      const ch = liveGuild ? liveGuild.channels.cache.get(sampleRoom.channelId) : null;
      const memberCount = ch && ch.type === ChannelType.GuildVoice ? ch.members.size : 1;
      const allowedRole =
        liveGuild && sampleRoom.allowedRoleId
          ? liveGuild.roles.cache.get(sampleRoom.allowedRoleId) ?? null
          : null;
      const png = await renderTempVoiceRoomCardPng(sampleRoom, {
        guildName: liveGuild?.name || cfg?.guildName || 'VELOR ROLE',
        ownerDisplayName: owner?.displayName || owner?.user.username || 'مالك الروم',
        ownerUsername: owner?.user.username,
        ownerAvatarUrl: owner?.user.displayAvatarURL({ extension: 'png', size: 128 }) || null,
        memberCount,
        allowedRoleName: allowedRole?.name || null,
      });
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'no-store, max-age=0');
      res.send(png);
      return;
    }

    const demoRoom = {
      channelId: 'preview',
      guildId: guildId || 'preview',
      ownerId: '0',
      name: 'روم راعي الرول',
      userLimit: 6,
      locked: false,
      hidden: false,
      chatLocked: false,
      allowedRoleId: null,
      linkedPrivateRoleId: null,
      blacklistUserIds: ['1'],
      mutedUserIds: [],
      createdAt: new Date(Date.now() - 24 * 60_000).toISOString(),
    };
    const png = await renderTempVoiceRoomCardPng(demoRoom, {
      guildName: liveGuild?.name || cfg?.guildName || 'VELOR ROLE',
      ownerDisplayName: 'معالي المستشار',
      ownerUsername: 'qq_xx_dd',
      ownerAvatarUrl: liveGuild?.iconURL({ extension: 'png', size: 128 }) || null,
      memberCount: 3,
      allowedRoleName: null,
    });
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    res.send(png);
  } catch (err) {
    console.error('Voice panel card render error:', err);
    res.status(500).send('Failed to render voice panel card');
  }
});

app.get('/api/cards/:guildId/voice-rooms/:channelId.png', async (req, res) => {
  const guildId = req.params['guildId'];
  const channelId = req.params['channelId'];
  const cfg = getOrCreateGuildConfig(guildId);
  const room = cfg.activeVoiceRooms?.[channelId];
  if (!room) {
    res.status(404).send('Voice room not found');
    return;
  }
  const botClient = getBotClient();
  const liveGuild = botClient?.guilds.cache.get(guildId);
  try {
    const owner = liveGuild
      ? liveGuild.members.cache.get(room.ownerId) ??
        (await liveGuild.members.fetch(room.ownerId).catch(() => null))
      : null;
    const ch = liveGuild ? liveGuild.channels.cache.get(room.channelId) : null;
    const memberCount = ch && ch.type === ChannelType.GuildVoice ? ch.members.size : 0;
    const allowedRole =
      liveGuild && room.allowedRoleId
        ? liveGuild.roles.cache.get(room.allowedRoleId) ?? null
        : null;
    const png = await renderTempVoiceRoomCardPng(room, {
      guildName: liveGuild?.name || cfg.guildName,
      ownerDisplayName: owner?.displayName || owner?.user.username || room.ownerId,
      ownerUsername: owner?.user.username,
      ownerAvatarUrl: owner?.user.displayAvatarURL({ extension: 'png', size: 128 }) || null,
      memberCount,
      allowedRoleName: allowedRole?.name || null,
    });
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    res.send(png);
  } catch (err) {
    console.error('Live voice room card render error:', err);
    res.status(500).send('Failed to render voice room card');
  }
});

app.get('/api/cards/:guildId/active-roles.png', async (req, res) => {
  const guildId = req.params['guildId'];
  const cfg = getOrCreateGuildConfig(guildId);
  const botClient = getBotClient();
  const liveGuild = botClient?.guilds.cache.get(guildId);
  const roles = Object.values(cfg.privateRoles).sort((a, b) => b.memberCount - a.memberCount);
  try {
    const png = await renderActiveRolesListCardPng(
      liveGuild?.name || cfg.guildName,
      roles,
      liveGuild?.iconURL({ extension: 'png', size: 128 }) || cfg.guildIconUrl,
    );
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    res.send(png);
  } catch (err) {
    console.error('Active roles card render error:', err);
    res.status(500).send('Failed to render active roles card');
  }
});

app.get('/api/cards/:guildId/:roleId.png', async (req, res) => {
  const guildId = req.params['guildId'];
  const roleId = req.params['roleId'];
  const role = findPrivateRoleById(guildId, roleId);
  if (!role) {
    res.status(404).send('Role card not found');
    return;
  }

  try {
    const png = await renderRoleCardPng(role);
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    res.send(png);
  } catch (err) {
    console.error('Card render error:', err);
    res.status(500).send('Failed to render card');
  }
});
}

if (!isBotOnlyMode) {
  registerDashboardRoutes();
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatUptimeArabic(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${h} ساعة و ${m} دقيقة`;
  if (m > 0) return `${m} دقيقة و ${sec} ثانية`;
  return `${sec} ثانية`;
}

function renderBotOnlyStatusHtml(): string {
  const status = getBotStatus();
  const keepAlive = getKeepAliveStatus();
  const statusLabel = !status.configured
    ? 'التوكن غير مضاف'
    : status.connected
      ? 'البوت متصل ويعمل الآن'
      : status.loginStage === 'failed'
        ? 'البوت غير متصل — تعثر الاتصال'
        : 'البوت غير متصل — جاري المحاولة';
  const statusBg = !status.configured || status.loginStage === 'failed'
    ? '#7f1d1d'
    : status.connected
      ? '#065f46'
      : '#78350f';
  const botDisplay = status.botUsername
    ? escapeHtml(status.botUsername)
    : 'غير متصل بعد';
  const debugBlock = !status.connected && (status.lastWsDebug || status.nextRetryInSeconds > 0)
    ? `<div style="margin-top:12px;padding:12px 14px;border-radius:10px;background:#171a26;color:#cbd5e1;font-size:12px;line-height:1.7;"><div>مرحلة الاتصال: <strong>${escapeHtml(status.loginStage)}</strong>${status.nextRetryInSeconds > 0 ? ` · إعادة المحاولة بعد ${status.nextRetryInSeconds} ثانية` : ''}</div>${status.lastWsDebug ? `<div style="margin-top:4px;color:#94a3b8;direction:ltr;text-align:left;word-break:break-word;">${escapeHtml(status.lastWsDebug)}</div>` : ''}</div>`
    : '';
  const errorBlock = status.lastError
    ? `<div style="margin-top:14px;padding:14px 16px;border-radius:12px;background:#2a1215;border:1px solid #7f1d1d;color:#fecaca;line-height:1.7;"><strong>آخر رسالة من البوت:</strong><br/>${escapeHtml(status.lastError)}</div>`
    : '';

  return `<!doctype html>
<html lang="ar" dir="rtl">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <meta http-equiv="refresh" content="15" />
  <title>VELOR Bot — وضع البوت فقط</title>
</head>
<body style="margin:0;min-height:100vh;background:#0a0b10;color:#e5e7eb;font-family:system-ui,-apple-system,sans-serif;display:flex;align-items:center;justify-content:center;padding:24px;">
  <main style="width:100%;max-width:520px;background:#12141d;border:1px solid #232738;border-radius:16px;padding:24px;box-sizing:border-box;">
    <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;">
      <h1 style="margin:0;font-size:20px;color:#fff;">VELOR ROLE BOT</h1>
      <span style="padding:6px 12px;border-radius:8px;font-size:13px;font-weight:600;background:${statusBg};color:#fff;">${statusLabel}</span>
    </div>
    <p style="margin:10px 0 18px;color:#9ca3af;font-size:14px;line-height:1.6;">وضع تشغيل البوت فقط نشط، وتم تعطيل لوحة التحكم لتسريع الاستضافة وتوفير الذاكرة.</p>
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;font-size:14px;">
      <div style="background:#171a26;padding:12px;border-radius:10px;">
        <div style="color:#9ca3af;font-size:12px;">حساب البوت</div>
        <div style="margin-top:4px;font-weight:600;color:#fff;">${botDisplay}</div>
      </div>
      <div style="background:#171a26;padding:12px;border-radius:10px;">
        <div style="color:#9ca3af;font-size:12px;">عدد السيرفرات</div>
        <div style="margin-top:4px;font-weight:600;color:#fff;">${status.guildCount}</div>
      </div>
      <div style="background:#171a26;padding:12px;border-radius:10px;">
        <div style="color:#9ca3af;font-size:12px;">صلاحية قراءة الرسائل</div>
        <div style="margin-top:4px;font-weight:600;color:#fff;">${status.intents.messageContent ? 'مفعّلة' : 'غير مفعّلة'}</div>
      </div>
      <div style="background:#171a26;padding:12px;border-radius:10px;">
        <div style="color:#9ca3af;font-size:12px;">مدة التشغيل</div>
        <div style="margin-top:4px;font-weight:600;color:#fff;">${formatUptimeArabic(process.uptime())}</div>
      </div>
    </div>
    ${debugBlock}
    ${errorBlock}
    <div style="margin-top:16px;padding-top:12px;border-top:1px solid #232738;font-size:12px;color:#9ca3af;display:flex;justify-content:space-between;">
      <span>نبض Keep-Alive: ${keepAlive.pulseCount}</span>
      <span>تحديث تلقائي كل 15 ثانية</span>
    </div>
  </main>
</body>
</html>`;
}

// 8. 24/7 Keep-Alive & Uptime Monitor Health Endpoint (supports GET & HEAD)
app.all('/api/health', (req, res) => {
  ensureBotConnected();
  const status = getBotStatus();
  if (req.method === 'HEAD') {
    res.status(200).end();
    return;
  }
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.status(200).json({
    ok: true,
    mode: isBotOnlyMode ? 'bot-only' : 'full',
    uptimeSeconds: Math.floor(process.uptime()),
    botConfigured: status.configured,
    botConnected: status.connected,
    botId: status.botId,
    botUsername: status.botUsername,
    guildCount: status.guildCount,
    messageContentIntent: status.intents.messageContent,
    guildMembersIntent: status.intents.guildMembers,
    loginStage: status.loginStage,
    lastWsDebug: status.lastWsDebug,
    nextRetryInSeconds: status.nextRetryInSeconds,
    lastError: status.lastError,
    keepAlive: getKeepAliveStatus(),
  });
});

async function startServer() {
  const port = Number(process.env['PORT'] || 3000);
  const creds = getEffectiveBotCredentials();

  console.log(
    isBotOnlyMode
      ? `Starting VELOR Discord Bot in BOT-ONLY mode (dashboard & Vite disabled, token configured: ${Boolean(creds.botToken)})...`
      : `Starting VELOR Server + Bot in FULL mode (token configured: ${Boolean(creds.botToken)})...`,
  );

  // Start Discord bot in background if DISCORD_BOT_TOKEN is configured
  void startDiscordBot();

  if (isBotOnlyMode) {
    app.get('/', (_req, res) => {
      ensureBotConnected();
      res.setHeader('Cache-Control', 'no-store, max-age=0');
      res.type('html').send(renderBotOnlyStatusHtml());
    });
    app.use((_req, res) => {
      res.status(404).json({
        ok: false,
        mode: 'bot-only',
        message: 'Dashboard disabled in bot-only mode',
      });
    });
  } else if (process.env['NODE_ENV'] !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false, ws: false },
      appType: 'spa',
    });
    app.get('/@vite/client', async (_req, res, next) => {
      try {
        const mod = await vite.transformRequest('/@vite/client');
        if (!mod) {
          next();
          return;
        }
        const safeCode = mod.code.replace(
          /transport\.connect\(createHMRHandler\(handleMessage\)\);?/,
          '/* HMR WebSocket disabled in preview */',
        );
        res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.send(safeCode);
      } catch (err) {
        next(err);
      }
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(process.cwd(), 'dist');
    const indexPath = path.join(distPath, 'index.html');
    if (fs.existsSync(indexPath)) {
      app.use(express.static(distPath));
      app.get(/.*/, (_req, res) => {
        res.sendFile(indexPath);
      });
    } else {
      app.get(/.*/, (_req, res) => {
        res.setHeader('Cache-Control', 'no-store, max-age=0');
        res.type('html').send(renderBotOnlyStatusHtml());
      });
    }
  }

  app.listen(port, '0.0.0.0', () => {
    console.log(`Server listening on http://0.0.0.0:${port}`);
    startKeepAlivePulse(port);
  });
}

startServer();
