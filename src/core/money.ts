/** Money parsing and formatting. Pure, locale-independent, integer-pence safe comparisons. */

export interface TextAmount {
  amount: number;
  currency: string;
  /** Canonical display, e.g. £1,680 */
  formatted: string;
  /** Exact text that matched, e.g. "£1,680" */
  raw: string;
  index: number;
}

const SYMBOL_TO_CURRENCY: Record<string, string> = {
  '£': 'GBP',
  $: 'USD',
  '€': 'EUR',
  '¥': 'JPY',
  '₹': 'INR',
};

const CURRENCY_TO_SYMBOL: Record<string, string> = {
  GBP: '£',
  USD: '$',
  EUR: '€',
  JPY: '¥',
  INR: '₹',
};

const CURRENCY_CODES = ['GBP', 'USD', 'EUR', 'JPY', 'INR'];

// Matches symbol-prefixed amounts (£1,680 / £ 1,680.50) or code-prefixed amounts (GBP 1,680).
const MONEY_RE = new RegExp(
  `(?:(?<symbol>[£$€¥₹])\\s?(?<symNum>\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.(?<symDec>\\d{1,2}))?|\\b(?<code>${CURRENCY_CODES.join('|')})\\s?(?<codeNum>\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.(?<codeDec>\\d{1,2}))?\\b)`,
  'gi',
);

export function isSupportedCurrency(currency: string): boolean {
  return /^[A-Z]{3}$/.test(currency);
}

export function currencySymbol(currency: string): string {
  return CURRENCY_TO_SYMBOL[currency.toUpperCase()] ?? `${currency.toUpperCase()} `;
}

/** Round to 2 decimal places without accumulating float noise. Symmetric for negatives. */
export function roundMoney(value: number): number {
  if (!Number.isFinite(value)) return value;
  return Math.round((value + Math.sign(value) * Number.EPSILON) * 100) / 100;
}

/** Format an amount like £16,800 or £1,234.50. */
export function formatMoney(amount: number, currency = 'GBP'): string {
  if (!Number.isFinite(amount)) return '';
  const code = currency.toUpperCase();
  const symbol = CURRENCY_TO_SYMBOL[code];
  const negative = amount < 0;
  const abs = Math.abs(roundMoney(amount));
  const hasPence = Math.abs(abs - Math.round(abs)) > 1e-9;
  const fixed = abs.toFixed(hasPence ? 2 : 0);
  const [whole = '0', fraction] = fixed.split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const number = fraction ? `${grouped}.${fraction}` : grouped;
  const body = symbol ? `${symbol}${number}` : `${code} ${number}`;
  return negative ? `-${body}` : body;
}

/** Find the first currency amount in free text. */
export function findTextAmount(text: string): TextAmount | null {
  const input = String(text ?? '');
  MONEY_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MONEY_RE.exec(input)) !== null) {
    const groups = match.groups ?? {};
    const raw = match[0];
    let currency: string;
    let digits: string;
    let decimals: string | undefined;
    if (groups.symbol) {
      currency = SYMBOL_TO_CURRENCY[groups.symbol] ?? 'GBP';
      digits = groups.symNum ?? '';
      decimals = groups.symDec;
    } else {
      currency = (groups.code ?? 'GBP').toUpperCase();
      digits = groups.codeNum ?? '';
      decimals = groups.codeDec;
    }
    const amount = Number(`${digits.replace(/,/g, '')}${decimals ? `.${decimals}` : ''}`);
    if (!Number.isFinite(amount)) continue;
    return {
      amount: roundMoney(amount),
      currency,
      formatted: formatMoney(amount, currency),
      raw,
      index: match.index,
    };
  }
  return null;
}

/** Parse a Jira numeric amount field (number or numeric string). Returns null when unusable. */
export function parseAmountValue(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? roundMoney(value) : null;
  if (typeof value === 'string') {
    const cleaned = value.trim().replace(/[£$€¥₹,\s]/g, '');
    if (!/^-?\d+(?:\.\d+)?$/.test(cleaned)) return null;
    const parsed = Number(cleaned);
    return Number.isFinite(parsed) ? roundMoney(parsed) : null;
  }
  if (value && typeof value === 'object' && 'value' in (value as Record<string, unknown>)) {
    return parseAmountValue((value as Record<string, unknown>).value);
  }
  return null;
}

/** Compare two amounts at penny precision. */
export function amountsMatch(a: number, b: number): boolean {
  return Math.round(a * 100) === Math.round(b * 100);
}
