export interface ParsedRoleColor {
  valid: boolean;
  primaryHex: string;
  secondaryHex: string | null;
  isDual: boolean;
  labelAr: string;
  error?: string;
}

export const DUAL_COLOR_UNSUPPORTED_ERROR =
  'السيرفر ما يدعم ميزة اللونين المشتركة أو ما عنده بوستات كافية حالياً، لذلك لم يتم تغيير لون الرول الحالي. اكتب لوناً واحداً فقط (مثل: أحمر لامع، أبيض مزرق، أحمر غامق، أو كود هيكس).';

const BASE_COLORS: Array<{ keywords: string[]; hex: string; label: string }> = [
  { keywords: ['احمر ملكي', 'ياقوتي'], hex: '#E11D48', label: 'أحمر ملكي' },
  { keywords: ['عنابي', 'دموي', 'خمرى', 'خمري', 'عودي', 'دم الغزال'], hex: '#881337', label: 'عنابي' },
  { keywords: ['احمر', 'حمراء', 'قرمزي', 'red'], hex: '#EF4444', label: 'أحمر' },

  { keywords: ['ازرق سماوي', 'سماوي', 'سماويه', 'لبني', 'sky', 'cyan'], hex: '#38BDF8', label: 'أزرق سماوي' },
  { keywords: ['ازرق ملكي', 'royal blue'], hex: '#2563EB', label: 'أزرق ملكي' },
  { keywords: ['كحلي', 'كحليه', 'navy'], hex: '#1E3A8A', label: 'كحلي' },
  { keywords: ['نيلي', 'نيليه', 'indigo'], hex: '#4F46E5', label: 'نيلي' },
  { keywords: ['ازرق', 'زرقاء', 'blue'], hex: '#3B82F6', label: 'أزرق' },

  { keywords: ['تيفاني', 'tiffany'], hex: '#0ABAB5', label: 'تيفاني' },
  { keywords: ['خردلي'], hex: '#CA8A04', label: 'خردلي' },
  { keywords: ['نحاسي', 'برونزي', 'bronze'], hex: '#B45309', label: 'نحاسي' },
  { keywords: ['ذهبي', 'ذهبيه', 'ذهب', 'عسلي', 'gold'], hex: '#EAB308', label: 'ذهبي' },
  { keywords: ['كروم', 'بلاتيني', 'chrome'], hex: '#E2E8F0', label: 'فضي كروم' },
  { keywords: ['فضي', 'فضيه', 'silver'], hex: '#CBD5E1', label: 'فضي' },

  { keywords: ['ليلكي', 'لافندر', 'lavender'], hex: '#A78BFA', label: 'ليلكي' },
  { keywords: ['بنفسجي', 'بنفسجيه', 'ارجواني', 'purple', 'violet'], hex: '#8B5CF6', label: 'بنفسجي' },

  { keywords: ['زمردي', 'emerald'], hex: '#10B981', label: 'زمردي' },
  { keywords: ['فستقي', 'تفاحي', 'lime'], hex: '#84CC16', label: 'فستقي' },
  { keywords: ['زيتي', 'olive'], hex: '#4D7C0F', label: 'زيتي' },
  { keywords: ['اخضر', 'خضراء', 'green'], hex: '#22C55E', label: 'أخضر' },

  { keywords: ['تركواز', 'فيروزي', 'teal', 'turquoise'], hex: '#14B8A6', label: 'تركواز' },
  { keywords: ['فوشي', 'فوشيا', 'magenta'], hex: '#D946EF', label: 'فوشي' },
  { keywords: ['وردي', 'ورديه', 'زهري', 'زهريه', 'بمبي', 'pink', 'rose'], hex: '#F472B6', label: 'وردي' },
  { keywords: ['ناري', 'مرجاني', 'بطيخي', 'coral'], hex: '#FB7185', label: 'مرجاني' },
  { keywords: ['برتقالي', 'برتقالية', 'مشمشي', 'خوخي', 'orange'], hex: '#F97316', label: 'برتقالي' },
  { keywords: ['اصفر', 'صفراء', 'ليموني', 'yellow'], hex: '#FACC15', label: 'أصفر' },
  { keywords: ['بني', 'بنيه', 'شوكولاته', 'قهوي', 'كستنائي', 'brown'], hex: '#92400E', label: 'بني' },
  { keywords: ['بيج', 'رملي', 'عاجي', 'كشميري', 'cream', 'beige'], hex: '#E7D7C1', label: 'بيج' },
  { keywords: ['ابيض', 'بيضاء', 'ثلجي', 'white'], hex: '#F8FAFC', label: 'أبيض' },
  { keywords: ['اسود', 'سوداء', 'فحمي', 'black'], hex: '#14171F', label: 'أسود' },
  { keywords: ['رمادي', 'رماديه', 'رصاصي', 'gray', 'grey'], hex: '#64748B', label: 'رمادي' },
];

// Compositional tint adjectives ("مزرق", "مسود", "محمر", ...) that shift a single color toward another hue
const TINT_ADJECTIVES: Array<{ words: string[]; targetHex: string; weight: number }> = [
  { words: ['مزرق', 'زرقاوي', 'ازرق', 'زرقاء'], targetHex: '#2563EB', weight: 0.34 },
  { words: ['مسماوي', 'سماوي', 'سماويه'], targetHex: '#38BDF8', weight: 0.32 },
  { words: ['محمر', 'حمراوي', 'احمر', 'حمراء'], targetHex: '#E11D48', weight: 0.35 },
  { words: ['مخضر', 'خضراوي', 'اخضر', 'خضراء'], targetHex: '#10B981', weight: 0.34 },
  { words: ['مصفر', 'صفراوي', 'اصفر', 'صفراء'], targetHex: '#FACC15', weight: 0.32 },
  { words: ['مبنفسج', 'ارجواني', 'بنفسجي', 'بنفسجيه'], targetHex: '#8B5CF6', weight: 0.32 },
  { words: ['مورود', 'مزهر', 'وردي', 'ورديه', 'زهري', 'زهريه'], targetHex: '#EC4899', weight: 0.30 },
  { words: ['مبرتق', 'برتقالي', 'برتقاليه'], targetHex: '#F97316', weight: 0.32 },
  { words: ['متركز', 'تركوازي', 'فيروزي', 'تركواز'], targetHex: '#14B8A6', weight: 0.32 },
  { words: ['مذهب', 'ذهبي', 'ذهبيه'], targetHex: '#EAB308', weight: 0.30 },
  { words: ['مفضض', 'فضي', 'فضيه'], targetHex: '#CBD5E1', weight: 0.30 },
  { words: ['مرمد', 'رمادي', 'رماديه', 'رصاصي'], targetHex: '#64748B', weight: 0.36 },
  { words: ['مبني', 'بني', 'بنيه'], targetHex: '#78350F', weight: 0.36 },
  { words: ['مبيض', 'ابيض', 'بيضاء', 'ثلجي'], targetHex: '#F8FAFC', weight: 0.35 },
  {
    words: [
      'مسود',
      'مسوده',
      'غامق',
      'غامقه',
      'داكن',
      'داكنه',
      'ثقيل',
      'ثقيله',
      'مغمق',
      'مغمقه',
      'مظلم',
      'مظلمه',
      'معتم',
      'معتمه',
      'قاتم',
      'قاتمه',
      'فاحم',
      'فاحمه',
      'اسود',
      'سوداء',
    ],
    targetHex: '#08080A',
    weight: 0.54,
  },
];

const SHINY_MODIFIER_WORDS = [
  'لامع',
  'لامعه',
  'مشع',
  'مشعه',
  'فاقع',
  'فاقعه',
  'مضيء',
  'مضيئه',
  'براق',
  'براقه',
  'نيون',
  'ساطع',
  'ساطعه',
  'ملكي',
  'ملكيه',
];
const LIGHT_MODIFIER_WORDS = ['فاتح', 'فاتحه', 'ناعم', 'ناعمه', 'خفيف', 'خفيفه', 'باستيل'];
const MUTED_MODIFIER_WORDS = ['باهت', 'باهته', 'مطفي', 'مطفيه', 'هادئ', 'هادئه'];
const DARK_TINT_WORDS = [
  'مسود',
  'مسوده',
  'غامق',
  'غامقه',
  'داكن',
  'داكنه',
  'ثقيل',
  'ثقيله',
  'مغمق',
  'مغمقه',
  'مظلم',
  'مظلمه',
  'معتم',
  'معتمه',
  'قاتم',
  'قاتمه',
  'فاحم',
  'فاحمه',
  'اسود',
  'سوداء',
];

function normalizeArabic(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/\s+/g, ' ');
}

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace('#', '');
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

function rgbToHex(r: number, g: number, b: number): string {
  const toH = (v: number) => clamp(Math.round(v), 0, 255).toString(16).padStart(2, '0');
  return `#${toH(r)}${toH(g)}${toH(b)}`.toUpperCase();
}

function mixHex(hexA: string, hexB: string, weightB: number): string {
  const [r1, g1, b1] = hexToRgb(hexA);
  const [r2, g2, b2] = hexToRgb(hexB);
  const w = clamp(weightB, 0, 1);
  return rgbToHex(
    r1 * (1 - w) + r2 * w,
    g1 * (1 - w) + g2 * w,
    b1 * (1 - w) + b2 * w,
  );
}

function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  let h = 0;
  let s = 0;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    switch (max) {
      case rn:
        h = (gn - bn) / d + (gn < bn ? 6 : 0);
        break;
      case gn:
        h = (bn - rn) / d + 2;
        break;
      default:
        h = (rn - gn) / d + 4;
    }
    h /= 6;
  }
  return [h * 360, s * 100, l * 100];
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const hn = ((h % 360) + 360) % 360 / 360;
  const sn = clamp(s, 0, 100) / 100;
  const ln = clamp(l, 0, 100) / 100;
  if (sn === 0) {
    const v = ln * 255;
    return [v, v, v];
  }
  const hue2rgb = (p: number, q: number, t: number) => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  const q = ln < 0.5 ? ln * (1 + sn) : ln + sn - ln * sn;
  const p = 2 * ln - q;
  return [
    hue2rgb(p, q, hn + 1 / 3) * 255,
    hue2rgb(p, q, hn) * 255,
    hue2rgb(p, q, hn - 1 / 3) * 255,
  ];
}

function adjustHsl(hex: string, satDelta = 0, lightDelta = 0): string {
  const [r, g, b] = hexToRgb(hex);
  const [h, s, l] = rgbToHsl(r, g, b);
  const ns = clamp(s + satDelta, 0, 100);
  const nl = clamp(l + lightDelta, 4, 99);
  const [nr, ng, nb] = hslToRgb(h, ns, nl);
  return rgbToHex(nr, ng, nb);
}

function stripLeadingAl(word: string): string {
  if (word.startsWith('لل') && word.length > 3) return word.slice(2);
  if (word.startsWith('ال') && word.length > 3) return word.slice(2);
  return word;
}

function stripInvisibleChars(text: string): string {
  return text.replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '').trim();
}

function parseSingleColorToken(raw: string): { hex: string; label: string } | null {
  const trimmed = stripInvisibleChars(raw);
  if (!trimmed) return null;

  // 1. Hex format (#RGB, #RRGGBB, RRGGBB)
  const hexMatch = trimmed.match(/^#?([0-9a-fA-F]{6}|[0-9a-fA-F]{3})$/);
  if (hexMatch) {
    let hexDigits = hexMatch[1].toUpperCase();
    if (hexDigits.length === 3) {
      hexDigits = hexDigits
        .split('')
        .map((ch) => ch + ch)
        .join('');
    }
    return { hex: `#${hexDigits}`, label: `#${hexDigits}` };
  }

  // Normalize & support phrasing like "أبيض مائل للأزرق" -> "ابيض ازرق"
  const norm = normalizeArabic(trimmed)
    .replace(/(?:^|\s)مائل\s+(?:الي\s+|لل|ل)?/g, ' ')
    .replace(/(?:^|\s)علي(?=\s)/g, ' ')
    .replace(/(?:^|\s)بلمعه(?=\s)/g, ' ')
    .replace(/(?:^|\s)درجه(?=\s)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!norm) return null;

  // 2. Find primary base color (earliest match wins, longest keyword tie-breaker)
  let bestBase: { hex: string; label: string; matchedKw: string; startIdx: number } | null = null;
  for (const entry of BASE_COLORS) {
    for (const kw of entry.keywords) {
      const nkw = normalizeArabic(kw);
      const idx = norm.indexOf(nkw);
      if (idx === -1) continue;
      const isEarlier = !bestBase || idx < bestBase.startIdx;
      const isLongerSameStart =
        bestBase && idx === bestBase.startIdx && nkw.length > bestBase.matchedKw.length;
      if (isEarlier || isLongerSameStart) {
        bestBase = { hex: entry.hex, label: entry.label, matchedKw: nkw, startIdx: idx };
      }
    }
  }

  if (!bestBase) return null;

  // Remove the matched base color span so the remaining words drive tint/shade blending
  const before = norm.slice(0, bestBase.startIdx);
  const after = norm.slice(bestBase.startIdx + bestBase.matchedKw.length);
  const remainderRaw = `${before} ${after}`.trim();

  if (!remainderRaw) {
    return { hex: bestBase.hex, label: bestBase.label };
  }

  const remainderTokens = remainderRaw
    .split(/\s+/)
    .map((t) => stripLeadingAl(t))
    .filter(Boolean);

  let hex = bestBase.hex;
  const usedTokens = new Set<number>();

  // 3. Apply tint adjectives ("مزرق", "مسود", "غامق", "محمر", ...) identically
  for (let i = 0; i < remainderTokens.length; i++) {
    const tok = remainderTokens[i];
    const tint = TINT_ADJECTIVES.find((t) =>
      t.words.some((w) => {
        const nw = normalizeArabic(w);
        return tok === nw || tok === `م${nw}`;
      }),
    );
    if (tint) {
      hex = mixHex(hex, tint.targetHex, tint.weight);
      usedTokens.add(i);
    }
  }

  // 4. Detect brightness / saturation modifiers ("لامع", "فاتح", "باهت", ...)
  const hadDarkTint = remainderTokens.some((tok) => DARK_TINT_WORDS.includes(tok));
  let isShiny = false;
  let isLight = false;
  let isMuted = false;

  for (let i = 0; i < remainderTokens.length; i++) {
    if (usedTokens.has(i)) continue;
    const tok = remainderTokens[i];
    if (SHINY_MODIFIER_WORDS.some((w) => tok === normalizeArabic(w))) {
      isShiny = true;
      usedTokens.add(i);
    } else if (LIGHT_MODIFIER_WORDS.some((w) => tok === normalizeArabic(w))) {
      isLight = true;
      usedTokens.add(i);
    } else if (MUTED_MODIFIER_WORDS.some((w) => tok === normalizeArabic(w))) {
      isMuted = true;
      usedTokens.add(i);
    }
  }

  if (isLight) {
    const [r, g, b] = hexToRgb(hex);
    const [h, s, l] = rgbToHsl(r, g, b);
    const rgbChroma = Math.max(r, g, b) - Math.min(r, g, b);
    if (hadDarkTint) {
      // Lift slightly without washing out deep tone
      const [nr, ng, nb] = hslToRgb(h, s, clamp(l + 12, 8, 82));
      hex = rgbToHex(nr, ng, nb);
    } else if (l >= 92) {
      hex = '#FFFFFF';
    } else if (rgbChroma < 26 && l < 25) {
      // "أسود فاتح" -> crisp charcoal rather than near-invisible black
      const [nr, ng, nb] = hslToRgb(h, s, clamp(l + 26, 20, 62));
      hex = rgbToHex(nr, ng, nb);
    } else {
      hex = mixHex(hex, '#FFFFFF', 0.38);
    }
  }

  if (isShiny) {
    const [r, g, b] = hexToRgb(hex);
    const [h, s, l] = rgbToHsl(r, g, b);
    const rgbChroma = Math.max(r, g, b) - Math.min(r, g, b);
    if (hadDarkTint) {
      // Keep deep dark tone ("أحمر غامق/مسود لامع") while maxing vividness
      const ns = rgbChroma < 16 ? s : clamp(Math.max(s + 36, 94), 0, 100);
      const nl = clamp(Math.max(l + 3, 20), 18, 35);
      const [nr, ng, nb] = hslToRgb(h, ns, nl);
      hex = rgbToHex(nr, ng, nb);
    } else if (l >= 80 && rgbChroma < 28) {
      // "أبيض لامع" / "فضي لامع" -> crisp pure luminous white/silver without turning blue
      hex = bestBase.label === 'أبيض' ? '#FFFFFF' : '#F4F8FF';
    } else if (l <= 18 && rgbChroma < 26) {
      // "أسود لامع" -> rich glossy obsidian sheen
      const [nr, ng, nb] = hslToRgb(h, clamp(s + 6, 10, 24), 16);
      hex = rgbToHex(nr, ng, nb);
    } else if (isLight) {
      // Light + Shiny -> luminous glowing pastel without turning dull
      const ns = rgbChroma < 18 ? s : clamp(Math.max(s + 30, 94), 0, 100);
      const nl = clamp(l, 62, 78);
      const [nr, ng, nb] = hslToRgb(h, ns, nl);
      hex = rgbToHex(nr, ng, nb);
    } else if (l < 40) {
      // Inherently dark base ("كحلي لامع", "عنابي لامع", "زيتي لامع") -> vivid jewel glow
      const ns = rgbChroma < 18 ? s : clamp(Math.max(s + 26, 94), 0, 100);
      const nl = clamp(l + 10, 26, 46);
      const [nr, ng, nb] = hslToRgb(h, ns, nl);
      hex = rgbToHex(nr, ng, nb);
    } else {
      // Standard vibrant colors ("أحمر لامع", "أزرق لامع", "وردي لامع", "أخضر لامع"):
      // Pull into peak electric saturation (~52-58% lightness) instead of washing into pale pink!
      const ns = rgbChroma < 18 ? s : clamp(Math.max(s + 24, 96), 0, 100);
      const nl = l > 62 ? clamp(l - 10, 52, 62) : clamp(Math.max(l, 50), 48, 56);
      const [nr, ng, nb] = hslToRgb(h, ns, nl);
      hex = rgbToHex(nr, ng, nb);
    }
  }

  if (isMuted) {
    hex = adjustHsl(hex, -28, 4);
  }

  return { hex, label: trimmed };
}

export function parseRoleColorInput(rawInput: string): ParsedRoleColor {
  const input = stripInvisibleChars(rawInput);
  if (!input) {
    return {
      valid: false,
      primaryHex: '#4F8BFF',
      secondaryHex: null,
      isDual: false,
      labelAr: 'أزرق لامع',
      error: 'يرجى إدخال كود هيكس (مثل #4F8BFF) أو اسم لون (مثل: أبيض مزرق أو أحمر مسود لامع).',
    };
  }

  // 1. Two hex codes separated by whitespace (e.g. "#FF0000 #FFFFFF")
  const twoHexMatch = input.match(
    /^(#?[0-9a-fA-F]{6}|#?[0-9a-fA-F]{3})\s+(#?[0-9a-fA-F]{6}|#?[0-9a-fA-F]{3})$/,
  );
  if (twoHexMatch) {
    const first = parseSingleColorToken(twoHexMatch[1]);
    const second = parseSingleColorToken(twoHexMatch[2]);
    if (first && second) {
      return {
        valid: true,
        primaryHex: first.hex,
        secondaryHex: second.hex,
        isDual: true,
        labelAr: `${first.label} و ${second.label}`,
      };
    }
  }

  // 2. Explicit dual-color separators: comma, Arabic comma, slash, plus, pipe, dash, "و", "مع"
  const parts = input
    .split(/(?:\s*[,،/|+]+\s*|\s+و\s+|\s+مع\s+|\s+-\s+)/)
    .map((p) => p.trim())
    .filter(Boolean);

  if (parts.length >= 2) {
    const first = parseSingleColorToken(parts[0]);
    const second = parseSingleColorToken(parts[1]);
    if (first && second) {
      return {
        valid: true,
        primaryHex: first.hex,
        secondaryHex: second.hex,
        isDual: true,
        labelAr: `${first.label} و ${second.label}`,
      };
    }
  }

  // 3. Handle "أحمر وأبيض" / "احمر وابيض" written without space after و
  const norm = normalizeArabic(input);
  const waMatch = norm.match(/^(.+?)\s+و([^\s].*)$/);
  if (waMatch) {
    const first = parseSingleColorToken(waMatch[1]);
    const second = parseSingleColorToken(waMatch[2]);
    if (first && second) {
      return {
        valid: true,
        primaryHex: first.hex,
        secondaryHex: second.hex,
        isDual: true,
        labelAr: `${first.label} و ${second.label}`,
      };
    }
  }

  // 4. Single compositional color (e.g. "أبيض مزرق", "أحمر مسود لامع", "أحمر مزرق", "#4F8BFF")
  const single = parseSingleColorToken(input);
  if (single) {
    return {
      valid: true,
      primaryHex: single.hex,
      secondaryHex: null,
      isDual: false,
      labelAr: single.label,
    };
  }

  return {
    valid: false,
    primaryHex: '#4F8BFF',
    secondaryHex: null,
    isDual: false,
    labelAr: '',
    error: `لم يتم التعرف على اللون "${input}". جرب كود هيكس مثل #FF2A4B أو وصفاً مثل: أبيض مزرق، أحمر مسود لامع، فضي كروم.`,
  };
}

export function hexToInt(hex: string): number {
  return parseInt(hex.replace('#', ''), 16);
}

export function intToHex(colorInt: number): string {
  if (!colorInt || colorInt === 0) return '#94A3B8';
  return `#${colorInt.toString(16).padStart(6, '0').toUpperCase()}`;
}
