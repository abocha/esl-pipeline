import { OAuth2Client } from 'google-auth-library';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  StudentGoogleIdentityError,
  StudentGoogleSignIn,
} from '../src/infrastructure/student-google-sign-in.js';

describe('student sign-in Google identity adapter', () => {
  const config = {
    clientId: 'student-portal-audience',
    clientSecret: 'test-secret',
    redirectUri: 'https://learner.eslpipeline.com/api/student/auth/google/callback',
  };
  const identity = {
    sub: 'google-account-123',
    email: 'learner@gmail.com',
    email_verified: true,
    iss: 'https://accounts.google.com',
    nonce: 'expected-nonce',
  };
  const mockIdentity = (claims: Partial<typeof identity> & { hd?: string } = {}) =>
    vi.spyOn(OAuth2Client.prototype, 'verifyIdToken').mockResolvedValue({
      getPayload: () => ({ ...identity, ...claims }),
    } as never);

  beforeEach(() => {
    vi.spyOn(OAuth2Client.prototype, 'getToken').mockResolvedValue({
      tokens: { id_token: 'opaque-id-token' },
    } as never);
  });
  afterEach(() => vi.restoreAllMocks());

  it('requests identity, not Calendar privileges or offline access', () => {
    const url = new URL(
      new StudentGoogleSignIn(config).authorizationUrl('state', 'nonce', 'challenge'),
    );
    expect(url.searchParams.get('redirect_uri')).toBe(config.redirectUri);
    expect(url.searchParams.get('prompt')).toBe('select_account');
    expect(url.searchParams.get('scope')).toBe('openid email');
    expect(url.searchParams.get('access_type')).toBe('online');
    expect(url.searchParams.get('state')).toBe('state');
    expect(url.searchParams.get('nonce')).toBe('nonce');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
  });

  it('verifies the portal audience and identifies the account by Google subject', async () => {
    const verifyIdToken = mockIdentity();
    const result = await new StudentGoogleSignIn(config).verify('code', 'verifier', identity.nonce);
    expect(verifyIdToken).toHaveBeenCalledWith({
      idToken: 'opaque-id-token',
      audience: config.clientId,
    });
    expect(OAuth2Client.prototype.getToken).toHaveBeenCalledWith({
      code: 'code',
      codeVerifier: 'verifier',
      redirect_uri: config.redirectUri,
    });
    expect(result).toEqual({
      subject: identity.sub,
      email: identity.email,
      googleControlsMailbox: true,
    });
  });

  it.each([
    { nonce: 'wrong' },
    { email_verified: false },
    { iss: 'https://other.example.test' },
    { sub: '' },
  ])('rejects missing or mismatched identity claims: %o', async (claims) => {
    mockIdentity(claims);
    await expect(
      new StudentGoogleSignIn(config).verify('code', 'verifier', identity.nonce),
    ).rejects.toThrow(StudentGoogleIdentityError);
  });

  it.each([
    [undefined, false],
    ['school.example.test', true],
  ] as const)(
    'distinguishes mailbox authority for non-Gmail address with hd %s',
    async (hd, expected) => {
      mockIdentity({ email: 'student@school.example.test', hd });
      const result = await new StudentGoogleSignIn(config).verify(
        'code',
        'verifier',
        identity.nonce,
      );
      expect(result.googleControlsMailbox).toBe(expected);
    },
  );
});
