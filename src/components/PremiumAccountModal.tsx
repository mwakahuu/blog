import React, { useState } from 'react';
import { X } from 'lucide-react';
import {
  ApiRequestError,
  loginAccount,
  registerAccount,
} from '../contentStore';

type AccountUser = { username: string };
type Mode = 'choice' | 'register' | 'login';

interface PremiumAccountModalProps {
  onClose: () => void;
  onAuthenticated: (account: AccountUser) => void | Promise<void>;
  accountError?: string;
}

export const PremiumAccountModal: React.FC<PremiumAccountModalProps> = ({
  onClose,
  onAuthenticated,
  accountError,
}) => {
  const [mode, setMode] = useState<Mode>('choice');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError('');
    setMessage('');
    const trimmedUsername = username.trim();
    if (mode === 'register' && password !== confirmPassword) {
      setError('Passwords do not match.');
      return;
    }

    setSubmitting(true);
    try {
      if (mode === 'register') {
        const result = await registerAccount(trimmedUsername, password, confirmPassword);
        setMessage(result.message);
        setPassword('');
        setConfirmPassword('');
        setMode('login');
        return;
      }
      const account = await loginAccount(trimmedUsername, password);
      await onAuthenticated({ username: account.username });
      onClose();
    } catch (requestError) {
      setError(requestError instanceof ApiRequestError
        ? requestError.message
        : 'Unable to continue right now. Please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="catalog-video-modal-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !submitting) onClose();
      }}
    >
      <section
        className="catalog-video-purchase-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="premium-account-title"
      >
        <button
          type="button"
          className="catalog-video-modal-close"
          aria-label="Close account dialog"
          onClick={onClose}
          disabled={submitting}
        >
          <X size={20} />
        </button>
        <h2 id="premium-account-title">
          {mode === 'choice' ? 'Join Wakubwa' : mode === 'register' ? 'Create your account' : 'Log in'}
        </h2>
        {mode === 'choice' ? (
          <>
            <p>Join Wakubwa to unlock premium content.</p>
            {accountError && <p className="catalog-video-payment-error" role="alert">{accountError}</p>}
            <div className="catalog-video-auth-actions">
              <button type="button" onClick={() => { setError(''); setMessage(''); setMode('register'); }}>
                Create Account
              </button>
              <button type="button" onClick={() => { setError(''); setMessage(''); setMode('login'); }}>
                Already Have an Account? Login
              </button>
            </div>
          </>
        ) : (
          <>
            <p>{mode === 'register' ? 'Create a username and password to continue.' : 'Log in to continue to premium access.'}</p>
            {accountError && <p className="catalog-video-payment-error" role="alert">{accountError}</p>}
            {message && <div className="catalog-video-auth-message" role="status">{message}</div>}
            <form className="catalog-video-auth-form" onSubmit={(event) => void handleSubmit(event)}>
              <label htmlFor="premium-account-username">Username</label>
              <input
                id="premium-account-username"
                name="username"
                type="text"
                autoComplete="username"
                minLength={4}
                maxLength={32}
                required
                placeholder="joker33"
                value={username}
                onChange={(event) => setUsername(event.target.value)}
                disabled={submitting}
              />
              <label htmlFor="premium-account-password">Password</label>
              <input
                id="premium-account-password"
                name="password"
                type="password"
                autoComplete={mode === 'register' ? 'new-password' : 'current-password'}
                minLength={mode === 'register' ? 4 : undefined}
                maxLength={mode === 'register' ? 10 : undefined}
                required
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                disabled={submitting}
              />
              {mode === 'register' && (
                <>
                  <label htmlFor="premium-account-confirm-password">Confirm Password</label>
                  <input
                    id="premium-account-confirm-password"
                    name="confirmPassword"
                    type="password"
                    autoComplete="new-password"
                    minLength={4}
                    maxLength={10}
                    required
                    value={confirmPassword}
                    onChange={(event) => setConfirmPassword(event.target.value)}
                    disabled={submitting}
                  />
                </>
              )}
              {mode === 'register' && (
                <small>Usernames are 4–32 characters, start with a letter or number, and use letters, numbers, dots, underscores, or hyphens. Passwords can be 4–10 characters and may use any characters.</small>
              )}
              {error && <p className="catalog-video-payment-error" role="alert">{error}</p>}
              <button type="submit" disabled={submitting}>
                {submitting ? 'Please wait…' : mode === 'register' ? 'Create Account' : 'Login'}
              </button>
            </form>
            <button
              type="button"
              className="catalog-video-auth-back"
              onClick={() => { setError(''); setMessage(''); setMode(mode === 'register' ? 'login' : 'register'); }}
              disabled={submitting}
            >
              {mode === 'register' ? 'Already have an account? Login' : 'Need an account? Create one'}
            </button>
          </>
        )}
      </section>
    </div>
  );
};
