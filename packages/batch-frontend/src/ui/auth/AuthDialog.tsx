import { ArrowRight, Eye, EyeOff, X } from 'lucide-react';
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { useAuth } from '../../context/AuthContext';
import { LegalLinks } from '../LegalLinks';

import './AuthDialog.css';

export type AuthMode = 'login' | 'register';

const PASSWORD_REQUIREMENT =
  'Use at least 8 characters. Spaces are okay; no symbols or numbers are required.';

interface AuthDialogProps {
  mode: AuthMode;
  modal?: boolean;
  continuing?: boolean;
  inviteToken?: string | null;
  onClose: () => void;
  onSwitchMode: (mode: AuthMode) => void;
  onRegistered?: (email: string) => void;
}

export const AuthDialog: React.FC<AuthDialogProps> = ({
  mode,
  modal = false,
  continuing = false,
  inviteToken = null,
  onClose,
  onSwitchMode,
  onRegistered,
}) => {
  const { login, register } = useAuth();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const previousInvite = useRef(inviteToken);
  useLayoutEffect(() => {
    if (previousInvite.current !== inviteToken) {
      setEmail('');
      previousInvite.current = inviteToken;
    }
    setError(null);
    setPassword('');
    setConfirmPassword('');
    setShowPassword(false);
    if (modal) {
      previousFocusRef.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      document.body.classList.add('dialog-open');
    }
    const target = mode === 'register' && !inviteToken ? '.access-join button' : 'input';
    dialogRef.current?.querySelector<HTMLElement>(target)?.focus();
    return () => {
      if (!modal) return;
      document.body.classList.remove('dialog-open');
      previousFocusRef.current?.focus();
      previousFocusRef.current = null;
    };
  }, [mode, modal, inviteToken]);

  const handleSubmit = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      if (isLoading) return;
      setError(null);

      if (mode === 'register' && password !== confirmPassword) {
        setError('Passwords do not match');
        return;
      }

      if (mode === 'register' && !inviteToken) {
        setError('Open the invitation link from your email to create an account.');
        return;
      }

      if (mode === 'register' && password.length < 8) {
        setError('Use at least 8 characters.');
        return;
      }

      setIsLoading(true);
      try {
        if (mode === 'login') {
          await login(email, password);
          onClose();
        } else {
          await register(email, password, 'user', inviteToken ?? undefined);
          onRegistered?.(email);
          onClose();
        }
      } catch (error_: unknown) {
        if (previousInvite.current !== inviteToken) return;
        const message = error_ instanceof Error ? error_.message : 'Something went wrong';
        setError(message);
      } finally {
        setIsLoading(false);
      }
    },
    [
      isLoading,
      mode,
      email,
      password,
      confirmPassword,
      inviteToken,
      login,
      register,
      onClose,
      onRegistered,
    ],
  );

  useEffect(() => {
    if (!modal) return;
    const handleDialogKeys = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isLoading) {
        onClose();
        return;
      }

      if (e.key !== 'Tab' || !dialogRef.current) {
        return;
      }

      const focusable = Array.from(
        dialogRef.current.querySelectorAll<HTMLElement>(
          'button:not(:disabled), input:not(:disabled), [href], select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter(
        (element) =>
          !element.hasAttribute('hidden') && element.getAttribute('aria-hidden') !== 'true',
      );

      if (focusable.length === 0) {
        e.preventDefault();
        dialogRef.current.focus();
        return;
      }

      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;

      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', handleDialogKeys, true);
    return () => document.removeEventListener('keydown', handleDialogKeys, true);
  }, [modal, isLoading, onClose]);

  const registering = mode === 'register';
  const card = (
    <div
      ref={dialogRef}
      className="tutor-access"
      role={modal ? 'dialog' : undefined}
      aria-modal={modal || undefined}
      aria-labelledby={modal ? 'auth-title' : undefined}
      tabIndex={-1}
    >
      {modal && (
        <button
          type="button"
          className="access-close"
          disabled={isLoading}
          onClick={onClose}
          aria-label="Close dialog"
        >
          <X size={20} />
        </button>
      )}
      <div className="access-brand">
        <img src={`${import.meta.env.BASE_URL}favicon.svg`} alt="" width={32} height={32} />
        ESL Pipeline
      </div>
      <h1 id="auth-title">{registering ? 'Create account' : 'Tutor sign in'}</h1>
      {!registering && continuing && <p>Sign in to review the access request.</p>}
      {registering && (
        <p>
          {inviteToken
            ? 'Use the email address on your tutor invitation.'
            : 'Open the invitation link from your email to create an account.'}
        </p>
      )}
      {(!registering || inviteToken) && (
        <form onSubmit={(e) => void handleSubmit(e)} aria-busy={isLoading}>
          <label>
            Email
            <input
              id="tutor-email"
              type="email"
              autoComplete="email"
              value={email}
              readOnly={isLoading}
              onChange={(e) => setEmail(e.target.value)}
              required
            />
          </label>
          <div>
            <label htmlFor="password">Password</label>
            <div className="access-password">
              <input
                id="password"
                type={showPassword ? 'text' : 'password'}
                autoComplete={registering ? 'new-password' : 'current-password'}
                aria-describedby={registering ? 'password-rule' : undefined}
                value={password}
                readOnly={isLoading}
                onChange={(e) => setPassword(e.target.value)}
                required
              />
              <button
                type="button"
                aria-label={showPassword ? 'Hide password' : 'Show password'}
                onClick={() => setShowPassword(!showPassword)}
              >
                {showPassword ? <EyeOff size={19} /> : <Eye size={19} />}
              </button>
            </div>
            {registering && <p id="password-rule">{PASSWORD_REQUIREMENT}</p>}
          </div>
          {registering && (
            <label>
              Confirm password
              <input
                id="confirm-password"
                type={showPassword ? 'text' : 'password'}
                autoComplete="new-password"
                value={confirmPassword}
                readOnly={isLoading}
                onChange={(e) => setConfirmPassword(e.target.value)}
                required
              />
            </label>
          )}
          {error && <p role="alert">{error}</p>}
          <button type="submit" disabled={isLoading}>
            <span aria-live="polite">
              {isLoading
                ? registering
                  ? 'Creating account…'
                  : 'Signing in…'
                : registering
                  ? 'Create account'
                  : 'Sign in'}
            </span>
            {!isLoading && <ArrowRight size={18} aria-hidden="true" />}
          </button>
        </form>
      )}
      <div className="access-join">
        {registering || inviteToken ? (
          <>
            {registering ? 'Already have an account?' : 'Have an invitation?'}{' '}
            <button
              type="button"
              disabled={isLoading}
              onClick={() => onSwitchMode(registering ? 'login' : 'register')}
            >
              {registering ? 'Sign in' : 'Create account'}
            </button>
          </>
        ) : (
          <>
            <strong>New tutor?</strong> Open the invitation link in your email to create an account.
          </>
        )}
      </div>
      <LegalLinks />
    </div>
  );
  return modal ? (
    <div
      className="access-overlay"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isLoading) onClose();
      }}
    >
      {card}
    </div>
  ) : (
    card
  );
};
