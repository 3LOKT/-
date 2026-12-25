import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { createCanvas, GlobalFonts, loadImage, type Image, type SKRSContext2D } from '@napi-rs/canvas';
import { isLocalRoleIconUrl, readLocalIconBuffer } from './iconStorage.ts';
import { formatRemainingDuration } from './roleRules.ts';
import type { PrivateRoleRecord, TempVoiceRoomRecord } from './store.ts';

let fontsRegistered = false;
let cachedBgImage: Image | null = null;

function ensureFonts(): void {
  if (!fontsRegistered) {
    const fontsDir = path.resolve(process.cwd(), 'server/fonts');
    const fontFiles: Array<{ file: string; family: string }> = [
      { file: path.join(fontsDir, 'Tajawal-Bold.ttf'), family: 'TajawalBold' },
      { file: path.join(fontsDir, 'Tajawal-Medium.ttf'), family: 'TajawalMedium' },
      { file: path.join(fontsDir, 'Tajawal-Regular.ttf'), family: 'Tajawal' },
      { file: '/usr/share/fonts/truetype/noto/NotoKufiArabic-Bold.ttf', family: 'KufiArabicBold' },
      { file: '/usr/share/fonts/truetype/noto/NotoKufiArabic-Regular.ttf', family: 'KufiArabic' },
      { file: '/usr/share/fonts/truetype/noto/NotoSansArabic-Bold.ttf', family: 'SansArabicBold' },
      { file: '/usr/share/fonts/truetype/noto/NotoSansArabic-Regular.ttf', family: 'SansArabic' },
      { file: '/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf', family: 'NotoSansBold' },
      { file: '/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf', family: 'NotoSans' },
    ];
    for (const f of fontFiles) {
      if (fs.existsSync(f.file)) {
        GlobalFonts.registerFromPath(f.file, f.family);
      }
    }
    fontsRegistered = true;
  }
}

async function getBackgroundImage(): Promise<Image | null> {
  if (cachedBgImage) return cachedBgImage;
  const bgPath = path.resolve(process.cwd(), 'public/assets/aistudio/IMG_5002_6dd520c1.png');
  if (fs.existsSync(bgPath)) {
    cachedBgImage = await loadImage(bgPath);
    return cachedBgImage;
  }
  return null;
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

export function isSafeImageUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl) return false;
  const trimmed = rawUrl.trim();
  if (trimmed.startsWith('/assets/')) return true;
  if (isLocalRoleIconUrl(trimmed)) return true;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return false;
    if (isPrivateOrBlockedHost(parsed.hostname)) return false;
    return true;
  } catch {
    return false;
  }
}

async function fetchRemoteImageSafe(url: string | null | undefined): Promise<Image | null> {
  if (!url || !isSafeImageUrl(url)) return null;
  try {
    if (isLocalRoleIconUrl(url)) {
      const localBuf = readLocalIconBuffer(url);
      if (!localBuf) return null;
      return await loadImage(localBuf);
    }

    if (url.startsWith('/assets/')) {
      const basePublic = path.resolve(process.cwd(), 'public');
      const target = path.resolve(basePublic, url.slice(1));
      if (!target.startsWith(basePublic + path.sep) || !fs.existsSync(target)) {
        return null;
      }
      return await loadImage(target);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1800);
    const res = await fetch(url, { signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) return null;
    const contentType = res.headers.get('content-type') || '';
    if (!contentType.startsWith('image/')) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength > 4 * 1024 * 1024) return null;
    return await loadImage(buf);
  } catch {
    return null;
  }
}

function drawRoundedRect(
  ctx: SKRSContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function drawFourPointStar(
  ctx: SKRSContext2D,
  cx: number,
  cy: number,
  outerRadius: number,
  innerRadius: number,
  color: string,
): void {
  ctx.save();
  ctx.beginPath();
  for (let i = 0; i < 8; i++) {
    const r = i % 2 === 0 ? outerRadius : innerRadius;
    const angle = (i * Math.PI) / 4;
    const px = cx + Math.cos(angle) * r;
    const py = cy + Math.sin(angle) * r;
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
  ctx.fillStyle = color;
  ctx.fill();
  ctx.restore();
}

function hexToRgba(hex: string, alpha: number): string {
  const clean = hex.replace('#', '');
  if (clean.length !== 6) return `rgba(79, 139, 255, ${alpha})`;
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function formatCreatedDate(isoStr: string | undefined): string {
  const d = isoStr ? new Date(isoStr) : new Date();
  if (Number.isNaN(d.getTime())) return '2026/12/15';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}/${m}/${day}`;
}

export interface RenderRoleCardOptions {
  viewOnly?: boolean;
}

export async function renderRoleCardPng(
  role: PrivateRoleRecord,
  options?: RenderRoleCardOptions,
): Promise<Buffer> {
  ensureFonts();

  const W = 1000;
  const H = 640;
  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext('2d');

  // Clip outer card to clean rounded corners matching Image 1
  drawRoundedRect(ctx, 0, 0, W, H, 26);
  ctx.clip();

  // 1. Base deep obsidian background + Image 2 cosmic silver/blue astral artwork
  ctx.fillStyle = '#06080F';
  ctx.fillRect(0, 0, W, H);

  const bg = await getBackgroundImage();
  if (bg) {
    const scale = Math.max(W / bg.width, H / bg.height);
    const drawW = bg.width * scale;
    const drawH = bg.height * scale;
    ctx.save();
    ctx.globalAlpha = 0.86;
    ctx.drawImage(bg, (W - drawW) / 2, (H - drawH) / 2, drawW, drawH);
    ctx.restore();
  }

  // 2. Measured smoked-obsidian scrim so layout boxes & Arabic text stay razor-sharp
  const scrim = ctx.createLinearGradient(0, 0, 0, H);
  scrim.addColorStop(0, 'rgba(6, 9, 17, 0.56)');
  scrim.addColorStop(0.45, 'rgba(6, 9, 17, 0.64)');
  scrim.addColorStop(1, 'rgba(5, 7, 13, 0.84)');
  ctx.fillStyle = scrim;
  ctx.fillRect(0, 0, W, H);

  // Subtle ambient rim glow in role color(s) while preserving monochrome astral elegance
  const primaryAura = ctx.createRadialGradient(W - 140, 160, 10, W - 140, 160, 340);
  primaryAura.addColorStop(0, hexToRgba(role.primaryColor, 0.2));
  primaryAura.addColorStop(1, 'rgba(0, 0, 0, 0)');
  ctx.fillStyle = primaryAura;
  ctx.fillRect(0, 0, W, H);

  if (role.secondaryColor) {
    const secAura = ctx.createRadialGradient(160, 200, 10, 160, 200, 320);
    secAura.addColorStop(0, hexToRgba(role.secondaryColor, 0.16));
    secAura.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = secAura;
    ctx.fillRect(0, 0, W, H);
  }

  // Outer brushed-silver hairline frame
  drawRoundedRect(ctx, 1, 1, W - 2, H - 2, 25);
  const outerBorder = ctx.createLinearGradient(0, 0, W, H);
  outerBorder.addColorStop(0, 'rgba(226, 232, 240, 0.42)');
  outerBorder.addColorStop(0.5, 'rgba(79, 139, 255, 0.25)');
  outerBorder.addColorStop(1, 'rgba(226, 232, 240, 0.35)');
  ctx.lineWidth = 2;
  ctx.strokeStyle = outerBorder;
  ctx.stroke();

  // 3. Top-Left Pill Badge ("رول خاص" + astral star) matching Image 1
  const pillX = 36;
  const pillY = 30;
  const pillW = 148;
  const pillH = 40;
  drawRoundedRect(ctx, pillX, pillY, pillW, pillH, 20);
  ctx.fillStyle = 'rgba(8, 12, 22, 0.82)';
  ctx.fill();
  ctx.lineWidth = 1;
  ctx.strokeStyle = 'rgba(226, 232, 240, 0.24)';
  ctx.stroke();

  drawFourPointStar(ctx, pillX + 26, pillY + pillH / 2, 9.5, 2.5, '#93C5FD');
  ctx.save();
  ctx.direction = 'rtl';
  ctx.font = '700 17px "TajawalBold", "KufiArabicBold", sans-serif';
  ctx.fillStyle = '#F1F5F9';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  ctx.fillText('رول خاص', pillX + pillW - 20, pillY + pillH / 2 + 1);
  ctx.restore();

  // 4. Load Owner Avatar, Role Icon, and up to 3 Member Avatars concurrently
  const previewMembers = role.members.slice(0, 3);
  const [ownerAvatarImg, roleIconImg, ...memberAvatars] = await Promise.all([
    fetchRemoteImageSafe(role.ownerAvatarUrl),
    fetchRemoteImageSafe(role.iconUrl),
    ...previewMembers.map((m) => fetchRemoteImageSafe(m.avatarUrl)),
  ]);

  // 5. Upper-Right Header (Owner Avatar + "إعدادات الرول" + "الرول الخاص بـ ...") matching Image 1
  const avCx = W - 96;
  const avCy = 178;
  const avR = 54;

  // Astral silver/role-color outer ring around owner avatar
  ctx.save();
  ctx.beginPath();
  ctx.arc(avCx, avCy, avR + 4, 0, Math.PI * 2);
  const avRing = ctx.createLinearGradient(avCx - avR, avCy - avR, avCx + avR, avCy + avR);
  avRing.addColorStop(0, role.primaryColor);
  avRing.addColorStop(1, role.secondaryColor || '#E2E8F0');
  ctx.lineWidth = 2.5;
  ctx.strokeStyle = avRing;
  ctx.stroke();

  ctx.beginPath();
  ctx.arc(avCx, avCy, avR, 0, Math.PI * 2);
  ctx.fillStyle = '#0D1320';
  ctx.fill();

  if (ownerAvatarImg) {
    ctx.save();
    ctx.beginPath();
    ctx.arc(avCx, avCy, avR - 1, 0, Math.PI * 2);
    ctx.clip();
    ctx.drawImage(ownerAvatarImg, avCx - avR, avCy - avR, avR * 2, avR * 2);
    ctx.restore();
  } else {
    ctx.font = '700 34px "TajawalBold", "NotoSansBold", sans-serif';
    ctx.fillStyle = '#E2E8F0';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const initial = (role.ownerDisplayName || role.ownerUsername || 'V').slice(0, 1).toUpperCase();
    ctx.fillText(initial, avCx, avCy + 2);
  }
  ctx.restore();

  // Header text to the left of the Owner Avatar
  const headerTextX = W - 172;
  ctx.save();
  ctx.direction = 'rtl';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  ctx.font = '700 40px "TajawalBold", "KufiArabicBold", sans-serif';
  ctx.fillStyle = '#F8FAFC';
  ctx.shadowColor = 'rgba(0, 0, 0, 0.55)';
  ctx.shadowBlur = 12;
  ctx.fillText(options?.viewOnly ? 'معلومات الرول' : 'إعدادات الرول', headerTextX, 158);

  ctx.shadowBlur = 0;
  ctx.font = '500 22px "TajawalMedium", "Tajawal", "NotoSans", sans-serif';
  ctx.fillStyle = '#CBD5E1';
  const ownerLabel = role.ownerDisplayName || role.ownerUsername;
  ctx.fillText(`الرول الخاص بـ ${ownerLabel}`, headerTextX, 208, 720);
  ctx.restore();

  // 6. Thin Chrome Hairline Divider across card
  const divY = 264;
  const divGrad = ctx.createLinearGradient(38, divY, W - 38, divY);
  divGrad.addColorStop(0, 'rgba(226, 232, 240, 0.08)');
  divGrad.addColorStop(0.5, 'rgba(147, 197, 253, 0.45)');
  divGrad.addColorStop(1, 'rgba(226, 232, 240, 0.14)');
  ctx.beginPath();
  ctx.moveTo(38, divY);
  ctx.lineTo(W - 38, divY);
  ctx.lineWidth = 1.2;
  ctx.strokeStyle = divGrad;
  ctx.stroke();

  // 7. Three Equal Frosted-Obsidian Info Boxes (الأعضاء | اللون | الأيقونة)
  const boxY = 290;
  const boxH = 154;
  const boxW = 296;
  const boxGap = 18;
  const rightBoxX = W - 38 - boxW; // 666
  const centerBoxX = rightBoxX - boxGap - boxW; // 352
  const leftBoxX = centerBoxX - boxGap - boxW; // 38

  const drawGlassBox = (x: number) => {
    drawRoundedRect(ctx, x, boxY, boxW, boxH, 18);
    ctx.fillStyle = 'rgba(7, 11, 20, 0.74)';
    ctx.fill();
    ctx.lineWidth = 1.1;
    ctx.strokeStyle = 'rgba(226, 232, 240, 0.17)';
    ctx.stroke();
  };

  // --- Box 1 (Right): الأعضاء ---
  drawGlassBox(rightBoxX);
  ctx.save();
  ctx.direction = 'rtl';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  ctx.font = '500 18px "TajawalMedium", "Tajawal", sans-serif';
  ctx.fillStyle = '#94A3B8';
  ctx.fillText('الأعضاء', rightBoxX + boxW - 22, boxY + 34);

  // Big member count + "عضو"
  ctx.direction = 'ltr';
  ctx.font = '700 44px "TajawalBold", "NotoSansBold", sans-serif';
  ctx.fillStyle = '#E2E8F0';
  const countStr = String(role.memberCount);
  const countWidth = ctx.measureText(countStr).width;
  ctx.fillText(countStr, rightBoxX + boxW - 22, boxY + 94);

  ctx.direction = 'rtl';
  ctx.font = '500 18px "TajawalMedium", "Tajawal", sans-serif';
  ctx.fillStyle = '#94A3B8';
  ctx.fillText('عضو', rightBoxX + boxW - 22 - countWidth - 8, boxY + 104);

  // Overlapping circular member avatars on the left of the box
  const avatarR = 20;
  const avatarStartX = rightBoxX + 42;
  const avatarCy = boxY + 102;
  for (let i = 0; i < previewMembers.length; i++) {
    const cx = avatarStartX + i * 26;
    const mImg = memberAvatars[i];
    const mInfo = previewMembers[i];
    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, avatarCy, avatarR + 2, 0, Math.PI * 2);
    ctx.fillStyle = '#070B14';
    ctx.fill();

    ctx.beginPath();
    ctx.arc(cx, avatarCy, avatarR, 0, Math.PI * 2);
    ctx.fillStyle = '#151E30';
    ctx.fill();

    if (mImg) {
      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, avatarCy, avatarR, 0, Math.PI * 2);
      ctx.clip();
      ctx.drawImage(mImg, cx - avatarR, avatarCy - avatarR, avatarR * 2, avatarR * 2);
      ctx.restore();
    } else {
      ctx.font = '700 14px "TajawalBold", "NotoSansBold", sans-serif';
      ctx.fillStyle = '#CBD5E1';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText((mInfo.displayName || mInfo.username || 'M').slice(0, 1).toUpperCase(), cx, avatarCy + 1);
    }

    ctx.beginPath();
    ctx.arc(cx, avatarCy, avatarR, 0, Math.PI * 2);
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = 'rgba(226, 232, 240, 0.45)';
    ctx.stroke();
    ctx.restore();
  }
  ctx.restore();

  // --- Box 2 (Center): اللون ---
  drawGlassBox(centerBoxX);
  ctx.save();
  ctx.direction = 'rtl';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  ctx.font = '500 18px "TajawalMedium", "Tajawal", sans-serif';
  ctx.fillStyle = '#94A3B8';
  ctx.fillText('اللون', centerBoxX + boxW - 22, boxY + 34);

  const swatchSize = 46;
  const swatchX = centerBoxX + boxW - 22 - swatchSize;
  const swatchY = boxY + 76;
  drawRoundedRect(ctx, swatchX, swatchY, swatchSize, swatchSize, 12);
  if (role.secondaryColor) {
    const swGrad = ctx.createLinearGradient(
      swatchX,
      swatchY,
      swatchX + swatchSize,
      swatchY + swatchSize,
    );
    swGrad.addColorStop(0, role.primaryColor);
    swGrad.addColorStop(0.5, role.primaryColor);
    swGrad.addColorStop(0.51, role.secondaryColor);
    swGrad.addColorStop(1, role.secondaryColor);
    ctx.fillStyle = swGrad;
  } else {
    ctx.fillStyle = role.primaryColor;
  }
  ctx.fill();
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.35)';
  ctx.stroke();

  const hexLabel = role.secondaryColor
    ? `${role.primaryColor} · ${role.secondaryColor}`
    : role.primaryColor;
  ctx.direction = 'ltr';
  ctx.textAlign = 'right';
  ctx.font = role.secondaryColor
    ? '700 15px "NotoSansBold", monospace'
    : '700 22px "NotoSansBold", monospace';
  ctx.fillStyle = '#F8FAFC';
  ctx.fillText(hexLabel, swatchX - 14, swatchY + swatchSize / 2 + 1, boxW - 100);
  ctx.restore();

  // --- Box 3 (Left): الأيقونة ---
  drawGlassBox(leftBoxX);
  ctx.save();
  ctx.direction = 'rtl';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  ctx.font = '500 18px "TajawalMedium", "Tajawal", sans-serif';
  ctx.fillStyle = '#94A3B8';
  ctx.fillText('الأيقونة', leftBoxX + boxW - 22, boxY + 34);

  const iconBoxSize = 46;
  const iconBoxX = leftBoxX + boxW - 22 - iconBoxSize;
  const iconBoxY = boxY + 76;
  drawRoundedRect(ctx, iconBoxX, iconBoxY, iconBoxSize, iconBoxSize, 12);
  ctx.fillStyle = 'rgba(20, 28, 46, 0.85)';
  ctx.fill();
  ctx.lineWidth = 1.2;
  ctx.strokeStyle = 'rgba(226, 232, 240, 0.25)';
  ctx.stroke();

  if (roleIconImg) {
    ctx.save();
    drawRoundedRect(ctx, iconBoxX + 2, iconBoxY + 2, iconBoxSize - 4, iconBoxSize - 4, 10);
    ctx.clip();
    const s = Math.max(iconBoxSize / roleIconImg.width, iconBoxSize / roleIconImg.height);
    const iw = roleIconImg.width * s;
    const ih = roleIconImg.height * s;
    ctx.drawImage(
      roleIconImg,
      iconBoxX + (iconBoxSize - iw) / 2,
      iconBoxY + (iconBoxSize - ih) / 2,
      iw,
      ih,
    );
    ctx.restore();
  } else {
    drawFourPointStar(
      ctx,
      iconBoxX + iconBoxSize / 2,
      iconBoxY + iconBoxSize / 2,
      13,
      3.5,
      '#93C5FD',
    );
  }

  ctx.font = '700 28px "TajawalBold", "KufiArabicBold", sans-serif';
  ctx.fillStyle = '#F8FAFC';
  ctx.fillText(roleIconImg || role.iconUrl ? 'مخصصة' : 'افتراضية', iconBoxX - 16, iconBoxY + iconBoxSize / 2 + 1);
  ctx.restore();

  // 8. Full-Width Role Name & Creation Date Bar matching Image 1
  const barX = 38;
  const barY = 468;
  const barW = W - 76;
  const barH = 68;
  drawRoundedRect(ctx, barX, barY, barW, barH, 16);
  ctx.fillStyle = 'rgba(7, 11, 20, 0.76)';
  ctx.fill();
  ctx.lineWidth = 1.1;
  ctx.strokeStyle = 'rgba(226, 232, 240, 0.17)';
  ctx.stroke();

  // Right side: Color dot + Role Name
  const dotCx = barX + barW - 32;
  const dotCy = barY + barH / 2;
  ctx.save();
  ctx.beginPath();
  ctx.arc(dotCx, dotCy, 8, 0, Math.PI * 2);
  if (role.secondaryColor) {
    const dGrad = ctx.createLinearGradient(dotCx - 8, dotCy, dotCx + 8, dotCy);
    dGrad.addColorStop(0, role.primaryColor);
    dGrad.addColorStop(0.5, role.primaryColor);
    dGrad.addColorStop(0.51, role.secondaryColor);
    dGrad.addColorStop(1, role.secondaryColor);
    ctx.fillStyle = dGrad;
  } else {
    ctx.fillStyle = role.primaryColor;
  }
  ctx.fill();

  ctx.direction = 'rtl';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  ctx.font = '700 26px "TajawalBold", "NotoSansBold", sans-serif';
  ctx.fillStyle = '#F8FAFC';
  ctx.fillText(role.name, dotCx - 20, dotCy + 1, barW - 390);

  // Left side: Created date + Expiry / Permanent badge
  const durationBadge = formatRemainingDuration(role.expiresAt);
  ctx.direction = 'rtl';
  ctx.textAlign = 'left';
  ctx.font = '500 16px "TajawalMedium", "Tajawal", "NotoSans", sans-serif';
  ctx.fillStyle = '#94A3B8';
  ctx.fillText(
    `أنشئ في ${formatCreatedDate(role.createdAt || role.updatedAt)} · ${durationBadge}`,
    barX + 26,
    dotCy + 1,
    340,
  );
  ctx.restore();

  // 9. Footer Hint matching Image 1
  ctx.save();
  ctx.direction = 'rtl';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = '500 17px "TajawalMedium", "Tajawal", sans-serif';
  ctx.fillStyle = 'rgba(203, 213, 225, 0.72)';
  ctx.fillText(
    options?.viewOnly
      ? 'بطاقة عرض الرول الخاص · VELOR ROLE'
      : 'استخدم الأزرار أسفل الصورة لتعديل رولك',
    W / 2,
    586,
  );
  ctx.restore();

  return canvas.toBuffer('image/png');
}

export type NoticeTone = 'info' | 'success' | 'warning' | 'error';

export interface NoticeCardOptions {
  title: string;
  subtitle?: string;
  message: string;
  tone?: NoticeTone;
  badgeText?: string;
  avatarUrl?: string | null;
  footerText?: string;
}

const TONE_ACCENT: Record<NoticeTone, string> = {
  info: '#4F8BFF',
  success: '#34D399',
  warning: '#FBBF24',
  error: '#F87171',
};

function tokenizeRtlParagraph(para: string): string[] {
  const tokens: string[] = [];
  // Keep guillemet-quoted role/member phrases (`«...»` optionally followed by trailing punctuation) together
  // so mixed Arabic/English names are never split across line breaks unless they exceed the full box width.
  const regex = /«[^»]+»[^\s]*|\([^)]+\)[^\s]*|\S+/g;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(para)) !== null) {
    tokens.push(m[0]);
  }
  return tokens;
}

function wrapRtlLines(ctx: SKRSContext2D, text: string, maxWidth: number): string[] {
  const clean = text.replace(/\*\*/g, '').replace(/`/g, '').trim();
  const paragraphs = clean.split(/\r?\n/);
  const lines: string[] = [];

  ctx.direction = 'rtl';

  for (const para of paragraphs) {
    const trimmed = para.trim();
    if (!trimmed) {
      if (lines.length > 0 && lines[lines.length - 1] !== '') lines.push('');
      continue;
    }

    const atomicTokens = tokenizeRtlParagraph(trimmed);
    const words: string[] = [];
    for (const tok of atomicTokens) {
      if (ctx.measureText(tok).width <= maxWidth) {
        words.push(tok);
      } else {
        // Atomic token itself is wider than line; split cleanly by spaces
        words.push(...tok.split(/\s+/));
      }
    }

    let current = '';
    for (const word of words) {
      const candidate = current ? `${current} ${word}` : word;
      if (ctx.measureText(candidate).width <= maxWidth) {
        current = candidate;
      } else {
        if (current) lines.push(current);
        current = word;
      }
    }
    if (current) lines.push(current);
  }

  return lines.length > 0 ? lines : [''];
}

export async function renderNoticeCardPng(opts: NoticeCardOptions): Promise<Buffer> {
  ensureFonts();

  const W = 940;
  const tone = opts.tone || 'info';
  const accent = TONE_ACCENT[tone];

  // Measure wrapped text height first with RTL enabled
  const probeCanvas = createCanvas(W, 200);
  const probeCtx = probeCanvas.getContext('2d');
  probeCtx.direction = 'rtl';
  probeCtx.font = '500 22px "TajawalMedium", "Tajawal", "NotoSans", sans-serif';
  const maxTextW = W - 144;
  const wrappedLines = wrapRtlLines(probeCtx, opts.message, maxTextW);
  const lineHeight = 38;
  const boxPaddingY = 28;
  const messageBoxH = Math.max(104, boxPaddingY * 2 + wrappedLines.length * lineHeight);
  const boxY = 212;
  const H = Math.max(380, boxY + messageBoxH + 74);

  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext('2d');

  drawRoundedRect(ctx, 0, 0, W, H, 26);
  ctx.clip();

  // 1. Cosmic Obsidian Base + Artwork
  ctx.fillStyle = '#06080F';
  ctx.fillRect(0, 0, W, H);

  const bg = await getBackgroundImage();
  if (bg) {
    const scale = Math.max(W / bg.width, H / bg.height);
    const drawW = bg.width * scale;
    const drawH = bg.height * scale;
    ctx.save();
    ctx.globalAlpha = 0.84;
    ctx.drawImage(bg, (W - drawW) / 2, (H - drawH) / 2, drawW, drawH);
    ctx.restore();
  }

  // 2. Scrim + Tone Ambient Aura
  const scrim = ctx.createLinearGradient(0, 0, 0, H);
  scrim.addColorStop(0, 'rgba(6, 9, 17, 0.62)');
  scrim.addColorStop(0.5, 'rgba(6, 9, 17, 0.7)');
  scrim.addColorStop(1, 'rgba(5, 7, 13, 0.88)');
  ctx.fillStyle = scrim;
  ctx.fillRect(0, 0, W, H);

  const aura = ctx.createRadialGradient(W - 120, 110, 10, W - 120, 110, 340);
  aura.addColorStop(0, hexToRgba(accent, 0.22));
  aura.addColorStop(1, 'rgba(0, 0, 0, 0)');
  ctx.fillStyle = aura;
  ctx.fillRect(0, 0, W, H);

  // Outer brushed-silver hairline frame
  drawRoundedRect(ctx, 1, 1, W - 2, H - 2, 25);
  const outerBorder = ctx.createLinearGradient(0, 0, W, H);
  outerBorder.addColorStop(0, 'rgba(226, 232, 240, 0.4)');
  outerBorder.addColorStop(0.5, hexToRgba(accent, 0.35));
  outerBorder.addColorStop(1, 'rgba(226, 232, 240, 0.32)');
  ctx.lineWidth = 2;
  ctx.strokeStyle = outerBorder;
  ctx.stroke();

  // 3. Top-Left Pill Badge
  const pillX = 36;
  const pillY = 26;
  const pillW = 152;
  const pillH = 38;
  drawRoundedRect(ctx, pillX, pillY, pillW, pillH, 19);
  ctx.fillStyle = 'rgba(8, 12, 22, 0.84)';
  ctx.fill();
  ctx.lineWidth = 1;
  ctx.strokeStyle = 'rgba(226, 232, 240, 0.24)';
  ctx.stroke();

  drawFourPointStar(ctx, pillX + 24, pillY + pillH / 2, 9, 2.4, accent);
  ctx.save();
  ctx.direction = 'rtl';
  ctx.font = '700 16px "TajawalBold", "KufiArabicBold", sans-serif';
  ctx.fillStyle = '#F1F5F9';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  ctx.fillText(opts.badgeText || 'رول خاص', pillX + pillW - 18, pillY + pillH / 2 + 1);
  ctx.restore();

  // 4. Upper-Right Header (Avatar or Emblem + Title + Subtitle)
  const avCx = W - 82;
  const avCy = 120;
  const avR = 40;
  const avatarImg = await fetchRemoteImageSafe(opts.avatarUrl);

  ctx.save();
  ctx.beginPath();
  ctx.arc(avCx, avCy, avR + 3.5, 0, Math.PI * 2);
  ctx.lineWidth = 2.4;
  ctx.strokeStyle = accent;
  ctx.stroke();

  ctx.beginPath();
  ctx.arc(avCx, avCy, avR, 0, Math.PI * 2);
  ctx.fillStyle = '#0D1320';
  ctx.fill();

  if (avatarImg) {
    ctx.save();
    ctx.beginPath();
    ctx.arc(avCx, avCy, avR - 1, 0, Math.PI * 2);
    ctx.clip();
    ctx.drawImage(avatarImg, avCx - avR, avCy - avR, avR * 2, avR * 2);
    ctx.restore();
  } else {
    drawFourPointStar(ctx, avCx, avCy, 19, 5, accent);
  }
  ctx.restore();

  const headerTextX = W - 142;
  ctx.save();
  ctx.direction = 'rtl';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  ctx.font = '700 32px "TajawalBold", "KufiArabicBold", sans-serif';
  ctx.fillStyle = '#F8FAFC';
  ctx.shadowColor = 'rgba(0, 0, 0, 0.55)';
  ctx.shadowBlur = 10;
  ctx.fillText(opts.title, headerTextX, opts.subtitle ? 102 : 120, W - 220);

  if (opts.subtitle) {
    ctx.shadowBlur = 0;
    ctx.font = '500 19px "TajawalMedium", "Tajawal", "NotoSans", sans-serif';
    ctx.fillStyle = '#CBD5E1';
    ctx.fillText(opts.subtitle, headerTextX, 142, W - 220);
  }
  ctx.restore();

  // 5. Chrome Hairline Divider
  const divY = 186;
  const divGrad = ctx.createLinearGradient(36, divY, W - 36, divY);
  divGrad.addColorStop(0, 'rgba(226, 232, 240, 0.08)');
  divGrad.addColorStop(0.5, hexToRgba(accent, 0.5));
  divGrad.addColorStop(1, 'rgba(226, 232, 240, 0.14)');
  ctx.beginPath();
  ctx.moveTo(36, divY);
  ctx.lineTo(W - 36, divY);
  ctx.lineWidth = 1.2;
  ctx.strokeStyle = divGrad;
  ctx.stroke();

  // 6. Frosted Obsidian Message Glass Panel
  const boxX = 36;
  const boxW = W - 72;
  drawRoundedRect(ctx, boxX, boxY, boxW, messageBoxH, 18);
  ctx.fillStyle = 'rgba(7, 11, 20, 0.78)';
  ctx.fill();
  ctx.lineWidth = 1.2;
  ctx.strokeStyle = 'rgba(226, 232, 240, 0.18)';
  ctx.stroke();

  // Right vertical accent bar inside glass panel
  drawRoundedRect(ctx, boxX + boxW - 7, boxY + 18, 4, messageBoxH - 36, 2);
  ctx.fillStyle = accent;
  ctx.fill();

  ctx.save();
  ctx.direction = 'rtl';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  ctx.font = '500 22px "TajawalMedium", "Tajawal", "NotoSans", sans-serif';
  ctx.fillStyle = '#F1F5F9';

  const startTextY = boxY + boxPaddingY + lineHeight / 2;
  for (let i = 0; i < wrappedLines.length; i++) {
    const line = wrappedLines[i];
    if (!line) continue;
    if (ctx.measureText(line).width > maxTextW) {
      ctx.fillText(line, boxX + boxW - 28, startTextY + i * lineHeight, maxTextW);
    } else {
      ctx.fillText(line, boxX + boxW - 28, startTextY + i * lineHeight);
    }
  }
  ctx.restore();

  // 7. Footer
  ctx.save();
  ctx.direction = 'rtl';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = '500 16px "TajawalMedium", "Tajawal", sans-serif';
  ctx.fillStyle = 'rgba(203, 213, 225, 0.68)';
  ctx.fillText(opts.footerText || 'VELOR ROLE · نظام الرولات الخاصة', W / 2, H - 32);
  ctx.restore();

  return canvas.toBuffer('image/png');
}

export interface MembersCardPageOptions {
  page?: number;
  pageSize?: number;
}

export async function renderMembersCardPng(
  role: PrivateRoleRecord,
  options?: MembersCardPageOptions,
): Promise<Buffer> {
  ensureFonts();

  const pageSize = Math.max(1, options?.pageSize ?? 5);
  const orderedMembers = [...role.members].sort((a, b) => {
    if (a.id === role.ownerId && b.id !== role.ownerId) return -1;
    if (b.id === role.ownerId && a.id !== role.ownerId) return 1;
    return 0;
  });
  const totalListed = orderedMembers.length;
  const displayTotal = Math.max(role.memberCount, totalListed);
  const totalPages = Math.max(1, Math.ceil(totalListed / pageSize));
  const currentPage = Math.min(Math.max(1, Math.floor(options?.page ?? 1)), totalPages);
  const startIdx = (currentPage - 1) * pageSize;
  const visibleMembers = orderedMembers.slice(startIdx, startIdx + pageSize);

  const W = 940;
  const rowH = 58;
  const gap = 10;
  const listStartY = 208;
  const listHeight = visibleMembers.length > 0 ? visibleMembers.length * rowH + (visibleMembers.length - 1) * gap : 96;
  const extraCount = Math.max(0, displayTotal - totalListed);
  const H = listStartY + listHeight + (totalPages > 1 || extraCount > 0 ? 94 : 68);

  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext('2d');

  drawRoundedRect(ctx, 0, 0, W, H, 26);
  ctx.clip();

  ctx.fillStyle = '#06080F';
  ctx.fillRect(0, 0, W, H);

  const bg = await getBackgroundImage();
  if (bg) {
    const scale = Math.max(W / bg.width, H / bg.height);
    const drawW = bg.width * scale;
    const drawH = bg.height * scale;
    ctx.save();
    ctx.globalAlpha = 0.84;
    ctx.drawImage(bg, (W - drawW) / 2, (H - drawH) / 2, drawW, drawH);
    ctx.restore();
  }

  const scrim = ctx.createLinearGradient(0, 0, 0, H);
  scrim.addColorStop(0, 'rgba(6, 9, 17, 0.6)');
  scrim.addColorStop(0.5, 'rgba(6, 9, 17, 0.7)');
  scrim.addColorStop(1, 'rgba(5, 7, 13, 0.88)');
  ctx.fillStyle = scrim;
  ctx.fillRect(0, 0, W, H);

  const aura = ctx.createRadialGradient(W - 120, 110, 10, W - 120, 110, 340);
  aura.addColorStop(0, hexToRgba(role.primaryColor, 0.2));
  aura.addColorStop(1, 'rgba(0, 0, 0, 0)');
  ctx.fillStyle = aura;
  ctx.fillRect(0, 0, W, H);

  drawRoundedRect(ctx, 1, 1, W - 2, H - 2, 25);
  ctx.lineWidth = 2;
  ctx.strokeStyle = 'rgba(226, 232, 240, 0.35)';
  ctx.stroke();

  // Top-Left Pill
  drawRoundedRect(ctx, 36, 26, 152, 38, 19);
  ctx.fillStyle = 'rgba(8, 12, 22, 0.84)';
  ctx.fill();
  ctx.lineWidth = 1;
  ctx.strokeStyle = 'rgba(226, 232, 240, 0.24)';
  ctx.stroke();
  drawFourPointStar(ctx, 60, 45, 9, 2.4, '#93C5FD');
  ctx.save();
  ctx.direction = 'rtl';
  ctx.font = '700 16px "TajawalBold", "KufiArabicBold", sans-serif';
  ctx.fillStyle = '#F1F5F9';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  ctx.fillText('أعضاء الرول', 170, 46);
  ctx.restore();

  // Header
  const [ownerAvatarImg, ...memberAvatars] = await Promise.all([
    fetchRemoteImageSafe(role.ownerAvatarUrl),
    ...visibleMembers.map((m) => fetchRemoteImageSafe(m.avatarUrl)),
  ]);

  const avCx = W - 82;
  const avCy = 118;
  const avR = 40;
  ctx.save();
  ctx.beginPath();
  ctx.arc(avCx, avCy, avR + 3.5, 0, Math.PI * 2);
  ctx.lineWidth = 2.4;
  ctx.strokeStyle = role.primaryColor;
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(avCx, avCy, avR, 0, Math.PI * 2);
  ctx.fillStyle = '#0D1320';
  ctx.fill();
  if (ownerAvatarImg) {
    ctx.save();
    ctx.beginPath();
    ctx.arc(avCx, avCy, avR - 1, 0, Math.PI * 2);
    ctx.clip();
    ctx.drawImage(ownerAvatarImg, avCx - avR, avCy - avR, avR * 2, avR * 2);
    ctx.restore();
  } else {
    drawFourPointStar(ctx, avCx, avCy, 18, 5, role.primaryColor);
  }
  ctx.restore();

  ctx.save();
  ctx.direction = 'rtl';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  ctx.font = '700 32px "TajawalBold", "KufiArabicBold", sans-serif';
  ctx.fillStyle = '#F8FAFC';
  ctx.fillText(`أعضاء رول: ${role.name}`, W - 142, 100, W - 220);
  ctx.font = '500 19px "TajawalMedium", "Tajawal", sans-serif';
  ctx.fillStyle = '#CBD5E1';
  const subtitleText =
    totalPages > 1
      ? `إجمالي الأعضاء: ${displayTotal} عضو · صفحة ${currentPage} من ${totalPages}`
      : `إجمالي الأعضاء: ${displayTotal} عضو`;
  ctx.fillText(subtitleText, W - 142, 140, W - 220);
  ctx.restore();

  // Divider
  ctx.beginPath();
  ctx.moveTo(36, 182);
  ctx.lineTo(W - 36, 182);
  ctx.lineWidth = 1.2;
  ctx.strokeStyle = 'rgba(226, 232, 240, 0.22)';
  ctx.stroke();

  if (visibleMembers.length === 0) {
    drawRoundedRect(ctx, 36, listStartY, W - 72, 92, 16);
    ctx.fillStyle = 'rgba(7, 11, 20, 0.76)';
    ctx.fill();
    ctx.save();
    ctx.direction = 'rtl';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = '500 21px "TajawalMedium", "Tajawal", sans-serif';
    ctx.fillStyle = '#CBD5E1';
    ctx.fillText('لا يوجد أعضاء في هذا الرول حالياً.', W / 2, listStartY + 46);
    ctx.restore();
  } else {
    for (let i = 0; i < visibleMembers.length; i++) {
      const m = visibleMembers[i];
      const mImg = memberAvatars[i];
      const y = listStartY + i * (rowH + gap);
      drawRoundedRect(ctx, 36, y, W - 72, rowH, 14);
      ctx.fillStyle = 'rgba(7, 11, 20, 0.78)';
      ctx.fill();
      ctx.lineWidth = 1;
      ctx.strokeStyle = m.id === role.ownerId ? hexToRgba(role.primaryColor, 0.45) : 'rgba(226, 232, 240, 0.14)';
      ctx.stroke();

      const mCx = W - 74;
      const mCy = y + rowH / 2;
      const mR = 19;
      ctx.save();
      ctx.beginPath();
      ctx.arc(mCx, mCy, mR, 0, Math.PI * 2);
      ctx.fillStyle = '#151E30';
      ctx.fill();
      if (mImg) {
        ctx.save();
        ctx.beginPath();
        ctx.arc(mCx, mCy, mR, 0, Math.PI * 2);
        ctx.clip();
        ctx.drawImage(mImg, mCx - mR, mCy - mR, mR * 2, mR * 2);
        ctx.restore();
      } else {
        ctx.font = '700 14px "TajawalBold", "NotoSansBold", sans-serif';
        ctx.fillStyle = '#CBD5E1';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText((m.displayName || m.username || 'M').slice(0, 1).toUpperCase(), mCx, mCy + 1);
      }
      ctx.restore();

      ctx.save();
      ctx.direction = 'rtl';
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      ctx.font = '700 20px "TajawalBold", "NotoSansBold", sans-serif';
      ctx.fillStyle = '#F8FAFC';
      const rankPrefix = `${startIdx + i + 1}. `;
      ctx.fillText(`${rankPrefix}${m.displayName || m.username}`, mCx - 30, mCy, 440);

      ctx.direction = 'ltr';
      ctx.textAlign = 'left';
      ctx.font = '500 16px "NotoSans", sans-serif';
      ctx.fillStyle = '#94A3B8';
      ctx.fillText(`@${m.username}`, 56, mCy, 220);

      if (m.id === role.ownerId) {
        drawRoundedRect(ctx, 290, y + 14, 110, 30, 15);
        ctx.fillStyle = hexToRgba(role.primaryColor, 0.22);
        ctx.fill();
        ctx.lineWidth = 1;
        ctx.strokeStyle = hexToRgba(role.primaryColor, 0.6);
        ctx.stroke();
        ctx.direction = 'rtl';
        ctx.textAlign = 'center';
        ctx.font = '700 14px "TajawalBold", sans-serif';
        ctx.fillStyle = '#F8FAFC';
        ctx.fillText('مالك الرول', 345, mCy + 1);
      }
      ctx.restore();
    }
  }

  ctx.save();
  ctx.direction = 'rtl';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = '500 16px "TajawalMedium", "Tajawal", sans-serif';
  ctx.fillStyle = 'rgba(203, 213, 225, 0.72)';
  const rangeStart = visibleMembers.length > 0 ? startIdx + 1 : 0;
  const rangeEnd = startIdx + visibleMembers.length;
  const footerLine =
    totalPages > 1
      ? `عرض ${rangeStart} - ${rangeEnd} من أصل ${displayTotal} · صفحة ${currentPage} من ${totalPages} · VELOR ROLE`
      : extraCount > 0
        ? `وعدد ${extraCount} عضو إضافي · VELOR ROLE`
        : 'VELOR ROLE · قائمة أعضاء الرول الخاص';
  ctx.fillText(footerLine, W / 2, H - 30);
  ctx.restore();

  return canvas.toBuffer('image/png');
}

export interface RoleAddedDmCardOptions {
  guildName: string;
  addedMemberDisplayName: string;
  addedMemberUsername: string;
  addedMemberAvatarUrl?: string | null;
  addedByDisplayName?: string | null;
  roleIconUrl?: string | null;
}

export async function renderRoleAddedDmCardPng(
  role: PrivateRoleRecord,
  opts: RoleAddedDmCardOptions,
): Promise<Buffer> {
  ensureFonts();

  const W = 940;
  const H = 560;
  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext('2d');

  drawRoundedRect(ctx, 0, 0, W, H, 26);
  ctx.clip();

  // 1. Cosmic Obsidian Base + Artwork
  ctx.fillStyle = '#06080F';
  ctx.fillRect(0, 0, W, H);

  const bg = await getBackgroundImage();
  if (bg) {
    const scale = Math.max(W / bg.width, H / bg.height);
    const drawW = bg.width * scale;
    const drawH = bg.height * scale;
    ctx.save();
    ctx.globalAlpha = 0.86;
    ctx.drawImage(bg, (W - drawW) / 2, (H - drawH) / 2, drawW, drawH);
    ctx.restore();
  }

  // 2. Smoked-Obsidian Scrim + Role Color Ambient Auras
  const scrim = ctx.createLinearGradient(0, 0, 0, H);
  scrim.addColorStop(0, 'rgba(6, 9, 17, 0.56)');
  scrim.addColorStop(0.5, 'rgba(6, 9, 17, 0.66)');
  scrim.addColorStop(1, 'rgba(5, 7, 13, 0.86)');
  ctx.fillStyle = scrim;
  ctx.fillRect(0, 0, W, H);

  const primaryAura = ctx.createRadialGradient(W - 140, 140, 10, W - 140, 140, 340);
  primaryAura.addColorStop(0, hexToRgba(role.primaryColor, 0.24));
  primaryAura.addColorStop(1, 'rgba(0, 0, 0, 0)');
  ctx.fillStyle = primaryAura;
  ctx.fillRect(0, 0, W, H);

  if (role.secondaryColor) {
    const secAura = ctx.createRadialGradient(160, 220, 10, 160, 220, 320);
    secAura.addColorStop(0, hexToRgba(role.secondaryColor, 0.18));
    secAura.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = secAura;
    ctx.fillRect(0, 0, W, H);
  }

  // Outer brushed-silver hairline frame
  drawRoundedRect(ctx, 1, 1, W - 2, H - 2, 25);
  const outerBorder = ctx.createLinearGradient(0, 0, W, H);
  outerBorder.addColorStop(0, 'rgba(226, 232, 240, 0.42)');
  outerBorder.addColorStop(0.5, hexToRgba(role.primaryColor, 0.38));
  outerBorder.addColorStop(1, 'rgba(226, 232, 240, 0.35)');
  ctx.lineWidth = 2;
  ctx.strokeStyle = outerBorder;
  ctx.stroke();

  // 3. Top-Left Pill Badge ("رول خاص" + astral star)
  const pillX = 36;
  const pillY = 28;
  const pillW = 152;
  const pillH = 38;
  drawRoundedRect(ctx, pillX, pillY, pillW, pillH, 19);
  ctx.fillStyle = 'rgba(8, 12, 22, 0.84)';
  ctx.fill();
  ctx.lineWidth = 1;
  ctx.strokeStyle = 'rgba(226, 232, 240, 0.24)';
  ctx.stroke();

  drawFourPointStar(ctx, pillX + 24, pillY + pillH / 2, 9.5, 2.5, role.primaryColor || '#93C5FD');
  ctx.save();
  ctx.direction = 'rtl';
  ctx.font = '700 16px "TajawalBold", "KufiArabicBold", sans-serif';
  ctx.fillStyle = '#F1F5F9';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  ctx.fillText('رول خاص', pillX + pillW - 18, pillY + pillH / 2 + 1);
  ctx.restore();

  // 4. Load Added Member Avatar, Role Icon, and Role Owner Avatar
  const [memberAvatarImg, roleIconImg, ownerAvatarImg] = await Promise.all([
    fetchRemoteImageSafe(opts.addedMemberAvatarUrl),
    fetchRemoteImageSafe(opts.roleIconUrl ?? role.iconUrl),
    fetchRemoteImageSafe(role.ownerAvatarUrl),
  ]);

  // 5. Upper-Right Header: Added Member Avatar + Title + Subtitle
  const avCx = W - 92;
  const avCy = 148;
  const avR = 52;

  ctx.save();
  ctx.beginPath();
  ctx.arc(avCx, avCy, avR + 4, 0, Math.PI * 2);
  const avRing = ctx.createLinearGradient(avCx - avR, avCy - avR, avCx + avR, avCy + avR);
  avRing.addColorStop(0, role.primaryColor);
  avRing.addColorStop(1, role.secondaryColor || '#E2E8F0');
  ctx.lineWidth = 2.6;
  ctx.strokeStyle = avRing;
  ctx.stroke();

  ctx.beginPath();
  ctx.arc(avCx, avCy, avR, 0, Math.PI * 2);
  ctx.fillStyle = '#0D1320';
  ctx.fill();

  if (memberAvatarImg) {
    ctx.save();
    ctx.beginPath();
    ctx.arc(avCx, avCy, avR - 1, 0, Math.PI * 2);
    ctx.clip();
    ctx.drawImage(memberAvatarImg, avCx - avR, avCy - avR, avR * 2, avR * 2);
    ctx.restore();
  } else {
    ctx.font = '700 32px "TajawalBold", "NotoSansBold", sans-serif';
    ctx.fillStyle = '#E2E8F0';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const initial = (opts.addedMemberDisplayName || opts.addedMemberUsername || 'V')
      .slice(0, 1)
      .toUpperCase();
    ctx.fillText(initial, avCx, avCy + 2);
  }
  ctx.restore();

  const headerTextX = W - 166;
  ctx.save();
  ctx.direction = 'rtl';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  ctx.font = '700 36px "TajawalBold", "KufiArabicBold", sans-serif';
  ctx.fillStyle = '#F8FAFC';
  ctx.shadowColor = 'rgba(0, 0, 0, 0.55)';
  ctx.shadowBlur = 12;
  ctx.fillText('تمت إضافتك إلى الرول الخاص', headerTextX, 120, W - 230);

  ctx.shadowBlur = 0;
  ctx.font = '500 20px "TajawalMedium", "Tajawal", "NotoSans", sans-serif';
  ctx.fillStyle = '#E2E8F0';
  const addedLabel = opts.addedMemberDisplayName || opts.addedMemberUsername;
  ctx.fillText(`أهلاً ${addedLabel} · أصبحت الآن ضمن أعضاء الرول`, headerTextX, 166, W - 230);

  ctx.font = '500 17px "TajawalMedium", "Tajawal", "NotoSans", sans-serif';
  ctx.fillStyle = '#94A3B8';
  ctx.fillText(`في سيرفر: ${opts.guildName}`, headerTextX, 198, W - 230);
  ctx.restore();

  // 6. Chrome Hairline Divider
  const divY = 232;
  const divGrad = ctx.createLinearGradient(36, divY, W - 36, divY);
  divGrad.addColorStop(0, 'rgba(226, 232, 240, 0.08)');
  divGrad.addColorStop(0.5, hexToRgba(role.primaryColor, 0.52));
  divGrad.addColorStop(1, 'rgba(226, 232, 240, 0.14)');
  ctx.beginPath();
  ctx.moveTo(36, divY);
  ctx.lineTo(W - 36, divY);
  ctx.lineWidth = 1.2;
  ctx.strokeStyle = divGrad;
  ctx.stroke();

  // 7. Two Frosted-Obsidian Glass Boxes: Role Details (Right) + Role Image (Left)
  const boxY = 258;
  const boxH = 216;
  const gap = 18;
  const leftBoxW = 264;
  const rightBoxW = W - 72 - leftBoxW - gap; // 586
  const leftBoxX = 36;
  const rightBoxX = leftBoxX + leftBoxW + gap; // 318

  const drawGlass = (x: number, w: number) => {
    drawRoundedRect(ctx, x, boxY, w, boxH, 18);
    ctx.fillStyle = 'rgba(7, 11, 20, 0.78)';
    ctx.fill();
    ctx.lineWidth = 1.15;
    ctx.strokeStyle = 'rgba(226, 232, 240, 0.17)';
    ctx.stroke();
  };

  // --- Right Glass Box: Role Name + Owner + Duration/Color ---
  drawGlass(rightBoxX, rightBoxW);
  ctx.save();
  ctx.direction = 'rtl';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  ctx.font = '500 17px "TajawalMedium", "Tajawal", sans-serif';
  ctx.fillStyle = '#94A3B8';
  ctx.fillText('اسم الرول الخاص', rightBoxX + rightBoxW - 24, boxY + 34);

  // Role Color Dot + Role Name
  const dotCx = rightBoxX + rightBoxW - 34;
  const dotCy = boxY + 86;
  ctx.beginPath();
  ctx.arc(dotCx, dotCy, 10, 0, Math.PI * 2);
  if (role.secondaryColor) {
    const dGrad = ctx.createLinearGradient(dotCx - 10, dotCy, dotCx + 10, dotCy);
    dGrad.addColorStop(0, role.primaryColor);
    dGrad.addColorStop(0.5, role.primaryColor);
    dGrad.addColorStop(0.51, role.secondaryColor);
    dGrad.addColorStop(1, role.secondaryColor);
    ctx.fillStyle = dGrad;
  } else {
    ctx.fillStyle = role.primaryColor;
  }
  ctx.fill();
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.45)';
  ctx.stroke();

  ctx.font = '700 30px "TajawalBold", "KufiArabicBold", "NotoSansBold", sans-serif';
  ctx.fillStyle = '#F8FAFC';
  ctx.fillText(role.name, dotCx - 22, dotCy + 1, rightBoxW - 84);

  // Inner subtle separator line
  ctx.beginPath();
  ctx.moveTo(rightBoxX + 24, boxY + 132);
  ctx.lineTo(rightBoxX + rightBoxW - 24, boxY + 132);
  ctx.lineWidth = 1;
  ctx.strokeStyle = 'rgba(226, 232, 240, 0.12)';
  ctx.stroke();

  // Owner mini-avatar & info row
  const miniCx = rightBoxX + rightBoxW - 42;
  const miniCy = boxY + 174;
  const miniR = 18;
  ctx.beginPath();
  ctx.arc(miniCx, miniCy, miniR, 0, Math.PI * 2);
  ctx.fillStyle = '#151E30';
  ctx.fill();
  if (ownerAvatarImg) {
    ctx.save();
    ctx.beginPath();
    ctx.arc(miniCx, miniCy, miniR, 0, Math.PI * 2);
    ctx.clip();
    ctx.drawImage(ownerAvatarImg, miniCx - miniR, miniCy - miniR, miniR * 2, miniR * 2);
    ctx.restore();
  } else {
    ctx.save();
    ctx.font = '700 15px "TajawalBold", "NotoSansBold", sans-serif';
    ctx.fillStyle = '#CBD5E1';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const ownerInitial = (opts.addedByDisplayName || role.ownerDisplayName || role.ownerUsername || 'V')
      .slice(0, 1)
      .toUpperCase();
    ctx.fillText(ownerInitial, miniCx, miniCy + 1);
    ctx.restore();
  }
  ctx.beginPath();
  ctx.arc(miniCx, miniCy, miniR, 0, Math.PI * 2);
  ctx.lineWidth = 1.4;
  ctx.strokeStyle = hexToRgba(role.primaryColor, 0.65);
  ctx.stroke();

  const ownerLabel = opts.addedByDisplayName || role.ownerDisplayName || role.ownerUsername;
  ctx.font = '500 18px "TajawalMedium", "Tajawal", sans-serif';
  ctx.fillStyle = '#CBD5E1';
  ctx.fillText(`مالك الرول: ${ownerLabel}`, miniCx - 28, miniCy + 1, rightBoxW - 260);

  const durationText = role.expiresAt ? `المدة: ${formatRemainingDuration(role.expiresAt)}` : 'رول دائم';
  ctx.textAlign = 'left';
  ctx.font = '700 16px "TajawalBold", "Tajawal", sans-serif';
  ctx.fillStyle = role.expiresAt ? '#93C5FD' : '#34D399';
  ctx.fillText(durationText, rightBoxX + 24, miniCy + 1, 190);
  ctx.restore();

  // --- Left Glass Box: Role Icon Image ---
  drawGlass(leftBoxX, leftBoxW);
  ctx.save();
  ctx.direction = 'rtl';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = '500 17px "TajawalMedium", "Tajawal", sans-serif';
  ctx.fillStyle = '#94A3B8';
  ctx.fillText('صورة الرول', leftBoxX + leftBoxW / 2, boxY + 34);

  const iconSize = 112;
  const iconX = leftBoxX + Math.floor((leftBoxW - iconSize) / 2);
  const iconY = boxY + 58;
  drawRoundedRect(ctx, iconX, iconY, iconSize, iconSize, 22);
  ctx.fillStyle = 'rgba(13, 19, 34, 0.92)';
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.strokeStyle = hexToRgba(role.primaryColor, 0.55);
  ctx.stroke();

  if (roleIconImg) {
    ctx.save();
    drawRoundedRect(ctx, iconX + 3, iconY + 3, iconSize - 6, iconSize - 6, 19);
    ctx.clip();
    const s = Math.max(iconSize / roleIconImg.width, iconSize / roleIconImg.height);
    const iw = roleIconImg.width * s;
    const ih = roleIconImg.height * s;
    ctx.drawImage(
      roleIconImg,
      iconX + (iconSize - iw) / 2,
      iconY + (iconSize - ih) / 2,
      iw,
      ih,
    );
    ctx.restore();
  } else {
    drawFourPointStar(
      ctx,
      iconX + iconSize / 2,
      iconY + iconSize / 2,
      30,
      8,
      role.primaryColor || '#93C5FD',
    );
  }

  ctx.font = '500 15px "TajawalMedium", "Tajawal", sans-serif';
  ctx.fillStyle = '#CBD5E1';
  ctx.fillText(
    roleIconImg ? 'شعار الرول الخاص' : 'أيقونة افتراضية',
    leftBoxX + leftBoxW / 2,
    boxY + 190,
  );
  ctx.restore();

  // 8. Footer
  ctx.save();
  ctx.direction = 'rtl';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = '500 15px "TajawalMedium", "Tajawal", sans-serif';
  ctx.fillStyle = 'rgba(203, 213, 225, 0.72)';
  ctx.fillText(
    `VELOR ROLE · ${opts.guildName} · تم إرسال هذا الإشعار تلقائياً`,
    W / 2,
    H - 30,
  );
  ctx.restore();

  return canvas.toBuffer('image/png');
}

export interface VoiceGuideTileSpec {
  id:
    | 'open'
    | 'lock'
    | 'show'
    | 'hide'
    | 'role'
    | 'mute'
    | 'unmute'
    | 'ban'
    | 'unban'
    | 'kick'
    | 'rename'
    | 'limit'
    | 'chat'
    | 'transfer'
    | 'delete'
    | 'refresh';
  title: string;
  desc: string;
  accent: string;
}

const VOICE_GUIDE_TILES: VoiceGuideTileSpec[] = [
  // Row 1: الوصول والظهور
  { id: 'open', title: 'فتح الروم', desc: 'يسمح للجميع بدخول الروم الصوتي', accent: '#34D399' },
  { id: 'lock', title: 'قفل الروم', desc: 'يمنع دخول الأعضاء الجدد للروم', accent: '#94A3B8' },
  { id: 'show', title: 'إظهار الروم', desc: 'يجعل الروم مرئياً لجميع الأعضاء', accent: '#60A5FA' },
  { id: 'hide', title: 'إخفاء الروم', desc: 'يخفي الروم عن الجميع بالقائمة', accent: '#94A3B8' },
  { id: 'role', title: 'تحديد رتبة الروم', desc: 'حصر الدخول لرتبة أو رول خاص', accent: '#A78BFA' },
  // Row 2: الأعضاء والحماية
  { id: 'mute', title: 'ميوت للعضو', desc: 'كتم المايك عن عضو داخل الروم', accent: '#FBBF24' },
  { id: 'unmute', title: 'فك الميوت', desc: 'إعادة المايك لعضو مكتوم', accent: '#34D399' },
  { id: 'ban', title: 'بلاك لست', desc: 'حظر عضو من رؤية أو دخول الروم', accent: '#F87171' },
  { id: 'unban', title: 'السماح للعضو', desc: 'فك البلاك لست والسماح بالدخول', accent: '#34D399' },
  { id: 'kick', title: 'طرد عضو', desc: 'إخراج عضو من الروم الصوتي فوراً', accent: '#FB923C' },
  // Row 3: الإعدادات والملكية
  { id: 'rename', title: 'تغيير الاسم', desc: 'تعديل اسم الروم مع تطبيق الفلتر', accent: '#60A5FA' },
  { id: 'limit', title: 'حد للروم', desc: 'تحديد أقصى عدد للمتواجدين (0-99)', accent: '#60A5FA' },
  { id: 'chat', title: 'قفل الشات', desc: 'قفل أو فتح الكتابة بشات الروم', accent: '#94A3B8' },
  { id: 'transfer', title: 'نقل الملكية', desc: 'تسليم إدارة الروم لعضو آخر', accent: '#FBBF24' },
  { id: 'delete', title: 'حذف الروم', desc: 'إغلاق وحذف الروم الصوتي فوراً', accent: '#F87171' },
];

function drawVoiceToolIcon(
  ctx: SKRSContext2D,
  id: VoiceGuideTileSpec['id'],
  cx: number,
  cy: number,
  color: string,
): void {
  ctx.save();
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = 2.1;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  const drawLockBody = (unlocked: boolean) => {
    drawRoundedRect(ctx, cx - 7, cy - 1, 14, 10, 2.5);
    ctx.stroke();
    ctx.beginPath();
    if (unlocked) {
      ctx.arc(cx - 2, cy - 3.5, 4.5, Math.PI, 0, false);
    } else {
      ctx.arc(cx, cy - 3, 4.5, Math.PI, 0, false);
      ctx.lineTo(cx + 4.5, cy - 1);
    }
    ctx.stroke();
  };

  switch (id) {
    case 'open':
      drawLockBody(true);
      break;
    case 'lock':
      drawLockBody(false);
      break;
    case 'show':
      ctx.beginPath();
      ctx.moveTo(cx - 10, cy);
      ctx.quadraticCurveTo(cx, cy - 9, cx + 10, cy);
      ctx.quadraticCurveTo(cx, cy + 9, cx - 10, cy);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(cx, cy, 3, 0, Math.PI * 2);
      ctx.fill();
      break;
    case 'hide':
      ctx.beginPath();
      ctx.moveTo(cx - 10, cy);
      ctx.quadraticCurveTo(cx, cy - 8.5, cx + 10, cy);
      ctx.quadraticCurveTo(cx, cy + 8.5, cx - 10, cy);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(cx - 8, cy + 7);
      ctx.lineTo(cx + 8, cy - 7);
      ctx.stroke();
      break;
    case 'role':
      ctx.beginPath();
      ctx.moveTo(cx, cy - 9);
      ctx.lineTo(cx + 8, cy - 5);
      ctx.lineTo(cx + 7, cy + 2);
      ctx.quadraticCurveTo(cx + 5, cy + 8, cx, cy + 10);
      ctx.quadraticCurveTo(cx - 5, cy + 8, cx - 7, cy + 2);
      ctx.lineTo(cx - 8, cy - 5);
      ctx.closePath();
      ctx.stroke();
      drawFourPointStar(ctx, cx, cy, 4, 1.4, color);
      break;
    case 'mute':
      drawRoundedRect(ctx, cx - 3.5, cy - 8.5, 7, 11, 3.5);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(cx, cy - 1, 6.5, 0, Math.PI, false);
      ctx.moveTo(cx, cy + 5.5);
      ctx.lineTo(cx, cy + 9.5);
      ctx.moveTo(cx - 4, cy + 9.5);
      ctx.lineTo(cx + 4, cy + 9.5);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(cx - 9, cy + 7);
      ctx.lineTo(cx + 9, cy - 8);
      ctx.stroke();
      break;
    case 'unmute':
      drawRoundedRect(ctx, cx - 3.5, cy - 8.5, 7, 11, 3.5);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(cx, cy - 1, 6.5, 0, Math.PI, false);
      ctx.moveTo(cx, cy + 5.5);
      ctx.lineTo(cx, cy + 9.5);
      ctx.moveTo(cx - 4, cy + 9.5);
      ctx.lineTo(cx + 4, cy + 9.5);
      ctx.stroke();
      break;
    case 'ban':
      ctx.beginPath();
      ctx.arc(cx, cy, 8.5, 0, Math.PI * 2);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(cx - 6, cy + 6);
      ctx.lineTo(cx + 6, cy - 6);
      ctx.stroke();
      break;
    case 'unban':
      ctx.beginPath();
      ctx.arc(cx, cy, 8.5, 0, Math.PI * 2);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(cx - 4, cy);
      ctx.lineTo(cx - 1, cy + 3.5);
      ctx.lineTo(cx + 4.5, cy - 3.5);
      ctx.stroke();
      break;
    case 'kick':
      ctx.beginPath();
      ctx.moveTo(cx - 8, cy - 8);
      ctx.lineTo(cx - 1, cy - 8);
      ctx.lineTo(cx - 1, cy + 8);
      ctx.lineTo(cx - 8, cy + 8);
      ctx.moveTo(cx - 1, cy);
      ctx.lineTo(cx + 8, cy);
      ctx.moveTo(cx + 4.5, cy - 4);
      ctx.lineTo(cx + 8.5, cy);
      ctx.lineTo(cx + 4.5, cy + 4);
      ctx.stroke();
      break;
    case 'rename':
      ctx.beginPath();
      ctx.moveTo(cx - 7, cy + 8);
      ctx.lineTo(cx - 5, cy + 2);
      ctx.lineTo(cx + 4, cy - 7);
      ctx.lineTo(cx + 8, cy - 3);
      ctx.lineTo(cx - 1, cy + 6);
      ctx.closePath();
      ctx.stroke();
      break;
    case 'limit':
      ctx.beginPath();
      ctx.arc(cx - 3.5, cy - 3.5, 3.2, 0, Math.PI * 2);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(cx + 4.5, cy - 2.5, 2.5, 0, Math.PI * 2);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(cx - 3.5, cy + 6, 5.5, Math.PI, 0, false);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(cx + 4.5, cy + 6.5, 4, Math.PI + 0.3, 0, false);
      ctx.stroke();
      break;
    case 'chat':
      drawRoundedRect(ctx, cx - 8.5, cy - 7.5, 17, 12, 3);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(cx - 3, cy + 4.5);
      ctx.lineTo(cx - 6, cy + 8.5);
      ctx.lineTo(cx + 1, cy + 4.5);
      ctx.stroke();
      break;
    case 'transfer':
      ctx.beginPath();
      ctx.moveTo(cx - 7, cy - 4);
      ctx.lineTo(cx + 7, cy - 4);
      ctx.moveTo(cx + 3.5, cy - 7.5);
      ctx.lineTo(cx + 7, cy - 4);
      ctx.lineTo(cx + 3.5, cy - 0.5);
      ctx.moveTo(cx + 7, cy + 4);
      ctx.lineTo(cx - 7, cy + 4);
      ctx.moveTo(cx - 3.5, cy + 0.5);
      ctx.lineTo(cx - 7, cy + 4);
      ctx.lineTo(cx - 3.5, cy + 7.5);
      ctx.stroke();
      break;
    case 'delete':
      ctx.beginPath();
      ctx.moveTo(cx - 7, cy - 5);
      ctx.lineTo(cx + 7, cy - 5);
      ctx.moveTo(cx - 3, cy - 5);
      ctx.lineTo(cx - 3, cy - 8);
      ctx.lineTo(cx + 3, cy - 8);
      ctx.lineTo(cx + 3, cy - 5);
      ctx.moveTo(cx - 5.5, cy - 5);
      ctx.lineTo(cx - 4.5, cy + 8);
      ctx.lineTo(cx + 4.5, cy + 8);
      ctx.lineTo(cx + 5.5, cy - 5);
      ctx.moveTo(cx - 1.5, cy - 1);
      ctx.lineTo(cx - 1.5, cy + 5);
      ctx.moveTo(cx + 1.5, cy - 1);
      ctx.lineTo(cx + 1.5, cy + 5);
      ctx.stroke();
      break;
    case 'refresh':
      ctx.beginPath();
      ctx.arc(cx, cy, 7.2, Math.PI * 0.25, Math.PI * 1.85, false);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(cx + 4.2, cy - 6.8);
      ctx.lineTo(cx + 7.2, cy - 3.2);
      ctx.lineTo(cx + 2.8, cy - 2.6);
      ctx.stroke();
      break;
  }
  ctx.restore();
}

export async function renderVoicePanelGuideCardPng(opts?: {
  guildName?: string;
  guildIconUrl?: string | null;
  hubChannelName?: string | null;
}): Promise<Buffer> {
  ensureFonts();

  const W = 1120;
  const H = 820;
  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext('2d');

  drawRoundedRect(ctx, 0, 0, W, H, 28);
  ctx.clip();

  // Base cosmic obsidian background
  ctx.fillStyle = '#06080F';
  ctx.fillRect(0, 0, W, H);

  const bg = await getBackgroundImage();
  if (bg) {
    const scale = Math.max(W / bg.width, H / bg.height);
    const drawW = bg.width * scale;
    const drawH = bg.height * scale;
    ctx.save();
    ctx.globalAlpha = 0.8;
    ctx.drawImage(bg, (W - drawW) / 2, (H - drawH) / 2, drawW, drawH);
    ctx.restore();
  }

  const scrim = ctx.createLinearGradient(0, 0, 0, H);
  scrim.addColorStop(0, 'rgba(6, 9, 17, 0.62)');
  scrim.addColorStop(0.5, 'rgba(6, 9, 17, 0.72)');
  scrim.addColorStop(1, 'rgba(5, 7, 13, 0.90)');
  ctx.fillStyle = scrim;
  ctx.fillRect(0, 0, W, H);

  const auraTop = ctx.createRadialGradient(W - 180, 120, 12, W - 180, 120, 420);
  auraTop.addColorStop(0, 'rgba(79, 139, 255, 0.22)');
  auraTop.addColorStop(1, 'rgba(0, 0, 0, 0)');
  ctx.fillStyle = auraTop;
  ctx.fillRect(0, 0, W, H);

  const auraLeft = ctx.createRadialGradient(180, H - 180, 12, 180, H - 180, 380);
  auraLeft.addColorStop(0, 'rgba(167, 139, 250, 0.14)');
  auraLeft.addColorStop(1, 'rgba(0, 0, 0, 0)');
  ctx.fillStyle = auraLeft;
  ctx.fillRect(0, 0, W, H);

  // Outer brushed silver frame
  drawRoundedRect(ctx, 1, 1, W - 2, H - 2, 27);
  const borderGrad = ctx.createLinearGradient(0, 0, W, H);
  borderGrad.addColorStop(0, 'rgba(226, 232, 240, 0.42)');
  borderGrad.addColorStop(0.5, 'rgba(79, 139, 255, 0.28)');
  borderGrad.addColorStop(1, 'rgba(226, 232, 240, 0.34)');
  ctx.lineWidth = 2;
  ctx.strokeStyle = borderGrad;
  ctx.stroke();

  // Top-left badge
  drawRoundedRect(ctx, 38, 28, 178, 40, 20);
  ctx.fillStyle = 'rgba(8, 12, 22, 0.85)';
  ctx.fill();
  ctx.lineWidth = 1;
  ctx.strokeStyle = 'rgba(226, 232, 240, 0.25)';
  ctx.stroke();
  drawFourPointStar(ctx, 64, 48, 9, 2.5, '#93C5FD');
  ctx.save();
  ctx.direction = 'rtl';
  ctx.font = '700 16px "TajawalBold", "KufiArabicBold", sans-serif';
  ctx.fillStyle = '#F1F5F9';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  ctx.fillText('التحكم بالرومات', 198, 49);
  ctx.restore();

  // Header right avatar + title
  const guildImg = await fetchRemoteImageSafe(opts?.guildIconUrl);
  const avCx = W - 88;
  const avCy = 114;
  const avR = 44;
  ctx.save();
  ctx.beginPath();
  ctx.arc(avCx, avCy, avR + 3.5, 0, Math.PI * 2);
  ctx.lineWidth = 2.4;
  ctx.strokeStyle = '#60A5FA';
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(avCx, avCy, avR, 0, Math.PI * 2);
  ctx.fillStyle = '#0D1320';
  ctx.fill();
  if (guildImg) {
    ctx.save();
    ctx.beginPath();
    ctx.arc(avCx, avCy, avR - 1, 0, Math.PI * 2);
    ctx.clip();
    ctx.drawImage(guildImg, avCx - avR, avCy - avR, avR * 2, avR * 2);
    ctx.restore();
  } else {
    drawFourPointStar(ctx, avCx, avCy, 20, 5.5, '#93C5FD');
  }
  ctx.restore();

  const hubName = opts?.hubChannelName || 'اخترع رومك';
  ctx.save();
  ctx.direction = 'rtl';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  ctx.font = '700 36px "TajawalBold", "KufiArabicBold", sans-serif';
  ctx.fillStyle = '#F8FAFC';
  ctx.shadowColor = 'rgba(0, 0, 0, 0.5)';
  ctx.shadowBlur = 10;
  ctx.fillText('لوحة تحكم الرومات الصوتية', W - 152, 95, W - 260);
  ctx.shadowBlur = 0;
  ctx.font = '500 19px "TajawalMedium", "Tajawal", sans-serif';
  ctx.fillStyle = '#CBD5E1';
  ctx.fillText(
    `ادخل قناة «${hubName}» لإنشاء رومك تلقائياً ثم تحكم به بالأزرار أسفل الصورة`,
    W - 152,
    138,
    W - 220,
  );
  ctx.restore();

  // Divider
  const divY = 180;
  const divGrad = ctx.createLinearGradient(38, divY, W - 38, divY);
  divGrad.addColorStop(0, 'rgba(226, 232, 240, 0.08)');
  divGrad.addColorStop(0.5, 'rgba(147, 197, 253, 0.48)');
  divGrad.addColorStop(1, 'rgba(226, 232, 240, 0.14)');
  ctx.beginPath();
  ctx.moveTo(38, divY);
  ctx.lineTo(W - 38, divY);
  ctx.lineWidth = 1.2;
  ctx.strokeStyle = divGrad;
  ctx.stroke();

  // 3 columns × 5 rows gives generous room for RTL title + subtitle without cramping
  const cols = 3;
  const padX = 38;
  const gapX = 16;
  const gapY = 14;
  const gridTop = 204;
  const tileW = Math.floor((W - padX * 2 - gapX * (cols - 1)) / cols);
  const tileH = 98;

  for (let idx = 0; idx < VOICE_GUIDE_TILES.length; idx++) {
    const tile = VOICE_GUIDE_TILES[idx];
    const row = Math.floor(idx / cols);
    const colFromRight = idx % cols; // RTL reading order: rightmost column first
    const x = W - padX - (colFromRight + 1) * tileW - colFromRight * gapX;
    const y = gridTop + row * (tileH + gapY);

    drawRoundedRect(ctx, x, y, tileW, tileH, 16);
    ctx.fillStyle = 'rgba(7, 11, 20, 0.78)';
    ctx.fill();
    ctx.lineWidth = 1.1;
    ctx.strokeStyle =
      tile.id === 'delete' || tile.id === 'ban'
        ? hexToRgba(tile.accent, 0.3)
        : 'rgba(226, 232, 240, 0.15)';
    ctx.stroke();

    // Right accent icon tile
    const iconBoxSize = 48;
    const iconBoxX = x + tileW - 18 - iconBoxSize;
    const iconBoxY = y + Math.floor((tileH - iconBoxSize) / 2);
    drawRoundedRect(ctx, iconBoxX, iconBoxY, iconBoxSize, iconBoxSize, 13);
    ctx.fillStyle = hexToRgba(tile.accent, 0.14);
    ctx.fill();
    ctx.lineWidth = 1;
    ctx.strokeStyle = hexToRgba(tile.accent, 0.38);
    ctx.stroke();
    drawVoiceToolIcon(
      ctx,
      tile.id,
      iconBoxX + iconBoxSize / 2,
      iconBoxY + iconBoxSize / 2,
      tile.accent,
    );

    // Title + brief description underneath
    const textRightX = iconBoxX - 16;
    const textMaxW = tileW - iconBoxSize - 50;
    ctx.save();
    ctx.direction = 'rtl';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.font = '700 20px "TajawalBold", "KufiArabicBold", sans-serif';
    ctx.fillStyle = '#F8FAFC';
    ctx.fillText(tile.title, textRightX, y + 36, textMaxW);

    ctx.font = '500 14.5px "TajawalMedium", "Tajawal", sans-serif';
    ctx.fillStyle = '#94A3B8';
    ctx.fillText(tile.desc, textRightX, y + 66, textMaxW);
    ctx.restore();
  }

  // Footer
  const guildLabel = opts?.guildName ? `${opts.guildName} · ` : '';
  ctx.save();
  ctx.direction = 'rtl';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = '500 16px "TajawalMedium", "Tajawal", sans-serif';
  ctx.fillStyle = 'rgba(203, 213, 225, 0.72)';
  ctx.fillText(
    `${guildLabel}VELOR ROLE · التحكم متاح لمالك الروم الصوتي الحالي فقط`,
    W / 2,
    H - 34,
  );
  ctx.restore();

  return canvas.toBuffer('image/png');
}

export async function renderActiveRolesListCardPng(
  guildName: string,
  roles: PrivateRoleRecord[],
  guildIconUrl?: string | null,
): Promise<Buffer> {
  ensureFonts();

  const W = 1000;
  const visible = roles.slice(0, 14);
  const rowH = 64;
  const gap = 10;
  const listStartY = 208;
  const listHeight = visible.length > 0 ? visible.length * rowH + (visible.length - 1) * gap : 120;
  const extraCount = Math.max(0, roles.length - visible.length);
  const H = listStartY + listHeight + 84;

  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext('2d');

  drawRoundedRect(ctx, 0, 0, W, H, 26);
  ctx.clip();

  ctx.fillStyle = '#06080F';
  ctx.fillRect(0, 0, W, H);

  const bg = await getBackgroundImage();
  if (bg) {
    const scale = Math.max(W / bg.width, H / bg.height);
    const drawW = bg.width * scale;
    const drawH = bg.height * scale;
    ctx.save();
    ctx.globalAlpha = 0.82;
    ctx.drawImage(bg, (W - drawW) / 2, (H - drawH) / 2, drawW, drawH);
    ctx.restore();
  }

  const scrim = ctx.createLinearGradient(0, 0, 0, H);
  scrim.addColorStop(0, 'rgba(6, 9, 17, 0.62)');
  scrim.addColorStop(0.5, 'rgba(6, 9, 17, 0.72)');
  scrim.addColorStop(1, 'rgba(5, 7, 13, 0.90)');
  ctx.fillStyle = scrim;
  ctx.fillRect(0, 0, W, H);

  const aura = ctx.createRadialGradient(W - 140, 110, 10, W - 140, 110, 360);
  aura.addColorStop(0, 'rgba(79, 139, 255, 0.22)');
  aura.addColorStop(1, 'rgba(0, 0, 0, 0)');
  ctx.fillStyle = aura;
  ctx.fillRect(0, 0, W, H);

  drawRoundedRect(ctx, 1, 1, W - 2, H - 2, 25);
  ctx.lineWidth = 2;
  ctx.strokeStyle = 'rgba(226, 232, 240, 0.36)';
  ctx.stroke();

  // Top-left pill
  drawRoundedRect(ctx, 36, 26, 172, 38, 19);
  ctx.fillStyle = 'rgba(8, 12, 22, 0.85)';
  ctx.fill();
  ctx.lineWidth = 1;
  ctx.strokeStyle = 'rgba(226, 232, 240, 0.24)';
  ctx.stroke();
  drawFourPointStar(ctx, 60, 45, 9, 2.4, '#93C5FD');
  ctx.save();
  ctx.direction = 'rtl';
  ctx.font = '700 16px "TajawalBold", "KufiArabicBold", sans-serif';
  ctx.fillStyle = '#F1F5F9';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  ctx.fillText('الرولات النشطة', 190, 46);
  ctx.restore();

  // Header
  const guildImg = await fetchRemoteImageSafe(guildIconUrl);
  const avCx = W - 82;
  const avCy = 118;
  const avR = 40;
  ctx.save();
  ctx.beginPath();
  ctx.arc(avCx, avCy, avR + 3.5, 0, Math.PI * 2);
  ctx.lineWidth = 2.4;
  ctx.strokeStyle = '#60A5FA';
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(avCx, avCy, avR, 0, Math.PI * 2);
  ctx.fillStyle = '#0D1320';
  ctx.fill();
  if (guildImg) {
    ctx.save();
    ctx.beginPath();
    ctx.arc(avCx, avCy, avR - 1, 0, Math.PI * 2);
    ctx.clip();
    ctx.drawImage(guildImg, avCx - avR, avCy - avR, avR * 2, avR * 2);
    ctx.restore();
  } else {
    drawFourPointStar(ctx, avCx, avCy, 18, 5, '#93C5FD');
  }
  ctx.restore();

  ctx.save();
  ctx.direction = 'rtl';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  ctx.font = '700 32px "TajawalBold", "KufiArabicBold", sans-serif';
  ctx.fillStyle = '#F8FAFC';
  ctx.fillText('قائمة الرولات الخاصة النشطة', W - 142, 100, W - 220);
  ctx.font = '500 19px "TajawalMedium", "Tajawal", sans-serif';
  ctx.fillStyle = '#CBD5E1';
  ctx.fillText(`${guildName} · إجمالي ${roles.length} رول خاص`, W - 142, 140, W - 220);
  ctx.restore();

  // Divider
  ctx.beginPath();
  ctx.moveTo(36, 182);
  ctx.lineTo(W - 36, 182);
  ctx.lineWidth = 1.2;
  ctx.strokeStyle = 'rgba(226, 232, 240, 0.24)';
  ctx.stroke();

  if (visible.length === 0) {
    drawRoundedRect(ctx, 36, listStartY, W - 72, 112, 16);
    ctx.fillStyle = 'rgba(7, 11, 20, 0.78)';
    ctx.fill();
    ctx.lineWidth = 1.1;
    ctx.strokeStyle = 'rgba(226, 232, 240, 0.16)';
    ctx.stroke();
    ctx.save();
    ctx.direction = 'rtl';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = '500 22px "TajawalMedium", "Tajawal", sans-serif';
    ctx.fillStyle = '#CBD5E1';
    ctx.fillText('لا توجد رولات خاصة نشطة في السيرفر حالياً.', W / 2, listStartY + 56);
    ctx.restore();
  } else {
    for (let i = 0; i < visible.length; i++) {
      const r = visible[i];
      const y = listStartY + i * (rowH + gap);
      drawRoundedRect(ctx, 36, y, W - 72, rowH, 14);
      ctx.fillStyle = 'rgba(7, 11, 20, 0.8)';
      ctx.fill();
      ctx.lineWidth = 1;
      ctx.strokeStyle = hexToRgba(r.primaryColor, 0.34);
      ctx.stroke();

      // Right color dot
      const dotCx = W - 66;
      const dotCy = y + rowH / 2;
      ctx.save();
      ctx.beginPath();
      ctx.arc(dotCx, dotCy, 9, 0, Math.PI * 2);
      if (r.secondaryColor) {
        const g = ctx.createLinearGradient(dotCx - 9, dotCy, dotCx + 9, dotCy);
        g.addColorStop(0, r.primaryColor);
        g.addColorStop(0.5, r.primaryColor);
        g.addColorStop(0.51, r.secondaryColor);
        g.addColorStop(1, r.secondaryColor);
        ctx.fillStyle = g;
      } else {
        ctx.fillStyle = r.primaryColor;
      }
      ctx.fill();
      ctx.lineWidth = 1.2;
      ctx.strokeStyle = 'rgba(255,255,255,0.4)';
      ctx.stroke();

      // Role name (RTL right)
      ctx.direction = 'rtl';
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      ctx.font = '700 20px "TajawalBold", "NotoSansBold", sans-serif';
      ctx.fillStyle = '#F8FAFC';
      ctx.fillText(r.name, dotCx - 20, y + 24, 420);

      // Owner sublabel
      ctx.font = '500 14px "TajawalMedium", "Tajawal", sans-serif';
      ctx.fillStyle = '#94A3B8';
      const ownerLabel = r.ownerDisplayName || r.ownerUsername;
      ctx.fillText(`المالك: ${ownerLabel}`, dotCx - 20, y + 46, 420);

      // Duration pill (far left)
      const durationText = formatRemainingDuration(r.expiresAt);
      const isPermanent = !r.expiresAt;
      const durW = 166;
      const durH = 34;
      const durX = 56;
      const durY = y + (rowH - durH) / 2;
      drawRoundedRect(ctx, durX, durY, durW, durH, 10);
      ctx.fillStyle = isPermanent ? 'rgba(52, 211, 153, 0.14)' : 'rgba(251, 191, 36, 0.14)';
      ctx.fill();
      ctx.lineWidth = 1;
      ctx.strokeStyle = isPermanent ? 'rgba(52, 211, 153, 0.45)' : 'rgba(251, 191, 36, 0.45)';
      ctx.stroke();
      ctx.direction = 'rtl';
      ctx.textAlign = 'center';
      ctx.font = '700 14px "TajawalBold", sans-serif';
      ctx.fillStyle = isPermanent ? '#A7F3D0' : '#FDE68A';
      ctx.fillText(durationText, durX + durW / 2, durY + durH / 2 + 1, durW - 14);

      // Member count (middle-left)
      const cntX = durX + durW + 24;
      ctx.direction = 'rtl';
      ctx.textAlign = 'left';
      ctx.font = '700 16px "TajawalBold", "NotoSansBold", sans-serif';
      ctx.fillStyle = '#E2E8F0';
      ctx.fillText(`${r.memberCount} عضو`, cntX, dotCy + 1, 130);
      ctx.restore();
    }
  }

  ctx.save();
  ctx.direction = 'rtl';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = '500 16px "TajawalMedium", "Tajawal", sans-serif';
  ctx.fillStyle = 'rgba(203, 213, 225, 0.7)';
  ctx.fillText(
    extraCount > 0
      ? `وعدد ${extraCount} رول خاص إضافي · VELOR ROLE`
      : 'VELOR ROLE · قائمة الرولات الخاصة النشطة',
    W / 2,
    H - 34,
  );
  ctx.restore();

  return canvas.toBuffer('image/png');
}

export function formatElapsedRoomDuration(createdAtIso: string): string {
  const startMs = Date.parse(createdAtIso);
  if (Number.isNaN(startMs)) return 'أقل من دقيقة';
  const totalSec = Math.max(0, Math.floor((Date.now() - startMs) / 1000));
  const totalMin = Math.floor(totalSec / 60);
  if (totalMin < 1) return 'أقل من دقيقة';
  const days = Math.floor(totalMin / (60 * 24));
  const hours = Math.floor((totalMin % (60 * 24)) / 60);
  const mins = totalMin % 60;
  if (days > 0) {
    return hours > 0 ? `${days} يوم و ${hours} س` : `${days} يوم`;
  }
  if (hours > 0) {
    return mins > 0 ? `${hours} س و ${mins} د` : `${hours} ساعة`;
  }
  if (mins === 1) return 'دقيقة واحدة';
  if (mins === 2) return 'دقيقتان';
  if (mins <= 10) return `${mins} دقائق`;
  return `${mins} دقيقة`;
}

function formatCreatedTimeShort(createdAtIso: string): string {
  const d = new Date(createdAtIso);
  if (Number.isNaN(d.getTime())) return '--:--';
  const h = String(d.getUTCHours()).padStart(2, '0');
  const m = String(d.getUTCMinutes()).padStart(2, '0');
  return `${h}:${m} UTC`;
}

export interface TempVoiceRoomCardOptions {
  guildName?: string;
  ownerDisplayName: string;
  ownerUsername?: string;
  ownerAvatarUrl?: string | null;
  memberCount: number;
  allowedRoleName?: string | null;
}

export async function renderTempVoiceRoomCardPng(
  room: TempVoiceRoomRecord,
  opts: TempVoiceRoomCardOptions,
): Promise<Buffer> {
  ensureFonts();

  const W = 1160;
  const H = 1020;
  const padX = 40;
  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext('2d');

  drawRoundedRect(ctx, 0, 0, W, H, 30);
  ctx.clip();

  // Deep obsidian base + cosmic background
  ctx.fillStyle = '#05070E';
  ctx.fillRect(0, 0, W, H);

  const bg = await getBackgroundImage();
  if (bg) {
    const scale = Math.max(W / bg.width, H / bg.height);
    const drawW = bg.width * scale;
    const drawH = bg.height * scale;
    ctx.save();
    ctx.globalAlpha = 0.72;
    ctx.drawImage(bg, (W - drawW) / 2, (H - drawH) / 2, drawW, drawH);
    ctx.restore();
  }

  // Soft dark vignette for crisp text readability
  const scrim = ctx.createLinearGradient(0, 0, 0, H);
  scrim.addColorStop(0, 'rgba(6, 9, 18, 0.62)');
  scrim.addColorStop(0.42, 'rgba(6, 10, 19, 0.78)');
  scrim.addColorStop(1, 'rgba(4, 6, 12, 0.94)');
  ctx.fillStyle = scrim;
  ctx.fillRect(0, 0, W, H);

  const primaryAccent = opts.allowedRoleName
    ? '#A78BFA'
    : room.locked
      ? '#FBBF24'
      : '#4F8BFF';
  const secondaryAccent = room.hidden ? '#94A3B8' : '#34D399';

  // Dual ambient glows
  const auraRight = ctx.createRadialGradient(W - 140, 110, 18, W - 140, 110, 460);
  auraRight.addColorStop(0, hexToRgba(primaryAccent, 0.28));
  auraRight.addColorStop(0.55, hexToRgba(primaryAccent, 0.08));
  auraRight.addColorStop(1, 'rgba(0, 0, 0, 0)');
  ctx.fillStyle = auraRight;
  ctx.fillRect(0, 0, W, H);

  const auraLeft = ctx.createRadialGradient(160, 260, 10, 160, 260, 400);
  auraLeft.addColorStop(0, hexToRgba(secondaryAccent, 0.14));
  auraLeft.addColorStop(1, 'rgba(0, 0, 0, 0)');
  ctx.fillStyle = auraLeft;
  ctx.fillRect(0, 0, W, H);

  // Subtle top sheen line inside frame
  const topHighlight = ctx.createLinearGradient(padX, 0, W - padX, 0);
  topHighlight.addColorStop(0, 'rgba(255,255,255,0)');
  topHighlight.addColorStop(0.5, hexToRgba(primaryAccent, 0.75));
  topHighlight.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = topHighlight;
  ctx.fillRect(padX, 0, W - padX * 2, 3);

  // Outer brushed-silver frame
  drawRoundedRect(ctx, 1.5, 1.5, W - 3, H - 3, 29);
  const borderGrad = ctx.createLinearGradient(0, 0, W, H);
  borderGrad.addColorStop(0, 'rgba(226, 232, 240, 0.44)');
  borderGrad.addColorStop(0.45, hexToRgba(primaryAccent, 0.44));
  borderGrad.addColorStop(1, 'rgba(226, 232, 240, 0.28)');
  ctx.lineWidth = 2;
  ctx.strokeStyle = borderGrad;
  ctx.stroke();

  // Top-left live badge + resend indicator
  const badgeW = 198;
  const badgeH = 40;
  drawRoundedRect(ctx, padX, 30, badgeW, badgeH, 20);
  ctx.fillStyle = 'rgba(10, 15, 28, 0.86)';
  ctx.fill();
  ctx.lineWidth = 1.1;
  ctx.strokeStyle = hexToRgba(primaryAccent, 0.48);
  ctx.stroke();
  drawFourPointStar(ctx, padX + 26, 50, 9, 2.5, primaryAccent);
  ctx.save();
  ctx.direction = 'rtl';
  ctx.font = '700 16px "TajawalBold", "KufiArabicBold", sans-serif';
  ctx.fillStyle = '#F8FAFC';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  ctx.fillText('لوحة الروم الحية', padX + badgeW - 18, 51);
  ctx.restore();

  // Small pill under top-left badge showing 2-minute auto-resend
  drawRoundedRect(ctx, padX, 80, 198, 28, 14);
  ctx.fillStyle = 'rgba(10, 15, 28, 0.65)';
  ctx.fill();
  ctx.lineWidth = 1;
  ctx.strokeStyle = 'rgba(226, 232, 240, 0.14)';
  ctx.stroke();
  ctx.save();
  ctx.direction = 'rtl';
  ctx.font = '500 13px "TajawalMedium", "Tajawal", sans-serif';
  ctx.fillStyle = '#94A3B8';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('تُجدَّد كل دقيقة تلقائياً', padX + 99, 95);
  ctx.restore();

  // Header right: Double-ring Owner Avatar + Room Name + Owner Line + Live Status Pills
  const ownerImg = await fetchRemoteImageSafe(opts.ownerAvatarUrl);
  const avCx = W - padX - 52;
  const avCy = 104;
  const avR = 48;

  ctx.save();
  // Soft outer aura ring
  ctx.beginPath();
  ctx.arc(avCx, avCy, avR + 9, 0, Math.PI * 2);
  ctx.lineWidth = 1.4;
  ctx.strokeStyle = hexToRgba(primaryAccent, 0.3);
  ctx.stroke();
  // Primary border ring
  ctx.beginPath();
  ctx.arc(avCx, avCy, avR + 4, 0, Math.PI * 2);
  ctx.lineWidth = 2.6;
  ctx.strokeStyle = primaryAccent;
  ctx.stroke();
  // Inner fill
  ctx.beginPath();
  ctx.arc(avCx, avCy, avR, 0, Math.PI * 2);
  ctx.fillStyle = '#0D1424';
  ctx.fill();
  if (ownerImg) {
    ctx.save();
    ctx.beginPath();
    ctx.arc(avCx, avCy, avR - 1, 0, Math.PI * 2);
    ctx.clip();
    ctx.drawImage(ownerImg, avCx - avR, avCy - avR, avR * 2, avR * 2);
    ctx.restore();
  } else {
    drawFourPointStar(ctx, avCx, avCy, 22, 6, primaryAccent);
  }
  ctx.restore();

  const headerTextX = W - padX - 122;
  ctx.save();
  ctx.direction = 'rtl';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  ctx.font = '700 36px "TajawalBold", "KufiArabicBold", sans-serif';
  ctx.fillStyle = '#F8FAFC';
  ctx.shadowColor = 'rgba(0, 0, 0, 0.55)';
  ctx.shadowBlur = 12;
  ctx.fillText(room.name, headerTextX, 74, W - 400);
  ctx.shadowBlur = 0;

  ctx.font = '500 18.5px "TajawalMedium", "Tajawal", sans-serif';
  ctx.fillStyle = '#CBD5E1';
  const ownerSub = opts.ownerUsername
    ? `المالك: ${opts.ownerDisplayName}  (\u200E@${opts.ownerUsername}\u200E)`
    : `المالك: ${opts.ownerDisplayName}`;
  ctx.fillText(ownerSub, headerTextX, 114, W - 400);
  ctx.restore();

  // Compact status pills directly below owner line (RTL right-to-left)
  const headerPills: Array<{ text: string; color: string }> = [
    {
      text: room.locked ? 'مقفول' : 'مفتوح للجميع',
      color: room.locked ? '#FBBF24' : '#34D399',
    },
    {
      text: room.hidden ? 'مخفي' : 'ظاهر بالقائمة',
      color: room.hidden ? '#94A3B8' : '#60A5FA',
    },
    {
      text: room.chatLocked ? 'الشات مقفل' : 'الشات مفتوح',
      color: room.chatLocked ? '#F87171' : '#34D399',
    },
  ];
  let pillRightX = headerTextX;
  const pillY = 142;
  const pillH = 28;
  for (const pill of headerPills) {
    ctx.save();
    ctx.font = '700 13.5px "TajawalBold", "Tajawal", sans-serif';
    const textW = ctx.measureText(pill.text).width;
    const pW = Math.ceil(textW + 38);
    const pX = pillRightX - pW;
    drawRoundedRect(ctx, pX, pillY, pW, pillH, 14);
    ctx.fillStyle = hexToRgba(pill.color, 0.14);
    ctx.fill();
    ctx.lineWidth = 1;
    ctx.strokeStyle = hexToRgba(pill.color, 0.45);
    ctx.stroke();

    // Small status dot on the right inside the pill
    ctx.beginPath();
    ctx.arc(pX + pW - 14, pillY + pillH / 2, 4, 0, Math.PI * 2);
    ctx.fillStyle = pill.color;
    ctx.fill();

    ctx.direction = 'rtl';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#F8FAFC';
    ctx.fillText(pill.text, pX + pW - 25, pillY + pillH / 2 + 1);
    ctx.restore();
    pillRightX = pX - 10;
  }

  // Divider
  const divY = 188;
  const divGrad = ctx.createLinearGradient(padX, divY, W - padX, divY);
  divGrad.addColorStop(0, 'rgba(226, 232, 240, 0.06)');
  divGrad.addColorStop(0.5, hexToRgba(primaryAccent, 0.56));
  divGrad.addColorStop(1, 'rgba(226, 232, 240, 0.16)');
  ctx.beginPath();
  ctx.moveTo(padX, divY);
  ctx.lineTo(W - padX, divY);
  ctx.lineWidth = 1.2;
  ctx.strokeStyle = divGrad;
  ctx.stroke();

  // 4-Box Live Telemetry Row
  const statsY = 208;
  const statsH = 104;
  const statsGap = 16;
  const statW = Math.floor((W - padX * 2 - statsGap * 3) / 4);

  const statItems: Array<{ label: string; value: string; sub: string; accent: string; ltrValue?: boolean }> = [
    {
      label: 'مدة الروم',
      value: formatElapsedRoomDuration(room.createdAt),
      sub: `أنشئ الساعة ${formatCreatedTimeShort(room.createdAt)}`,
      accent: '#60A5FA',
    },
    {
      label: 'المتواجدون',
      value: room.userLimit > 0 ? `${opts.memberCount} / ${room.userLimit}` : `${opts.memberCount} عضو`,
      sub: room.userLimit > 0 ? `الحد الأقصى: ${room.userLimit}` : 'بدون حد أعضاء',
      accent: '#34D399',
      ltrValue: room.userLimit > 0,
    },
    {
      label: 'الرتبة المسموحة',
      value: opts.allowedRoleName ? opts.allowedRoleName : 'الجميع',
      sub: opts.allowedRoleName ? 'مخصص لأصحاب الرتبة' : 'دخول بدون تقييد رتبة',
      accent: opts.allowedRoleName ? '#A78BFA' : '#94A3B8',
    },
    {
      label: 'الحماية والرقابة',
      value: `${room.blacklistUserIds.length} محظور`,
      sub: `المكتومون (ميوت): ${room.mutedUserIds.length}`,
      accent: room.blacklistUserIds.length > 0 ? '#F87171' : '#FBBF24',
    },
  ];

  for (let i = 0; i < statItems.length; i++) {
    const item = statItems[i];
    const x = W - padX - (i + 1) * statW - i * statsGap;
    drawRoundedRect(ctx, x, statsY, statW, statsH, 18);
    const boxBg = ctx.createLinearGradient(x, statsY, x, statsY + statsH);
    boxBg.addColorStop(0, 'rgba(13, 20, 36, 0.86)');
    boxBg.addColorStop(1, 'rgba(7, 11, 20, 0.88)');
    ctx.fillStyle = boxBg;
    ctx.fill();
    ctx.lineWidth = 1.15;
    ctx.strokeStyle = hexToRgba(item.accent, 0.38);
    ctx.stroke();

    // Right accent pill bar
    drawRoundedRect(ctx, x + statW - 7, statsY + 20, 4, statsH - 40, 2);
    ctx.fillStyle = item.accent;
    ctx.fill();

    ctx.save();
    ctx.direction = 'rtl';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.font = '500 14px "TajawalMedium", "Tajawal", sans-serif';
    ctx.fillStyle = '#94A3B8';
    ctx.fillText(item.label, x + statW - 22, statsY + 25, statW - 36);

    ctx.direction = item.ltrValue ? 'ltr' : 'rtl';
    ctx.font = '700 24px "TajawalBold", "NotoSansBold", sans-serif';
    ctx.fillStyle = '#F8FAFC';
    ctx.fillText(item.value, x + statW - 22, statsY + 55, statW - 36);

    ctx.direction = 'rtl';
    ctx.font = '500 13.5px "TajawalMedium", "Tajawal", sans-serif';
    ctx.fillStyle = '#CBD5E1';
    ctx.fillText(item.sub, x + statW - 22, statsY + 83, statW - 36);
    ctx.restore();
  }

  // Helper to draw clean section headers matching the 3 rows underneath
  const drawSectionLabel = (label: string, hint: string, y: number, dotColor: string) => {
    ctx.save();
    ctx.beginPath();
    ctx.arc(W - padX - 6, y, 4.5, 0, Math.PI * 2);
    ctx.fillStyle = dotColor;
    ctx.fill();

    ctx.direction = 'rtl';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.font = '700 17px "TajawalBold", "KufiArabicBold", sans-serif';
    ctx.fillStyle = '#F1F5F9';
    ctx.fillText(label, W - padX - 20, y + 1);

    ctx.textAlign = 'left';
    ctx.font = '500 13.5px "TajawalMedium", "Tajawal", sans-serif';
    ctx.fillStyle = '#64748B';
    ctx.fillText(hint, padX + 4, y + 1);
    ctx.restore();
  };

  // Helper to render a refined tool tile
  const drawToolTile = (
    x: number,
    y: number,
    tileW: number,
    tileH: number,
    spec: VoiceGuideTileSpec,
    highlightBorder = false,
  ) => {
    drawRoundedRect(ctx, x, y, tileW, tileH, 16);
    const tileGrad = ctx.createLinearGradient(x, y, x, y + tileH);
    tileGrad.addColorStop(0, 'rgba(12, 18, 32, 0.84)');
    tileGrad.addColorStop(1, 'rgba(7, 11, 20, 0.88)');
    ctx.fillStyle = tileGrad;
    ctx.fill();
    ctx.lineWidth = highlightBorder ? 1.3 : 1.05;
    ctx.strokeStyle = highlightBorder
      ? hexToRgba(spec.accent, 0.45)
      : 'rgba(226, 232, 240, 0.14)';
    ctx.stroke();

    const iconSize = 48;
    const iconX = x + tileW - 18 - iconSize;
    const iconY = y + Math.floor((tileH - iconSize) / 2);
    drawRoundedRect(ctx, iconX, iconY, iconSize, iconSize, 13);
    ctx.fillStyle = hexToRgba(spec.accent, 0.15);
    ctx.fill();
    ctx.lineWidth = 1;
    ctx.strokeStyle = hexToRgba(spec.accent, 0.4);
    ctx.stroke();
    drawVoiceToolIcon(ctx, spec.id, iconX + iconSize / 2, iconY + iconSize / 2, spec.accent);

    const textRightX = iconX - 15;
    const textMaxW = tileW - iconSize - 50;
    ctx.save();
    ctx.direction = 'rtl';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.font = '700 18.5px "TajawalBold", "KufiArabicBold", sans-serif';
    ctx.fillStyle = '#F8FAFC';
    ctx.fillText(spec.title, textRightX, y + tileH * 0.36, textMaxW);

    ctx.font = '500 13.5px "TajawalMedium", "Tajawal", sans-serif';
    ctx.fillStyle = '#94A3B8';
    ctx.fillText(spec.desc, textRightX, y + tileH * 0.69, textMaxW);
    ctx.restore();
  };

  const gapX = 16;
  const col3W = Math.floor((W - padX * 2 - gapX * 2) / 3);

  // SECTION 1: Quick Buttons (each action directly above its opposite!)
  const sec1LabelY = 336;
  drawSectionLabel('الأزرار السريعة · كل زر وضده تحته مباشرة', 'تحكم فوري بضغطة واحدة', sec1LabelY, '#34D399');

  const s1Row1Y = 358;
  const s1RowH = 74;
  const s1Row2Y = s1Row1Y + s1RowH + 10;
  // Column 1 (Rightmost): قفل الروم -> فتح الروم
  const col1X = W - padX - col3W;
  drawToolTile(col1X, s1Row1Y, col3W, s1RowH, {
    id: 'lock',
    title: 'قفل الروم',
    desc: room.locked ? 'مفعّل حالياً — يمنع دخول الجدد' : 'منع دخول الأعضاء الجدد',
    accent: '#FBBF24',
  }, !room.locked);
  drawToolTile(col1X, s1Row2Y, col3W, s1RowH, {
    id: 'open',
    title: 'فتح الروم',
    desc: room.locked ? 'اضغط لفتح الدخول للجميع' : 'مفعّل حالياً — مفتوح للجميع',
    accent: '#34D399',
  }, room.locked);

  // Column 2 (Middle): إخفاء الروم -> إظهار الروم
  const col2X = W - padX - col3W * 2 - gapX;
  drawToolTile(col2X, s1Row1Y, col3W, s1RowH, {
    id: 'hide',
    title: 'إخفاء الروم',
    desc: room.hidden ? 'مفعّل حالياً — مخفي بالقائمة' : 'إخفاء الروم عن قائمة القنوات',
    accent: '#94A3B8',
  }, !room.hidden);
  drawToolTile(col2X, s1Row2Y, col3W, s1RowH, {
    id: 'show',
    title: 'إظهار الروم',
    desc: room.hidden ? 'اضغط لإظهاره للجميع' : 'مفعّل حالياً — ظاهر بالقائمة',
    accent: '#60A5FA',
  }, room.hidden);

  // Column 3 (Leftmost): حذف الروم
  const col3X = padX;
  drawToolTile(col3X, s1Row1Y, col3W, s1RowH * 2 + 10, {
    id: 'delete',
    title: 'حذف الروم',
    desc: 'إغلاق وحذف الروم الصوتي فوراً',
    accent: '#F87171',
  }, true);

  // SECTION 2: Room Settings Select Menu (4 columns: pairs stacked vertically)
  const sec2LabelY = 544;
  drawSectionLabel('قائمة إعدادات الروم والرتبة · كل خيار وضده تحته', 'تُفتح من القائمة المنسدلة الأولى', sec2LabelY, '#60A5FA');
  const col4Gap = 14;
  const col4W = Math.floor((W - padX * 2 - col4Gap * 3) / 4);
  const s2Row1Y = 566;
  const s2RowH = 74;
  const s2Row2Y = s2Row1Y + s2RowH + 10;

  // Col 1: تحديد رتبة الروم -> إلغاء تقييد الرتبة
  const s2c1 = W - padX - col4W;
  drawToolTile(s2c1, s2Row1Y, col4W, s2RowH, {
    id: 'role',
    title: 'تحديد رتبة الروم',
    desc: 'حصر الدخول لرتبة أو VIP',
    accent: '#A78BFA',
  }, false);
  drawToolTile(s2c1, s2Row2Y, col4W, s2RowH, {
    id: 'open',
    title: 'إلغاء تقييد الرتبة',
    desc: 'إزالة الرتبة وفتح الدخول',
    accent: '#34D399',
  }, false);

  // Col 2: قفل شات الروم -> فتح شات الروم
  const s2c2 = W - padX - col4W * 2 - col4Gap;
  drawToolTile(s2c2, s2Row1Y, col4W, s2RowH, {
    id: 'lock',
    title: 'قفل شات الروم',
    desc: 'منع الكتابة لغير المالك',
    accent: '#F87171',
  }, false);
  drawToolTile(s2c2, s2Row2Y, col4W, s2RowH, {
    id: 'chat',
    title: 'فتح شات الروم',
    desc: 'السماح بالكتابة للجميع',
    accent: '#34D399',
  }, false);

  // Col 3: تغيير الاسم -> حد الأعضاء
  const s2c3 = W - padX - col4W * 3 - col4Gap * 2;
  drawToolTile(s2c3, s2Row1Y, col4W, s2RowH, {
    id: 'rename',
    title: 'تغيير الاسم',
    desc: 'تعديل اسم الروم بالفلتر',
    accent: '#60A5FA',
  }, false);
  drawToolTile(s2c3, s2Row2Y, col4W, s2RowH, {
    id: 'limit',
    title: 'حد الأعضاء',
    desc: 'أقصى عدد متاح (0-99)',
    accent: '#60A5FA',
  }, false);

  // Col 4: نقل الملكية
  const s2c4 = padX;
  drawToolTile(s2c4, s2Row1Y, col4W, s2RowH * 2 + 10, {
    id: 'transfer',
    title: 'نقل الملكية',
    desc: 'تسليم إدارة الروم لعضو',
    accent: '#FBBF24',
  }, false);

  // SECTION 3: Members Select Menu (3 columns: pairs stacked vertically)
  const sec3LabelY = 758;
  drawSectionLabel('قائمة إدارة الأعضاء والصوت · كل إجراء وضده تحته', 'تُفتح من القائمة المنسدلة الثانية', sec3LabelY, '#F87171');
  const s3Row1Y = 780;
  const s3RowH = 82;
  const s3Row2Y = s3Row1Y + s3RowH + 10;

  // Col 1: ميوت عضو -> فك الميوت
  drawToolTile(col1X, s3Row1Y, col3W, s3RowH, {
    id: 'mute',
    title: 'ميوت عضو',
    desc: 'كتم المايك عن عضو بالروم',
    accent: '#FBBF24',
  }, false);
  drawToolTile(col1X, s3Row2Y, col3W, s3RowH, {
    id: 'unmute',
    title: 'فك الميوت',
    desc: 'إعادة المايك للعضو المكتوم',
    accent: '#34D399',
  }, false);

  // Col 2: بلاك لست -> السماح للعضو
  drawToolTile(col2X, s3Row1Y, col3W, s3RowH, {
    id: 'ban',
    title: 'بلاك لست (حظر)',
    desc: 'منع العضو من دخول الروم',
    accent: '#F87171',
  }, false);
  drawToolTile(col2X, s3Row2Y, col3W, s3RowH, {
    id: 'unban',
    title: 'السماح للعضو',
    desc: 'فك البلاك لست والسماح بالدخول',
    accent: '#34D399',
  }, false);

  // Col 3: طرد عضو
  drawToolTile(col3X, s3Row1Y, col3W, s3RowH * 2 + 10, {
    id: 'kick',
    title: 'طرد عضو',
    desc: 'إخراج عضو متواجد من الروم فوراً',
    accent: '#FB923C',
  }, false);

  // Footer
  const guildLabel = opts.guildName ? `${opts.guildName} · ` : '';
  ctx.save();
  ctx.direction = 'rtl';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = '500 15px "TajawalMedium", "Tajawal", sans-serif';
  ctx.fillStyle = 'rgba(203, 213, 225, 0.7)';
  ctx.fillText(
    `${guildLabel}VELOR ROLE · يُحذف الروم عند خروج الجميع · تُعاد اللوحة أسفل الشات تلقائياً كل دقيقة`,
    W / 2,
    H - 26,
  );
  ctx.restore();

  return canvas.toBuffer('image/png');
}



