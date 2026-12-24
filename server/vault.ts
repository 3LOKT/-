import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface BotCredentialsInput {
  clientId?: string;
  clientSecret?: string;
  botToken?: string;
}

export interface EffectiveBotCredentials {
  clientId: string;
  clientSecret: string;
  botToken: string;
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

interface StoredVaultPayload {
  clientId?: string;
  clientSecret?: string;
  botToken?: string;
  updatedAt?: string;
}

interface EncryptedEnvelope {
  iv: string;
  tag: string;
  data: string;
}

const DATA_DIR = path.resolve(process.cwd(), '.data');
const VAULT_FILE = path.join(DATA_DIR, 'bot-vault.enc');
const KEY_FILE = path.join(DATA_DIR, '.vault.key');

function ensureDataDir(): void {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  }
}

function getOrCreateVaultKey(): Buffer {
  const envKey = process.env['BOT_VAULT_KEY'];
  if (envKey && envKey.trim().length >= 16) {
    return crypto.createHash('sha256').update(envKey.trim(), 'utf8').digest();
  }
  ensureDataDir();
  if (fs.existsSync(KEY_FILE)) {
    const hex = fs.readFileSync(KEY_FILE, 'utf8').trim();
    if (/^[0-9a-fA-F]{64}$/.test(hex)) {
      return Buffer.from(hex, 'hex');
    }
  }
  const generated = crypto.randomBytes(32);
  fs.writeFileSync(KEY_FILE, generated.toString('hex'), { encoding: 'utf8', mode: 0o600 });
  return generated;
}

function readVault(): StoredVaultPayload {
  try {
    if (!fs.existsSync(VAULT_FILE)) return {};
    const raw = fs.readFileSync(VAULT_FILE, 'utf8');
    const envelope = JSON.parse(raw) as EncryptedEnvelope;
    if (!envelope.iv || !envelope.tag || !envelope.data) return {};

    const key = getOrCreateVaultKey();
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      key,
      Buffer.from(envelope.iv, 'hex'),
    );
    decipher.setAuthTag(Buffer.from(envelope.tag, 'hex'));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(envelope.data, 'hex')),
      decipher.final(),
    ]).toString('utf8');
    return JSON.parse(decrypted) as StoredVaultPayload;
  } catch {
    return {};
  }
}

function writeVault(payload: StoredVaultPayload): void {
  ensureDataDir();
  const key = getOrCreateVaultKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = JSON.stringify(payload);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();

  const envelope: EncryptedEnvelope = {
    iv: iv.toString('hex'),
    tag: tag.toString('hex'),
    data: encrypted.toString('hex'),
  };
  const tmpPath = `${VAULT_FILE}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(envelope), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpPath, VAULT_FILE);
}

export function getEffectiveBotCredentials(): EffectiveBotCredentials {
  const vault = readVault();
  const envClientId = process.env['DISCORD_CLIENT_ID']?.trim();
  const envClientSecret = process.env['DISCORD_CLIENT_SECRET']?.trim();
  const envBotToken = process.env['DISCORD_BOT_TOKEN']?.trim();

  return {
    clientId: envClientId || vault.clientId?.trim() || '',
    clientSecret: envClientSecret || vault.clientSecret?.trim() || '',
    botToken: envBotToken || vault.botToken?.trim() || '',
  };
}

export function saveBotCredentials(input: BotCredentialsInput): CredentialStatusDto {
  const current = readVault();
  const next: StoredVaultPayload = {
    ...current,
    updatedAt: new Date().toISOString(),
  };

  if (typeof input.clientId === 'string' && input.clientId.trim()) {
    next.clientId = input.clientId.trim();
  }
  if (typeof input.clientSecret === 'string' && input.clientSecret.trim()) {
    next.clientSecret = input.clientSecret.trim();
  }
  if (typeof input.botToken === 'string' && input.botToken.trim()) {
    next.botToken = input.botToken.trim();
  }

  writeVault(next);
  return getCredentialStatus();
}

export function clearVaultCredentials(): CredentialStatusDto {
  try {
    if (fs.existsSync(VAULT_FILE)) {
      fs.unlinkSync(VAULT_FILE);
    }
  } catch {
    // Ignore cleanup errors
  }
  return getCredentialStatus();
}

export function getCredentialStatus(): CredentialStatusDto {
  const vault = readVault();
  const envId = process.env['DISCORD_CLIENT_ID']?.trim();
  const envSecret = process.env['DISCORD_CLIENT_SECRET']?.trim();
  const envToken = process.env['DISCORD_BOT_TOKEN']?.trim();

  const effectiveId = envId || vault.clientId?.trim() || '';
  const effectiveSecret = envSecret || vault.clientSecret?.trim() || '';
  const effectiveToken = envToken || vault.botToken?.trim() || '';

  return {
    hasClientId: Boolean(effectiveId),
    clientId: effectiveId || null,
    hasClientSecret: Boolean(effectiveSecret),
    hasBotToken: Boolean(effectiveToken),
    botTokenHint: effectiveToken.length > 6 ? `••••••${effectiveToken.slice(-6)}` : null,
    source: {
      clientId: envId ? 'env' : vault.clientId ? 'vault' : 'none',
      clientSecret: envSecret ? 'env' : vault.clientSecret ? 'vault' : 'none',
      botToken: envToken ? 'env' : vault.botToken ? 'vault' : 'none',
    },
    updatedAt: vault.updatedAt ?? null,
  };
}
