import { z } from 'zod';

export const studentPaymentAmountMinorSchema = z.number().int().positive();
export const studentPaymentCurrencySchema = z
  .string()
  .trim()
  .regex(/^[A-Z]{3}$/);
export const studentCreditPackageSizeSchema = z.number().int().positive().max(500);
export const STUDENT_PAYMENT_AMOUNT_LIMIT = 2_147_483_647;
export const studentPaymentReferenceSchema = z
  .string()
  .trim()
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,79}$/,
    'Use a receipt reference of up to 80 letters, digits, dots, underscores, colons, slashes or hyphens',
  );

const currencies = new Set(Intl.supportedValuesOf('currency'));

/** Convert an exact decimal amount to the ledger's hundredths, without rounding. */
export function parseStudentPaymentAmount(value: string): number | null {
  const decimal = value.trim();
  if (!/^(?:\d+(?:[.,]\d*)?|[.,]\d+)$/.test(decimal)) return null;
  const [whole, fraction = ''] = decimal.split(/[.,]/);
  if (/[1-9]/.test(fraction.slice(2))) return null;
  const amount = Number(whole) * 100 + Number(fraction.slice(0, 2).padEnd(2, '0'));
  return amount > 0 && amount <= STUDENT_PAYMENT_AMOUNT_LIMIT ? amount : null;
}

export function isRepresentableStudentPayment(amount: number, currency: string): boolean {
  if (
    !Number.isInteger(amount) ||
    amount <= 0 ||
    amount > STUDENT_PAYMENT_AMOUNT_LIMIT ||
    !currencies.has(currency)
  )
    return false;
  const { maximumFractionDigits = 2 } = new Intl.NumberFormat('en', {
    style: 'currency',
    currency,
  }).resolvedOptions();
  return amount % 10 ** Math.max(0, 2 - maximumFractionDigits) === 0;
}

export function formatStudentPaymentAmount(amountMinor: number, currency: string): string {
  return `${currency} ${(amountMinor / 100).toLocaleString('en-US', {
    maximumFractionDigits: 2,
    minimumFractionDigits: 2,
  })}`;
}
