import { z } from 'zod';

export const studentPaymentAmountMinorSchema = z.number().int().positive();
export const studentPaymentCurrencySchema = z
  .string()
  .trim()
  .regex(/^[A-Z]{3}$/);
export const studentCreditPackageSizeSchema = z.number().int().positive().max(500);
