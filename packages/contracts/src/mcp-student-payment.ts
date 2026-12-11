import { z } from 'zod';

import {
  isRepresentableStudentPayment,
  parseStudentPaymentAmount,
  studentCreditPackageSizeSchema,
  studentPaymentAmountMinorSchema,
  studentPaymentCurrencySchema,
  studentPaymentReferenceSchema,
} from './student-payment.js';

export const mcpPaymentPreviewInputSchema = z
  .object({
    requestId: z.uuid().describe('Generate once for this proposal. Reuse it on timeout or retry.'),
    studentId: z.uuid().describe('Exact learner ID, resolved in the connected workspace.'),
    amount: z
      .string()
      .trim()
      .max(36)
      .regex(/^\d+(?:\.\d+)?$/)
      .describe(
        'Exact amount in major currency units as a decimal string, for example "12000" VND.',
      ),
    currency: studentPaymentCurrencySchema,
    receiptReference: studentPaymentReferenceSchema.describe(
      'Stable reference supplied by the tutor for this receipt. Reuse it in Business and on retry.',
    ),
    receivedOn: z.iso
      .date()
      .refine((value) => !value.startsWith('0000-'), { message: 'A positive year is required' })
      .describe('Explicit receipt date in the workspace timezone.'),
    credits: studentCreditPackageSizeSchema
      .nullable()
      .describe('Package size, or null for cash only.'),
  })
  .strict()
  .refine(
    (value) => {
      const amount = parseStudentPaymentAmount(value.amount);
      return amount !== null && isRepresentableStudentPayment(amount, value.currency);
    },
    {
      path: ['amount'],
      message: 'Amount must be exact in the supported currency and fit the ESL ledger',
    },
  );

export const mcpPaymentPreviewSchema = z
  .object({
    workspace: z.string(),
    studentId: z.uuid(),
    learner: z.string(),
    amountMinor: studentPaymentAmountMinorSchema.describe('ESL ledger amount in hundredths.'),
    amountDisplay: z.string().describe('Display this exact amount in the preview.'),
    currency: studentPaymentCurrencySchema,
    receiptReference: studentPaymentReferenceSchema,
    receivedOn: z.iso.date(),
    timezone: z.string(),
    credits: studentCreditPackageSizeSchema.nullable(),
    expiresAt: z.iso.datetime(),
    confirmationUrl: z.url(),
  })
  .strict();

export type McpPaymentPreviewInput = z.infer<typeof mcpPaymentPreviewInputSchema>;
