import fs from 'node:fs';
import path from 'node:path';

export interface RoleMemberInfo {
  id: string;
  username: string;
  displayName: string;
  avatarUrl: string | null;
}

export interface PrivateRoleRecord {
  roleId: string;
  guildId: string;
  name: string;
  primaryColor: string;
  secondaryColor: string | null;
  colorLabel: string;
  iconUrl: string | null;
  ownerId: string;
  ownerUsername: string;
  ownerDisplayName: string;
  ownerAvatarUrl: string | null;
  members: RoleMemberInfo[];
  memberCount: number;
  createdAt?: string;
  expiresAt?: string | null;
  durationLabel?: string | null;
  updatedAt: string;
  cardVersion: number;
  lastCardMessage?: { channelId: string; messageId: string } | null;
}

export interface VoiceSystemConfig {
  enabled: boolean;
  hubChannelId: string | null;
  panelChannelId: string | null;
  categoryId: string | null;
  panelMessageId: string | null;
  nameTemplate: string;
  lockChatByDefault: boolean;
}

export interface TempVoiceRoomRecord {
  channelId: string;
  guildId: string;
  ownerId: string;
  name: string;
  userLimit: number;
  locked: boolean;
  hidden: boolean;
  chatLocked: boolean;
  allowedRoleId: string | null;
  linkedPrivateRoleId: string | null;
  blacklistUserIds: string[];
  mutedUserIds: string[];
  panelMessageId?: string | null;
  lastPanelResentAt?: string | null;
  createdAt: string;
}

export interface GuildConfig {
  guildId: string;
  guildName: string;
  guildIconUrl: string | null;
  granterRoleId: string | null;
  granterRoleName: string | null;
  commandPrefix: string;
  supportsDualColor: boolean;
  blockedNameWords?: string[];
  transferAllowedUserIds?: string[];
  transferAllowedRoleIds?: string[];
  voiceConfig?: VoiceSystemConfig;
  activeVoiceRooms?: Record<string, TempVoiceRoomRecord>;
  privateRoles: Record<string, PrivateRoleRecord>;
}

export interface StoreSchema {
  selectedGuildId: string | null;
  guilds: Record<string, GuildConfig>;
  sandboxRole: PrivateRoleRecord;
}

const DATA_DIR = path.resolve(process.cwd(), '.data');
const STORE_PATH = path.join(DATA_DIR, 'roles-store.json');

const DEFAULT_SANDBOX_ROLE: PrivateRoleRecord = {
  roleId: 'sandbox-vip-01',
  guildId: 'sandbox',
  name: 'VIP · النخبة الملكية',
  primaryColor: '#4F8BFF',
  secondaryColor: '#E2E8F0',
  colorLabel: 'أزرق لامع و فضي كروم',
  iconUrl: null,
  ownerId: '100000000000000001',
  ownerUsername: 'qq_xx_dd',
  ownerDisplayName: 'راعي الرول',
  ownerAvatarUrl: null,
  members: [
    { id: '100000000000000001', username: 'qq_xx_dd', displayName: 'راعي الرول', avatarUrl: null },
    { id: '100000000000000002', username: 'sultan_vip', displayName: 'سلطان', avatarUrl: null },
    { id: '100000000000000003', username: 'faisal_k', displayName: 'فيصل', avatarUrl: null },
    { id: '100000000000000004', username: 'nasser_07', displayName: 'ناصر', avatarUrl: null },
  ],
  memberCount: 4,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  cardVersion: 1,
};

let memoryStore: StoreSchema | null = null;

function ensureStoreLoaded(): StoreSchema {
  if (memoryStore) return memoryStore;
  try {
    if (fs.existsSync(STORE_PATH)) {
      const raw = fs.readFileSync(STORE_PATH, 'utf8');
      const parsed = JSON.parse(raw) as Partial<StoreSchema>;
      memoryStore = {
        selectedGuildId: parsed.selectedGuildId ?? null,
        guilds: parsed.guilds ?? {},
        sandboxRole: parsed.sandboxRole ?? { ...DEFAULT_SANDBOX_ROLE },
      };
      return memoryStore;
    }
  } catch (err) {
    console.error('Failed to load roles store, initializing clean store:', err);
  }
  memoryStore = {
    selectedGuildId: null,
    guilds: {},
    sandboxRole: { ...DEFAULT_SANDBOX_ROLE },
  };
  persistStore();
  return memoryStore;
}

type StorePersistListener = (store: StoreSchema) => void;
let storePersistListener: StorePersistListener | null = null;

export function setStorePersistListener(listener: StorePersistListener | null): void {
  storePersistListener = listener;
}

export function persistStore(options?: { skipSync?: boolean }): void {
  if (!memoryStore) return;
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    const tmpPath = `${STORE_PATH}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(memoryStore, null, 2), 'utf8');
    fs.renameSync(tmpPath, STORE_PATH);
  } catch (err) {
    console.error('Failed to persist roles store:', err);
  }
  if (!options?.skipSync && storePersistListener) {
    try {
      storePersistListener(memoryStore);
    } catch {
      // Ignore sync listener errors
    }
  }
}

export function hasMeaningfulGuildData(cfg: GuildConfig): boolean {
  return (
    Object.keys(cfg.privateRoles || {}).length > 0 ||
    Boolean(cfg.granterRoleId) ||
    Boolean(cfg.voiceConfig?.hubChannelId) ||
    Boolean(cfg.voiceConfig?.enabled) ||
    Object.keys(cfg.activeVoiceRooms || {}).length > 0 ||
    (cfg.blockedNameWords?.length ?? 0) > 0 ||
    (cfg.transferAllowedUserIds?.length ?? 0) > 0 ||
    (cfg.transferAllowedRoleIds?.length ?? 0) > 0 ||
    (Boolean(cfg.commandPrefix) && cfg.commandPrefix !== '!رولي')
  );
}

export function restoreGuildConfigFromBackup(guildId: string, backup: GuildConfig): boolean {
  if (!backup || backup.guildId !== guildId) return false;
  const store = ensureStoreLoaded();
  const current = store.guilds[guildId];
  store.guilds[guildId] = {
    guildId,
    guildName: backup.guildName || current?.guildName || guildId,
    guildIconUrl: backup.guildIconUrl ?? current?.guildIconUrl ?? null,
    granterRoleId: backup.granterRoleId ?? null,
    granterRoleName: backup.granterRoleName ?? null,
    commandPrefix: backup.commandPrefix || '!رولي',
    supportsDualColor: Boolean(backup.supportsDualColor),
    blockedNameWords: Array.isArray(backup.blockedNameWords) ? backup.blockedNameWords : [],
    transferAllowedUserIds: Array.isArray(backup.transferAllowedUserIds) ? backup.transferAllowedUserIds : [],
    transferAllowedRoleIds: Array.isArray(backup.transferAllowedRoleIds) ? backup.transferAllowedRoleIds : [],
    voiceConfig: {
      ...createDefaultVoiceConfig(),
      ...(backup.voiceConfig || {}),
    },
    activeVoiceRooms: backup.activeVoiceRooms && typeof backup.activeVoiceRooms === 'object'
      ? backup.activeVoiceRooms
      : {},
    privateRoles: backup.privateRoles && typeof backup.privateRoles === 'object'
      ? backup.privateRoles
      : {},
  };
  persistStore({ skipSync: true });
  return true;
}

export function getStore(): StoreSchema {
  return ensureStoreLoaded();
}

export function getOrCreateGuildConfig(
  guildId: string,
  meta?: { guildName?: string; guildIconUrl?: string | null; supportsDualColor?: boolean },
): GuildConfig {
  const store = ensureStoreLoaded();
  if (!store.guilds[guildId]) {
    store.guilds[guildId] = {
      guildId,
      guildName: meta?.guildName || guildId,
      guildIconUrl: meta?.guildIconUrl ?? null,
      granterRoleId: null,
      granterRoleName: null,
      commandPrefix: '!رولي',
      supportsDualColor: Boolean(meta?.supportsDualColor),
      blockedNameWords: [],
      transferAllowedUserIds: [],
      transferAllowedRoleIds: [],
      voiceConfig: createDefaultVoiceConfig(),
      activeVoiceRooms: {},
      privateRoles: {},
    };
    persistStore();
  } else {
    store.guilds[guildId].blockedNameWords ??= [];
    store.guilds[guildId].transferAllowedUserIds ??= [];
    store.guilds[guildId].transferAllowedRoleIds ??= [];
    store.guilds[guildId].voiceConfig = {
      ...createDefaultVoiceConfig(),
      ...(store.guilds[guildId].voiceConfig || {}),
    };
    store.guilds[guildId].activeVoiceRooms ??= {};
    if (meta) {
      if (meta.guildName) store.guilds[guildId].guildName = meta.guildName;
      if (meta.guildIconUrl !== undefined) store.guilds[guildId].guildIconUrl = meta.guildIconUrl;
      if (meta.supportsDualColor !== undefined) store.guilds[guildId].supportsDualColor = meta.supportsDualColor;
      persistStore();
    }
  }
  return store.guilds[guildId];
}

export function createDefaultVoiceConfig(): VoiceSystemConfig {
  return {
    enabled: false,
    hubChannelId: null,
    panelChannelId: null,
    categoryId: null,
    panelMessageId: null,
    nameTemplate: 'روم {name}',
    lockChatByDefault: false,
  };
}

export function getVoiceConfig(guildId: string): VoiceSystemConfig {
  const guild = getOrCreateGuildConfig(guildId);
  if (!guild.voiceConfig) {
    guild.voiceConfig = createDefaultVoiceConfig();
  }
  return guild.voiceConfig;
}

export function updateVoiceConfig(
  guildId: string,
  patch: Partial<VoiceSystemConfig>,
): VoiceSystemConfig {
  const guild = getOrCreateGuildConfig(guildId);
  guild.voiceConfig = {
    ...createDefaultVoiceConfig(),
    ...(guild.voiceConfig || {}),
    ...patch,
  };
  persistStore();
  return guild.voiceConfig;
}

export function upsertActiveVoiceRoom(room: TempVoiceRoomRecord): TempVoiceRoomRecord {
  const guild = getOrCreateGuildConfig(room.guildId);
  guild.activeVoiceRooms ??= {};
  guild.activeVoiceRooms[room.channelId] = room;
  persistStore();
  return room;
}

export function getActiveVoiceRoom(guildId: string, channelId: string): TempVoiceRoomRecord | null {
  const guild = getOrCreateGuildConfig(guildId);
  return guild.activeVoiceRooms?.[channelId] || null;
}

export function findActiveVoiceRoomByOwner(
  guildId: string,
  ownerId: string,
): TempVoiceRoomRecord | null {
  const guild = getOrCreateGuildConfig(guildId);
  const rooms = guild.activeVoiceRooms || {};
  for (const room of Object.values(rooms)) {
    if (room.ownerId === ownerId) return room;
  }
  return null;
}

export function deleteActiveVoiceRoom(guildId: string, channelId: string): boolean {
  const guild = getStore().guilds[guildId];
  if (!guild?.activeVoiceRooms?.[channelId]) return false;
  delete guild.activeVoiceRooms[channelId];
  persistStore();
  return true;
}

export function upsertPrivateRole(role: PrivateRoleRecord): PrivateRoleRecord {
  const store = ensureStoreLoaded();
  const nowIso = new Date().toISOString();
  if (role.guildId === 'sandbox') {
    store.sandboxRole = {
      ...role,
      memberCount: role.members.length,
      createdAt: role.createdAt || store.sandboxRole?.createdAt || nowIso,
      updatedAt: nowIso,
      cardVersion: (store.sandboxRole?.cardVersion || 0) + 1,
    };
    persistStore();
    return store.sandboxRole;
  }

  const guild = getOrCreateGuildConfig(role.guildId);
  const prev = guild.privateRoles[role.roleId];
  guild.privateRoles[role.roleId] = {
    ...role,
    memberCount: role.members.length || role.memberCount,
    createdAt: role.createdAt || prev?.createdAt || nowIso,
    updatedAt: nowIso,
    cardVersion: (prev?.cardVersion || 0) + 1,
  };
  persistStore();
  return guild.privateRoles[role.roleId];
}

export function findPrivateRoleByOwner(guildId: string, ownerId: string): PrivateRoleRecord | null {
  const guild = getOrCreateGuildConfig(guildId);
  for (const role of Object.values(guild.privateRoles)) {
    if (role.ownerId === ownerId) return role;
  }
  return null;
}

export function findPrivateRoleById(guildId: string, roleId: string): PrivateRoleRecord | null {
  if (guildId === 'sandbox') {
    return ensureStoreLoaded().sandboxRole;
  }
  const guild = getOrCreateGuildConfig(guildId);
  return guild.privateRoles[roleId] || null;
}

export function deletePrivateRole(guildId: string, roleId: string): boolean {
  const store = ensureStoreLoaded();
  const guild = store.guilds[guildId];
  if (!guild || !guild.privateRoles[roleId]) return false;
  delete guild.privateRoles[roleId];
  persistStore();
  return true;
}
