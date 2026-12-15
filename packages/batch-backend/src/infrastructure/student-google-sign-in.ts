import { CodeChallengeMethod, OAuth2Client } from 'google-auth-library';

interface StudentGoogleSignInConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

export class StudentGoogleIdentityError extends Error {
  constructor() {
    super('Student Google sign-in could not be verified');
    this.name = 'StudentGoogleIdentityError';
  }
}

/** Verifies Google identity only. Enrollment and student sessions belong to the portal. */
export class StudentGoogleSignIn {
  private readonly client: OAuth2Client;

  constructor(private readonly config: StudentGoogleSignInConfig) {
    this.client = new OAuth2Client({
      clientId: config.clientId,
      clientSecret: config.clientSecret,
      redirectUri: config.redirectUri,
      transporterOptions: {
        timeout: 15_000,
        retryConfig: { retry: 0, noResponseRetries: 0, totalTimeout: 15_000 },
      },
    });
  }

  authorizationUrl(state: string, nonce: string, challenge: string): string {
    return this.client.generateAuthUrl({
      scope: ['openid', 'email'],
      access_type: 'online',
      prompt: 'select_account',
      include_granted_scopes: false,
      state,
      nonce,
      code_challenge: challenge,
      code_challenge_method: CodeChallengeMethod.S256,
    });
  }

  async verify(
    code: string,
    verifier: string,
    expectedNonce: string,
  ): Promise<{
    subject: string;
    email: string;
    googleControlsMailbox: boolean;
  }> {
    try {
      const { tokens } = await this.client.getToken({
        code,
        codeVerifier: verifier,
        redirect_uri: this.config.redirectUri,
      });
      if (!tokens.id_token) throw new StudentGoogleIdentityError();

      const identity = (
        await this.client.verifyIdToken({
          idToken: tokens.id_token,
          audience: this.config.clientId,
        })
      ).getPayload();
      if (
        !expectedNonce ||
        !identity?.sub ||
        !identity.email ||
        identity.email_verified !== true ||
        identity.nonce !== expectedNonce ||
        !['https://accounts.google.com', 'accounts.google.com'].includes(identity.iss)
      ) {
        throw new StudentGoogleIdentityError();
      }

      return {
        subject: identity.sub,
        email: identity.email,
        // Don't treat a verified third-party address as proof of current mailbox ownership.
        googleControlsMailbox: identity.email.toLowerCase().endsWith('@gmail.com') || !!identity.hd,
      };
    } catch {
      // Don't propagate provider responses, which can contain credentials.
      throw new StudentGoogleIdentityError();
    }
  }
}
