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

export interface GuildChannelItem {
  id: string;
  name: string;
  type: 'voice' | 'text' | 'category';
  parentId: string | null;
  position: number;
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

export interface ServerRoleItem {
  id: string;
  name: string;
  colorHex: string;
  position: number;
  managed: boolean;
  memberCount: number;
  iconUrl: string | null;
}

export interface ServerMemberItem {
  id: string;
  username: string;
  displayName: string;
  avatarUrl: string | null;
}

export interface GuildSummary {
  id: string;
  name: string;
  iconUrl: string | null;
  botPresent: boolean;
  supportsDualColor: boolean;
  memberCount: number;
}

export interface CredentialStatusDto {
  hasClientId: boolean;
  clientId: string | null;
  hasClientSecret: boolean;
  hasBotToken: boolean;
  botTokenHint: string | null;
  source: {
    clientId: 'env' | 'vault' | 'none';
    clientSecret: 'env' | 'vault' | 'none';
    botToken: 'env' | 'vault' | 'none';
  };
  updatedAt: string | null;
}

export interface DashboardState {
  oauthConfigured: boolean;
  oauthConnected: boolean;
  user: {
    id: string;
    username: string;
    displayName: string;
    avatarUrl: string | null;
  } | null;
  bot: {
    configured: boolean;
    connected: boolean;
    botId: string | null;
    botUsername: string | null;
    botAvatarUrl: string | null;
    guildCount: number;
    lastError: string | null;
    inviteUrl: string | null;
    intents?: {
      messageContent: boolean;
      guildMembers: boolean;
    };
  };
  guilds: GuildSummary[];
  guildConfigs?: Record<string, GuildConfig>;
  activeGuildId: string | null;
  activeGuild: {
    config: GuildConfig;
    serverRoles: ServerRoleItem[];
    serverMembers: ServerMemberItem[];
    serverChannels?: GuildChannelItem[];
  } | null;
  sandboxRole: PrivateRoleRecord;
  credentials: CredentialStatusDto;
}

export interface ParsedColorResult {
  valid: boolean;
  primaryHex: string;
  secondaryHex: string | null;
  isDual: boolean;
  labelAr: string;
  error?: string;
}

export type DashboardSection =
  | 'overview'
  | 'server-roles'
  | 'private-roles'
  | 'voice-rooms'
  | 'studio'
  | 'bot-settings';
