import { z } from 'zod';

export function studentSearchKey(name: string): string {
  return name.trim().replaceAll(/\s+/g, ' ').normalize('NFC').toLowerCase();
}

export interface StudentSearchOption {
  id: string;
  name: string;
  originalName?: string;
  aliases?: string[];
}

/** Rank a learner once even when several of their names match. */
export function studentMatchRank(student: StudentSearchOption, key: string): number {
  let best = Infinity;
  for (const label of [student.name, student.originalName, ...(student.aliases ?? [])]) {
    if (!label) continue;
    const value = studentSearchKey(label);
    if (value === key) return 0;
    if (value.startsWith(key)) best = 1;
    else if (value.includes(key)) best = Math.min(best, 2);
  }
  return best;
}

const label = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[^\p{Cc}]+$/u)
  .transform((value) => value.replaceAll(/\s+/g, ' ').normalize('NFC'));

export const studentSettingsSchema = z
  .object({
    displayName: label,
    aliases: z
      .array(label)
      .max(10)
      .refine(
        (values) => new Set(values.map(studentSearchKey)).size === values.length,
        'Use distinct aliases.',
      ),
  })
  .strict();

export type StudentSettings = z.infer<typeof studentSettingsSchema>;

// Original names predate the editor's length limit. Compare the actual values shown.
export const updateStudentSettingsSchema = studentSettingsSchema.extend({
  expected: z.object({ displayName: z.string(), aliases: z.array(z.string()) }).strict(),
});
export type UpdateStudentSettings = z.infer<typeof updateStudentSettingsSchema>;

export function sameStudentSettings(current: StudentSettings, expected: StudentSettings): boolean {
  return (
    current.displayName === expected.displayName &&
    current.aliases.length === expected.aliases.length &&
    current.aliases.every((alias, index) => alias === expected.aliases[index])
  );
}

export interface StudentLifetimeTotals {
  completedLessons: number;
  payments: { currency: string; amountMinor: number }[];
}
