import { z } from 'zod';

const language = z.enum(['ru', 'en']);
const timeZone = z
  .string()
  .max(100)
  .refine((value) => {
    if (!/^[A-Za-z_][A-Za-z0-9_+/-]*$/.test(value)) return false;
    try {
      new Intl.DateTimeFormat('en', { timeZone: value });
      return true;
    } catch {
      return false;
    }
  })
  .nullable();

export const learnerNoticePreferencesPatch = z
  .strictObject({
    language: language.optional(),
    timeZone: timeZone.optional(),
    detailed: z.boolean().optional(),
  })
  .refine((value) => Object.keys(value).length > 0);

export type LearnerNoticePreferencesPatch = z.infer<typeof learnerNoticePreferencesPatch>;
export type LearnerNoticePreferences = Required<LearnerNoticePreferencesPatch> & {
  detailsAvailable: boolean;
};
