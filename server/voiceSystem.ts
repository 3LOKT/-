import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  ModalBuilder,
  PermissionFlagsBits,
  RoleSelectMenuBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
  UserSelectMenuBuilder,
  type ButtonInteraction,
  type Client,
  type Guild,
  type GuildMember,
  type ModalSubmitInteraction,
  type RoleSelectMenuInteraction,
  type StringSelectMenuInteraction,
  type UserSelectMenuInteraction,
  type VoiceBasedChannel,
  type VoiceChannel,
  type VoiceState,
} from 'discord.js';
import { renderNoticeCardPng, renderTempVoiceRoomCardPng } from './cardRenderer.ts';
import {
  deleteActiveVoiceRoom,
  findPrivateRoleById,
  getOrCreateGuildConfig,
  getStore,
  getVoiceConfig,
  updateVoiceConfig,
  upsertActiveVoiceRoom,
  type TempVoiceRoomRecord,
  type VoiceSystemConfig,
} from './store.ts';

export type NameValidatorFn = (name: string) => { valid: boolean; error?: string };

export const VOICE_PANEL_BUTTON_PREFIX = 'vc_';

const PANEL_RESEND_INTERVAL_MS = 60 * 1000;
let lastPeriodicRefreshMs = 0;
let autoResendInterval: NodeJS.Timeout | null = null;

export function buildVoiceControlPanelRows(
  _room?: Pick<TempVoiceRoomRecord, 'locked' | 'hidden' | 'chatLocked' | 'allowedRoleId'>,
): Array<ActionRowBuilder<ButtonBuilder | StringSelectMenuBuilder>> {
  // Row 1 & Row 2: Paired quick buttons — each control sits directly above its opposite
  const row1 = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId('vc_lock')
      .setLabel('🔒 قفل الروم')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId('vc_hide')
      .setLabel('🙈 إخفاء الروم')
      .setStyle(ButtonStyle.Secondary),
  );

  const row2 = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId('vc_open')
      .setLabel('🔓 فتح الروم')
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId('vc_show')
      .setLabel('👁️ إظهار الروم')
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId('vc_delete')
      .setLabel('🗑️ حذف الروم')
      .setStyle(ButtonStyle.Danger),
  );

  // Row 3: Grouped Settings & Role Dropdown (each option paired directly above its opposite)
  const settingsMenu = new StringSelectMenuBuilder()
    .setCustomId('vc_menu_settings')
    .setPlaceholder('⚙️ إعدادات الروم والرتبة…')
    .addOptions([
      {
        label: 'تحديد رتبة الروم',
        description: 'حصر الدخول على رتبة أو رول خاص VIP',
        value: 'role',
        emoji: '🛡️',
      },
      {
        label: 'إلغاء تقييد الرتبة',
        description: 'إزالة الرتبة المحددة وفتح الخيار',
        value: 'role_clear',
        emoji: '🔓',
      },
      {
        label: 'قفل شات الروم',
        description: 'منع الكتابة داخل شات الروم لغير المالك',
        value: 'chat_lock_on',
        emoji: '💬',
      },
      {
        label: 'فتح شات الروم',
        description: 'السماح بالكتابة داخل شات الروم للجميع',
        value: 'chat_lock_off',
        emoji: '🗨️',
      },
      {
        label: 'تغيير اسم الروم',
        description: 'تعديل اسم الروم مع تطبيق فلتر الكلمات',
        value: 'rename',
        emoji: '✏️',
      },
      {
        label: 'حد الأعضاء للروم',
        description: 'تحديد أقصى عدد للمتواجدين (0 = مفتوح)',
        value: 'limit',
        emoji: '👥',
      },
      {
        label: 'نقل ملكية الروم',
        description: 'تسليم إدارة وملكية الروم لعضو متواجد',
        value: 'transfer',
        emoji: '🔁',
      },
    ]);

  // Row 4: Grouped Members & Moderation Dropdown (each action paired directly above its opposite)
  const membersMenu = new StringSelectMenuBuilder()
    .setCustomId('vc_menu_members')
    .setPlaceholder('🛡️ إدارة الأعضاء والصوت…')
    .addOptions([
      {
        label: 'ميوت عضو',
        description: 'كتم المايك عن عضو داخل الروم الصوتي',
        value: 'mute',
        emoji: '🔇',
      },
      {
        label: 'فك الميوت',
        description: 'إعادة المايك لعضو مكتوم داخل الروم',
        value: 'unmute',
        emoji: '🔊',
      },
      {
        label: 'بلاك لست (حظر)',
        description: 'منع عضو من رؤية أو دخول الروم مع طرده',
        value: 'ban',
        emoji: '⛔',
      },
      {
        label: 'السماح للعضو (فك البلاك لست)',
        description: 'رفع الحظر والسماح للعضو بالدخول مجدداً',
        value: 'unban',
        emoji: '✅',
      },
      {
        label: 'طرد عضو',
        description: 'إخراج عضو متواجد من الروم فوراً',
        value: 'kick',
        emoji: '🚪',
      },
    ]);

  const row3 = new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(settingsMenu);
  const row4 = new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(membersMenu);

  return [row1, row2, row3, row4];
}

function isMissingPermissionsError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: unknown }).code === 50013
  );
}

export async function getMissingVoiceBotPermissions(guild: Guild): Promise<string[]> {
  const me = guild.members.me ?? (await guild.members.fetchMe().catch(() => null));
  if (!me) return [];
  const required: Array<{ bit: bigint; label: string }> = [
    { bit: PermissionFlagsBits.ManageChannels, label: 'Manage Channels (إدارة القنوات)' },
    { bit: PermissionFlagsBits.ViewChannel, label: 'View Channel (عرض القنوات)' },
    { bit: PermissionFlagsBits.SendMessages, label: 'Send Messages (إرسال الرسائل)' },
    { bit: PermissionFlagsBits.AttachFiles, label: 'Attach Files (إرفاق الملفات)' },
    { bit: PermissionFlagsBits.Connect, label: 'Connect (الاتصال الصوتي)' },
    { bit: PermissionFlagsBits.MoveMembers, label: 'Move Members (نقل الأعضاء)' },
    { bit: PermissionFlagsBits.MuteMembers, label: 'Mute Members (كتم الأعضاء)' },
  ];
  return required.filter((p) => !me.permissions.has(p.bit)).map((p) => p.label);
}

async function replyVoiceNotice(
  interaction:
    | ButtonInteraction
    | ModalSubmitInteraction
    | UserSelectMenuInteraction
    | RoleSelectMenuInteraction
    | StringSelectMenuInteraction,
  title: string,
  subtitle: string,
  message: string,
  tone: 'info' | 'success' | 'warning' | 'error' = 'info',
  components?: ActionRowBuilder<
    ButtonBuilder | UserSelectMenuBuilder | RoleSelectMenuBuilder | StringSelectMenuBuilder
  >[],
): Promise<void> {
  const png = await renderNoticeCardPng({
    title,
    subtitle,
    message,
    tone,
    badgeText: 'تحكم الروم',
    avatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
    footerText: 'VELOR ROLE · نظام الرومات الصوتية',
  });
  const file = new AttachmentBuilder(png, { name: `velor-vc-${Date.now()}.png` });
  const payload = {
    content: '',
    files: [file],
    components: components ?? [],
    ephemeral: true,
  };

  if (interaction.deferred || interaction.replied) {
    await interaction.editReply({
      content: '',
      files: [file],
      components: components ?? [],
    });
  } else {
    await interaction.reply(payload);
  }
}

export function formatTempRoomName(template: string, member: GuildMember): string {
  const base = (template || 'روم {name}').trim();
  const display = (member.displayName || member.user.username || 'عضو').trim();
  const raw = base.includes('{name}') ? base.replaceAll('{name}', display) : `${base} ${display}`;
  return raw.replace(/\s+/g, ' ').trim().slice(0, 95) || `روم ${display.slice(0, 80)}`;
}

async function buildLiveRoomCardAttachment(
  guild: Guild,
  channel: VoiceChannel,
  room: TempVoiceRoomRecord,
): Promise<AttachmentBuilder> {
  const owner =
    guild.members.cache.get(room.ownerId) ??
    (await guild.members.fetch(room.ownerId).catch(() => null));
  const allowedRole = room.allowedRoleId
    ? guild.roles.cache.get(room.allowedRoleId) ??
      (await guild.roles.fetch(room.allowedRoleId).catch(() => null))
    : null;

  const png = await renderTempVoiceRoomCardPng(room, {
    guildName: guild.name,
    ownerDisplayName: owner?.displayName || owner?.user.username || room.ownerId,
    ownerUsername: owner?.user.username,
    ownerAvatarUrl: owner?.user.displayAvatarURL({ extension: 'png', size: 128 }) || null,
    memberCount: channel.members.size,
    allowedRoleName: allowedRole?.name || null,
  });

  return new AttachmentBuilder(png, { name: `velor-room-${room.channelId}.png` });
}

export async function refreshTempVoiceRoomPanel(
  guild: Guild,
  room: TempVoiceRoomRecord,
  options?: { sendIfMissing?: boolean; resend?: boolean },
): Promise<void> {
  const ch =
    guild.channels.cache.get(room.channelId) ??
    (await guild.channels.fetch(room.channelId).catch(() => null));
  if (!ch || ch.type !== ChannelType.GuildVoice) {
    deleteActiveVoiceRoom(guild.id, room.channelId);
    return;
  }

  const voiceChannel = ch as VoiceChannel;
  const attachment = await buildLiveRoomCardAttachment(guild, voiceChannel, room);
  const rows = buildVoiceControlPanelRows(room);

  // When resend=true (every 1 minute automatically), delete old control message and post fresh at bottom!
  if (options?.resend) {
    if (room.panelMessageId) {
      const oldMsg = await voiceChannel.messages.fetch(room.panelMessageId).catch(() => null);
      if (oldMsg && oldMsg.author.id === guild.client.user?.id) {
        await oldMsg.delete().catch(() => null);
      }
    }
    try {
      const sent = await voiceChannel.send({
        content: `<@${room.ownerId}>`,
        files: [attachment],
        components: rows,
      });
      room.panelMessageId = sent.id;
      room.lastPanelResentAt = new Date().toISOString();
      upsertActiveVoiceRoom(room);
    } catch (err) {
      if (isMissingPermissionsError(err)) {
        console.warn(`Missing permissions resending in-room panel for ${voiceChannel.name} (${guild.name})`);
      }
    }
    return;
  }

  // Otherwise edit existing message cleanly so immediate actions & joins/leaves update instantly without spamming
  if (room.panelMessageId) {
    try {
      const msg = await voiceChannel.messages.fetch(room.panelMessageId);
      if (msg && msg.author.id === guild.client.user?.id) {
        await msg.edit({
          content: `<@${room.ownerId}>`,
          files: [attachment],
          attachments: [],
          components: rows,
        });
        return;
      }
    } catch {
      // Message deleted or inaccessible — fall through to resend if allowed
    }
  }

  if (options?.sendIfMissing === false) return;

  try {
    const sent = await voiceChannel.send({
      content: `<@${room.ownerId}>`,
      files: [attachment],
      components: rows,
    });
    room.panelMessageId = sent.id;
    room.lastPanelResentAt = new Date().toISOString();
    upsertActiveVoiceRoom(room);
  } catch (err) {
    if (isMissingPermissionsError(err)) {
      console.warn(`Missing permissions sending in-room panel for ${voiceChannel.name} (${guild.name})`);
    }
  }
}

export async function refreshAllActiveVoiceRoomPanels(client: Client): Promise<void> {
  if (!client.isReady()) return;
  const now = Date.now();
  // Check every 8s; delete & resend fresh control card at the bottom of each active room every 1 minute!
  if (now - lastPeriodicRefreshMs < 8_000) return;
  lastPeriodicRefreshMs = now;

  const store = getStore();
  for (const [guildId, guildCfg] of Object.entries(store.guilds)) {
    const guild = client.guilds.cache.get(guildId);
    if (!guild) continue;
    const rooms = Object.values(guildCfg.activeVoiceRooms || {});
    for (const room of rooms) {
      const ch = guild.channels.cache.get(room.channelId);
      if (!ch || ch.type !== ChannelType.GuildVoice) {
        deleteActiveVoiceRoom(guild.id, room.channelId);
        continue;
      }
      if (ch.members.size === 0) {
        await ch.delete('VELOR ROLE — حذف روم صوتي مؤقت فارغ').catch(() => null);
        deleteActiveVoiceRoom(guild.id, room.channelId);
        continue;
      }
      const lastResendMs = Date.parse(room.lastPanelResentAt || room.createdAt);
      const shouldResend = Number.isNaN(lastResendMs) || now - lastResendMs >= PANEL_RESEND_INTERVAL_MS;
      if (shouldResend) {
        await refreshTempVoiceRoomPanel(guild, room, { resend: true }).catch(() => null);
      }
    }
  }
}

export function startVoicePanelAutoResendLoop(client: Client): void {
  if (autoResendInterval) {
    clearInterval(autoResendInterval);
    autoResendInterval = null;
  }
  autoResendInterval = setInterval(() => {
    if (!client.isReady()) {
      if (autoResendInterval) {
        clearInterval(autoResendInterval);
        autoResendInterval = null;
      }
      return;
    }
    void refreshAllActiveVoiceRoomPanels(client);
  }, 10_000);
  autoResendInterval.unref?.();
}

export interface SetupVoiceSystemOptions {
  hubName?: string;
  panelName?: string;
  categoryName?: string;
  hubChannelId?: string | null;
  panelChannelId?: string | null;
  categoryId?: string | null;
  nameTemplate?: string;
  lockChatByDefault?: boolean;
  autoCreateMissing?: boolean;
}

export async function setupOrRefreshVoicePanel(
  guild: Guild,
  opts: SetupVoiceSystemOptions = {},
): Promise<{
  ok: boolean;
  config: VoiceSystemConfig;
  hubChannelName: string;
  panelChannelName: string;
  categoryName: string | null;
  error?: string;
}> {
  const current = getVoiceConfig(guild.id);
  const autoCreate = opts.autoCreateMissing !== false;

  const me = guild.members.me ?? (await guild.members.fetchMe().catch(() => null));
  const needsManageChannels =
    autoCreate &&
    ((!opts.categoryId && !current.categoryId) || (!opts.hubChannelId && !current.hubChannelId));
  if (me && !me.permissions.has(PermissionFlagsBits.ManageChannels) && needsManageChannels) {
    const missingPerms = await getMissingVoiceBotPermissions(guild);
    return {
      ok: false,
      config: current,
      hubChannelName: '',
      panelChannelName: '',
      categoryName: null,
      error: `البوت ينقصه صلاحية Manage Channels (إدارة القنوات) في سيرفر «${guild.name}».\nافتح إعدادات السيرفر > Roles > رتبة VELOR ROLE (أو ADMIN) وفعّل خيار «إدارة القنوات» ثم حاول مرة أخرى.\nالصلاحيات الناقصة: ${missingPerms.join('، ')}`,
    };
  }

  await guild.channels.fetch().catch(() => null);

  try {
    // 1. Resolve target hub voice channel first so an explicitly chosen room never creates a spare category or channel
    let hubId = opts.hubChannelId !== undefined ? opts.hubChannelId : current.hubChannelId;
    let hub = hubId ? guild.channels.cache.get(hubId) ?? null : null;

    let categoryId =
      hub && hub.type === ChannelType.GuildVoice
        ? hub.parentId ?? null
        : opts.categoryId !== undefined
          ? opts.categoryId
          : current.categoryId;
    let category = categoryId ? guild.channels.cache.get(categoryId) ?? null : null;

    if ((!hub || hub.type !== ChannelType.GuildVoice) && autoCreate) {
      if (!category || category.type !== ChannelType.GuildCategory) {
        const createdCat = await guild.channels.create({
          name: (opts.categoryName || 'الرومات الصوتية').trim().slice(0, 90),
          type: ChannelType.GuildCategory,
          reason: 'VELOR ROLE — إنشاء كاتجوري نظام الرومات الصوتية',
        });
        category = createdCat;
        categoryId = createdCat.id;
      }

      const createdHub = await guild.channels.create({
        name: (opts.hubName || 'اخترع رومك').trim().slice(0, 90),
        type: ChannelType.GuildVoice,
        parent: category && category.type === ChannelType.GuildCategory ? category.id : undefined,
        reason: 'VELOR ROLE — إنشاء قناة اخترع رومك',
      });
      hub = createdHub;
      hubId = createdHub.id;
    }

    if (!hub || hub.type !== ChannelType.GuildVoice) {
      return {
        ok: false,
        config: current,
        hubChannelName: '',
        panelChannelName: '',
        categoryName: category?.name || null,
        error: 'يرجى تحديد الروم الصوتي الأساسي من خيار «الروم» أو الدخول فيه وكتابة !إعداد-الرومات.',
      };
    }

    const resolvedCategoryId = hub.parentId ?? category?.id ?? categoryId ?? null;
    const resolvedCategory = resolvedCategoryId ? guild.channels.cache.get(resolvedCategoryId) ?? category : category;

    const saved = updateVoiceConfig(guild.id, {
      enabled: true,
      categoryId: resolvedCategoryId,
      hubChannelId: hub.id,
      panelChannelId: null,
      panelMessageId: null,
      nameTemplate: opts.nameTemplate?.trim() || current.nameTemplate || 'روم {name}',
      lockChatByDefault:
        opts.lockChatByDefault !== undefined ? opts.lockChatByDefault : current.lockChatByDefault,
    });

    // Also refresh any currently active temp rooms immediately
    const activeRooms = Object.values(getOrCreateGuildConfig(guild.id).activeVoiceRooms || {});
    for (const room of activeRooms) {
      await refreshTempVoiceRoomPanel(guild, room, { sendIfMissing: true }).catch(() => null);
    }

    return {
      ok: true,
      config: saved,
      hubChannelName: hub.name,
      panelChannelName: 'داخل كل روم تلقائياً',
      categoryName: resolvedCategory?.name || null,
    };
  } catch (err) {
    if (isMissingPermissionsError(err)) {
      const latestMissing = await getMissingVoiceBotPermissions(guild);
      return {
        ok: false,
        config: current,
        hubChannelName: '',
        panelChannelName: '',
        categoryName: null,
        error:
          latestMissing.length > 0
            ? `البوت لا يملك الصلاحيات المطلوبة في سيرفر «${guild.name}»:\n${latestMissing.join('\n')}\nفعّلها من إعدادات السيرفر > Roles ثم أعد المحاولة.`
            : `رفض ديسكورد العملية بسبب نقص الصلاحيات (50013). فعّل «Manage Channels / إدارة القنوات» و«Manage Roles» لرتبة البوت في سيرفر «${guild.name}».`,
      };
    }
    throw err;
  }
}

export async function deleteTempVoiceRoomById(
  guild: Guild,
  channelId: string,
  reason = 'VELOR ROLE — حذف روم صوتي مؤقت',
): Promise<boolean> {
  const ch =
    guild.channels.cache.get(channelId) ??
    (await guild.channels.fetch(channelId).catch(() => null));
  if (ch && ch.type === ChannelType.GuildVoice) {
    await ch.delete(reason).catch(() => null);
  }
  return deleteActiveVoiceRoom(guild.id, channelId);
}

export async function deleteVoiceRoomsLinkedToPrivateRole(
  guild: Guild,
  roleId: string,
  reason = 'VELOR ROLE — حذف الروم المرتبط بالرول المنتهي',
): Promise<number> {
  const cfg = getOrCreateGuildConfig(guild.id);
  const rooms = Object.values(cfg.activeVoiceRooms || {});
  let removed = 0;
  for (const room of rooms) {
    if (room.linkedPrivateRoleId === roleId || room.allowedRoleId === roleId) {
      await deleteTempVoiceRoomById(guild, room.channelId, reason);
      removed++;
    }
  }
  return removed;
}

export async function cleanupOrphanedVoiceRooms(guild: Guild): Promise<void> {
  await guild.channels.fetch().catch(() => null);
  const cfg = getOrCreateGuildConfig(guild.id);

  // Auto-recover hub channel without any Discord backup channel:
  // 1) Optional VELOR_VOICE_HUB_ID env var if it belongs to this guild
  // 2) Existing voice channel literally named "اخترع رومك"
  let voiceCfg = getVoiceConfig(guild.id);
  if (!voiceCfg.hubChannelId || !guild.channels.cache.has(voiceCfg.hubChannelId)) {
    const envHubId = process.env.VELOR_VOICE_HUB_ID?.trim();
    const envHub = envHubId ? guild.channels.cache.get(envHubId) : null;
    const namedHub = guild.channels.cache.find(
      (ch) => ch.type === ChannelType.GuildVoice && ch.name.trim() === 'اخترع رومك',
    );
    const recoveredHub =
      envHub && envHub.type === ChannelType.GuildVoice
        ? envHub
        : namedHub && namedHub.type === ChannelType.GuildVoice
          ? namedHub
          : null;
    if (recoveredHub) {
      voiceCfg = updateVoiceConfig(guild.id, {
        enabled: true,
        hubChannelId: recoveredHub.id,
        categoryId: recoveredHub.parentId ?? voiceCfg.categoryId ?? null,
      });
    }
  }

  // Recover active temp voice rooms after a restart by inspecting non-empty voice channels for our vc_ panel message
  const botId = guild.client.user?.id;
  if (botId) {
    for (const ch of guild.channels.cache.values()) {
      if (ch.type !== ChannelType.GuildVoice) continue;
      if (ch.id === voiceCfg.hubChannelId || ch.members.size === 0) continue;
      if (cfg.activeVoiceRooms?.[ch.id]) continue;

      const msgs = await ch.messages.fetch({ limit: 8 }).catch(() => null);
      if (!msgs) continue;
      const panelMsg = msgs.find(
        (m) =>
          m.author.id === botId &&
          m.components.some(
            (row) =>
              'components' in row &&
              Array.isArray(row.components) &&
              row.components.some(
                (c: { customId?: string | null }) =>
                  typeof c.customId === 'string' && c.customId.startsWith(VOICE_PANEL_BUTTON_PREFIX),
              ),
          ),
      );
      if (!panelMsg) continue;
      const ownerMatch = panelMsg.content.match(/<@!?(\d{16,22})>/);
      const ownerId = ownerMatch?.[1] ?? ch.members.find((m) => !m.user.bot)?.id;
      if (!ownerId) continue;

      const everyoneOw = ch.permissionOverwrites.cache.get(guild.roles.everyone.id);
      const recoveredRoom: TempVoiceRoomRecord = {
        channelId: ch.id,
        guildId: guild.id,
        ownerId,
        name: ch.name,
        userLimit: ch.userLimit || 0,
        locked: Boolean(everyoneOw?.deny.has(PermissionFlagsBits.Connect)),
        hidden: Boolean(everyoneOw?.deny.has(PermissionFlagsBits.ViewChannel)),
        chatLocked: Boolean(everyoneOw?.deny.has(PermissionFlagsBits.SendMessages)),
        allowedRoleId: null,
        linkedPrivateRoleId: null,
        blacklistUserIds: [],
        mutedUserIds: [],
        panelMessageId: panelMsg.id,
        lastPanelResentAt: panelMsg.createdAt.toISOString(),
        createdAt: (ch.createdAt ?? new Date()).toISOString(),
      };
      upsertActiveVoiceRoom(recoveredRoom);
    }
  }

  const rooms = Object.values(getOrCreateGuildConfig(guild.id).activeVoiceRooms || {});
  if (rooms.length === 0) return;

  for (const room of rooms) {
    const ch = guild.channels.cache.get(room.channelId);
    if (!ch || ch.type !== ChannelType.GuildVoice) {
      deleteActiveVoiceRoom(guild.id, room.channelId);
      continue;
    }
    if (ch.members.size === 0) {
      await ch.delete('VELOR ROLE — حذف روم صوتي مؤقت فارغ').catch(() => null);
      deleteActiveVoiceRoom(guild.id, room.channelId);
      continue;
    }
    if (room.linkedPrivateRoleId && !findPrivateRoleById(guild.id, room.linkedPrivateRoleId)) {
      await ch.delete('VELOR ROLE — انتهى أو حُذف الرول الخاص المرتبط').catch(() => null);
      deleteActiveVoiceRoom(guild.id, room.channelId);
    }
  }
}

export async function handleVoiceStateUpdate(
  oldState: VoiceState,
  newState: VoiceState,
): Promise<void> {
  const guild = newState.guild || oldState.guild;
  if (!guild) return;

  const member = newState.member || oldState.member;
  if (!member || member.user.bot) return;

  const cfg = getVoiceConfig(guild.id);
  const guildCfg = getOrCreateGuildConfig(guild.id);

  // 1. User left a tracked temporary voice room -> delete if empty, else refresh member count
  if (oldState.channelId && oldState.channelId !== newState.channelId) {
    const leftRoom = guildCfg.activeVoiceRooms?.[oldState.channelId];
    if (leftRoom) {
      const oldChannel = oldState.channel;
      if (!oldChannel || oldChannel.members.size === 0) {
        await deleteTempVoiceRoomById(guild, oldState.channelId, 'VELOR ROLE — الروم المؤقت أصبح فارغاً');
      } else {
        await refreshTempVoiceRoomPanel(guild, leftRoom, { sendIfMissing: false }).catch(() => null);
      }
    }
  }

  // 2. User joined a tracked temp voice room -> enforce blacklist/mute & refresh member count
  if (newState.channelId && newState.channelId !== oldState.channelId) {
    const joinedRoom = guildCfg.activeVoiceRooms?.[newState.channelId];
    if (joinedRoom) {
      if (joinedRoom.blacklistUserIds.includes(member.id) && member.id !== joinedRoom.ownerId) {
        await member.voice.disconnect('محظور من دخول هذا الروم الصوتي').catch(() => null);
        return;
      }
      if (joinedRoom.mutedUserIds.includes(member.id) && member.id !== joinedRoom.ownerId) {
        await member.voice.setMute(true, 'مكتوم داخل الروم الصوتي').catch(() => null);
      }
      await refreshTempVoiceRoomPanel(guild, joinedRoom, { sendIfMissing: false }).catch(() => null);
    }
  }

  // 3. User joined the "اخترع رومك" hub channel -> create personal voice room & send full live panel inside it
  if (
    cfg.enabled &&
    cfg.hubChannelId &&
    newState.channelId === cfg.hubChannelId &&
    newState.channelId !== oldState.channelId
  ) {
    try {
      const me = guild.members.me ?? (await guild.members.fetchMe().catch(() => null));
      if (me && !me.permissions.has(PermissionFlagsBits.ManageChannels)) {
        console.warn(`Cannot create temp voice room in ${guild.name}: bot lacks ManageChannels permission.`);
        return;
      }
      const botId = guild.client.user?.id;
      const roomName = formatTempRoomName(cfg.nameTemplate, member);

      const overwrites: Array<{
        id: string;
        allow?: bigint[];
        deny?: bigint[];
      }> = [
        {
          id: member.id,
          allow: [
            PermissionFlagsBits.ViewChannel,
            PermissionFlagsBits.Connect,
            PermissionFlagsBits.Speak,
            PermissionFlagsBits.Stream,
            PermissionFlagsBits.SendMessages,
            PermissionFlagsBits.MuteMembers,
            PermissionFlagsBits.MoveMembers,
            PermissionFlagsBits.ManageChannels,
          ],
        },
      ];

      if (botId) {
        overwrites.push({
          id: botId,
          allow: [
            PermissionFlagsBits.ViewChannel,
            PermissionFlagsBits.Connect,
            PermissionFlagsBits.Speak,
            PermissionFlagsBits.SendMessages,
            PermissionFlagsBits.EmbedLinks,
            PermissionFlagsBits.AttachFiles,
            PermissionFlagsBits.ReadMessageHistory,
            PermissionFlagsBits.ManageChannels,
            PermissionFlagsBits.MoveMembers,
            PermissionFlagsBits.MuteMembers,
            PermissionFlagsBits.ManageRoles,
          ],
        });
      }

      if (cfg.lockChatByDefault) {
        overwrites.push({
          id: guild.roles.everyone.id,
          deny: [PermissionFlagsBits.SendMessages],
        });
      }

      const hubChannel =
        newState.channel ??
        (cfg.hubChannelId
          ? guild.channels.cache.get(cfg.hubChannelId) ??
            (await guild.channels.fetch(cfg.hubChannelId).catch(() => null))
          : null);

      const parentCategory =
        hubChannel?.parentId ??
        (cfg.categoryId && guild.channels.cache.get(cfg.categoryId)?.type === ChannelType.GuildCategory
          ? cfg.categoryId
          : undefined);

      const hubVoiceChannel =
        hubChannel &&
        (hubChannel.type === ChannelType.GuildVoice || hubChannel.type === ChannelType.GuildStageVoice)
          ? hubChannel
          : null;

      const created = await guild.channels.create({
        name: roomName,
        type: ChannelType.GuildVoice,
        parent: parentCategory || undefined,
        position:
          hubVoiceChannel && (hubVoiceChannel.parentId ?? null) === (parentCategory ?? null)
            ? hubVoiceChannel.rawPosition + 1
            : undefined,
        permissionOverwrites: overwrites,
        reason: `VELOR ROLE — إنشاء روم صوتي خاص لـ ${member.displayName}`,
      });

      // Place the new room immediately underneath the hub channel ("اخترع رومك")
      const targetParentId = created.parentId ?? null;
      if (hubVoiceChannel && (hubVoiceChannel.parentId ?? null) === targetParentId) {
        const siblings = [...guild.channels.cache.values()]
          .filter(
            (ch): ch is VoiceBasedChannel =>
              ch.id !== created.id &&
              (ch.parentId ?? null) === targetParentId &&
              (ch.type === ChannelType.GuildVoice || ch.type === ChannelType.GuildStageVoice),
          )
          .sort((a, b) => a.rawPosition - b.rawPosition || a.id.localeCompare(b.id));

        const hubIndex = siblings.findIndex((ch) => ch.id === hubVoiceChannel.id);
        if (hubIndex >= 0) {
          const ordered = [
            ...siblings.slice(0, hubIndex + 1),
            created,
            ...siblings.slice(hubIndex + 1),
          ];
          await guild.channels
            .setPositions(ordered.map((ch, idx) => ({ channel: ch.id, position: idx })))
            .catch(async () => {
              await created.setPosition(hubVoiceChannel.rawPosition + 1).catch(() => null);
            });
        } else {
          await created.setPosition(hubVoiceChannel.rawPosition + 1).catch(() => null);
        }
      }

      const nowIso = new Date().toISOString();
      const record: TempVoiceRoomRecord = {
        channelId: created.id,
        guildId: guild.id,
        ownerId: member.id,
        name: roomName,
        userLimit: 0,
        locked: false,
        hidden: false,
        chatLocked: cfg.lockChatByDefault,
        allowedRoleId: null,
        linkedPrivateRoleId: null,
        blacklistUserIds: [],
        mutedUserIds: [],
        panelMessageId: null,
        lastPanelResentAt: nowIso,
        createdAt: nowIso,
      };
      upsertActiveVoiceRoom(record);

      // Move member into the newly created room immediately
      try {
        await member.voice.setChannel(created);
      } catch {
        await deleteTempVoiceRoomById(guild, created.id, 'VELOR ROLE — غادر العضو قبل النقل');
        return;
      }

      // Send the upgraded live control panel card + neat 3-row controls directly inside the created voice room!
      try {
        const attachment = await buildLiveRoomCardAttachment(guild, created, record);
        const sent = await created.send({
          content: `<@${member.id}>`,
          files: [attachment],
          components: buildVoiceControlPanelRows(record),
        });
        record.panelMessageId = sent.id;
        record.lastPanelResentAt = new Date().toISOString();
        upsertActiveVoiceRoom(record);
      } catch (err) {
        console.error('Failed to send in-room voice control panel:', err);
      }
    } catch (err) {
      console.error('Temp voice room creation error:', err);
    }
  }
}

async function resolveOwnedVoiceContext(
  interaction:
    | ButtonInteraction
    | ModalSubmitInteraction
    | UserSelectMenuInteraction
    | RoleSelectMenuInteraction
    | StringSelectMenuInteraction,
  guild: Guild,
): Promise<{ room: TempVoiceRoomRecord; channel: VoiceChannel; member: GuildMember } | null> {
  const member = await guild.members.fetch(interaction.user.id).catch(() => null);
  if (!member) return null;

  const guildCfg = getOrCreateGuildConfig(guild.id);
  // Allow resolving either from the room's own integrated chat channel OR the member's current voice channel
  const channelIdFromContext =
    interaction.channelId && guildCfg.activeVoiceRooms?.[interaction.channelId]
      ? interaction.channelId
      : member.voice.channelId;

  if (!channelIdFromContext) {
    await replyVoiceNotice(
      interaction,
      'لست داخل روم صوتي',
      guild.name,
      'ادخل إلى رومك الصوتي المؤقت أولاً ثم استخدم الأزرار داخل شات الروم.',
      'warning',
    );
    return null;
  }

  const room = guildCfg.activeVoiceRooms?.[channelIdFromContext];
  if (!room) {
    await replyVoiceNotice(
      interaction,
      'هذا ليس روماً مؤقتاً',
      guild.name,
      'الأزرار تتحكم فقط بالرومات المنشأة عبر قناة «اخترع رومك».',
      'warning',
    );
    return null;
  }

  if (room.ownerId !== member.id) {
    await replyVoiceNotice(
      interaction,
      'التحكم لمالك الروم فقط',
      room.name,
      'عذراً، لا يمكنك استخدام هذه الأزرار لأنك لست مالك الروم الصوتي الحالي.',
      'error',
    );
    return null;
  }

  const ch =
    guild.channels.cache.get(room.channelId) ??
    (await guild.channels.fetch(room.channelId).catch(() => null));
  if (!ch || ch.type !== ChannelType.GuildVoice) {
    deleteActiveVoiceRoom(guild.id, room.channelId);
    await replyVoiceNotice(
      interaction,
      'الروم غير موجود',
      guild.name,
      'يبدو أن هذا الروم الصوتي قد حُذف بالفعل.',
      'error',
    );
    return null;
  }

  return { room, channel: ch as VoiceChannel, member };
}

async function applyRoleAccessOverwrite(
  guild: Guild,
  channel: VoiceChannel,
  room: TempVoiceRoomRecord,
): Promise<void> {
  if (room.allowedRoleId) {
    await channel.permissionOverwrites
      .edit(guild.roles.everyone, {
        Connect: false,
      })
      .catch(() => null);
    await channel.permissionOverwrites
      .edit(room.allowedRoleId, {
        ViewChannel: true,
        Connect: true,
        Speak: true,
      })
      .catch(() => null);
  }
}

export async function handleVoicePanelButton(
  interaction: ButtonInteraction,
  guild: Guild,
): Promise<boolean> {
  const id = interaction.customId;
  if (!id.startsWith(VOICE_PANEL_BUTTON_PREFIX)) return false;

  const ctx = await resolveOwnedVoiceContext(interaction, guild);
  if (!ctx) return true;
  const { room, channel, member } = ctx;

  if (id === 'vc_toggle_lock') {
    await interaction.deferReply({ ephemeral: true });
    if (room.locked) {
      if (room.allowedRoleId) {
        await channel.permissionOverwrites.delete(room.allowedRoleId).catch(() => null);
      }
      await channel.permissionOverwrites.edit(guild.roles.everyone, { Connect: true });
      room.locked = false;
      room.allowedRoleId = null;
      room.linkedPrivateRoleId = null;
      upsertActiveVoiceRoom(room);
      await refreshTempVoiceRoomPanel(guild, room).catch(() => null);
      await replyVoiceNotice(
        interaction,
        'تم فتح الروم',
        room.name,
        'أصبح الروم مفتوحاً للجميع للدخول بحرية وتحديث البطاقة.',
        'success',
      );
    } else {
      await channel.permissionOverwrites.edit(guild.roles.everyone, { Connect: false });
      room.locked = true;
      upsertActiveVoiceRoom(room);
      await refreshTempVoiceRoomPanel(guild, room).catch(() => null);
      await replyVoiceNotice(
        interaction,
        'تم قفل الروم',
        room.name,
        'تم قفل الروم ومنع دخول أعضاء جدد (المتواجدون والمالك يبقون بالداخل).',
        'info',
      );
    }
    return true;
  }

  if (id === 'vc_toggle_hide') {
    await interaction.deferReply({ ephemeral: true });
    if (room.hidden) {
      await channel.permissionOverwrites.edit(guild.roles.everyone, { ViewChannel: true });
      room.hidden = false;
      upsertActiveVoiceRoom(room);
      await refreshTempVoiceRoomPanel(guild, room).catch(() => null);
      await replyVoiceNotice(
        interaction,
        'تم إظهار الروم',
        room.name,
        'أصبح الروم مرئياً لجميع الأعضاء في قائمة القنوات.',
        'success',
      );
    } else {
      await channel.permissionOverwrites.edit(guild.roles.everyone, { ViewChannel: false });
      room.hidden = true;
      upsertActiveVoiceRoom(room);
      await refreshTempVoiceRoomPanel(guild, room).catch(() => null);
      await replyVoiceNotice(
        interaction,
        'تم إخفاء الروم',
        room.name,
        'تم إخفاء الروم عن الجميع ولن يظهر إلا لك وللمصرّح لهم.',
        'info',
      );
    }
    return true;
  }

  if (id === 'vc_open') {
    await interaction.deferReply({ ephemeral: true });
    if (room.allowedRoleId) {
      await channel.permissionOverwrites.delete(room.allowedRoleId).catch(() => null);
    }
    await channel.permissionOverwrites.edit(guild.roles.everyone, { Connect: true });
    room.locked = false;
    room.allowedRoleId = null;
    room.linkedPrivateRoleId = null;
    upsertActiveVoiceRoom(room);
    await refreshTempVoiceRoomPanel(guild, room).catch(() => null);
    await replyVoiceNotice(
      interaction,
      'تم فتح الروم',
      room.name,
      'أصبح الروم مفتوحاً للجميع للدخول بحرية وتحديث البطاقة.',
      'success',
    );
    return true;
  }

  if (id === 'vc_lock') {
    await interaction.deferReply({ ephemeral: true });
    await channel.permissionOverwrites.edit(guild.roles.everyone, { Connect: false });
    room.locked = true;
    upsertActiveVoiceRoom(room);
    await refreshTempVoiceRoomPanel(guild, room).catch(() => null);
    await replyVoiceNotice(
      interaction,
      'تم قفل الروم',
      room.name,
      'تم قفل الروم ومنع دخول أعضاء جدد (المتواجدون والمالك يبقون بالداخل).',
      'info',
    );
    return true;
  }

  if (id === 'vc_show') {
    await interaction.deferReply({ ephemeral: true });
    await channel.permissionOverwrites.edit(guild.roles.everyone, { ViewChannel: true });
    room.hidden = false;
    upsertActiveVoiceRoom(room);
    await refreshTempVoiceRoomPanel(guild, room).catch(() => null);
    await replyVoiceNotice(
      interaction,
      'تم إظهار الروم',
      room.name,
      'أصبح الروم مرئياً لجميع الأعضاء في قائمة القنوات.',
      'success',
    );
    return true;
  }

  if (id === 'vc_hide') {
    await interaction.deferReply({ ephemeral: true });
    await channel.permissionOverwrites.edit(guild.roles.everyone, { ViewChannel: false });
    room.hidden = true;
    upsertActiveVoiceRoom(room);
    await refreshTempVoiceRoomPanel(guild, room).catch(() => null);
    await replyVoiceNotice(
      interaction,
      'تم إخفاء الروم',
      room.name,
      'تم إخفاء الروم عن الجميع ولن يظهر إلا لك وللمصرّح لهم.',
      'info',
    );
    return true;
  }

  if (id === 'vc_chat_lock') {
    await interaction.deferReply({ ephemeral: true });
    const nextLocked = !room.chatLocked;
    await channel.permissionOverwrites.edit(guild.roles.everyone, {
      SendMessages: !nextLocked,
    });
    room.chatLocked = nextLocked;
    upsertActiveVoiceRoom(room);
    await refreshTempVoiceRoomPanel(guild, room).catch(() => null);
    await replyVoiceNotice(
      interaction,
      nextLocked ? 'تم قفل شات الروم' : 'تم فتح شات الروم',
      room.name,
      nextLocked
        ? 'تم منع الكتابة داخل شات الروم الصوتي للمتواجدين (ما عدا المالك).'
        : 'أصبح بإمكان الأعضاء الكتابة داخل شات الروم الصوتي مجدداً.',
      nextLocked ? 'warning' : 'success',
    );
    return true;
  }

  if (id === 'vc_delete') {
    await interaction.deferReply({ ephemeral: true });
    await replyVoiceNotice(
      interaction,
      'تم حذف الروم',
      room.name,
      'جارٍ حذف الروم الصوتي وتنظيف سجله الآن.',
      'warning',
    );
    await deleteTempVoiceRoomById(guild, room.channelId, `VELOR ROLE — حذفه المالك ${member.displayName}`);
    return true;
  }

  if (id === 'vc_rename') {
    const modal = new ModalBuilder()
      .setCustomId(`vc_rename_modal:${room.channelId}`)
      .setTitle('تغيير اسم الروم الصوتي');
    const input = new TextInputBuilder()
      .setCustomId('vc_name_input')
      .setLabel('اسم الروم الجديد')
      .setStyle(TextInputStyle.Short)
      .setMinLength(2)
      .setMaxLength(80)
      .setValue(room.name.slice(0, 80))
      .setRequired(true);
    modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input));
    await interaction.showModal(modal);
    return true;
  }

  if (id === 'vc_limit') {
    const modal = new ModalBuilder()
      .setCustomId(`vc_limit_modal:${room.channelId}`)
      .setTitle('تحديد حد الأعضاء في الروم');
    const input = new TextInputBuilder()
      .setCustomId('vc_limit_input')
      .setLabel('الحد الأقصى (0 = بلا حد، حتى 99)')
      .setStyle(TextInputStyle.Short)
      .setMinLength(1)
      .setMaxLength(2)
      .setValue(String(room.userLimit || 0))
      .setRequired(true);
    modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input));
    await interaction.showModal(modal);
    return true;
  }

  if (id === 'vc_role') {
    const selectRow = new ActionRowBuilder<RoleSelectMenuBuilder>().addComponents(
      new RoleSelectMenuBuilder()
        .setCustomId(`vc_role_select:${room.channelId}`)
        .setPlaceholder('اختر الرتبة المسموح لها بدخول الروم'),
    );
    const clearRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId('vc_role_clear')
        .setLabel('إلغاء تقييد الرتبة')
        .setStyle(ButtonStyle.Secondary),
    );
    await replyVoiceNotice(
      interaction,
      'تحديد رتبة الروم',
      room.name,
      'اختر رتبة من السيرفر (أو رولاً خاصاً VIP) ليقتصر دخول الروم على أصحابها.\nإذا ارتبط برول خاص وانتهى أو حُذف سيُحذف الروم تلقائياً.',
      'info',
      [selectRow, clearRow],
    );
    return true;
  }

  if (id === 'vc_role_clear') {
    await interaction.deferReply({ ephemeral: true });
    if (room.allowedRoleId) {
      await channel.permissionOverwrites.delete(room.allowedRoleId).catch(() => null);
    }
    await channel.permissionOverwrites.edit(guild.roles.everyone, {
      Connect: !room.locked,
    });
    room.allowedRoleId = null;
    room.linkedPrivateRoleId = null;
    upsertActiveVoiceRoom(room);
    await refreshTempVoiceRoomPanel(guild, room).catch(() => null);
    await replyVoiceNotice(
      interaction,
      'تم إلغاء تقييد الرتبة',
      room.name,
      'أصبح الروم غير مرتبط برتبة محددة الآن.',
      'success',
    );
    return true;
  }

  const userSelectPrompts: Record<string, { title: string; message: string; placeholder: string }> = {
    vc_mute: {
      title: 'ميوت للعضو',
      message: 'اختر العضو الذي تريد كتم المايك عنه داخل الروم الصوتي.',
      placeholder: 'اختر عضواً لكتم صوته',
    },
    vc_unmute: {
      title: 'فك الميوت',
      message: 'اختر العضو الذي تريد فك كتم الصوت عنه داخل الروم.',
      placeholder: 'اختر عضواً لفك الميوت',
    },
    vc_ban: {
      title: 'بلاك لست للروم',
      message: 'اختر العضو الذي تريد منعه من رؤية أو دخول الروم (سيُطرد فوراً إن كان بالداخل).',
      placeholder: 'اختر عضواً لحظره من الروم',
    },
    vc_unban: {
      title: 'السماح للعضو (فك البلاك لست)',
      message: 'اختر العضو الذي تريد رفع الحظر عنه والسماح له بدخول الروم مجدداً.',
      placeholder: 'اختر عضواً لرفع البلاك لست',
    },
    vc_kick: {
      title: 'طرد عضو من الروم',
      message: 'اختر العضو المتواجد حالياً داخل الروم لإخراجه فوراً.',
      placeholder: 'اختر عضواً لطرده من الروم',
    },
    vc_transfer: {
      title: 'نقل ملكية الروم',
      message: 'اختر عضواً داخل الروم لنقل صلاحية إدارة وملكية الروم إليه.',
      placeholder: 'اختر المالك الجديد للروم',
    },
  };

  const prompt = userSelectPrompts[id];
  if (prompt) {
    const row = new ActionRowBuilder<UserSelectMenuBuilder>().addComponents(
      new UserSelectMenuBuilder()
        .setCustomId(`${id}_select:${room.channelId}`)
        .setPlaceholder(prompt.placeholder),
    );
    await replyVoiceNotice(interaction, prompt.title, room.name, prompt.message, 'info', [row]);
    return true;
  }

  return false;
}

export async function handleVoicePanelStringSelect(
  interaction: StringSelectMenuInteraction,
  guild: Guild,
): Promise<boolean> {
  const id = interaction.customId;
  if (id !== 'vc_menu_settings' && id !== 'vc_menu_members') return false;

  const ctx = await resolveOwnedVoiceContext(interaction, guild);
  if (!ctx) return true;
  const { room, channel } = ctx;
  const action = interaction.values[0];

  if (action === 'rename') {
    const modal = new ModalBuilder()
      .setCustomId(`vc_rename_modal:${room.channelId}`)
      .setTitle('تغيير اسم الروم الصوتي');
    const input = new TextInputBuilder()
      .setCustomId('vc_name_input')
      .setLabel('اسم الروم الجديد')
      .setStyle(TextInputStyle.Short)
      .setMinLength(2)
      .setMaxLength(80)
      .setValue(room.name.slice(0, 80))
      .setRequired(true);
    modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input));
    await interaction.showModal(modal);
    return true;
  }

  if (action === 'limit') {
    const modal = new ModalBuilder()
      .setCustomId(`vc_limit_modal:${room.channelId}`)
      .setTitle('تحديد حد الأعضاء في الروم');
    const input = new TextInputBuilder()
      .setCustomId('vc_limit_input')
      .setLabel('الحد الأقصى (0 = بلا حد، حتى 99)')
      .setStyle(TextInputStyle.Short)
      .setMinLength(1)
      .setMaxLength(2)
      .setValue(String(room.userLimit || 0))
      .setRequired(true);
    modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input));
    await interaction.showModal(modal);
    return true;
  }

  if (action === 'role') {
    const selectRow = new ActionRowBuilder<RoleSelectMenuBuilder>().addComponents(
      new RoleSelectMenuBuilder()
        .setCustomId(`vc_role_select:${room.channelId}`)
        .setPlaceholder('اختر الرتبة المسموح لها بدخول الروم'),
    );
    const clearRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId('vc_role_clear')
        .setLabel('إلغاء تقييد الرتبة')
        .setStyle(ButtonStyle.Secondary),
    );
    await replyVoiceNotice(
      interaction,
      'تحديد رتبة الروم',
      room.name,
      'اختر رتبة من السيرفر (أو رولاً خاصاً VIP) ليقتصر دخول الروم على أصحابها.\nإذا ارتبط برول خاص وانتهى أو حُذف سيُحذف الروم تلقائياً.',
      'info',
      [selectRow, clearRow],
    );
    // Reset dropdown selection cleanly in place
    await refreshTempVoiceRoomPanel(guild, room, { sendIfMissing: false }).catch(() => null);
    return true;
  }

  if (action === 'role_clear') {
    await interaction.deferReply({ ephemeral: true });
    if (room.allowedRoleId) {
      await channel.permissionOverwrites.delete(room.allowedRoleId).catch(() => null);
    }
    await channel.permissionOverwrites.edit(guild.roles.everyone, {
      Connect: !room.locked,
    });
    room.allowedRoleId = null;
    room.linkedPrivateRoleId = null;
    upsertActiveVoiceRoom(room);
    await refreshTempVoiceRoomPanel(guild, room).catch(() => null);
    await replyVoiceNotice(
      interaction,
      'تم إلغاء تقييد الرتبة',
      room.name,
      'أصبح الروم غير مرتبط برتبة محددة الآن.',
      'success',
    );
    return true;
  }

  if (action === 'chat_lock' || action === 'chat_lock_on' || action === 'chat_lock_off') {
    await interaction.deferReply({ ephemeral: true });
    const nextLocked =
      action === 'chat_lock_on' ? true : action === 'chat_lock_off' ? false : !room.chatLocked;
    await channel.permissionOverwrites.edit(guild.roles.everyone, {
      SendMessages: !nextLocked,
    });
    room.chatLocked = nextLocked;
    upsertActiveVoiceRoom(room);
    await refreshTempVoiceRoomPanel(guild, room).catch(() => null);
    await replyVoiceNotice(
      interaction,
      nextLocked ? 'تم قفل شات الروم' : 'تم فتح شات الروم',
      room.name,
      nextLocked
        ? 'تم منع الكتابة داخل شات الروم الصوتي للمتواجدين (ما عدا المالك).'
        : 'أصبح بإمكان الأعضاء الكتابة داخل شات الروم الصوتي مجدداً.',
      nextLocked ? 'warning' : 'success',
    );
    return true;
  }

  const userActionPrompts: Record<string, { idPrefix: string; title: string; message: string; placeholder: string }> = {
    mute: {
      idPrefix: 'vc_mute',
      title: 'ميوت للعضو',
      message: 'اختر العضو الذي تريد كتم المايك عنه داخل الروم الصوتي.',
      placeholder: 'اختر عضواً لكتم صوته',
    },
    unmute: {
      idPrefix: 'vc_unmute',
      title: 'فك الميوت',
      message: 'اختر العضو الذي تريد فك كتم الصوت عنه داخل الروم.',
      placeholder: 'اختر عضواً لفك الميوت',
    },
    ban: {
      idPrefix: 'vc_ban',
      title: 'بلاك لست للروم',
      message: 'اختر العضو الذي تريد منعه من رؤية أو دخول الروم (سيُطرد فوراً إن كان بالداخل).',
      placeholder: 'اختر عضواً لحظره من الروم',
    },
    unban: {
      idPrefix: 'vc_unban',
      title: 'السماح للعضو (فك البلاك لست)',
      message: 'اختر العضو الذي تريد رفع الحظر عنه والسماح له بدخول الروم مجدداً.',
      placeholder: 'اختر عضواً لرفع البلاك لست',
    },
    kick: {
      idPrefix: 'vc_kick',
      title: 'طرد عضو من الروم',
      message: 'اختر العضو المتواجد حالياً داخل الروم لإخراجه فوراً.',
      placeholder: 'اختر عضواً لطرده من الروم',
    },
    transfer: {
      idPrefix: 'vc_transfer',
      title: 'نقل ملكية الروم',
      message: 'اختر عضواً داخل الروم لنقل صلاحية إدارة وملكية الروم إليه.',
      placeholder: 'اختر المالك الجديد للروم',
    },
  };

  const prompt = userActionPrompts[action];
  if (prompt) {
    const row = new ActionRowBuilder<UserSelectMenuBuilder>().addComponents(
      new UserSelectMenuBuilder()
        .setCustomId(`${prompt.idPrefix}_select:${room.channelId}`)
        .setPlaceholder(prompt.placeholder),
    );
    await replyVoiceNotice(interaction, prompt.title, room.name, prompt.message, 'info', [row]);
    // Reset dropdown selection cleanly in place
    await refreshTempVoiceRoomPanel(guild, room, { sendIfMissing: false }).catch(() => null);
    return true;
  }

  return false;
}

export async function handleVoicePanelModal(
  interaction: ModalSubmitInteraction,
  guild: Guild,
  validateName: NameValidatorFn,
): Promise<boolean> {
  if (
    !interaction.customId.startsWith('vc_rename_modal:') &&
    !interaction.customId.startsWith('vc_limit_modal:')
  ) {
    return false;
  }

  const ctx = await resolveOwnedVoiceContext(interaction, guild);
  if (!ctx) return true;
  const { room, channel } = ctx;

  if (interaction.customId.startsWith('vc_rename_modal:')) {
    const rawName = interaction.fields.getTextInputValue('vc_name_input').trim();
    const check = validateName(rawName);
    if (!check.valid) {
      await replyVoiceNotice(
        interaction,
        'اسم الروم مرفوض',
        room.name,
        check.error || 'هذا الاسم غير مسموح به حسب فلتر الأسماء في السيرفر.',
        'error',
      );
      return true;
    }

    await interaction.deferReply({ ephemeral: true });
    await channel.setName(rawName.slice(0, 95), 'VELOR ROLE — تغيير اسم الروم الصوتي');
    room.name = rawName.slice(0, 95);
    upsertActiveVoiceRoom(room);
    await refreshTempVoiceRoomPanel(guild, room).catch(() => null);
    await replyVoiceNotice(
      interaction,
      'تم تغيير اسم الروم',
      room.name,
      `تم تحديث اسم الروم الصوتي إلى:\n«${room.name}»`,
      'success',
    );
    return true;
  }

  if (interaction.customId.startsWith('vc_limit_modal:')) {
    const rawLimit = interaction.fields
      .getTextInputValue('vc_limit_input')
      .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
      .trim();
    const parsed = Number.parseInt(rawLimit, 10);
    if (Number.isNaN(parsed) || parsed < 0 || parsed > 99) {
      await replyVoiceNotice(
        interaction,
        'قيمة غير صالحة',
        room.name,
        'يرجى إدخال رقم بين 0 و 99 (الرقم 0 يعني بدون حد للأعضاء).',
        'warning',
      );
      return true;
    }

    await interaction.deferReply({ ephemeral: true });
    await channel.setUserLimit(parsed, 'VELOR ROLE — تحديث حد أعضاء الروم');
    room.userLimit = parsed;
    upsertActiveVoiceRoom(room);
    await refreshTempVoiceRoomPanel(guild, room).catch(() => null);
    await replyVoiceNotice(
      interaction,
      'تم تحديث حد الروم',
      room.name,
      parsed === 0 ? 'تم إلغاء حد الأعضاء — الروم مفتوح بأي عدد.' : `تم تحديد حد الروم بـ ${parsed} عضو كحد أقصى.`,
      'success',
    );
    return true;
  }

  return false;
}

export async function handleVoicePanelUserSelect(
  interaction: UserSelectMenuInteraction,
  guild: Guild,
): Promise<boolean> {
  const [prefix] = interaction.customId.split(':');
  if (
    ![
      'vc_mute_select',
      'vc_unmute_select',
      'vc_ban_select',
      'vc_unban_select',
      'vc_kick_select',
      'vc_transfer_select',
    ].includes(prefix)
  ) {
    return false;
  }

  const ctx = await resolveOwnedVoiceContext(interaction, guild);
  if (!ctx) return true;
  const { room, channel, member: ownerMember } = ctx;

  const targetId = interaction.values[0];
  const targetMember = await guild.members.fetch(targetId).catch(() => null);
  if (!targetMember) {
    await replyVoiceNotice(
      interaction,
      'لم يتم العثور على العضو',
      room.name,
      'تعذر العثور على العضو المختار داخل السيرفر.',
      'error',
    );
    return true;
  }

  if (targetMember.id === ownerMember.id && prefix !== 'vc_unmute_select') {
    await replyVoiceNotice(
      interaction,
      'إجراء غير مسموح',
      room.name,
      'لا يمكنك تنفيذ هذا الإجراء على نفسك كمالك للروم.',
      'warning',
    );
    return true;
  }

  await interaction.deferReply({ ephemeral: true });
  const targetLabel = targetMember.displayName || targetMember.user.username;

  if (prefix === 'vc_mute_select') {
    await channel.permissionOverwrites.edit(targetMember.id, { Speak: false }).catch(() => null);
    if (targetMember.voice.channelId === channel.id) {
      await targetMember.voice.setMute(true, 'VELOR ROLE — كتم بواسطة مالك الروم').catch(() => null);
    }
    if (!room.mutedUserIds.includes(targetMember.id)) {
      room.mutedUserIds.push(targetMember.id);
      upsertActiveVoiceRoom(room);
    }
    await refreshTempVoiceRoomPanel(guild, room).catch(() => null);
    await replyVoiceNotice(
      interaction,
      'تم كتم العضو',
      room.name,
      `تم إعطاء ميوت صوتي للعضو:\n«${targetLabel}»`,
      'warning',
    );
    return true;
  }

  if (prefix === 'vc_unmute_select') {
    await channel.permissionOverwrites.edit(targetMember.id, { Speak: true }).catch(() => null);
    if (targetMember.voice.channelId === channel.id) {
      await targetMember.voice.setMute(false, 'VELOR ROLE — فك كتم بواسطة مالك الروم').catch(() => null);
    }
    room.mutedUserIds = room.mutedUserIds.filter((uid) => uid !== targetMember.id);
    upsertActiveVoiceRoom(room);
    await refreshTempVoiceRoomPanel(guild, room).catch(() => null);
    await replyVoiceNotice(
      interaction,
      'تم فك الميوت',
      room.name,
      `تم فك الميوت الصوتي عن العضو:\n«${targetLabel}»`,
      'success',
    );
    return true;
  }

  if (prefix === 'vc_ban_select') {
    await channel.permissionOverwrites
      .edit(targetMember.id, { ViewChannel: false, Connect: false })
      .catch(() => null);
    if (targetMember.voice.channelId === channel.id) {
      await targetMember.voice.disconnect('VELOR ROLE — بلاك لست من الروم الصوتي').catch(() => null);
    }
    if (!room.blacklistUserIds.includes(targetMember.id)) {
      room.blacklistUserIds.push(targetMember.id);
      upsertActiveVoiceRoom(room);
    }
    await refreshTempVoiceRoomPanel(guild, room).catch(() => null);
    await replyVoiceNotice(
      interaction,
      'تمت الإضافة للبلاك لست',
      room.name,
      `تم حظر العضو ومنعه من رؤية أو دخول الروم:\n«${targetLabel}»`,
      'error',
    );
    return true;
  }

  if (prefix === 'vc_unban_select') {
    await channel.permissionOverwrites.delete(targetMember.id).catch(() => null);
    room.blacklistUserIds = room.blacklistUserIds.filter((uid) => uid !== targetMember.id);
    upsertActiveVoiceRoom(room);
    await refreshTempVoiceRoomPanel(guild, room).catch(() => null);
    await replyVoiceNotice(
      interaction,
      'تم رفع البلاك لست',
      room.name,
      `تم السماح للعضو بدخول الروم الصوتي مجدداً:\n«${targetLabel}»`,
      'success',
    );
    return true;
  }

  if (prefix === 'vc_kick_select') {
    if (targetMember.voice.channelId !== channel.id) {
      await replyVoiceNotice(
        interaction,
        'العضو خارج الروم',
        room.name,
        `العضو ${targetLabel} غير متواجد داخل رومك الصوتي حالياً.`,
        'warning',
      );
      return true;
    }
    await targetMember.voice.disconnect('VELOR ROLE — طرد بواسطة مالك الروم').catch(() => null);
    await refreshTempVoiceRoomPanel(guild, room).catch(() => null);
    await replyVoiceNotice(
      interaction,
      'تم طرد العضو',
      room.name,
      `تم إخراج العضو من الروم الصوتي:\n«${targetLabel}»`,
      'warning',
    );
    return true;
  }

  if (prefix === 'vc_transfer_select') {
    if (targetMember.voice.channelId !== channel.id) {
      await replyVoiceNotice(
        interaction,
        'يجب وجود العضو بالروم',
        room.name,
        `يجب أن يكون العضو ${targetLabel} متواجداً داخل الروم لنقل الملكية إليه.`,
        'warning',
      );
      return true;
    }

    await channel.permissionOverwrites
      .edit(ownerMember.id, {
        ManageChannels: false,
        MoveMembers: false,
        MuteMembers: false,
      })
      .catch(() => null);

    await channel.permissionOverwrites
      .edit(targetMember.id, {
        ViewChannel: true,
        Connect: true,
        Speak: true,
        Stream: true,
        SendMessages: true,
        MuteMembers: true,
        MoveMembers: true,
        ManageChannels: true,
      })
      .catch(() => null);

    room.ownerId = targetMember.id;
    upsertActiveVoiceRoom(room);
    await refreshTempVoiceRoomPanel(guild, room).catch(() => null);
    await replyVoiceNotice(
      interaction,
      'تم نقل ملكية الروم',
      room.name,
      `أصبح المالك الجديد للروم الصوتي:\n«${targetLabel}»`,
      'success',
    );
    return true;
  }

  return false;
}

export async function handleVoicePanelRoleSelect(
  interaction: RoleSelectMenuInteraction,
  guild: Guild,
): Promise<boolean> {
  if (!interaction.customId.startsWith('vc_role_select:')) return false;

  const ctx = await resolveOwnedVoiceContext(interaction, guild);
  if (!ctx) return true;
  const { room, channel } = ctx;

  const selectedRoleId = interaction.values[0];
  const role = await guild.roles.fetch(selectedRoleId).catch(() => null);
  if (!role || role.id === guild.id) {
    await replyVoiceNotice(
      interaction,
      'رتبة غير صالحة',
      room.name,
      'يرجى اختيار رتبة صالحة من السيرفر (ليست @everyone).',
      'warning',
    );
    return true;
  }

  await interaction.deferReply({ ephemeral: true });
  if (room.allowedRoleId && room.allowedRoleId !== role.id) {
    await channel.permissionOverwrites.delete(room.allowedRoleId).catch(() => null);
  }

  const privateMatch = findPrivateRoleById(guild.id, role.id);
  room.allowedRoleId = role.id;
  room.linkedPrivateRoleId = privateMatch ? privateMatch.roleId : null;
  room.locked = true;
  await applyRoleAccessOverwrite(guild, channel, room);
  upsertActiveVoiceRoom(room);
  await refreshTempVoiceRoomPanel(guild, room).catch(() => null);

  await replyVoiceNotice(
    interaction,
    'تم تحديد رتبة الروم',
    room.name,
    privateMatch
      ? `تم حصر دخول الروم على أصحاب الرول الخاص:\n«${role.name}»\nوسينحذف الروم تلقائياً عند انتهاء أو سحب الرول.`
      : `تم حصر دخول الروم على أصحاب الرتبة:\n«${role.name}»`,
    'success',
  );
  return true;
}
