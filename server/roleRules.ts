export interface DurationParseResult {
  valid: boolean;
  isPermanent: boolean;
  expiresAt: string | null;
  durationMs: number | null;
  durationLabel: string;
  error?: string;
}

export interface PrefixDurationExtraction {
  found: boolean;
  result: DurationParseResult;
  remainingName: string;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;
const MONTH_MS = 30 * DAY_MS;
const YEAR_MS = 365 * DAY_MS;
const MAX_DURATION_MS = 10 * YEAR_MS;

function normalizeArabicDigits(input: string): string {
  return input.replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)));
}

function buildDurationLabel(amount: number, unit: 'm' | 'h' | 'd' | 'w' | 'mm' | 'y'): string {
  switch (unit) {
    case 'm':
      return amount === 1 ? 'دقيقة واحدة' : amount === 2 ? 'دقيقتان' : `${amount} دقيقة`;
    case 'h':
      return amount === 1 ? 'ساعة واحدة' : amount === 2 ? 'ساعتان' : `${amount} ساعة`;
    case 'd':
      return amount === 1 ? 'يوم واحد' : amount === 2 ? 'يومان' : `${amount} يوم`;
    case 'w':
      return amount === 1 ? 'أسبوع واحد' : amount === 2 ? 'أسبوعان' : `${amount} أسبوع`;
    case 'mm':
      return amount === 1 ? 'شهر واحد' : amount === 2 ? 'شهران' : `${amount} شهر`;
    case 'y':
      return amount === 1 ? 'سنة واحدة' : amount === 2 ? 'سنتان' : `${amount} سنة`;
  }
}

function normalizeUnit(rawUnit: string): 'm' | 'h' | 'd' | 'w' | 'mm' | 'y' | null {
  const clean = rawUnit
    .trim()
    .toLowerCase()
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/\s+/g, '');

  // Double-m / month MUST be checked before single m / minute!
  if (
    clean === 'mm' ||
    clean === 'امام' ||
    clean === 'شهر' ||
    clean === 'شهور' ||
    clean === 'اشهر' ||
    clean === 'mo' ||
    clean === 'mon' ||
    clean === 'month' ||
    clean === 'months'
  ) {
    return 'mm';
  }
  if (
    clean === 'm' ||
    clean === 'ام' ||
    clean === 'د' ||
    clean === 'دقيقه' ||
    clean === 'دقائق' ||
    clean === 'min' ||
    clean === 'mins' ||
    clean === 'minute' ||
    clean === 'minutes'
  ) {
    return 'm';
  }
  if (
    clean === 'h' ||
    clean === 'اتش' ||
    clean === 'س' ||
    clean === 'ساعه' ||
    clean === 'ساعات' ||
    clean === 'hr' ||
    clean === 'hrs' ||
    clean === 'hour' ||
    clean === 'hours'
  ) {
    return 'h';
  }
  if (
    clean === 'd' ||
    clean === 'دي' ||
    clean === 'ي' ||
    clean === 'يوم' ||
    clean === 'ايام' ||
    clean === 'day' ||
    clean === 'days'
  ) {
    return 'd';
  }
  if (
    clean === 'w' ||
    clean === 'دبليو' ||
    clean === 'اسبوع' ||
    clean === 'اسابيع' ||
    clean === 'wk' ||
    clean === 'week' ||
    clean === 'weeks'
  ) {
    return 'w';
  }
  if (
    clean === 'y' ||
    clean === 'سنه' ||
    clean === 'سنوات' ||
    clean === 'سنين' ||
    clean === 'عام' ||
    clean === 'yr' ||
    clean === 'year' ||
    clean === 'years'
  ) {
    return 'y';
  }
  return null;
}

function unitToMs(unit: 'm' | 'h' | 'd' | 'w' | 'mm' | 'y'): number {
  switch (unit) {
    case 'm':
      return MINUTE_MS;
    case 'h':
      return HOUR_MS;
    case 'd':
      return DAY_MS;
    case 'w':
      return WEEK_MS;
    case 'mm':
      return MONTH_MS;
    case 'y':
      return YEAR_MS;
  }
}

export function parseRoleDuration(rawInput: string, nowMs = Date.now()): DurationParseResult {
  const normalized = normalizeArabicDigits(rawInput || '').trim();
  if (!normalized) {
    return {
      valid: false,
      isPermanent: false,
      expiresAt: null,
      durationMs: null,
      durationLabel: '',
      error: 'لازم تحدد مدة الصلاحية (مثال: 30m، 30d، 1mm، أو 0 للدائم).',
    };
  }

  const lower = normalized.toLowerCase().replace(/[أإآ]/g, 'ا');
  if (
    lower === '0' ||
    lower === 'دائم' ||
    lower === 'دايم' ||
    lower === 'مفتوح' ||
    lower === 'ابد' ||
    lower === 'لا نهائي' ||
    lower === 'لانهائي' ||
    lower === 'permanent' ||
    lower === 'forever' ||
    lower === 'inf'
  ) {
    return {
      valid: true,
      isPermanent: true,
      expiresAt: null,
      durationMs: null,
      durationLabel: 'دائم',
    };
  }

  // Try matching <number> <unit> (checking "أم أم" two-word unit first)
  const match = normalized.match(
    /^(\d{1,5})\s*(أم\s*أم|ام\s*ام|mm|months?|mon|mo|دقائق|دقيقة|دقيقه|minutes?|mins?|min|أم|ام|ساعات|ساعة|ساعه|hours?|hrs?|hr|اتش|أيام|ايام|يوم|days?|دي|أسابيع|اسابيع|أسبوع|اسبوع|weeks?|wk|سنوات|سنين|سنة|سنه|عام|years?|yr|m|h|d|w|y|د|س|ي)$/i,
  );
  if (!match) {
    return {
      valid: false,
      isPermanent: false,
      expiresAt: null,
      durationMs: null,
      durationLabel: '',
      error:
        'صيغة المدة غير صحيحة. استخدم: 30m (دقيقة)، 12h (ساعة)، 30d (يوم)، 1mm (شهر)، أو 0 للدائم.',
    };
  }

  const amount = Number.parseInt(match[1], 10);
  if (amount === 0) {
    return {
      valid: true,
      isPermanent: true,
      expiresAt: null,
      durationMs: null,
      durationLabel: 'دائم',
    };
  }
  if (!Number.isFinite(amount) || amount < 1) {
    return {
      valid: false,
      isPermanent: false,
      expiresAt: null,
      durationMs: null,
      durationLabel: '',
      error: 'يجب أن يكون رقم المدة أكبر من 0 (أو اكتب 0 للرول الدائم).',
    };
  }

  const unit = normalizeUnit(match[2]);
  if (!unit) {
    return {
      valid: false,
      isPermanent: false,
      expiresAt: null,
      durationMs: null,
      durationLabel: '',
      error: 'وحدة المدة غير معروفة. استخدم m للدقائق، h للساعات، d للأيام، mm للأشهر، أو 0 للدائم.',
    };
  }

  const durationMs = amount * unitToMs(unit);
  if (durationMs > MAX_DURATION_MS) {
    return {
      valid: false,
      isPermanent: false,
      expiresAt: null,
      durationMs: null,
      durationLabel: '',
      error: 'المدة طويلة جداً (الحد الأقصى 10 سنوات، أو اكتب 0 للرول الدائم).',
    };
  }

  return {
    valid: true,
    isPermanent: false,
    expiresAt: new Date(nowMs + durationMs).toISOString(),
    durationMs,
    durationLabel: buildDurationLabel(amount, unit),
  };
}

export function extractDurationFromPrefixArgs(
  rawArgs: string,
  nowMs = Date.now(),
): PrefixDurationExtraction {
  const normalized = normalizeArabicDigits(rawArgs || '').trim();
  if (!normalized) {
    return {
      found: false,
      remainingName: '',
      result: parseRoleDuration('', nowMs),
    };
  }

  // Match leading "0" or permanent keyword
  const permMatch = normalized.match(
    /^(0|دائم|دايم|مفتوح|ابد|permanent|forever)(?=$|\s)(?:\s+([\s\S]*))?$/i,
  );
  if (permMatch) {
    return {
      found: true,
      result: parseRoleDuration(permMatch[1], nowMs),
      remainingName: (permMatch[2] || '').trim(),
    };
  }

  // Match leading <number><unit> including multi-word Arabic "أم أم"
  const unitMatch = normalized.match(
    /^(\d{1,5}\s*(?:أم\s*أم|ام\s*ام|mm|months?|mon|mo|دقائق|دقيقة|دقيقه|minutes?|mins?|min|أم|ام|ساعات|ساعة|ساعه|hours?|hrs?|hr|اتش|أيام|ايام|يوم|days?|دي|أسابيع|اسابيع|أسبوع|اسبوع|weeks?|wk|سنوات|سنين|سنة|سنه|عام|years?|yr|m|h|d|w|y|د|س|ي))(?=$|\s)(?:\s+([\s\S]*))?$/i,
  );
  if (unitMatch) {
    const res = parseRoleDuration(unitMatch[1], nowMs);
    return {
      found: res.valid,
      result: res,
      remainingName: (unitMatch[2] || '').trim(),
    };
  }

  return {
    found: false,
    remainingName: normalized,
    result: {
      valid: false,
      isPermanent: false,
      expiresAt: null,
      durationMs: null,
      durationLabel: '',
      error:
        'تعذر إنشاء الرول — لازم تكتب المدة بعد منشن العضو (أو 0 للدائم).\nمثال: !رول @العضو 30d أو 30m أو 1mm أو 0',
    },
  };
}

export function formatRemainingDuration(
  expiresAt: string | null | undefined,
  nowMs = Date.now(),
): string {
  if (!expiresAt) return 'دائم';
  const target = Date.parse(expiresAt);
  if (Number.isNaN(target)) return 'دائم';
  const diff = target - nowMs;
  if (diff <= 0) return 'منتهي';

  const days = Math.floor(diff / DAY_MS);
  if (days >= 30) {
    const months = Math.floor(days / 30);
    return `باقي ${months} شهر`;
  }
  if (days >= 1) {
    return `باقي ${days} يوم`;
  }
  const hours = Math.floor(diff / HOUR_MS);
  if (hours >= 1) {
    return `باقي ${hours} ساعة`;
  }
  const mins = Math.max(1, Math.ceil(diff / MINUTE_MS));
  return `باقي ${mins} دقيقة`;
}

// --- Role Name Filter ---
const DEFAULT_BLOCKED_ROLE_WORDS = [
  // English staff/system terms
  'admin',
  'administrator',
  'owner',
  'coowner',
  'co-owner',
  'founder',
  'staff',
  'mod',
  'moderator',
  'helper',
  'manager',
  'supervisor',
  'support',
  'everyone',
  'here',
  'superadmin',
  'discord',
  'system',
  'official',
  'moderator',
  'trial mod',
  'head admin',
  // Arabic staff/system terms
  'ادمن',
  'ادمنستريتر',
  'اداري',
  'ادارة',
  'اونر',
  'اونا',
  'كواونر',
  'مؤسس',
  'مالك السيرفر',
  'ستاف',
  'مشرف',
  'مشرفين',
  'مراقب',
  'مساعد',
  'الدعم',
  'الدعم الفني',
  'سبورت',
  'مانجر',
  'هيلبر',
  'الجميع',
  'رول المانح',
  'المانح',
  'رتبة المنح',
];

function normalizeForNameFilter(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '') // Arabic diacritics & tatweel
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/0/g, 'o')
    .replace(/1/g, 'i')
    .replace(/3/g, 'e')
    .replace(/4/g, 'a')
    .replace(/5/g, 's')
    .replace(/7/g, 't')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface RoleNameValidationResult {
  allowed: boolean;
  reason?: string;
}

export function validateRoleName(
  rawName: string,
  options?: {
    extraBlockedWords?: string[];
    protectedGuildRoleNames?: string[];
  },
): RoleNameValidationResult {
  const trimmed = (rawName || '').trim();
  if (!trimmed) {
    return { allowed: false, reason: 'اسم الرول لا يمكن أن يكون فارغاً.' };
  }
  if (trimmed.length < 2) {
    return { allowed: false, reason: 'اسم الرول قصير جداً (الحد الأدنى حرفان).' };
  }
  if (trimmed.includes('@everyone') || trimmed.includes('@here')) {
    return { allowed: false, reason: 'لا يمكن أن يحتوي اسم الرول على @everyone أو @here.' };
  }

  const normalizedName = normalizeForNameFilter(trimmed);
  const compactName = normalizedName.replace(/\s+/g, '');
  const tokens = normalizedName.split(' ').filter(Boolean);

  const allBlocked = [
    ...DEFAULT_BLOCKED_ROLE_WORDS,
    ...(options?.extraBlockedWords ?? []),
  ];

  for (const rawWord of allBlocked) {
    const normWord = normalizeForNameFilter(rawWord);
    if (!normWord) continue;
    const compactWord = normWord.replace(/\s+/g, '');

    if (normWord.includes(' ')) {
      if (normalizedName.includes(normWord) || compactName.includes(compactWord)) {
        return {
          allowed: false,
          reason: `اسم الرول «${trimmed}» غير مسموح لاحتوائه على كلمة محظورة أو مقلدة لرتب الإدارة (${rawWord}).`,
        };
      }
    } else if (
      tokens.includes(normWord) ||
      (compactWord.length >= 4 && compactName.includes(compactWord))
    ) {
      return {
        allowed: false,
        reason: `اسم الرول «${trimmed}» غير مسموح لاحتوائه على كلمة محظورة أو مقلدة لرتب الإدارة (${rawWord}).`,
      };
    }
  }

  for (const protectedRole of options?.protectedGuildRoleNames ?? []) {
    const normProtected = normalizeForNameFilter(protectedRole);
    if (!normProtected) continue;
    if (normalizedName === normProtected || compactName === normProtected.replace(/\s+/g, '')) {
      return {
        allowed: false,
        reason: `اسم الرول «${trimmed}» يطابق رتبة إدارية موجودة في السيرفر ولا يمكن تقليده.`,
      };
    }
  }

  return { allowed: true };
}
