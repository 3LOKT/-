import type { User } from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../firebase';
import type { DashboardState, GuildConfig, PrivateRoleRecord } from '../types';

const SAFE_ID_RE = /^[a-zA-Z0-9_-]+$/;
const SAFE_HEX_RE = /^#[0-9A-Fa-f]{6}$/;

function cleanId(val: string | null | undefined, maxLen = 64): string {
  const s = (val || '').trim().slice(0, maxLen);
  return SAFE_ID_RE.test(s) ? s : '';
}

function cleanHex(val: string | null | undefined, fallback = '#4F8BFF'): string {
  const s = (val || '').trim();
  return SAFE_HEX_RE.test(s) ? s.toUpperCase() : fallback;
}

function cleanStr(val: string | null | undefined, maxLen: number, fallback = ''): string {
  const s = (val ?? fallback).trim();
  return s.slice(0, maxLen);
}

function cleanStrList(arr: unknown, maxLen: number, maxItems = 50, idOnly = false): string[] {
  if (!Array.isArray(arr)) return [];
  const out: string[] = [];
  for (const item of arr) {
    if (typeof item !== 'string') continue;
    const s = item.trim().slice(0, maxLen);
    if (!s) continue;
    if (idOnly && !/^\d{16,22}$/.test(s)) continue;
    if (!out.includes(s)) out.push(s);
    if (out.length >= maxItems) break;
  }
  return out;
}

function arraysEqual(a: unknown, b: string[]): boolean {
  if (!Array.isArray(a) || a.length !== b.length) return false;
  return a.every((v, idx) => v === b[idx]);
}

export interface CloudBackupPayload {
  selectedGuildId: string | null;
  discordClientId: string | null;
  guilds: Record<string, GuildConfig>;
  sandboxRole: Partial<PrivateRoleRecord> | null;
}

export async function ensureUserWorkspaceDoc(
  user: User,
  selectedGuildId?: string | null,
  discordClientId?: string | null,
): Promise<void> {
  const uid = cleanId(user.uid, 128);
  if (!uid) return;
  const path = `users/${uid}`;
  const ref = doc(db, 'users', uid);

  let snap;
  try {
    snap = await getDoc(ref);
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }

  const cleanSelected = selectedGuildId ? cleanId(selectedGuildId, 64) : '';
  const cleanClient = discordClientId && /^\d+$/.test(discordClientId) ? discordClientId.slice(0, 32) : '';
  const email = cleanStr(user.email, 254, 'user@example.com');
  const displayName = cleanStr(user.displayName || user.email?.split('@')[0], 120, 'مالك السيرفر');

  if (!snap.exists()) {
    try {
      await setDoc(ref, {
        uid,
        email,
        displayName,
        selectedGuildId: cleanSelected,
        discordClientId: cleanClient,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.CREATE, path);
    }
    return;
  }

  const existing = snap.data();
  const nextSelected = cleanSelected || (typeof existing['selectedGuildId'] === 'string' ? existing['selectedGuildId'] : '');
  const nextClient = cleanClient || (typeof existing['discordClientId'] === 'string' ? existing['discordClientId'] : '');

  if (
    existing['displayName'] === displayName &&
    existing['selectedGuildId'] === nextSelected &&
    existing['discordClientId'] === nextClient
  ) {
    return;
  }

  try {
    await updateDoc(ref, {
      displayName,
      selectedGuildId: nextSelected,
      discordClientId: nextClient,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function loadCloudWorkspace(user: User): Promise<CloudBackupPayload> {
  const uid = cleanId(user.uid, 128);
  if (!uid) {
    return { selectedGuildId: null, discordClientId: null, guilds: {}, sandboxRole: null };
  }

  const userPath = `users/${uid}`;
  let selectedGuildId: string | null = null;
  let discordClientId: string | null = null;

  try {
    const userSnap = await getDoc(doc(db, 'users', uid));
    if (userSnap.exists()) {
      const data = userSnap.data();
      selectedGuildId =
        typeof data['selectedGuildId'] === 'string' && data['selectedGuildId']
          ? data['selectedGuildId']
          : null;
      discordClientId =
        typeof data['discordClientId'] === 'string' && data['discordClientId']
          ? data['discordClientId']
          : null;
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, userPath);
  }

  const guildsPath = `users/${uid}/guilds`;
  const guilds: Record<string, GuildConfig> = {};

  try {
    const guildsSnap = await getDocs(
      query(collection(db, guildsPath), where('ownerId', '==', uid), limit(50)),
    );

    for (const gDoc of guildsSnap.docs) {
      const gd = gDoc.data();
      const guildId = cleanId(typeof gd['guildId'] === 'string' ? gd['guildId'] : gDoc.id, 64);
      if (!guildId) continue;

      const rolesPath = `users/${uid}/guilds/${guildId}/privateRoles`;
      const privateRoles: Record<string, PrivateRoleRecord> = {};

      try {
        const rolesSnap = await getDocs(
          query(collection(db, rolesPath), where('ownerId', '==', uid), limit(50)),
        );
        for (const rDoc of rolesSnap.docs) {
          const rd = rDoc.data();
          const roleId = cleanId(typeof rd['roleId'] === 'string' ? rd['roleId'] : rDoc.id, 64);
          if (!roleId) continue;

          privateRoles[roleId] = {
            roleId,
            guildId,
            name: typeof rd['name'] === 'string' ? rd['name'] : 'رول خاص',
            primaryColor: cleanHex(typeof rd['primaryColor'] === 'string' ? rd['primaryColor'] : '#4F8BFF'),
            secondaryColor:
              typeof rd['secondaryColor'] === 'string' && SAFE_HEX_RE.test(rd['secondaryColor'])
                ? rd['secondaryColor']
                : null,
            colorLabel: typeof rd['colorLabel'] === 'string' ? rd['colorLabel'] : '#4F8BFF',
            iconUrl: typeof rd['iconUrl'] === 'string' && rd['iconUrl'] ? rd['iconUrl'] : null,
            ownerId:
              typeof rd['discordOwnerId'] === 'string' ? rd['discordOwnerId'] : '100000000000000001',
            ownerUsername:
              typeof rd['ownerUsername'] === 'string' ? rd['ownerUsername'] : 'owner',
            ownerDisplayName:
              typeof rd['ownerDisplayName'] === 'string' ? rd['ownerDisplayName'] : 'راعي الرول',
            ownerAvatarUrl:
              typeof rd['ownerAvatarUrl'] === 'string' && rd['ownerAvatarUrl']
                ? rd['ownerAvatarUrl']
                : null,
            members: [],
            memberCount: typeof rd['memberCount'] === 'number' ? rd['memberCount'] : 0,
            expiresAt:
              typeof rd['expiresAt'] === 'string' && rd['expiresAt'] ? rd['expiresAt'] : null,
            durationLabel:
              typeof rd['durationLabel'] === 'string' && rd['durationLabel']
                ? rd['durationLabel']
                : null,
            updatedAt: new Date().toISOString(),
            cardVersion: typeof rd['cardVersion'] === 'number' ? rd['cardVersion'] : 1,
          };
        }
      } catch (error) {
        handleFirestoreError(error, OperationType.LIST, rolesPath);
      }

      const hubId =
        typeof gd['voiceHubChannelId'] === 'string' && gd['voiceHubChannelId']
          ? gd['voiceHubChannelId']
          : null;
      const catId =
        typeof gd['voiceCategoryId'] === 'string' && gd['voiceCategoryId']
          ? gd['voiceCategoryId']
          : null;
      const hasVoiceFields =
        typeof gd['voiceEnabled'] === 'boolean' || Boolean(hubId) || Boolean(catId);

      guilds[guildId] = {
        guildId,
        guildName: typeof gd['guildName'] === 'string' ? gd['guildName'] : guildId,
        guildIconUrl:
          typeof gd['guildIconUrl'] === 'string' && gd['guildIconUrl'] ? gd['guildIconUrl'] : null,
        granterRoleId:
          typeof gd['granterRoleId'] === 'string' && gd['granterRoleId']
            ? gd['granterRoleId']
            : null,
        granterRoleName:
          typeof gd['granterRoleName'] === 'string' && gd['granterRoleName']
            ? gd['granterRoleName']
            : null,
        commandPrefix:
          typeof gd['commandPrefix'] === 'string' && gd['commandPrefix']
            ? gd['commandPrefix']
            : '!رولي',
        supportsDualColor: Boolean(gd['supportsDualColor']),
        blockedNameWords: cleanStrList(gd['blockedNameWords'], 50, 50, false),
        transferAllowedUserIds: cleanStrList(gd['transferAllowedUserIds'], 32, 50, true),
        transferAllowedRoleIds: cleanStrList(gd['transferAllowedRoleIds'], 32, 50, true),
        ...(hasVoiceFields
          ? {
              voiceConfig: {
                enabled: Boolean(gd['voiceEnabled']),
                hubChannelId: hubId,
                panelChannelId: null,
                categoryId: catId,
                panelMessageId: null,
                nameTemplate:
                  typeof gd['voiceNameTemplate'] === 'string' && gd['voiceNameTemplate']
                    ? gd['voiceNameTemplate']
                    : 'روم {name}',
                lockChatByDefault: Boolean(gd['voiceLockChatByDefault']),
              },
            }
          : {}),
        privateRoles,
      };
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, guildsPath);
  }

  let sandboxRole: Partial<PrivateRoleRecord> | null = null;
  const sandboxPath = `users/${uid}/sandboxRoles/main`;
  try {
    const sbSnap = await getDoc(doc(db, 'users', uid, 'sandboxRoles', 'main'));
    if (sbSnap.exists()) {
      const sd = sbSnap.data();
      sandboxRole = {
        name: typeof sd['name'] === 'string' ? sd['name'] : undefined,
        primaryColor:
          typeof sd['primaryColor'] === 'string' ? cleanHex(sd['primaryColor']) : undefined,
        secondaryColor:
          typeof sd['secondaryColor'] === 'string' && SAFE_HEX_RE.test(sd['secondaryColor'])
            ? sd['secondaryColor']
            : null,
        colorLabel: typeof sd['colorLabel'] === 'string' ? sd['colorLabel'] : undefined,
        iconUrl: typeof sd['iconUrl'] === 'string' && sd['iconUrl'] ? sd['iconUrl'] : null,
        ownerDisplayName:
          typeof sd['ownerDisplayName'] === 'string' ? sd['ownerDisplayName'] : undefined,
        ownerUsername:
          typeof sd['ownerUsername'] === 'string' ? sd['ownerUsername'] : undefined,
      };
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, sandboxPath);
  }

  return { selectedGuildId, discordClientId, guilds, sandboxRole };
}

export async function syncDashboardToCloud(user: User, state: DashboardState): Promise<void> {
  const uid = cleanId(user.uid, 128);
  if (!uid) return;

  await ensureUserWorkspaceDoc(user, state.activeGuildId, state.credentials.clientId);

  // Sync all configured guilds (activeGuild + all guildConfigs)
  const guildsToSync = new Map<string, GuildConfig>();
  if (state.guildConfigs) {
    for (const [gid, gcfg] of Object.entries(state.guildConfigs)) {
      if (gcfg && gcfg.guildId === gid) guildsToSync.set(gid, gcfg);
    }
  }
  if (state.activeGuild) {
    guildsToSync.set(state.activeGuild.config.guildId, state.activeGuild.config);
  }

  for (const cfg of guildsToSync.values()) {
    const guildId = cleanId(cfg.guildId, 64);
    if (!guildId) continue;

    const guildPath = `users/${uid}/guilds/${guildId}`;
    const guildRef = doc(db, 'users', uid, 'guilds', guildId);
    let existingGuild;
    try {
      existingGuild = await getDoc(guildRef);
    } catch (error) {
      handleFirestoreError(error, OperationType.GET, guildPath);
    }

    const guildFields = {
      guildName: cleanStr(cfg.guildName, 120, guildId),
      guildIconUrl: cleanStr(cfg.guildIconUrl, 512, ''),
      granterRoleId: cleanId(cfg.granterRoleId, 64),
      granterRoleName: cleanStr(cfg.granterRoleName, 100, ''),
      commandPrefix: cleanStr(cfg.commandPrefix, 20, '!رولي') || '!رولي',
      supportsDualColor: Boolean(cfg.supportsDualColor),
      blockedNameWords: cleanStrList(cfg.blockedNameWords, 50, 50, false),
      transferAllowedUserIds: cleanStrList(cfg.transferAllowedUserIds, 32, 50, true),
      transferAllowedRoleIds: cleanStrList(cfg.transferAllowedRoleIds, 32, 50, true),
      voiceEnabled: Boolean(cfg.voiceConfig?.enabled),
      voiceHubChannelId: cleanId(cfg.voiceConfig?.hubChannelId, 64),
      voiceCategoryId: cleanId(cfg.voiceConfig?.categoryId, 64),
      voiceNameTemplate: cleanStr(cfg.voiceConfig?.nameTemplate, 80, 'روم {name}') || 'روم {name}',
      voiceLockChatByDefault: Boolean(cfg.voiceConfig?.lockChatByDefault),
    };

    if (!existingGuild.exists()) {
      try {
        await setDoc(guildRef, {
          ownerId: uid,
          guildId,
          ...guildFields,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } catch (error) {
        handleFirestoreError(error, OperationType.CREATE, guildPath);
      }
    } else {
      const cur = existingGuild.data();
      const changed =
        cur['guildName'] !== guildFields.guildName ||
        cur['guildIconUrl'] !== guildFields.guildIconUrl ||
        cur['granterRoleId'] !== guildFields.granterRoleId ||
        cur['granterRoleName'] !== guildFields.granterRoleName ||
        cur['commandPrefix'] !== guildFields.commandPrefix ||
        cur['supportsDualColor'] !== guildFields.supportsDualColor ||
        !arraysEqual(cur['blockedNameWords'], guildFields.blockedNameWords) ||
        !arraysEqual(cur['transferAllowedUserIds'], guildFields.transferAllowedUserIds) ||
        !arraysEqual(cur['transferAllowedRoleIds'], guildFields.transferAllowedRoleIds) ||
        Boolean(cur['voiceEnabled']) !== guildFields.voiceEnabled ||
        (cur['voiceHubChannelId'] || '') !== guildFields.voiceHubChannelId ||
        (cur['voiceCategoryId'] || '') !== guildFields.voiceCategoryId ||
        (cur['voiceNameTemplate'] || 'روم {name}') !== guildFields.voiceNameTemplate ||
        Boolean(cur['voiceLockChatByDefault']) !== guildFields.voiceLockChatByDefault;
      if (changed) {
        try {
          await updateDoc(guildRef, {
            ...guildFields,
            updatedAt: serverTimestamp(),
          });
        } catch (error) {
          handleFirestoreError(error, OperationType.UPDATE, guildPath);
        }
      }
    }

    const activeRoleIds = new Set<string>();
    for (const role of Object.values(cfg.privateRoles)) {
      const roleId = cleanId(role.roleId, 64);
      const discordOwnerId = cleanId(role.ownerId, 64);
      if (!roleId || !discordOwnerId) continue;
      activeRoleIds.add(roleId);

      const rolePath = `users/${uid}/guilds/${guildId}/privateRoles/${roleId}`;
      const roleRef = doc(db, 'users', uid, 'guilds', guildId, 'privateRoles', roleId);

      let existingRole;
      try {
        existingRole = await getDoc(roleRef);
      } catch (error) {
        handleFirestoreError(error, OperationType.GET, rolePath);
      }

      const roleFields = {
        name: cleanStr(role.name, 100, 'رول خاص') || 'رول خاص',
        primaryColor: cleanHex(role.primaryColor),
        secondaryColor:
          role.secondaryColor && SAFE_HEX_RE.test(role.secondaryColor)
            ? role.secondaryColor.toUpperCase()
            : '',
        colorLabel: cleanStr(role.colorLabel, 100, role.primaryColor),
        iconUrl: cleanStr(role.iconUrl, 512, ''),
        discordOwnerId,
        ownerUsername: cleanStr(role.ownerUsername, 64, 'owner'),
        ownerDisplayName: cleanStr(role.ownerDisplayName, 80, 'راعي الرول'),
        ownerAvatarUrl: cleanStr(role.ownerAvatarUrl, 512, ''),
        memberCount: Math.max(0, Math.min(1000000, Math.round(role.memberCount || 0))),
        cardVersion: Math.max(1, Math.min(1000000, Math.round(role.cardVersion || 1))),
        expiresAt: cleanStr(role.expiresAt, 64, ''),
        durationLabel: cleanStr(role.durationLabel, 64, ''),
      };

      if (!existingRole.exists()) {
        try {
          await setDoc(roleRef, {
            ownerId: uid,
            guildId,
            roleId,
            ...roleFields,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        } catch (error) {
          handleFirestoreError(error, OperationType.CREATE, rolePath);
        }
      } else {
        const cur = existingRole.data();
        const changed =
          cur['name'] !== roleFields.name ||
          cur['primaryColor'] !== roleFields.primaryColor ||
          cur['secondaryColor'] !== roleFields.secondaryColor ||
          cur['colorLabel'] !== roleFields.colorLabel ||
          cur['iconUrl'] !== roleFields.iconUrl ||
          cur['discordOwnerId'] !== roleFields.discordOwnerId ||
          cur['ownerUsername'] !== roleFields.ownerUsername ||
          cur['ownerDisplayName'] !== roleFields.ownerDisplayName ||
          cur['ownerAvatarUrl'] !== roleFields.ownerAvatarUrl ||
          cur['memberCount'] !== roleFields.memberCount ||
          cur['cardVersion'] !== roleFields.cardVersion ||
          (cur['expiresAt'] || '') !== roleFields.expiresAt ||
          (cur['durationLabel'] || '') !== roleFields.durationLabel;
        if (changed) {
          try {
            await updateDoc(roleRef, {
              ...roleFields,
              updatedAt: serverTimestamp(),
            });
          } catch (error) {
            handleFirestoreError(error, OperationType.UPDATE, rolePath);
          }
        }
      }
    }

    // Prune deleted private roles ONLY when bot is connected and confirmed present in this guild
    const guildSummary = state.guilds.find((g) => g.id === guildId);
    if (state.bot.connected && guildSummary?.botPresent) {
      const rolesPath = `users/${uid}/guilds/${guildId}/privateRoles`;
      try {
        const cloudRolesSnap = await getDocs(
          query(collection(db, rolesPath), where('ownerId', '==', uid), limit(50)),
        );
        for (const rDoc of cloudRolesSnap.docs) {
          const rid = rDoc.id;
          if (!activeRoleIds.has(rid)) {
            await deleteDoc(doc(db, 'users', uid, 'guilds', guildId, 'privateRoles', rid));
          }
        }
      } catch {
        // Non-fatal cleanup skip
      }
    }
  }

  // Sync Sandbox studio role preview
  const sb = state.sandboxRole;
  const sbPath = `users/${uid}/sandboxRoles/main`;
  const sbRef = doc(db, 'users', uid, 'sandboxRoles', 'main');
  let existingSb;
  try {
    existingSb = await getDoc(sbRef);
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, sbPath);
  }

  const sbFields = {
    name: cleanStr(sb.name, 80, 'VIP · النخبة الملكية') || 'VIP · النخبة الملكية',
    primaryColor: cleanHex(sb.primaryColor),
    secondaryColor:
      sb.secondaryColor && SAFE_HEX_RE.test(sb.secondaryColor)
        ? sb.secondaryColor.toUpperCase()
        : '',
    colorLabel: cleanStr(sb.colorLabel, 100, sb.primaryColor),
    iconUrl: cleanStr(sb.iconUrl, 512, ''),
    ownerDisplayName: cleanStr(sb.ownerDisplayName, 80, 'راعي الرول') || 'راعي الرول',
    ownerUsername: cleanStr(sb.ownerUsername, 64, 'qq_xx_dd') || 'qq_xx_dd',
  };

  if (!existingSb.exists()) {
    try {
      await setDoc(sbRef, {
        ownerId: uid,
        ...sbFields,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.CREATE, sbPath);
    }
  } else {
    const cur = existingSb.data();
    const changed =
      cur['name'] !== sbFields.name ||
      cur['primaryColor'] !== sbFields.primaryColor ||
      cur['secondaryColor'] !== sbFields.secondaryColor ||
      cur['colorLabel'] !== sbFields.colorLabel ||
      cur['iconUrl'] !== sbFields.iconUrl ||
      cur['ownerDisplayName'] !== sbFields.ownerDisplayName ||
      cur['ownerUsername'] !== sbFields.ownerUsername;
    if (changed) {
      try {
        await updateDoc(sbRef, {
          ...sbFields,
          updatedAt: serverTimestamp(),
        });
      } catch (error) {
        handleFirestoreError(error, OperationType.UPDATE, sbPath);
      }
    }
  }
}
