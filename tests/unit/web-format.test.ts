import { describe, expect, it } from 'vitest';
import {
  EMPTY_PLACEHOLDER,
  formatDate,
  formatDateTime,
  formatDecimalVi,
  formatPercent,
  formatQuantity,
  formatVnd,
  subtractDecimalStrings,
} from '../../apps/web/src/lib/format';

describe('vi-VN frontend formatting utilities (apps/web/src/lib/format.ts)', () => {
  describe('formatVnd', () => {
    it('formats positive, zero, negative, and large VND values without space before đ', () => {
      expect(formatVnd(45000)).toBe('45.000đ');
      expect(formatVnd(0)).toBe('0đ');
      expect(formatVnd(-0)).toBe('0đ');
      expect(formatVnd(-20000)).toBe('-20.000đ');
      expect(formatVnd('1250000000')).toBe('1.250.000.000đ');
      expect(formatVnd(9007199254740993n)).toBe('9.007.199.254.740.993đ');
    });

    it('preserves decimal digits without unintended rounding and handles null/undefined/invalid', () => {
      expect(formatVnd('45000.5')).toBe('45.000,5đ');
      expect(formatVnd('45000.00')).toBe('45.000đ');
      expect(formatVnd(null)).toBe(EMPTY_PLACEHOLDER);
      expect(formatVnd(undefined)).toBe(EMPTY_PLACEHOLDER);
      expect(formatVnd('')).toBe(EMPTY_PLACEHOLDER);
      expect(formatVnd('invalid')).toBe(EMPTY_PLACEHOLDER);
      expect(formatVnd(Number.NaN)).toBe(EMPTY_PLACEHOLDER);
    });
  });

  describe('formatQuantity', () => {
    it('formats integer, decimal, negative, and Prisma Decimal(18,3) strings cleanly', () => {
      expect(formatQuantity(5000, 'g')).toBe('5.000 g');
      expect(formatQuantity(10000, 'ml')).toBe('10.000 ml');
      expect(formatQuantity(1.5, 'kg')).toBe('1,5 kg');
      expect(formatQuantity(-20000, 'g')).toBe('-20.000 g');
      expect(formatQuantity('-20.000', 'g')).toBe('-20 g');
      expect(formatQuantity('5000.000', 'g')).toBe('5.000 g');
      expect(formatQuantity('1.500', 'kg')).toBe('1,5 kg');
      expect(formatQuantity('1.234', 'kg')).toBe('1,234 kg');
      expect(formatQuantity('0.000', 'g')).toBe('0 g');
      expect(formatQuantity('-0.000', 'g')).toBe('0 g');
    });

    it('avoids duplicating units and handles missing unit or null values', () => {
      expect(formatQuantity('5000 g', 'g')).toBe('5.000 g');
      expect(formatQuantity('10000 ML', 'ml')).toBe('10.000 ml');
      expect(formatQuantity('5000.000')).toBe('5.000');
      expect(formatQuantity(null, 'g')).toBe(EMPTY_PLACEHOLDER);
      expect(formatQuantity(undefined, 'ml')).toBe(EMPTY_PLACEHOLDER);
    });
  });

  describe('formatDecimalVi', () => {
    it('preserves all fractional digits and large precision without rounding', () => {
      expect(formatDecimalVi('5000.000')).toBe('5.000,000');
      expect(formatDecimalVi(1.5)).toBe('1,5');
      expect(formatDecimalVi('-20.000')).toBe('-20,000');
      expect(formatDecimalVi('123456789012345.678')).toBe('123.456.789.012.345,678');
      expect(formatDecimalVi(0)).toBe('0');
      expect(formatDecimalVi(null)).toBe(EMPTY_PLACEHOLDER);
    });
  });

  describe('formatPercent', () => {
    it('formats percentages in vi-VN without multiplying by 100', () => {
      expect(formatPercent(12.5)).toBe('12,5%');
      expect(formatPercent(100)).toBe('100%');
      expect(formatPercent(0)).toBe('0%');
      expect(formatPercent(-3.25)).toBe('-3,25%');
      expect(formatPercent('12.5%')).toBe('12,5%');
      expect(formatPercent(null)).toBe(EMPTY_PLACEHOLDER);
      expect(formatPercent(undefined)).toBe(EMPTY_PLACEHOLDER);
    });
  });

  describe('formatDateTime and formatDate (Asia/Ho_Chi_Minh)', () => {
    it('formats UTC midnight and end-of-day boundaries in Asia/Ho_Chi_Minh accurately', () => {
      expect(formatDateTime('2026-12-01T17:00:00Z')).toBe('02/12/2026 00:00');
      expect(formatDateTime('2026-12-02T16:59:00Z')).toBe('02/12/2026 23:59');
      expect(formatDateTime('2026-12-02T07:30:00Z')).toBe('02/12/2026 14:30');
    });

    it('formats date-only ISO strings without timezone date drift', () => {
      expect(formatDate('2026-12-02')).toBe('02/12/2026');
      expect(formatDate('2026-12-01T17:00:00Z')).toBe('02/12/2026');
      expect(formatDate('2026-12-02T16:59:00Z')).toBe('02/12/2026');
    });

    it('returns placeholder for invalid dates, null, and undefined', () => {
      expect(formatDate('2026-02-31')).toBe(EMPTY_PLACEHOLDER);
      expect(formatDate('not-a-date')).toBe(EMPTY_PLACEHOLDER);
      expect(formatDate(null)).toBe(EMPTY_PLACEHOLDER);
      expect(formatDate(undefined)).toBe(EMPTY_PLACEHOLDER);
      expect(formatDateTime('not-a-date')).toBe(EMPTY_PLACEHOLDER);
      expect(formatDateTime(null)).toBe(EMPTY_PLACEHOLDER);
    });
  });

  describe('subtractDecimalStrings', () => {
    it('computes exact stock subtraction without floating-point drift', () => {
      expect(subtractDecimalStrings('5000.000', '20.500')).toBe('4979.500');
      expect(subtractDecimalStrings('0.3', '0.1')).toBe('0.2');
      expect(subtractDecimalStrings('100', '120.250')).toBe('-20.250');
      expect(subtractDecimalStrings(null, '10')).toBeNull();
    });
  });
});
