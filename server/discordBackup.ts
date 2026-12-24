import crypto from 'node:crypto';
import {
  AttachmentBuilder,
  ChannelType,
  PermissionFlagsBits,
  type Client,
  type Guild,
  type Message,
  type TextChannel,
} from 'discord.js';
import {
  getOrCreateGuildConfig,
  getStore,
  hasMeaningfulGuildData,
  restoreGuildConfigFromBackup,
  type GuildConfig,
} from './store.ts';

const BACKUP_CHANNEL_NAME = 'velor-sync-db';
const BACKUP_FILE_NAME = 'velor-sync.json';
const BACKUP_MARKER = 'VELOR_SYNC_V1';
const SYNC_DEBOUNCE_MS = 4000;

interface BackupPayload {
  version: 1;
  updatedAt: string;
  guildConfig: GuildConfig;
}

const g = globalThis as typeof globalThis & {
  __discordBackupHashes?: Map<string, string>;
  __discordBackupTimers?: Map<string, ReturnType<typeof setTimeout>>;
  __discordBackupMsgIds?: Map<string, string>;
  __discordBackupInFlight?: Map<string, Promise<void>>;
};

const lastHashes = (g.__discordBackupHashes ??= new Map());
const debounceTimers = (g.__discordBackupTimers ??= new Map());
const cachedMsgIds = (g.__discordBackupMsgIds ??= new Map());
const inFlightSyncs = (g.__discordBackupInFlight ??= new Map());

function hashGuildConfig(cfg: GuildConfig): string {
  return crypto.createHash('sha256').update(JSON.stringify(cfg)).digest('hex');
}

async function findExistingBackupChannel(guild: Guild): Promise<TextChannel | null> {
  let ch = guild.channels.cache.find(
    (c) => c.type === ChannelType.GuildText && c.name === BACKUP_CHANNEL_NAME,
  ) as TextChannel | undefined;
  if (ch) return ch;

  await guild.channels.fetch().catch(() => null);
  ch = guild.channels.cache.find(
    (c) => c.type === ChannelType.GuildText && c.name === BACKUP_CHANNEL_NAME,
  ) as TextChannel | undefined;
  return ch ?? null;
}

async function findOrCreateBackupChannel(guild: Guild): Promise<TextChannel | null> {
  const existing = await findExistingBackupChannel(guild);
  if (existing) return existing;

  const botId = guild.client.user?.id;
  if (!botId) return null;

  try {
    const created = await guild.channels.create({
      name: BACKUP_CHANNEL_NAME,
      type: ChannelType.GuildText,
      topic: 'نسخة احتياطية تلقائية لبيانات وإعدادات البوت — لا تحذف هذه القناة حتى لا تضيع البيانات عند إعادة التشغيل.',
      permissionOverwrites: [
        {
          id: guild.id,
          deny: [
            PermissionFlagsBits.ViewChannel,
            PermissionFlagsBits.SendMessages,
            PermissionFlagsBits.ReadMessageHistory,
          ],
        },
        {
          id: botId,
          allow: [
            PermissionFlagsBits.ViewChannel,
            PermissionFlagsBits.SendMessages,
            PermissionFlagsBits.ReadMessageHistory,
            PermissionFlagsBits.AttachFiles,
            PermissionFlagsBits.ManageMessages,
          ],
        },
      ],
      reason: 'VELOR Bot automatic cloud backup channel',
    });
    return created;
  } catch (err) {
    console.warn(`Could not create #${BACKUP_CHANNEL_NAME} in guild ${guild.id}:`, err instanceof Error ? err.message : err);
    return null;
  }
}

async function findBackupMessage(channel: TextChannel): Promise<Message | null> {
  const botId = channel.client.user?.id;
  const cachedId = cachedMsgIds.get(channel.guildId);
  if (cachedId) {
    const cached = await channel.messages.fetch(cachedId).catch(() => null);
    if (cached && cached.attachments.some((a) => a.name === BACKUP_FILE_NAME)) {
      return cached;
    }
    cachedMsgIds.delete(channel.guildId);
  }

  const pinned = await channel.messages.fetchPinned().catch(() => null);
  const pinnedMatch = pinned?.find(
    (m) =>
      (!botId || m.author.id === botId) &&
      m.attachments.some((a) => a.name === BACKUP_FILE_NAME),
  );
  if (pinnedMatch) {
    cachedMsgIds.set(channel.guildId, pinnedMatch.id);
    return pinnedMatch;
  }

  const recent = await channel.messages.fetch({ limit: 15 }).catch(() => null);
  const recentMatch = recent?.find(
    (m) =>
      (!botId || m.author.id === botId) &&
      m.attachments.some((a) => a.name === BACKUP_FILE_NAME),
  );
  if (recentMatch) {
    cachedMsgIds.set(channel.guildId, recentMatch.id);
    return recentMatch;
  }

  return null;
}

export async function restoreGuildFromDiscordBackup(guild: Guild): Promise<boolean> {
  try {
    const localCfg = getOrCreateGuildConfig(guild.id, {
      guildName: guild.name,
      guildIconUrl: guild.iconURL({ extension: 'png', size: 128 }),
    });

    if (hasMeaningfulGuildData(localCfg)) {
      lastHashes.set(guild.id, hashGuildConfig(localCfg));
      return false;
    }

    const channel = await findExistingBackupChannel(guild);
    if (!channel) return false;

    const msg = await findBackupMessage(channel);
    const attachment = msg?.attachments.find((a) => a.name === BACKUP_FILE_NAME);
    if (!attachment) return false;

    const res = await fetch(attachment.url, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) return false;

    const parsed = (await res.json()) as Partial<BackupPayload>;
    if (!parsed?.guildConfig || parsed.guildConfig.guildId !== guild.id) {
      return false;
    }

    const restored = restoreGuildConfigFromBackup(guild.id, parsed.guildConfig);
    if (restored) {
      const updatedCfg = getOrCreateGuildConfig(guild.id);
      lastHashes.set(guild.id, hashGuildConfig(updatedCfg));
      console.log(`Restored guild settings & roles from Discord backup for ${guild.name} (${guild.id})`);
    }
    return restored;
  } catch (err) {
    console.warn(`Backup restore warning for guild ${guild.id}:`, err instanceof Error ? err.message : err);
    return false;
  }
}

async function performGuildBackupSync(guildId: string, client: Client): Promise<void> {
  if (!client.isReady()) return;
  const guild = client.guilds.cache.get(guildId);
  if (!guild) return;

  const cfg = getStore().guilds[guildId];
  if (!cfg || !hasMeaningfulGuildData(cfg)) return;

  const currentHash = hashGuildConfig(cfg);
  if (lastHashes.get(guildId) === currentHash) return;

  const channel = await findOrCreateBackupChannel(guild);
  if (!channel) return;

  const payload: BackupPayload = {
    version: 1,
    updatedAt: new Date().toISOString(),
    guildConfig: cfg,
  };
  const jsonBuf = Buffer.from(JSON.stringify(payload, null, 2), 'utf8');
  const attachment = new AttachmentBuilder(jsonBuf, { name: BACKUP_FILE_NAME });
  const content = `${BACKUP_MARKER} · نسخة احتياطية تلقائية لبيانات البوت (آخر تحديث: <t:${Math.floor(Date.now() / 1000)}:R>)`;

  const existingMsg = await findBackupMessage(channel);
  if (existingMsg) {
    await existingMsg.edit({
      content,
      files: [attachment],
      attachments: [],
    });
    cachedMsgIds.set(guildId, existingMsg.id);
  } else {
    const sent = await channel.send({
      content,
      files: [attachment],
    });
    cachedMsgIds.set(guildId, sent.id);
    await sent.pin().catch(() => null);
  }

  lastHashes.set(guildId, currentHash);
}

export function scheduleGuildBackupSync(guildId: string, client: Client): void {
  if (!client.isReady()) return;
  const cfg = getStore().guilds[guildId];
  if (!cfg || !hasMeaningfulGuildData(cfg)) return;

  const currentHash = hashGuildConfig(cfg);
  if (lastHashes.get(guildId) === currentHash) return;

  const prevTimer = debounceTimers.get(guildId);
  if (prevTimer) clearTimeout(prevTimer);

  const timer = setTimeout(() => {
    debounceTimers.delete(guildId);
    const active = inFlightSyncs.get(guildId);
    if (active) return;

    const job = performGuildBackupSync(guildId, client)
      .catch((err) => {
        console.warn(`Backup sync warning for guild ${guildId}:`, err instanceof Error ? err.message : err);
      })
      .finally(() => {
        inFlightSyncs.delete(guildId);
      });
    inFlightSyncs.set(guildId, job);
  }, SYNC_DEBOUNCE_MS);
  timer.unref?.();
  debounceTimers.set(guildId, timer);
}
