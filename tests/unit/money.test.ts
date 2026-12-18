import { describe, expect, it } from 'vitest';
import { amountsMatch, currencySymbol, findTextAmount, formatMoney, isSupportedCurrency, parseAmountValue, roundMoney } from '@core/money';

describe('money formatting', () => {
  it('formats whole pounds with thousands separators', () => {
    expect(formatMoney(1680)).toBe('£1,680');
    expect(formatMoney(16800)).toBe('£16,800');
    expect(formatMoney(0)).toBe('£0');
    expect(formatMoney(999)).toBe('£999');
    expect(formatMoney(1_000_000)).toBe('£1,000,000');
  });

  it('formats pence only when needed and strips float noise', () => {
    expect(formatMoney(1234.5)).toBe('£1,234.50');
    expect(formatMoney(0.1 + 0.2)).toBe('£0.30');
    expect(formatMoney(1680.0000001)).toBe('£1,680');
    expect(formatMoney(12.345)).toBe('£12.35');
  });

  it('supports other currencies and negative amounts', () => {
    expect(formatMoney(2500, 'USD')).toBe('$2,500');
    expect(formatMoney(2500, 'EUR')).toBe('€2,500');
    expect(formatMoney(2500, 'INR')).toBe('₹2,500');
    expect(formatMoney(2500, 'AUD')).toBe('AUD 2,500');
    expect(formatMoney(-45.5, 'GBP')).toBe('-£45.50');
  });

  it('returns an empty string for non-finite amounts', () => {
    expect(formatMoney(Number.NaN)).toBe('');
    expect(formatMoney(Number.POSITIVE_INFINITY)).toBe('');
  });

  it('exposes currency helpers', () => {
    expect(currencySymbol('gbp')).toBe('£');
    expect(currencySymbol('CAD')).toBe('CAD ');
    expect(isSupportedCurrency('GBP')).toBe(true);
    expect(isSupportedCurrency('gbp')).toBe(false);
    expect(isSupportedCurrency('EURO')).toBe(false);
  });

  it('rounds to pence', () => {
    expect(roundMoney(1.005)).toBe(1.01);
    expect(roundMoney(1680.004)).toBe(1680);
    expect(roundMoney(-1.005)).toBe(-1.01);
  });
});

describe('findTextAmount', () => {
  it('finds symbol-prefixed amounts', () => {
    expect(findTextAmount('Total: £1,680. Work runs in January.')).toMatchObject({
      amount: 1680,
      currency: 'GBP',
      formatted: '£1,680',
      raw: '£1,680',
    });
    expect(findTextAmount('Pay £ 1,234.50 now')?.amount).toBe(1234.5);
    expect(findTextAmount('Budget €2,000')?.currency).toBe('EUR');
    expect(findTextAmount('Fee $99')?.amount).toBe(99);
  });

  it('finds code-prefixed amounts', () => {
    expect(findTextAmount('Total: GBP 1,680')).toMatchObject({ amount: 1680, currency: 'GBP' });
    expect(findTextAmount('USD 2500')?.amount).toBe(2500);
    expect(findTextAmount('usd 2500')?.currency).toBe('USD');
  });

  it('returns the first amount in the text', () => {
    const found = findTextAmount('The text says £1,680 but a previous quote was £2,000.');
    expect(found?.amount).toBe(1680);
    expect(found?.index).toBe(14);
  });

  it('rejects malformed or missing amounts', () => {
    expect(findTextAmount('No money here')).toBeNull();
    expect(findTextAmount('1,680 without a currency')).toBeNull();
    expect(findTextAmount('')).toBeNull();
    expect(findTextAmount(undefined as unknown as string)).toBeNull();
  });

  it('does not match a currency code embedded in a word', () => {
    expect(findTextAmount('MYGBP 1,000')).toBeNull();
  });
});

describe('parseAmountValue', () => {
  it('parses numbers and numeric strings', () => {
    expect(parseAmountValue(1680)).toBe(1680);
    expect(parseAmountValue(1680.555)).toBe(1680.56);
    expect(parseAmountValue('1,680.50')).toBe(1680.5);
    expect(parseAmountValue(' £1,680 ')).toBe(1680);
    expect(parseAmountValue({ value: 42 })).toBe(42);
  });

  it('returns null for unusable values', () => {
    expect(parseAmountValue(null)).toBeNull();
    expect(parseAmountValue(undefined)).toBeNull();
    expect(parseAmountValue('')).toBeNull();
    expect(parseAmountValue('about 1680')).toBeNull();
    expect(parseAmountValue(Number.NaN)).toBeNull();
    expect(parseAmountValue(Number.POSITIVE_INFINITY)).toBeNull();
    expect(parseAmountValue({})).toBeNull();
    expect(parseAmountValue(true)).toBeNull();
  });
});

describe('amountsMatch', () => {
  it('compares at penny precision', () => {
    expect(amountsMatch(1680, 1680)).toBe(true);
    expect(amountsMatch(1680, 1680.004)).toBe(true);
    expect(amountsMatch(0.1 + 0.2, 0.3)).toBe(true);
    expect(amountsMatch(1680, 1680.01)).toBe(false);
    expect(amountsMatch(1680, 16800)).toBe(false);
    expect(amountsMatch(16.67, 16.67)).toBe(true);
  });
});
