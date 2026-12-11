import { z } from 'zod';

import {
  studentCreditPackageSizeSchema,
  studentPaymentAmountMinorSchema,
  studentPaymentCurrencySchema,
} from './student-payment.js';

const currencies = new Set(Intl.supportedValuesOf('currency'));

export const mcpPaymentPreviewInputSchema = z
  .object({
    requestId: z.uuid().describe('Generate once for this proposal. Reuse it on timeout or retry.'),
    studentId: z.uuid().describe('Exact learner ID, resolved in the connected workspace.'),
    amountMinor: studentPaymentAmountMinorSchema
      .max(2147483647)
      .describe('Amount received in currency minor units.'),
    currency: studentPaymentCurrencySchema.refine((value) => currencies.has(value), {
      message: 'A supported currency code is required',
    }),
    receivedOn: z.iso
      .date()
      .refine((value) => !value.startsWith('0000-'), { message: 'A positive year is required' })
      .describe('Explicit receipt date in the workspace timezone.'),
    credits: studentCreditPackageSizeSchema
      .nullable()
      .describe('Package size, or null for cash only.'),
  })
  .strict();

export const mcpPaymentPreviewSchema = z
  .object({
    workspace: z.string(),
    studentId: z.uuid(),
    learner: z.string(),
    amountMinor: studentPaymentAmountMinorSchema,
    currency: studentPaymentCurrencySchema,
    receivedOn: z.iso.date(),
    timezone: z.string(),
    credits: studentCreditPackageSizeSchema.nullable(),
    expiresAt: z.iso.datetime(),
    confirmationUrl: z.url(),
  })
  .strict();

export type McpPaymentPreviewInput = z.infer<typeof mcpPaymentPreviewInputSchema>;
