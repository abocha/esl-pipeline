import { z } from 'zod';

/** Calendar scheduling v1: provider owns recurrence after creation. */
export const calendarSlotSchema = z
  .object({
    kind: z.enum(['one_off', 'weekly']),
    startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    localTime: z.string().regex(/^\d{2}:\d{2}$/),
    weekday: z.number().int().min(0).max(6).optional(),
    durationMinutes: z.number().int().min(1).max(1440),
    endDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional(),
  })
  .strict()
  .superRefine((slot, ctx) => {
    if (slot.kind === 'weekly' && slot.weekday === undefined)
      ctx.addIssue({ code: 'custom', message: 'Weekly slots require a weekday' });
    if (slot.endDate && (slot.kind !== 'weekly' || slot.endDate < slot.startDate))
      ctx.addIssue({ code: 'custom', message: 'Invalid series end date' });
  });
export const calendarSetupRequestSchema = z
  .object({
    title: z.string().trim().min(1).max(200),
    timezone: z.string().min(1).max(100),
    sendInvitation: z.boolean().optional(),
    slots: z.array(calendarSlotSchema).min(1).max(20),
    overlapConfirmation: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
  })
  .strict();
export type CalendarSlotDto = z.infer<typeof calendarSlotSchema>;
export type CalendarSetupRequestDto = z.infer<typeof calendarSetupRequestSchema>;
export interface CalendarLearnerBookingConflictDto {
  slotIndex: number;
  slotStartsAt: string;
  slotEndsAt: string;
  bookingKind: 'confirmed' | 'in_flight';
  bookingStartsAt: string;
  bookingEndsAt: string;
  studentName: string;
}
export interface CalendarLearnerBookingConflictResponseDto {
  error: 'learner_booking_conflict';
  confirmationToken: string;
  conflicts: CalendarLearnerBookingConflictDto[];
}
export type CalendarOperationState =
  | 'pending'
  | 'running'
  | 'retry_wait'
  | 'succeeded'
  | 'needs_review'
  | 'superseded';
export interface CalendarOperationDto {
  id: string;
  parentId: string | null;
  kind: 'setup' | 'create' | 'bind' | 'sync' | 'refresh' | 'cancel_lesson' | 'move_lesson';
  state: CalendarOperationState;
  errorCode: string | null;
  slotIndex: number | null;
  eventUrl: string | null;
  lessonId?: string;
  studentId?: string;
}
export interface CalendarSetupDto {
  id: string;
  operations: CalendarOperationDto[];
}
export interface CalendarIssueDto {
  id: string;
  studentName: string;
  kind: 'lesson' | 'one_off' | 'series';
  startsAt: string | null;
  errorCode: string;
  eventUrl: string | null;
  studentId?: string;
  historical?: boolean;
  reviewVersion?: string;
  details?: {
    startsAt?: string;
    durationMinutes?: number;
    timezone?: string;
    title?: string | null;
  };
  lesson?: {
    status: string;
    consumesCredit: boolean;
    durationMinutes: number;
    timezone: string;
    title: string | null;
  };
}
export interface CalendarSchedulingStatusDto {
  state: 'disconnected' | 'reconnect_required' | 'syncing' | 'synced' | 'needs_attention';
  connectionId: string | null;
  calendarName: string | null;
  googleEmail: string | null;
  lastSyncedAt: string | null;
  lastAppliedAt?: string | null;
  errorCode: string | null;
  operations: CalendarOperationDto[];
  issues?: { items: CalendarIssueDto[]; hasMore: boolean };
}
export interface CalendarUnlinkedEventDto {
  id: string;
  title: string;
  startsAt: string | null;
  recurring: boolean;
  eventUrl: string | null;
}
export interface CalendarUnlinkedEventsPageDto {
  events: CalendarUnlinkedEventDto[];
  nextPageToken: string | null;
}
export interface CalendarLessonLinkDto {
  eventUrl: string | null;
  state: 'linked' | 'needs_attention';
  errorCode: string | null;
}
/** Restricted owner/admin review, separate from ordinary operation/status responses. */
export interface CalendarOperationReviewDto {
  id: string;
  requestHash: string;
  title: string;
  startsAt: string;
  endsAt: string;
  timezone: string;
  recurrence: string[];
  invitationRecipient: string | null;
}
