import { emailErrorReason } from '@scani/shared/validators/email';
import { MagicCodeInput } from '@scani/ui/components/MagicCodeInput';
import { ScaniLogo } from '@scani/ui/components/ScaniLogo';
import { useTurnstile } from '@scani/ui/components/Turnstile';
import { isPWA } from '@scani/ui/lib/pwa-utils';
import { Alert, AlertDescription } from '@scani/ui/ui/alert';
import { Button } from '@scani/ui/ui/button';
import { Card, CardContent, CardDescription, CardHeader } from '@scani/ui/ui/card';
import { Input } from '@scani/ui/ui/input';
import { Label } from '@scani/ui/ui/label';
import type { TFunction } from 'i18next';
import { CloudOff, KeyRound, Loader2, Mail } from 'lucide-react';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { type ResolverResult, useForm } from 'react-hook-form';
import { useTranslation } from 'react-i18next';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useAuth } from '@/contexts/AuthContext';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';
import { goToReturnTarget, isCloudReturn, safeReturnTo } from '@/lib/return-origins';
import { AuthPageExits } from '../components/AuthPageExits';

interface AuthFormData {
  email: string;
}

/**
 * One field, validated without zod.
 *
 * `zodResolver(z.object({ email: emailSchema }))` read better and cost 13 KB
 * brotli in the bundle every cold visitor waits for, because `@scani/shared`'s
 * validators were the eager bundle's only route to zod (SC-169). The rule
 * itself has not moved — `emailErrorReason` is what `emailSchema` is now built from,
 * so the form and the schema cannot disagree.
 *
 * Trimming here rather than in `sendTo`: the zod schema trimmed before handing
 * the value on, and an address with a trailing space pasted from a mail client
 * is common enough that dropping that would be a regression nobody attributed
 * to this change.
 *
 * It takes the REASON and names it here (SC-405). A message built in
 * `@scani/shared` is English, because that package is the contract the api and
 * worker import and has no `t()` to reach — so the one field on this screen
 * answered a Russian reader in English while everything around it was
 * translated.
 */
function resolveAuthForm(values: AuthFormData, t: TFunction): ResolverResult<AuthFormData> {
  const reason = emailErrorReason(values.email ?? '');
  if (reason) {
    const message = t(
      reason === 'required' ? 'auth.signIn.emailRequired' : 'auth.signIn.emailInvalid'
    );
    return { values: {}, errors: { email: { type: 'validate', message } } };
  }
  return { values: { email: values.email.trim() }, errors: {} };
}

/**
 * Sign-in, and the app's most exposed screen (SC-78 §1).
 *
 * In `display-mode: standalone` there is no reload button and no URL bar, so a
 * request with no deadline is not a slow screen — it is a dead end whose only
 * exit is the app switcher, on the first thing a person sees. Every call from
 * here now settles (`lib/auth-network.ts` bounds them), the error says which
 * half is broken and what to tap, and a send that failed because the device was
 * offline is retried on its own the moment the network returns.
 */
export function Auth() {
  const { t } = useTranslation();
  const { user, loading, authenticate, verifyCode, signInWithPasskey } = useAuth();
  // Human check before any sign-in mail (SC-1266); renders nothing unkeyed.
  const turnstile = useTurnstile(import.meta.env.VITE_TURNSTILE_SITE_KEY);
  // The offline retry fires later from an effect; it must send the token
  // current THEN, not the one captured when the retry was queued.
  const turnstileToken = useRef(turnstile.token);
  turnstileToken.current = turnstile.token;
  const needsHumanCheck = turnstile.blocksSubmit;
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const [error, setError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [isEmailSent, setIsEmailSent] = useState(false);
  const [userEmail, setUserEmail] = useState<string>('');
  const online = useOnlineStatus();
  /** An address whose send died for want of a network, waiting for one. Held
   *  in a ref so re-arming it cannot re-trigger the retry effect — the effect
   *  fires on connectivity *changing*, and nothing else. */
  const pendingRetryEmail = useRef<string | null>(null);

  // Validated against open-redirect chains: a same-origin path, or an
  // absolute URL on an allow-listed origin (the Cloud console).
  const returnTo = safeReturnTo(searchParams.get('returnTo'), '/');
  const forCloud = isCloudReturn(returnTo);

  // Leave /auth as soon as the session resolves. Covers two cases the
  // static "check your email" screen otherwise strands the user in:
  // refreshing this tab after signing in via the magic link in another
  // tab, and AuthContext's window-focus re-check flipping us to signed-in.
  useEffect(() => {
    if (!loading && user) goToReturnTarget(returnTo, navigate);
  }, [loading, user, navigate, returnTo]);

  // Detect if running in PWA
  const runningAsPWA = isPWA();

  const emailId = useId();

  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm<AuthFormData>({
    resolver: useCallback((values: AuthFormData) => resolveAuthForm(values, t), [t]),
  });

  const sendTo = useCallback(
    async (email: string) => {
      setIsLoading(true);
      setError(null);
      setUserEmail(email);

      const result = await authenticate(email, turnstileToken.current);
      // Each token is single-use, whatever the outcome.
      turnstile.reset();

      // Only a failure the network itself caused is worth waiting on: a
      // rejected address will still be rejected when the wifi is back.
      pendingRetryEmail.current = result.kind === 'offline' ? email : null;

      if (result.error) setError(result.error);
      else setIsEmailSent(true);

      setIsLoading(false);
    },
    [authenticate, turnstile.reset]
  );

  // Recovery, not just an error message. The reader may have put the phone
  // down; when the network returns the send they already asked for goes out
  // without them having to find this screen again.
  useEffect(() => {
    if (!online) return;
    const email = pendingRetryEmail.current;
    if (!email) return;
    pendingRetryEmail.current = null;
    void sendTo(email);
  }, [online, sendTo]);

  const onSubmit = (data: AuthFormData) => sendTo(data.email);

  const handleCodeSubmit = async (code: string) => {
    setError(null);
    const result = await verifyCode(userEmail, code);

    if (result.error) {
      setError(result.error);
      return;
    }
    if (result.twoFactor) {
      navigate(`/sign-in/2fa?returnTo=${encodeURIComponent(returnTo)}`);
      return;
    }
    goToReturnTarget(returnTo, navigate);
  };

  const passkeySignIn = async () => {
    setError(null);
    const result = await signInWithPasskey();
    if (result.error) setError(result.error);
    else goToReturnTarget(returnTo, navigate);
  };

  // A saved passkey is offered in the email field's autofill where the browser
  // supports it (conditional mediation). It waits silently until picked; a
  // browser without it simply never resolves this, and the button stays.
  // Started once per visit: a second conditional request would cancel the first.
  const latest = useRef({ signInWithPasskey, returnTo, navigate });
  latest.current = { signInWithPasskey, returnTo, navigate };
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const available = await window.PublicKeyCredential?.isConditionalMediationAvailable?.();
      if (!available || cancelled) return;
      const result = await latest.current.signInWithPasskey({ autoFill: true });
      if (!cancelled && !result.error) {
        goToReturnTarget(latest.current.returnTo, latest.current.navigate);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const handleResendCode = async () => {
    setError(null);
    const result = await authenticate(userEmail, turnstileToken.current);
    turnstile.reset();
    if (result.error) {
      setError(result.error);
      return;
    }
  };

  if (isEmailSent) {
    if (runningAsPWA) {
      // Show code input for PWA users
      return (
        <div
          className="min-h-screen flex items-center justify-center bg-gray-50 dark:bg-gray-950 py-12 px-4 sm:px-6 lg:px-8"
          style={{
            paddingTop:
              'max(3rem, calc(3rem + var(--scani-inset-top, env(safe-area-inset-top, 0px))))',
            paddingBottom: 'max(3rem, calc(3rem + env(safe-area-inset-bottom)))',
            paddingLeft: 'max(1rem, calc(1rem + env(safe-area-inset-left)))',
            paddingRight: 'max(1rem, calc(1rem + env(safe-area-inset-right)))',
          }}
        >
          <div className="w-full max-w-md space-y-8 flex flex-col items-center">
            <div className="flex items-center gap-3">
              <ScaniLogo className="h-10 w-10" />
              <h1 className="text-3xl font-semibold tracking-tight">Scani</h1>
            </div>
            <Card className="w-full">
              <CardHeader className="space-y-1">
                <h2 className="text-2xl text-center font-semibold leading-none tracking-tight">
                  {t('auth.code.title')}
                </h2>
                <CardDescription className="text-center">
                  {t('auth.code.sentTo', { email: userEmail })}
                </CardDescription>
              </CardHeader>
              <CardContent>
                {turnstile.widget}
                <MagicCodeInput
                  onSubmit={handleCodeSubmit}
                  onResend={handleResendCode}
                  isLoading={isLoading}
                  error={error}
                />
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => {
                    setIsEmailSent(false);
                    setError(null);
                  }}
                  className="w-full mt-4"
                >
                  {t('auth.code.differentEmail')}
                </Button>
              </CardContent>
            </Card>
            <AuthPageExits />
          </div>
        </div>
      );
    }

    // Show magic link message for browser users
    return (
      <div
        className="min-h-screen flex items-center justify-center bg-gray-50 dark:bg-gray-950 py-12 px-4 sm:px-6 lg:px-8"
        style={{
          paddingTop:
            'max(3rem, calc(3rem + var(--scani-inset-top, env(safe-area-inset-top, 0px))))',
          paddingBottom: 'max(3rem, calc(3rem + env(safe-area-inset-bottom)))',
          paddingLeft: 'max(1rem, calc(1rem + env(safe-area-inset-left)))',
          paddingRight: 'max(1rem, calc(1rem + env(safe-area-inset-right)))',
        }}
      >
        <div className="w-full max-w-md space-y-8 flex flex-col items-center">
          <div className="flex items-center gap-3">
            <ScaniLogo className="h-10 w-10" />
            <h1 className="text-3xl font-semibold tracking-tight">Scani</h1>
          </div>
          <Card className="w-full">
            <CardHeader className="space-y-1">
              <h2 className="text-2xl text-center font-semibold leading-none tracking-tight">
                {t('auth.linkSent.title')}
              </h2>
              <CardDescription className="text-center">
                {t('auth.linkSent.subtitle')}
              </CardDescription>
            </CardHeader>
            <CardContent className="text-center space-y-4">
              <Mail className="mx-auto h-12 w-12 text-blue-600" />
              <p className="text-sm text-muted-foreground">{t('auth.linkSent.body')}</p>
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  setIsEmailSent(false);
                  setError(null);
                }}
                className="w-full"
              >
                {t('auth.linkSent.resend')}
              </Button>
            </CardContent>
          </Card>
          <AuthPageExits />
        </div>
      </div>
    );
  }

  return (
    <div
      className="min-h-screen flex items-center justify-center bg-gray-50 dark:bg-gray-950 py-12 px-4 sm:px-6 lg:px-8"
      style={{
        paddingTop: 'max(3rem, calc(3rem + var(--scani-inset-top, env(safe-area-inset-top, 0px))))',
        paddingBottom: 'max(3rem, calc(3rem + env(safe-area-inset-bottom)))',
        paddingLeft: 'max(1rem, calc(1rem + env(safe-area-inset-left)))',
        paddingRight: 'max(1rem, calc(1rem + env(safe-area-inset-right)))',
      }}
    >
      <div className="w-full max-w-md space-y-8 flex flex-col items-center">
        <div className="flex items-center gap-3">
          <ScaniLogo className="h-10 w-10" />
          <h1 className="text-3xl font-semibold tracking-tight">Scani</h1>
        </div>
        <Card className="w-full">
          <CardHeader className="space-y-1">
            <h2 className="text-2xl text-center font-semibold leading-none tracking-tight">
              {t(forCloud ? 'auth.signIn.cloudTitle' : 'auth.signIn.title')}
            </h2>
            <CardDescription className="text-center">
              {t(forCloud ? 'auth.signIn.cloudSubtitle' : 'auth.signIn.subtitle')}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={handleSubmit(onSubmit)} className="space-y-4">
              {/* Said before the tap, not after it. The failure it predicts is
                  certain, and this is the one screen where an avoidable
                  round-trip used to cost two minutes of a spinner. */}
              {!online && (
                <Alert>
                  <AlertDescription className="flex items-start gap-2">
                    <CloudOff className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                    <span>{t('auth.signIn.offline')}</span>
                  </AlertDescription>
                </Alert>
              )}

              {error && (
                <Alert variant="destructive">
                  <AlertDescription>{error}</AlertDescription>
                </Alert>
              )}

              <div className="space-y-2">
                <Label htmlFor={emailId}>{t('auth.signIn.emailLabel')}</Label>
                <Input
                  id={emailId}
                  type="email"
                  autoComplete="username webauthn"
                  placeholder={t('auth.signIn.emailPlaceholder')}
                  {...register('email')}
                  disabled={isLoading}
                />
                {errors.email && <p className="text-sm text-red-600">{errors.email.message}</p>}
              </div>

              {turnstile.widget}
              {turnstile.failed && (
                <p className="text-sm text-red-600">{t('auth.signIn.humanCheckFailed')}</p>
              )}
              {turnstile.slow && (
                <p role="status" className="text-sm text-muted-foreground">
                  {t('auth.signIn.humanCheckSlow')}
                </p>
              )}

              <Button type="submit" className="w-full" disabled={isLoading || needsHumanCheck}>
                {isLoading && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                {t('auth.signIn.submit')}
              </Button>

              <Button
                type="button"
                variant="outline"
                className="w-full"
                onClick={passkeySignIn}
                disabled={isLoading}
              >
                <KeyRound className="mr-2 h-4 w-4" />
                {t('auth.signIn.passkey')}
              </Button>

              <div className="text-center text-sm text-muted-foreground">
                <p>
                  {runningAsPWA ? t('auth.signIn.hintCode') : t('auth.signIn.hintLink')} <br />
                  {t(forCloud ? 'auth.signIn.cloudNewAccount' : 'auth.signIn.newAccount')}
                </p>
              </div>
            </form>
          </CardContent>
        </Card>
        <AuthPageExits />
      </div>
    </div>
  );
}
