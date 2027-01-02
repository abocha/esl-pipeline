import { z } from 'zod';

export const teacherNotificationChannelSchema = z.enum(['email']);
export const teacherNotificationLanguageSchema = z.enum(['ru', 'en']);

export type TeacherNotificationChannel = z.infer<typeof teacherNotificationChannelSchema>;
export type TeacherNotificationLanguage = z.infer<typeof teacherNotificationLanguageSchema>;

export const updateTeacherNotificationPreferencesSchema = z
  .strictObject({
    channel: teacherNotificationChannelSchema.optional(),
    language: teacherNotificationLanguageSchema.optional(),
    bookingEnabled: z.boolean().optional(),
    rescheduleEnabled: z.boolean().optional(),
    cancellationEnabled: z.boolean().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, {
    message: 'At least one notification preference must be provided',
  });

export type UpdateTeacherNotificationPreferencesRequest = z.infer<
  typeof updateTeacherNotificationPreferencesSchema
>;

export interface TeacherNotificationPreferencesDto {
  workspaceId: string;
  channel: TeacherNotificationChannel;
  recipientEmail: string;
  language: TeacherNotificationLanguage;
  bookingEnabled: boolean;
  rescheduleEnabled: boolean;
  cancellationEnabled: boolean;
  deliveryAvailable: boolean;
  updatedAt: string | null;
}
