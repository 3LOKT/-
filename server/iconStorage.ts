import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createCanvas, loadImage } from '@napi-rs/canvas';

export const ICONS_DIR = path.resolve(process.cwd(), '.data/icons');
export const MAX_ICON_BYTES = 3 * 1024 * 1024; // 3 MB
export const DISCORD_ROLE_ICON_MAX_BYTES = 240 * 1024; // Safely under Discord's 256 KB role icon limit
export const SAFE_ICON_FILENAME_RE = /^[a-zA-Z0-9_-]+\.(png|jpg|jpeg|webp|gif)$/;

type DetectedImageType = {
  ext: 'png' | 'jpg' | 'webp' | 'gif';
  mime: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
};

export function detectImageFormat(buf: Buffer): DetectedImageType | null {
  if (!buf || buf.byteLength < 12) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return { ext: 'png', mime: 'image/png' };
  }

  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { ext: 'jpg', mime: 'image/jpeg' };
  }

  // GIF87a or GIF89a
  const header6 = buf.subarray(0, 6).toString('ascii');
  if (header6 === 'GIF87a' || header6 === 'GIF89a') {
    return { ext: 'gif', mime: 'image/gif' };
  }

  // WEBP: RIFF....WEBP
  const riff = buf.subarray(0, 4).toString('ascii');
  const webp = buf.subarray(8, 12).toString('ascii');
  if (riff === 'RIFF' && webp === 'WEBP') {
    return { ext: 'webp', mime: 'image/webp' };
  }

  return null;
}

export function isLocalRoleIconUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl || !rawUrl.startsWith('/api/role-icons/')) return false;
  const filename = rawUrl.slice('/api/role-icons/'.length).split('?')[0] ?? '';
  return SAFE_ICON_FILENAME_RE.test(filename);
}

export function resolveLocalIconPath(iconUrlOrFilename: string | null | undefined): {
  filePath: string;
  mime: string;
} | null {
  if (!iconUrlOrFilename) return null;
  const rawName = iconUrlOrFilename.startsWith('/api/role-icons/')
    ? iconUrlOrFilename.slice('/api/role-icons/'.length)
    : iconUrlOrFilename;
  const cleanName = rawName.split('?')[0] ?? '';
  if (!SAFE_ICON_FILENAME_RE.test(cleanName)) return null;

  const resolved = path.resolve(ICONS_DIR, cleanName);
  if (!resolved.startsWith(ICONS_DIR + path.sep) || !fs.existsSync(resolved)) {
    return null;
  }

  const ext = path.extname(cleanName).toLowerCase();
  const mime =
    ext === '.png'
      ? 'image/png'
      : ext === '.jpg' || ext === '.jpeg'
        ? 'image/jpeg'
        : ext === '.webp'
          ? 'image/webp'
          : 'image/gif';

  return { filePath: resolved, mime };
}

export function readLocalIconBuffer(iconUrlOrFilename: string | null | undefined): Buffer | null {
  const info = resolveLocalIconPath(iconUrlOrFilename);
  if (!info) return null;
  try {
    return fs.readFileSync(info.filePath);
  } catch {
    return null;
  }
}

export function saveUploadedImageBuffer(buf: Buffer): {
  filename: string;
  iconUrl: string;
  filePath: string;
  mime: string;
} {
  if (!buf || buf.byteLength === 0) {
    throw new Error('ملف الصورة فارغ.');
  }
  if (buf.byteLength > MAX_ICON_BYTES) {
    throw new Error('حجم الصورة يتجاوز الحد المسموح (3 ميجابايت).');
  }
  const detected = detectImageFormat(buf);
  if (!detected) {
    throw new Error('صيغة الصورة غير مدعومة. يرجى اختيار صورة PNG أو JPG أو WEBP أو GIF.');
  }

  if (!fs.existsSync(ICONS_DIR)) {
    fs.mkdirSync(ICONS_DIR, { recursive: true });
  }

  const id = crypto.randomUUID().replace(/-/g, '');
  const filename = `role_${id}.${detected.ext}`;
  const filePath = path.resolve(ICONS_DIR, filename);
  if (!filePath.startsWith(ICONS_DIR + path.sep)) {
    throw new Error('مسار حفظ الصورة غير صالح.');
  }

  fs.writeFileSync(filePath, buf);
  return {
    filename,
    iconUrl: `/api/role-icons/${filename}`,
    filePath,
    mime: detected.mime,
  };
}

export function saveBase64DataUrl(dataUrl: string): {
  filename: string;
  iconUrl: string;
  filePath: string;
  mime: string;
} {
  if (typeof dataUrl !== 'string') {
    throw new Error('بيانات الصورة غير صالحة.');
  }
  const match = dataUrl.trim().match(/^data:image\/(png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=\s]+)$/i);
  if (!match) {
    throw new Error('صيغة الصورة غير صالحة. يرجى اختيار ملف صورة حقيقي (PNG/JPG/WEBP/GIF).');
  }

  const base64Clean = match[2].replace(/\s+/g, '');
  const buf = Buffer.from(base64Clean, 'base64');
  return saveUploadedImageBuffer(buf);
}

function isPrivateOrBlockedHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (
    lower === 'localhost' ||
    lower.endsWith('.local') ||
    lower.endsWith('.internal') ||
    lower === 'metadata.google.internal'
  ) {
    return true;
  }
  const ipVersion = net.isIP(lower);
  if (ipVersion === 4) {
    const [a, b] = lower.split('.').map(Number);
    if (
      a === 10 ||
      a === 127 ||
      a === 0 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    ) {
      return true;
    }
  }
  if (ipVersion === 6) {
    if (lower === '::1' || lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80')) {
      return true;
    }
  }
  return false;
}

export async function downloadDiscordAttachmentSafe(rawUrl: string): Promise<{
  filename: string;
  iconUrl: string;
  buffer: Buffer;
} | null> {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' || isPrivateOrBlockedHost(parsed.hostname)) {
      return null;
    }
    const host = parsed.hostname.toLowerCase();
    const isDiscordCdn =
      host === 'cdn.discordapp.com' ||
      host === 'media.discordapp.net' ||
      host.endsWith('.discordapp.com') ||
      host.endsWith('.discordapp.net');
    if (!isDiscordCdn) {
      return null;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const res = await fetch(parsed.toString(), { signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) return null;

    const buf = Buffer.from(await res.arrayBuffer());
    const saved = saveUploadedImageBuffer(buf);
    return {
      filename: saved.filename,
      iconUrl: saved.iconUrl,
      buffer: buf,
    };
  } catch {
    return null;
  }
}

export async function downloadSafeExternalImageBuffer(rawUrl: string): Promise<{
  filename: string;
  iconUrl: string;
  buffer: Buffer;
} | null> {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:' || isPrivateOrBlockedHost(parsed.hostname)) {
      return null;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    const res = await fetch(parsed.toString(), {
      signal: controller.signal,
      headers: {
        'User-Agent': 'VELOR-ROLE-Bot/1.0',
        Accept: 'image/png,image/jpeg,image/webp,image/gif,image/*;q=0.8',
      },
    });
    clearTimeout(timer);
    if (!res.ok) return null;

    const buf = Buffer.from(await res.arrayBuffer());
    const saved = saveUploadedImageBuffer(buf);
    return {
      filename: saved.filename,
      iconUrl: saved.iconUrl,
      buffer: buf,
    };
  } catch {
    return null;
  }
}

export async function normalizeRoleIconBufferForDiscord(buf: Buffer): Promise<Buffer> {
  const detected = detectImageFormat(buf);
  if (
    detected &&
    (detected.ext === 'png' || detected.ext === 'jpg') &&
    buf.byteLength <= DISCORD_ROLE_ICON_MAX_BYTES
  ) {
    return buf;
  }

  const img = await loadImage(buf);
  const srcW = Math.max(1, img.width || 256);
  const srcH = Math.max(1, img.height || 256);

  const renderAtSize = (targetSize: number, format: 'png' | 'jpeg', quality = 88): Buffer => {
    const canvas = createCanvas(targetSize, targetSize);
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, targetSize, targetSize);
    const scale = Math.min(targetSize / srcW, targetSize / srcH);
    const drawW = Math.max(1, Math.round(srcW * scale));
    const drawH = Math.max(1, Math.round(srcH * scale));
    const dx = Math.floor((targetSize - drawW) / 2);
    const dy = Math.floor((targetSize - drawH) / 2);
    ctx.drawImage(img, dx, dy, drawW, drawH);
    return format === 'png' ? canvas.toBuffer('image/png') : canvas.toBuffer('image/jpeg', quality);
  };

  for (const size of [256, 160, 128, 96]) {
    const pngBuf = renderAtSize(size, 'png');
    if (pngBuf.byteLength <= DISCORD_ROLE_ICON_MAX_BYTES) {
      return pngBuf;
    }
  }

  for (const quality of [86, 72, 58]) {
    const jpgBuf = renderAtSize(192, 'jpeg', quality);
    if (jpgBuf.byteLength <= DISCORD_ROLE_ICON_MAX_BYTES) {
      return jpgBuf;
    }
  }

  return renderAtSize(128, 'jpeg', 70);
}

