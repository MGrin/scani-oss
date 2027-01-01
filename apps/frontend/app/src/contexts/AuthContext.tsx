import { turnstileHeaders } from '@scani/ui/components/Turnstile';
import { isPWA, logPWAInfo } from '@scani/ui/lib/pwa-utils';
import { startAuthentication, WebAuthnAbortService } from '@simplewebauthn/browser';
import { useQueryClient } from '@tanstack/react-query';
import type React from 'react';
import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AuthContext, type AuthIdentity } from '@/contexts/auth-context';
import { authClient } from '@/lib/auth-client';
import {
  AUTH_CALL_TIMEOUT_MS,
  type AuthFailureKind,
  authFailureMessage,
  classifyAuthFailure,
  isOnline,
  isTransientAuthError,
  withDeadline,
} from '@/lib/auth-network';
import { safeReturnTo } from '@/lib/return-origins';
import {
  type CachedAuthUser,
  clearCachedUser,
  readCachedUser,
  writeCachedUser,
} from '@/lib/session-cache';
import { withSignupSource } from '@/lib/signup-source';
import { trpc } from '@/lib/trpc';

/**
 * Auth context wired to Better-Auth. Exposes the same surface the rest of
 * the app already consumes (authenticate / verifyCode / signOut /
 * resetPassword), but under the hood uses Better-Auth's magic-link +
 * email-password flows instead of Supabase.
 *
 * The session lives in an HttpOnly cookie on api.scani.xyz. The client
 * library's useSession() hook polls /api/auth/get-session under the hood
 * so we mirror its state into our context.
 *
 * **"Could not ask" is not an answer (SC-78 §2).** The session probe used to
 * `catch` a failure, log it, and fall through to `user === null` — which every
 * consumer reads as "signed out". Offline, that put the installed PWA on the
 * sign-in screen while the session was in fact intact. So the probe now has
 * four outcomes rather than two, and `unreachable` is its own state that no
 * screen is allowed to render as a sign-out. Same shape as SC-76's fix in the
 * cloud console: the bug there was also a binary that swept every unrecognised
 * outcome into one bucket.
 *
 * Every call out is bounded (see `lib/auth-network.ts`) — nothing here can
 * leave a caller awaiting forever, which is the whole of SC-78 §1.
 */

export interface AuthUser {
  id: string;
  email: string;
  name?: string | null;
  image?: string | null;
}

export interface AuthSession {
  user: AuthUser;
  token: string;
}

/**
 * - `loading` — the first probe has not answered yet.
 * - `authenticated` / `anonymous` — the server answered.
 * - `unreachable` — the server did not answer. Says nothing about the session.
 */
export type AuthStatus = 'loading' | 'authenticated' | 'anonymous' | 'unreachable';

export interface AuthAttemptResult {
  error?: string;
  /** Present on failure. `offline` / `timeout` / `unreachable` are worth
   *  retrying by themselves; `server` is not. */
  kind?: AuthFailureKind;
  /** The email step passed and the account has 2FA on: no session yet, the
   *  second factor comes next (SC-1646). */
  twoFactor?: boolean;
}

export interface AuthContextType {
  user: AuthUser | null;
  /** This deployment is the read-only demo (SC-466). Nobody signed in. */
  isDemo: boolean;
  /** Where a demo visitor goes to get a real account. Null off the demo. */
  signupUrl: string | null;
  session: AuthSession | null;
  loading: boolean;
  status: AuthStatus;
  /** Who this device last saw signed in. A hint for wording only — never a
   *  credential, and never a substitute for `user`. */
  lastKnownUser: CachedAuthUser | null;
  identityRevision: number;
  logoutPending: boolean;
  getIdentity: () => AuthIdentity;
  /** Re-ask the server. Used by the offline screen's Retry, and automatically
   *  when connectivity returns. */
  retrySession: () => Promise<void>;
  /** `turnstileToken` rides as a header; the server checks it once keyed (SC-1266). */
  authenticate: (email: string, turnstileToken?: string | null) => Promise<AuthAttemptResult>;
  verifyCode: (email: string, token: string) => Promise<AuthAttemptResult>;
  /** Always a 6-digit code, never a magic link: used to confirm the signed-in
   *  person before an irreversible action, without leaving the page (SC-1351). */
  sendCode: (email: string, turnstileToken?: string | null) => Promise<AuthAttemptResult>;
  /** Completes a 2FA challenge with an authenticator code or a backup code (SC-1646). */
  verifyTwoFactor: (
    code: string,
    options: { backup: boolean; trustDevice: boolean }
  ) => Promise<AuthAttemptResult>;
  /** Passwordless sign-in; a passkey with user verification skips TOTP (SC-1646). */
  signInWithPasskey: (options?: { autoFill?: boolean }) => Promise<AuthAttemptResult>;
  signOut: () => Promise<void>;
  resetPassword: (email: string) => Promise<{ error?: string }>;
}

function toAuthUser(user: {
  id: string;
  email: string;
  name?: string | null;
  image?: string | null;
}): AuthUser {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    image: user.image ?? null,
  };
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const { t } = useTranslation();
  /**
   * Whether this deployment is the demo, asked of the server rather than baked
   * into the bundle (SC-466).
   *
   * One artefact serves both `app.scani.xyz` and `demo.scani.xyz`, so there is
   * no build that could be handed to the wrong host with the flag already on —
   * which is the failure mode the ticket is written against. The API answers
   * this from configuration alone, so it is a constant-time reply with no
   * database behind it, and it is cached for the life of the tab.
   */
  const demo = trpc.demo.status.useQuery(undefined, {
    staleTime: Number.POSITIVE_INFINITY,
    retry: 1,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const [user, setUser] = useState<AuthUser | null>(null);
  const [session, setSession] = useState<AuthSession | null>(null);
  const [status, setStatus] = useState<AuthStatus>('loading');
  const [lastKnownUser, setLastKnownUser] = useState<CachedAuthUser | null>(() => readCachedUser());
  const queryClient = useQueryClient();
  const mounted = useRef(true);
  const identity = useRef<AuthIdentity>({
    ownerId: null,
    revision: 0,
    eligible: false,
    logoutPending: false,
  });
  const identityToken = useRef<string | null>(null);
  const probeEpoch = useRef(0);
  const [identityState, setIdentityState] = useState(identity.current);
  const publishIdentity = useCallback(
    (ownerId: string | null, token: string | null, eligible: boolean, logoutPending = false) => {
      const old = identity.current;
      const changed =
        old.ownerId !== ownerId ||
        identityToken.current !== token ||
        old.eligible !== eligible ||
        old.logoutPending !== logoutPending;
      if (!changed) return;
      identityToken.current = token;
      identity.current = { ownerId, eligible, logoutPending, revision: old.revision + 1 };
      setIdentityState(identity.current);
    },
    []
  );

  const demoEnabled = demo.data?.enabled === true;
  const demoRef = useRef(false);
  demoRef.current = demoEnabled;

  const resolveSession = useCallback(async () => {
    // The demo has no session to resolve and `/api/auth/*` refuses outright on
    // that deployment, so asking would spend a deadline to learn nothing.
    if (demoRef.current || identity.current.logoutPending) return;
    const epoch = ++probeEpoch.current;
    try {
      const res = await withDeadline(authClient.getSession(), AUTH_CALL_TIMEOUT_MS);
      if (!mounted.current || epoch !== probeEpoch.current || identity.current.logoutPending)
        return;
      if (isTransientAuthError(res?.error)) throw res.error;
      const s = res?.data;
      if (s?.user) {
        const u = toAuthUser(s.user);
        setUser(u);
        setSession({ user: u, token: s.session.token });
        publishIdentity(u.id, s.session.token, true);
        setStatus('authenticated');
        writeCachedUser(u);
        setLastKnownUser(u);
        return;
      }
      // A real "no session" — the only place the hint is allowed to be cleared
      // by a probe, because it is the only probe outcome that contradicts it.
      publishIdentity(null, null, false);
      setUser(null);
      setSession(null);
      setStatus('anonymous');
      clearCachedUser();
      setLastKnownUser(null);
    } catch (error) {
      if (!mounted.current || epoch !== probeEpoch.current || identity.current.logoutPending)
        return;
      console.error('[Auth] getSession failed:', error);
      // Deliberately leaves `user` alone. Signing someone out because their
      // train went into a tunnel is the defect this branch exists to stop.
      publishIdentity(identity.current.ownerId, identityToken.current, false);
      setStatus('unreachable');
    }
  }, [publishIdentity]);

  const getIdentity = useCallback(
    (): AuthIdentity =>
      demoRef.current || !mounted.current
        ? { ...identity.current, eligible: false }
        : identity.current,
    []
  );

  useEffect(() => {
    mounted.current = true;
    void resolveSession();

    // Re-check on focus and when the network comes back — the first covers
    // "signed in via magic link in another tab" and long-running sessions, the
    // second is what turns an `unreachable` shell back into the app without a
    // force-quit.
    const recheck = () => {
      void resolveSession();
    };
    window.addEventListener('focus', recheck);
    window.addEventListener('online', recheck);
    return () => {
      mounted.current = false;
      probeEpoch.current += 1;
      window.removeEventListener('focus', recheck);
      window.removeEventListener('online', recheck);
    };
  }, [resolveSession]);

  /** Wraps a better-auth call so it always settles and always yields wording a
   *  reader can act on. `deadlineMs: null` leaves the call unbounded, for a call
   *  that waits on the person rather than the network. */
  const attempt = async (
    run: () => Promise<{ error?: { message?: string } | null }>,
    deadlineMs: number | null = AUTH_CALL_TIMEOUT_MS
  ): Promise<AuthAttemptResult> => {
    if (!isOnline()) {
      // Asking a dead network to send an email wastes the whole deadline
      // before saying the one thing the reader already needs to hear.
      return { error: authFailureMessage(t, 'offline'), kind: 'offline' };
    }
    try {
      const { error } = await (deadlineMs === null ? run() : withDeadline(run(), deadlineMs));
      if (error) {
        const kind = classifyAuthFailure(error, isOnline());
        return { error: authFailureMessage(t, kind, error.message), kind };
      }
      return {};
    } catch (error) {
      const kind = classifyAuthFailure(error, isOnline());
      return { error: authFailureMessage(t, kind), kind };
    }
  };

  const authenticate = async (
    email: string,
    turnstileToken?: string | null
  ): Promise<AuthAttemptResult> => {
    const fetchOptions = { headers: turnstileHeaders(turnstileToken) };
    const runningAsPWA = isPWA();
    if (import.meta.env.DEV) {
      logPWAInfo();
      console.log(`[Auth] Running as PWA: ${runningAsPWA}`);
    }

    // PWAs get a 6-digit code instead of a magic link: clicking a link in
    // an installed standalone app bounces the user out to the system browser
    // and breaks the session. Browsers keep the magic-link flow.
    // This branch carries no signup source and cannot (SC-515): Better-Auth's
    // `POST /sign-in/email-otp` takes `{email, otp}` and no `callbackURL`, so
    // there is nothing for a tag to ride on. Accounts created here record
    // `unknown` rather than `direct` — see `signup-source.ts` on the api for
    // why those are not the same value. It costs nothing today: reaching this
    // branch means the app is already installed, which means an account.
    if (runningAsPWA) {
      return attempt(() =>
        authClient.emailOtp.sendVerificationOtp({ email, type: 'sign-in', fetchOptions })
      );
    }

    // The demo's tag, if this visit carried one, rides out on the callbackURL
    // and comes back on the request that creates the account (SC-515). It is
    // the only part of this sign-in the server still holds after the email
    // round trip — see `lib/signup-source.ts`.
    // A `returnTo` the console asked for survives the email round trip on the
    // callback URL; only one that passes the allow-list is carried. It is
    // encoded once more than the URL needs because Better-Auth's magic-link
    // verify decodes the callback URL twice: without that, everything from the
    // first `&` of the returnTo is lost and a signed OAuth query with it.
    const callback = new URL('/auth/callback', window.location.origin);
    const requested = new URLSearchParams(window.location.search).get('returnTo');
    const returnTo = requested ? safeReturnTo(requested, '') : '';
    if (returnTo) callback.searchParams.set('returnTo', encodeURIComponent(returnTo));
    const callbackURL = withSignupSource(callback.toString());
    return attempt(() => authClient.signIn.magicLink({ email, callbackURL, fetchOptions }));
  };

  const sendCode = (email: string, turnstileToken?: string | null): Promise<AuthAttemptResult> =>
    attempt(() =>
      authClient.emailOtp.sendVerificationOtp({
        email,
        type: 'sign-in',
        fetchOptions: { headers: turnstileHeaders(turnstileToken) },
      })
    );

  const verifyCode = async (email: string, code: string): Promise<AuthAttemptResult> => {
    let twoFactor = false;
    const result = await attempt(async () => {
      const answer = await authClient.signIn.emailOtp({ email, otp: code });
      twoFactor =
        (answer.data as { twoFactorRedirect?: boolean } | null)?.twoFactorRedirect === true;
      return answer;
    });
    if (result.error) return result;
    if (twoFactor) return { twoFactor: true };
    await resolveSession();
    return {};
  };

  const verifyTwoFactor = async (
    code: string,
    options: { backup: boolean; trustDevice: boolean }
  ): Promise<AuthAttemptResult> => {
    const result = await attempt(() =>
      options.backup
        ? authClient.twoFactor.verifyBackupCode({ code, trustDevice: options.trustDevice })
        : authClient.twoFactor.verifyTotp({ code, trustDevice: options.trustDevice })
    );
    if (result.error) return result;
    await resolveSession();
    return {};
  };

  /** The autofill offer /auth makes on load, while it is still pending. */
  const autofill = useRef<{ stopped: boolean; settled: Promise<AuthAttemptResult> } | null>(null);

  const finishPasskey = async (result: AuthAttemptResult): Promise<AuthAttemptResult> => {
    // A device with no platform authenticator rejects the ceremony with the
    // browser's own text; the reader needs the way out, which is their email.
    if (result.kind === 'server') return { ...result, error: t('auth.signIn.passkeyFailed') };
    if (result.error) return result;
    await resolveSession();
    return {};
  };

  // The autofill's own options fetch, so it can stand down between fetching
  // and prompting: better-auth's helper goes straight from one to the other.
  const autofillCeremony = async (run: {
    stopped: boolean;
  }): Promise<{ error?: { message?: string } | null }> => {
    const options = await authClient.$fetch<
      Parameters<typeof startAuthentication>[0]['optionsJSON']
    >('/passkey/generate-authenticate-options', { method: 'GET', throw: false });
    if (!options.data) return { error: options.error };
    if (run.stopped) return { error: { message: 'superseded by the passkey button' } };
    const { clientExtensionResults: _unused, ...response } = await startAuthentication({
      optionsJSON: options.data,
      useBrowserAutofill: true,
    });
    return authClient.$fetch('/passkey/verify-authentication', {
      method: 'POST',
      body: { response },
      throw: false,
    });
  };

  const signInWithPasskey = async (options?: {
    autoFill?: boolean;
  }): Promise<AuthAttemptResult> => {
    // The ceremony waits on the person: choosing a passkey, Touch ID, or a phone
    // scanning a QR, which routinely takes over 15 s (SC-1752). Its two
    // requests are still bounded, each by `fetchWithDeadline`.
    if (options?.autoFill) {
      if (autofill.current) autofill.current.stopped = true;
      const run = { stopped: false, settled: Promise.resolve<AuthAttemptResult>({}) };
      run.settled = attempt(() => autofillCeremony(run), null).then(finishPasskey);
      autofill.current = run;
      return run.settled;
    }
    // One ceremony at a time (SC-1767). Both share one challenge cookie and
    // one abort signal, so an autofill whose options land after this click
    // cancels the person's prompt and leaves them on /auth. Stand it down and
    // let it settle first; if it already signed them in, that is the answer.
    const pending = autofill.current;
    if (pending) {
      pending.stopped = true;
      autofill.current = null;
      WebAuthnAbortService.cancelCeremony();
      const settled = await pending.settled;
      if (!settled.error) return settled;
    }
    return finishPasskey(await attempt(() => authClient.signIn.passkey({ autoFill: false }), null));
  };

  const handleSignOut = async () => {
    // Nothing is signed in on the demo, so "sign out" is the wrong verb and
    // clearing local state would only blank a screen the visitor came to look
    // at. The one useful destination is a real account (SC-466).
    if (demoEnabled) {
      const target = demo.data?.enabled ? demo.data.signupUrl : null;
      if (target) window.location.assign(target);
      return;
    }
    probeEpoch.current += 1;
    publishIdentity(identity.current.ownerId, identityToken.current, false, true);
    try {
      await withDeadline(authClient.signOut(), AUTH_CALL_TIMEOUT_MS);
    } catch (error) {
      // A sign-out that cannot reach the server still clears this device.
      // Leaving the user staring at a spinner would be the §1 wedge again.
      console.error('[Auth] signOut failed:', error);
    }
    publishIdentity(null, null, false);
    setUser(null);
    setSession(null);
    setStatus('anonymous');
    clearCachedUser();
    setLastKnownUser(null);
    // Wipe React-Query cache so a second user logging in on the same
    // browser can't see the previous user's holdings/accounts flash on
    // mount before the fresh fetch lands.
    queryClient.clear();
  };

  const resetPassword = async (_email: string) => {
    // Magic-link flow: there's no password to reset. Surface gracefully.
    // Not user-facing: nothing in the app calls this, and better-auth's magic
    // link is the only way in. Left as a developer-addressed string on purpose.
    return { error: 'Password reset is not used; sign in with a magic link instead' };
  };

  /**
   * A demo visitor IS the demo persona, and the app is told so here rather
   * than at the auth gate — `ProtectedRoute` and every consumer of `useAuth`
   * keep one rule and cannot disagree about it.
   *
   * `status` is held at `loading` while the demo probe is still out, but only
   * when the session probe's answer was "no" or "could not ask". A valid
   * session answers immediately and is never delayed by this, so a real user
   * on `app.scani.xyz` pays nothing for the demo existing. Without the hold, a
   * demo visitor gets a frame of `/auth` or of the offline screen before the
   * probe lands — the app deciding it is signed out, on a deployment where
   * being signed out is not a state that exists.
   */
  const demoUser: AuthUser | null =
    demo.data?.enabled === true
      ? { id: demo.data.user.id, email: demo.data.user.email, name: demo.data.user.name }
      : null;
  const effectiveStatus: AuthStatus = demoUser
    ? 'authenticated'
    : demo.isLoading && status !== 'authenticated'
      ? 'loading'
      : status;

  const value = {
    user: demoUser ?? user,
    isDemo: demoUser !== null,
    signupUrl: demo.data?.enabled === true ? demo.data.signupUrl : null,
    session,
    loading: effectiveStatus === 'loading',
    status: effectiveStatus,
    lastKnownUser,
    identityRevision: identityState.revision,
    logoutPending: identityState.logoutPending,
    getIdentity,
    retrySession: resolveSession,
    authenticate,
    verifyCode,
    sendCode,
    verifyTwoFactor,
    signInWithPasskey,
    signOut: handleSignOut,
    resetPassword,
  };

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}
