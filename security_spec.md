# Security Specification & Threat Invariants

## 1. Data Invariants
1. **Strict Owner Isolation (PII & Workspace)**: Every document under `/users/{userId}` and its subcollections (`guilds`, `privateRoles`, `sandboxRoles`) belongs exclusively to the verified Google account whose `request.auth.uid == userId` and `request.auth.token.email_verified == true`.
2. **Master Gate Relational Integrity**: Subcollection writes under `/users/{userId}/guilds/{guildId}` require the parent `/users/{userId}` document to exist (`exists()`). Subcollection writes under `/users/{userId}/guilds/{guildId}/privateRoles/{roleId}` require the parent `/users/{userId}/guilds/{guildId}` document to exist and belong to `request.auth.uid`, and `incoming().guildId == guildId` and `incoming().roleId == roleId`.
3. **No Server Secrets in Client DB**: `DISCORD_BOT_TOKEN` and `DISCORD_CLIENT_SECRET` are never stored in Firestore or client storage; only non-secret configuration (`discordClientId`, guild IDs, granter roles, private role visual metadata) is persisted in Firestore.
4. **Immutable Ownership & Creation Timestamps**: `uid` / `ownerId` and `createdAt` cannot be modified after creation, and both `createdAt` (on create) and `updatedAt` (on create & update) must match `request.time`.
5. **Bounded Strings & Regex Validation**: Every path ID matches `^[a-zA-Z0-9_\-]+$` (`<= 128` chars), every string has explicit `.size()` bounds matching `firebase-blueprint.json`, and color hex strings strictly match `^#[0-9A-Fa-f]{6}$`.

## 2. The "Dirty Dozen" Payloads (Expected: PERMISSION_DENIED)
1. **Unauthenticated Workspace Read**: `GET /users/userA` with `auth = null`.
2. **Cross-User Workspace Read (PII Leak Attempt)**: `GET /users/userA` signed in as `userB`.
3. **Unverified Email Write**: `CREATE /users/userA` signed in as `userA` with `email_verified: false`.
4. **Shadow Field Injection on User Create**: `CREATE /users/userA` with extra field `isAdmin: true`.
5. **UID Spoofing on User Create**: `CREATE /users/userA` signed in as `userB` with `uid: "userB"` or `uid: "userA"`.
6. **Client-Forged Timestamp**: `CREATE /users/userA/guilds/g1` with `createdAt` != `request.time`.
7. **Orphaned Private Role (Missing Parent Guild)**: `CREATE /users/userA/guilds/missingGuild/privateRoles/r1` when parent guild doc does not exist.
8. **ID Poisoning (1KB Path Variable)**: `CREATE /users/userA/guilds/${'a'.repeat(512)}` exceeding 128-char ID limit.
9. **Immutable Field Mutation**: `UPDATE /users/userA/guilds/g1` attempting to modify `ownerId` or `createdAt`.
10. **Invalid Hex Color Poisoning**: `CREATE /users/userA/guilds/g1/privateRoles/r1` with `primaryColor: "not-a-hex"` or oversized `name` (> 100 chars).
11. **Wildcard Collection List Bypass**: `LIST /users/userA/guilds` signed in as `userB`.
12. **Type Poisoning on Update**: `UPDATE /users/userA/guilds/g1` setting `supportsDualColor: "yes"` (string instead of boolean) or adding an unlisted field `hack: 1`.
