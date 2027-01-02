import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { BusinessSettingsPage } from './BusinessSettingsPage';

const apiMocks = vi.hoisted(() => ({
  getBusinessSettings: vi.fn(),
  updateBusinessSettings: vi.fn(),
  getTeacherNotificationPreferences: vi.fn(),
  updateTeacherNotificationPreferences: vi.fn(),
}));
vi.mock('../../utils/api', () => apiMocks);
describe('BusinessSettingsPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    apiMocks.getBusinessSettings.mockResolvedValue({
      workspaceId: 'workspace-1',
      defaultCurrency: 'USD',
      defaultLessonRateMinor: 0,
      defaultLessonDurationMinutes: 90,
      timezone: 'UTC',
      forecastHorizonDays: 45,
      noShowRateBasisPoints: 1000,
      cancellationRateBasisPoints: 500,
      topUpThreshold: 2,
      teacherDisplayName: null,
      updatedAt: null,
    });
    apiMocks.updateBusinessSettings.mockResolvedValue({
      workspaceId: 'workspace-1',
      defaultCurrency: 'USD',
      defaultLessonRateMinor: 4500,
      defaultLessonDurationMinutes: 90,
      timezone: 'Asia/Bangkok',
      forecastHorizonDays: 45,
      noShowRateBasisPoints: 1000,
      cancellationRateBasisPoints: 500,
      topUpThreshold: 2,
      teacherDisplayName: null,
      updatedAt: '2026-05-07T00:00:00.000Z',
    });
    apiMocks.getTeacherNotificationPreferences.mockResolvedValue({
      workspaceId: 'workspace-1',
      channel: 'email',
      recipientEmail: 'teacher@example.test',
      language: 'en',
      bookingEnabled: false,
      rescheduleEnabled: false,
      cancellationEnabled: false,
      deliveryAvailable: true,
      updatedAt: null,
    });
    apiMocks.updateTeacherNotificationPreferences.mockResolvedValue({
      workspaceId: 'workspace-1',
      channel: 'email',
      recipientEmail: 'teacher@example.test',
      language: 'ru',
      bookingEnabled: true,
      rescheduleEnabled: true,
      cancellationEnabled: false,
      deliveryAvailable: true,
      updatedAt: '2027-01-02T12:00:00.000Z',
    });
  });
  it('saves visible business defaults without exposing or resetting hidden correction fields', async () => {
    render(<BusinessSettingsPage />);
    expect(await screen.findByRole('heading', { name: 'Settings' })).toBeTruthy();
    expect(screen.queryByLabelText('Default lesson rate')).toBeNull();
    expect(screen.getByLabelText('Planning horizon (days)')).toBeTruthy();
    expect(screen.queryByLabelText('Default duration')).toBeNull();
    expect(screen.queryByLabelText('No-show correction %')).toBeNull();
    expect(screen.queryByLabelText('Cancellation correction %')).toBeNull();
    fireEvent.change(screen.getByLabelText('Tutor timezone'), {
      target: { value: 'Asia/Bangkok' },
    });
    fireEvent.change(screen.getByLabelText('Planning horizon (days)'), { target: { value: '60' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    await waitFor(() => {
      expect(apiMocks.updateBusinessSettings).toHaveBeenCalledWith({
        defaultCurrency: 'USD',
        timezone: 'Asia/Bangkok',
        forecastHorizonDays: 60,
        topUpThreshold: 2,
      });
    });
    expect(await screen.findByText('Business settings saved.')).toBeTruthy();
  });
  it('lets keyboard users dismiss and reopen contextual help without submitting settings', async () => {
    render(<BusinessSettingsPage />);
    const trigger = await screen.findByRole('button', { name: 'About timezone' });
    const hint = document.getElementById(trigger.getAttribute('aria-describedby')!)!;
    act(() => trigger.focus());
    expect(hint.hidden).toBe(false);
    fireEvent.keyDown(trigger, { key: 'Escape' });
    expect(hint.hidden).toBe(true);
    expect(document.activeElement).toBe(trigger);
    fireEvent.blur(trigger);
    fireEvent.focus(trigger);
    expect(hint.hidden).toBe(false);
    expect(apiMocks.updateBusinessSettings).not.toHaveBeenCalled();
  });

  it('keeps settings unavailable after a failed load until retry succeeds', async () => {
    apiMocks.getBusinessSettings
      .mockRejectedValueOnce(new Error('Settings unavailable'))
      .mockResolvedValueOnce({
        workspaceId: 'workspace-1',
        defaultCurrency: 'USD',
        defaultLessonRateMinor: 2750,
        defaultLessonDurationMinutes: 90,
        timezone: 'UTC',
        forecastHorizonDays: 45,
        noShowRateBasisPoints: 1000,
        cancellationRateBasisPoints: 500,
        topUpThreshold: 2,
        updatedAt: null,
      });
    render(<BusinessSettingsPage />);
    expect((await screen.findByRole('alert')).textContent).toContain('Settings unavailable');
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Save settings' })).toBeNull();
    expect(screen.queryByLabelText('Default currency')).toBeNull();
    expect(apiMocks.updateBusinessSettings).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('button', { name: 'Save settings' })).toBeTruthy();
    expect(screen.queryByLabelText('Default lesson rate')).toBeNull();
    expect(apiMocks.updateBusinessSettings).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    await waitFor(() => {
      expect(apiMocks.updateBusinessSettings).toHaveBeenCalledWith({
        defaultCurrency: 'USD',
        timezone: 'UTC',
        forecastHorizonDays: 45,
        topUpThreshold: 2,
      });
    });
  });
  it('faithfully renders a saved Vietnam alias without a first-option substitution', async () => {
    const settings = await apiMocks.getBusinessSettings();
    apiMocks.getBusinessSettings.mockResolvedValue({ ...settings, timezone: 'Asia/Saigon' });
    render(<BusinessSettingsPage />);
    const picker = (await screen.findByLabelText('Tutor timezone')) as HTMLSelectElement;
    expect(picker.value).toBe('Asia/Saigon');
    expect(picker.selectedOptions[0]?.textContent).toContain('Ho Chi Minh City (Asia) · UTC+07:00');
    expect(
      [...picker.options].filter((option) => option.textContent?.includes('Ho Chi Minh City')),
    ).toHaveLength(1);
    expect(screen.queryByText(/Controls all tutor dates/, { selector: 'p' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'About timezone' }));
    expect(
      screen.getByRole('button', { name: 'About timezone' }).getAttribute('aria-expanded'),
    ).toBe('true');
    expect(apiMocks.updateBusinessSettings).not.toHaveBeenCalled();
  });

  it('loads and saves teacher notification opt-ins in Business settings', async () => {
    render(<BusinessSettingsPage />);
    expect(await screen.findByRole('heading', { name: 'Notifications' })).toBeTruthy();
    expect(await screen.findByText('teacher@example.test')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('Learner books a lesson'));
    fireEvent.click(screen.getByLabelText('Learner reschedules a lesson or requests a late move'));
    fireEvent.change(screen.getByLabelText('Notification language'), { target: { value: 'ru' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save notifications' }));
    await waitFor(() => {
      expect(apiMocks.updateTeacherNotificationPreferences).toHaveBeenCalledWith({
        channel: 'email',
        language: 'ru',
        bookingEnabled: true,
        rescheduleEnabled: true,
        cancellationEnabled: false,
      });
    });
    expect(await screen.findByText('Notification preferences saved.')).toBeTruthy();
  });
  it('previews Telegram and email learner notifications with synthetic teacher display name, localization, escaping, and empty fallback', async () => {
    apiMocks.updateBusinessSettings
      .mockResolvedValueOnce({
        workspaceId: 'workspace-1',
        defaultCurrency: 'USD',
        defaultLessonRateMinor: 0,
        defaultLessonDurationMinutes: 90,
        timezone: 'UTC',
        forecastHorizonDays: 45,
        noShowRateBasisPoints: 1000,
        cancellationRateBasisPoints: 500,
        topUpThreshold: 2,
        teacherDisplayName: 'Ольга Смирнова <Tutor & Co>',
        updatedAt: '2027-01-02T12:00:00.000Z',
      })
      .mockResolvedValueOnce({
        workspaceId: 'workspace-1',
        defaultCurrency: 'USD',
        defaultLessonRateMinor: 0,
        defaultLessonDurationMinutes: 90,
        timezone: 'UTC',
        forecastHorizonDays: 45,
        noShowRateBasisPoints: 1000,
        cancellationRateBasisPoints: 500,
        topUpThreshold: 2,
        teacherDisplayName: null,
        updatedAt: '2027-01-02T12:01:00.000Z',
      });

    render(<BusinessSettingsPage />);
    const nameInput = (await screen.findByLabelText(
      'Notification display name',
    )) as HTMLInputElement;
    const preview = screen.getByLabelText('Learner notification preview');

    // Empty fallback before entering a name
    expect(preview.textContent).toContain('Lesson booked');
    expect(preview.textContent).not.toContain('Teacher:');

    // Enter synthetic name with HTML special chars
    fireEvent.change(nameInput, {
      target: { value: '  Ольга   Смирнова <Tutor & Co>  ' },
    });
    expect(preview.textContent).toContain('Teacher: Ольга Смирнова <Tutor & Co>');
    expect(preview.textContent).toContain('Lesson booked — Ольга Смирнова <Tutor & Co>');
    expect(preview.querySelector('tutor')).toBeNull();

    // Switch preview language to Russian without submitting settings
    fireEvent.click(screen.getByRole('button', { name: 'Русский' }));
    expect(preview.textContent).toContain('Преподаватель: Ольга Смирнова <Tutor & Co>');
    expect(preview.textContent).toContain(
      'Урок добавлен в расписание — Ольга Смирнова <Tutor & Co>',
    );
    expect(apiMocks.updateBusinessSettings).not.toHaveBeenCalled();

    // Save normalized name
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    await waitFor(() => {
      expect(apiMocks.updateBusinessSettings).toHaveBeenCalledWith({
        defaultCurrency: 'USD',
        timezone: 'UTC',
        forecastHorizonDays: 45,
        topUpThreshold: 2,
        teacherDisplayName: 'Ольга Смирнова <Tutor & Co>',
      });
    });

    // Clear name -> fallback restored and null saved
    fireEvent.change(nameInput, { target: { value: '   ' } });
    expect(preview.textContent).not.toContain('Преподаватель:');
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    await waitFor(() => {
      expect(apiMocks.updateBusinessSettings).toHaveBeenLastCalledWith({
        defaultCurrency: 'USD',
        timezone: 'UTC',
        forecastHorizonDays: 45,
        topUpThreshold: 2,
        teacherDisplayName: null,
      });
    });
  });
  it('omits teacherDisplayName when saving unrelated fields so an older tab cannot resurrect a cleared name', async () => {
    apiMocks.getBusinessSettings.mockResolvedValueOnce({
      workspaceId: 'workspace-1',
      defaultCurrency: 'USD',
      defaultLessonRateMinor: 0,
      defaultLessonDurationMinutes: 90,
      timezone: 'UTC',
      forecastHorizonDays: 45,
      noShowRateBasisPoints: 1000,
      cancellationRateBasisPoints: 500,
      topUpThreshold: 2,
      teacherDisplayName: 'Old Saved Name',
      updatedAt: '2027-01-02T10:00:00.000Z',
    });
    apiMocks.updateBusinessSettings.mockResolvedValueOnce({
      workspaceId: 'workspace-1',
      defaultCurrency: 'USD',
      defaultLessonRateMinor: 0,
      defaultLessonDurationMinutes: 90,
      timezone: 'Asia/Bangkok',
      forecastHorizonDays: 45,
      noShowRateBasisPoints: 1000,
      cancellationRateBasisPoints: 500,
      topUpThreshold: 2,
      teacherDisplayName: null,
      updatedAt: '2027-01-02T12:05:00.000Z',
    });

    render(<BusinessSettingsPage />);
    expect(
      ((await screen.findByLabelText('Notification display name')) as HTMLInputElement).value,
    ).toBe('Old Saved Name');
    fireEvent.change(screen.getByLabelText('Tutor timezone'), {
      target: { value: 'Asia/Bangkok' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));

    await waitFor(() => {
      expect(apiMocks.updateBusinessSettings).toHaveBeenCalledWith({
        defaultCurrency: 'USD',
        timezone: 'Asia/Bangkok',
        forecastHorizonDays: 45,
        topUpThreshold: 2,
      });
    });
    expect((screen.getByLabelText('Notification display name') as HTMLInputElement).value).toBe('');
  });
});
