export type NumericInput = number | bigint | string | null | undefined;
export type DateInput = Date | string | number | null | undefined;

export const VIETNAM_LOCALE = 'vi-VN';
export const VIETNAM_TIMEZONE = 'Asia/Ho_Chi_Minh';
export const EMPTY_PLACEHOLDER = '—';
export const NO_DATA_LABEL = 'Chưa có dữ liệu';

type ParsedDecimal = {
  negative: boolean;
  integer: string;
  fraction: string;
};

const viIntegerFormatter = new Intl.NumberFormat(VIETNAM_LOCALE, {
  useGrouping: true,
  maximumFractionDigits: 0,
});

const viDatePartsFormatter = new Intl.DateTimeFormat(VIETNAM_LOCALE, {
  timeZone: VIETNAM_TIMEZONE,
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
});

const viDateTimePartsFormatter = new Intl.DateTimeFormat(VIETNAM_LOCALE, {
  timeZone: VIETNAM_TIMEZONE,
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

const DECIMAL_RE = /^([+-]?)(\d+)(?:\.(\d+))?$/;
const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function expandScientificNumber(num: number): string | null {
  if (!Number.isFinite(num)) return null;
  if (Object.is(num, -0) || num === 0) return '0';
  const raw = String(num);
  if (!/[eE]/.test(raw)) return raw;
  const match = raw.match(/^([+-]?)(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/);
  if (!match) return null;
  const sign = match[1] === '-' ? '-' : '';
  const intPart = match[2] ?? '0';
  const fracPart = match[3] ?? '';
  const exp = Number(match[4]);
  const digits = intPart + fracPart;
  const decimalPos = intPart.length + exp;
  if (decimalPos <= 0) {
    return `${sign}0.${'0'.repeat(-decimalPos)}${digits}`;
  }
  if (decimalPos >= digits.length) {
    return `${sign}${digits}${'0'.repeat(decimalPos - digits.length)}`;
  }
  return `${sign}${digits.slice(0, decimalPos)}.${digits.slice(decimalPos)}`;
}

function parseExactDecimal(value: NumericInput): ParsedDecimal | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') {
    return {
      negative: value < 0n,
      integer: (value < 0n ? -value : value).toString(),
      fraction: '',
    };
  }
  let text: string;
  if (typeof value === 'number') {
    const expanded = expandScientificNumber(value);
    if (expanded === null) return null;
    text = expanded;
  } else if (typeof value === 'string') {
    text = value.trim();
    if (!text) return null;
  } else {
    return null;
  }

  const match = text.match(DECIMAL_RE);
  if (!match) return null;
  const rawSign = match[1] ?? '';
  const rawInt = match[2] ?? '0';
  const fraction = match[3] ?? '';
  const integer = rawInt.replace(/^0+(?=\d)/, '');
  const isZero = /^0+$/.test(integer) && /^0*$/.test(fraction);
  return {
    negative: rawSign === '-' && !isZero,
    integer,
    fraction,
  };
}

function formatGroupedDecimal(parsed: ParsedDecimal, trimTrailingZeros: boolean): string {
  const groupedInt = viIntegerFormatter.format(BigInt(parsed.integer));
  const fraction = trimTrailingZeros ? parsed.fraction.replace(/0+$/, '') : parsed.fraction;
  const sign = parsed.negative ? '-' : '';
  return fraction.length > 0 ? `${sign}${groupedInt},${fraction}` : `${sign}${groupedInt}`;
}

function stripMatchingUnitSuffix(raw: string, unit: string): string {
  const trimmed = raw.trim();
  const escaped = unit.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const suffixRe = new RegExp(`\\s+${escaped}$`, 'i');
  return trimmed.replace(suffixRe, '').trim();
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

function getDatePartMap(formatter: Intl.DateTimeFormat, date: Date): Record<string, string> {
  const parts: Record<string, string> = {};
  for (const part of formatter.formatToParts(date)) {
    if (part.type !== 'literal') parts[part.type] = part.value;
  }
  return parts;
}

/**
 * Formats integer or decimal VND amounts strictly in vi-VN without rounding.
 * Examples: 45000 -> "45.000đ", 0 -> "0đ", -20000 -> "-20.000đ".
 */
export function formatVnd(value: NumericInput): string {
  const parsed = parseExactDecimal(value);
  if (!parsed) return EMPTY_PLACEHOLDER;
  return `${formatGroupedDecimal(parsed, true)}đ`;
}

/**
 * Formats quantities in vi-VN without rounding, stripping insignificant trailing zeros.
 * Examples: (5000, "g") -> "5.000 g", ("5000.000", "g") -> "5.000 g", ("1.5", "kg") -> "1,5 kg".
 */
export function formatQuantity(value: NumericInput, unit?: string | null): string {
  const cleanUnit = unit?.trim() ?? '';
  const normalizedInput =
    typeof value === 'string' && cleanUnit
      ? stripMatchingUnitSuffix(value, cleanUnit)
      : value;
  const parsed = parseExactDecimal(normalizedInput);
  if (!parsed) return EMPTY_PLACEHOLDER;
  const formattedNumber = formatGroupedDecimal(parsed, true);
  return cleanUnit ? `${formattedNumber} ${cleanUnit}` : formattedNumber;
}

/**
 * Formats decimal values in vi-VN while preserving all original fractional digits.
 * Examples: "5000.000" -> "5.000,000", 1.5 -> "1,5", "-20.000" -> "-20,000".
 */
export function formatDecimalVi(value: NumericInput): string {
  const parsed = parseExactDecimal(value);
  if (!parsed) return EMPTY_PLACEHOLDER;
  return formatGroupedDecimal(parsed, false);
}

/**
 * Formats percentage values in vi-VN without multiplying by 100 or rounding.
 * Example: 12.5 -> "12,5%".
 */
export function formatPercent(value: NumericInput): string {
  const normalizedInput =
    typeof value === 'string' ? value.trim().replace(/%$/, '').trim() : value;
  const parsed = parseExactDecimal(normalizedInput);
  if (!parsed) return EMPTY_PLACEHOLDER;
  return `${formatGroupedDecimal(parsed, true)}%`;
}

/**
 * Formats dates as dd/MM/yyyy in Asia/Ho_Chi_Minh without timezone shift on YYYY-MM-DD strings.
 */
export function formatDate(value: DateInput): string {
  if (value === null || value === undefined || value === '') return EMPTY_PLACEHOLDER;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    const dateOnly = trimmed.match(DATE_ONLY_RE);
    if (dateOnly) {
      const year = Number(dateOnly[1]);
      const month = Number(dateOnly[2]);
      const day = Number(dateOnly[3]);
      if (!isValidCalendarDate(year, month, day)) return EMPTY_PLACEHOLDER;
      return `${dateOnly[3]}/${dateOnly[2]}/${dateOnly[1]}`;
    }
  }
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return EMPTY_PLACEHOLDER;
  const parts = getDatePartMap(viDatePartsFormatter, date);
  if (!parts.day || !parts.month || !parts.year) return EMPTY_PLACEHOLDER;
  return `${parts.day}/${parts.month}/${parts.year}`;
}

/**
 * Formats timestamps as dd/MM/yyyy HH:mm in Asia/Ho_Chi_Minh.
 */
export function formatDateTime(value: DateInput): string {
  if (value === null || value === undefined || value === '') return EMPTY_PLACEHOLDER;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    const dateOnly = trimmed.match(DATE_ONLY_RE);
    if (dateOnly) {
      const year = Number(dateOnly[1]);
      const month = Number(dateOnly[2]);
      const day = Number(dateOnly[3]);
      if (!isValidCalendarDate(year, month, day)) return EMPTY_PLACEHOLDER;
      return `${dateOnly[3]}/${dateOnly[2]}/${dateOnly[1]} 00:00`;
    }
  }
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return EMPTY_PLACEHOLDER;
  const parts = getDatePartMap(viDateTimePartsFormatter, date);
  if (!parts.day || !parts.month || !parts.year || !parts.hour || !parts.minute) {
    return EMPTY_PLACEHOLDER;
  }
  return `${parts.day}/${parts.month}/${parts.year} ${parts.hour}:${parts.minute}`;
}

/**
 * Computes exact decimal subtraction (a - b) using BigInt scaling without floating-point drift.
 */
export function subtractDecimalStrings(a: NumericInput, b: NumericInput): string | null {
  const left = parseExactDecimal(a);
  const right = parseExactDecimal(b);
  if (!left || !right) return null;
  const scale = Math.max(left.fraction.length, right.fraction.length);
  const leftScaled = BigInt(left.integer + left.fraction.padEnd(scale, '0')) * (left.negative ? -1n : 1n);
  const rightScaled = BigInt(right.integer + right.fraction.padEnd(scale, '0')) * (right.negative ? -1n : 1n);
  const diff = leftScaled - rightScaled;
  const negative = diff < 0n;
  const absStr = (negative ? -diff : diff).toString();
  if (scale === 0) return `${negative ? '-' : ''}${absStr}`;
  const padded = absStr.padStart(scale + 1, '0');
  const intPart = padded.slice(0, padded.length - scale);
  const fracPart = padded.slice(padded.length - scale);
  return `${negative ? '-' : ''}${intPart}.${fracPart}`;
}
