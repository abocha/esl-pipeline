import React, { useCallback, useEffect, useRef, useState } from 'react';

import type { TeacherNotificationLanguage } from '@esl-pipeline/contracts';

import {
  getTeacherNotificationPreferences,
  type TeacherNotificationPreferences,
  updateTeacherNotificationPreferences,
} from '../../utils/api';
import { LoadingPlaceholder } from '../system/LoadingPlaceholder';

export const TeacherNotificationSettings: React.FC = () => {
  const [prefs, setPrefs] = useState<TeacherNotificationPreferences | null>(null);
  const [form, setForm] = useState({
    bookingEnabled: false,
    rescheduleEnabled: false,
    cancellationEnabled: false,
    language: 'en' as TeacherNotificationLanguage,
  });
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const mounted = useRef(true);

  const loadPreferences = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const next = await getTeacherNotificationPreferences();
      if (!mounted.current) return;
      setPrefs(next);
      setForm({
        bookingEnabled: next.bookingEnabled,
        rescheduleEnabled: next.rescheduleEnabled,
        cancellationEnabled: next.cancellationEnabled,
        language: next.language,
      });
    } catch (loadError: unknown) {
      if (mounted.current) {
        setError(
          loadError instanceof Error
            ? loadError.message
            : 'Unable to load notification preferences.',
        );
      }
    } finally {
      if (mounted.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    void loadPreferences();
    return () => {
      mounted.current = false;
    };
  }, [loadPreferences]);

  return (
    <article className="business-panel business-panel-wide" aria-label="Teacher notifications">
      <header className="business-agenda-heading">
        <h2>Notifications</h2>
      </header>
      {loading ? (
        <LoadingPlaceholder label="Loading notification preferences" kind="form" />
      ) : !prefs ? (
        <div className="business-empty">
          <p className="business-dashboard-error" role="alert">
            {error ?? 'Unable to load notification preferences.'}
          </p>
          <button type="button" onClick={() => void loadPreferences()}>
            Retry notifications
          </button>
        </div>
      ) : (
        <form
          className="business-settings-form business-notifications-form"
          onSubmit={(event) => {
            event.preventDefault();
            setSaving(true);
            setError(null);
            setSuccess(null);
            void updateTeacherNotificationPreferences({
              channel: 'email',
              language: form.language,
              bookingEnabled: form.bookingEnabled,
              rescheduleEnabled: form.rescheduleEnabled,
              cancellationEnabled: form.cancellationEnabled,
            })
              .then((saved) => {
                if (!mounted.current) return;
                setPrefs(saved);
                setForm({
                  bookingEnabled: saved.bookingEnabled,
                  rescheduleEnabled: saved.rescheduleEnabled,
                  cancellationEnabled: saved.cancellationEnabled,
                  language: saved.language,
                });
                setSuccess('Notification preferences saved.');
              })
              .catch((saveError: unknown) => {
                if (!mounted.current) return;
                setError(
                  saveError instanceof Error
                    ? saveError.message
                    : 'Unable to save notification preferences.',
                );
              })
              .finally(() => {
                if (mounted.current) setSaving(false);
              });
          }}
        >
          {error ? (
            <p className="business-dashboard-error business-notification-span" role="alert">
              {error}
            </p>
          ) : null}
          <div className="business-setting business-notification-span">
            <span className="business-notification-destination">
              Email: <strong>{prefs.recipientEmail}</strong>
            </span>
            {!prefs.deliveryAvailable ? (
              <p className="business-notification-note" role="status">
                Email delivery is not configured in this environment.
              </p>
            ) : null}
          </div>
          <fieldset className="business-notification-list business-notification-span">
            <legend>Learner schedule events</legend>
            <label className="business-notification-toggle">
              <input
                type="checkbox"
                checked={form.bookingEnabled}
                onChange={(event) => setForm({ ...form, bookingEnabled: event.target.checked })}
              />
              <span>Learner books a lesson</span>
            </label>
            <label className="business-notification-toggle">
              <input
                type="checkbox"
                checked={form.rescheduleEnabled}
                onChange={(event) => setForm({ ...form, rescheduleEnabled: event.target.checked })}
              />
              <span>Learner reschedules a lesson or requests a late move</span>
            </label>
            <label className="business-notification-toggle">
              <input
                type="checkbox"
                checked={form.cancellationEnabled}
                onChange={(event) =>
                  setForm({ ...form, cancellationEnabled: event.target.checked })
                }
              />
              <span>Learner cancels a lesson or requests a late cancellation</span>
            </label>
          </fieldset>
          <div className="business-setting">
            <label htmlFor="teacher-notification-language">Notification language</label>
            <select
              id="teacher-notification-language"
              value={form.language}
              onChange={(event) =>
                setForm({
                  ...form,
                  language: event.target.value === 'ru' ? 'ru' : 'en',
                })
              }
            >
              <option value="en">English</option>
              <option value="ru">Русский</option>
            </select>
          </div>
          <div className="business-settings-actions">
            <button type="submit" className="business-primary-button" disabled={saving}>
              {saving ? 'Saving...' : 'Save notifications'}
            </button>
            <p className="business-dashboard-success" role="status">
              {success}
            </p>
          </div>
        </form>
      )}
    </article>
  );
};
