import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';

/**
 * Cloudflare Turnstile, the human check in front of every request that makes
 * Scani send mail without a session (SC-1266). With no site key it renders
 * nothing and sends no header, which is what every build gets until the key
 * exists; the server is equally inert until its secret is set.
 */

export const TURNSTILE_HEADER = 'x-turnstile-token';

const SCRIPT_SRC = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';

interface TurnstileApi {
  render(el: HTMLElement, opts: Record<string, unknown>): string;
  reset(id: string): void;
  remove(id: string): void;
}

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

export function turnstileHeaders(token: string | null | undefined): Record<string, string> {
  return token ? { [TURNSTILE_HEADER]: token } : {};
}

/**
 * Whether an `error-callback` code is the end of the check. Cloudflare's widget
 * retries every other error by itself and can still succeed, minutes later on a
 * slow line, so those must not be shown as a failure. These it never retries: a
 * wrong, disabled or unauthorised site key, or a wrong clock.
 * https://developers.cloudflare.com/turnstile/troubleshooting/client-side-errors/error-codes/
 */
export function isFinalTurnstileError(code: unknown): boolean {
  return /^(110100|110110|110200|200100|400\d{3})$/.test(String(code));
}

/** How long a check may run before the form says that it is still running. */
export const TURNSTILE_SLOW_MS = 10_000;

let scriptLoad: Promise<TurnstileApi> | null = null;

function loadTurnstile(): Promise<TurnstileApi> {
  if (window.turnstile) return Promise.resolve(window.turnstile);
  scriptLoad ??= new Promise<TurnstileApi>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = SCRIPT_SRC;
    script.async = true;
    script.onload = () =>
      window.turnstile ? resolve(window.turnstile) : reject(new Error('Turnstile did not load'));
    script.onerror = () => {
      scriptLoad = null;
      reject(new Error('Turnstile did not load'));
    };
    document.head.appendChild(script);
  });
  return scriptLoad;
}

interface TurnstileWidgetProps {
  siteKey: string | undefined;
  /** A fresh token, or null when it expired or the check could not run. */
  onToken: (token: string | null) => void;
  /** The check cannot finish by itself: no script, or an error that is final. */
  onFailure?: () => void;
  /** Bump to ask for a new token; each one is single-use. */
  resetKey?: number;
}

export function TurnstileWidget({
  siteKey,
  onToken,
  onFailure,
  resetKey = 0,
}: TurnstileWidgetProps) {
  const container = useRef<HTMLDivElement>(null);
  const widgetId = useRef<string | null>(null);
  const handlers = useRef({ onToken, onFailure });
  handlers.current = { onToken, onFailure };

  useEffect(() => {
    if (!siteKey || !container.current) return;
    let cancelled = false;
    const fail = () => {
      handlers.current.onToken(null);
      handlers.current.onFailure?.();
    };
    loadTurnstile()
      .then((api) => {
        if (cancelled || !container.current) return;
        widgetId.current = api.render(container.current, {
          sitekey: siteKey,
          callback: (token: string) => handlers.current.onToken(token),
          'expired-callback': () => handlers.current.onToken(null),
          'error-callback': (code: unknown) => {
            if (isFinalTurnstileError(code)) fail();
            else handlers.current.onToken(null);
          },
        });
      })
      .catch(fail);
    return () => {
      cancelled = true;
      if (widgetId.current && window.turnstile) window.turnstile.remove(widgetId.current);
      widgetId.current = null;
    };
  }, [siteKey]);

  useEffect(() => {
    if (resetKey > 0 && widgetId.current && window.turnstile) {
      window.turnstile.reset(widgetId.current);
    }
  }, [resetKey]);

  if (!siteKey) return null;
  return <div data-ui="turnstile" ref={container} />;
}

/**
 * Whether the form must wait for a token. A check that FAILED to run does not
 * block: the server is the gate, and a server with no secret takes the request
 * anyway. Blocking on failure locked out every visitor whose browser could not
 * load the script, e.g. a returning cloud visitor whose stale service worker
 * refetched it under the wrong CSP (SC-1266).
 */
export function turnstileBlocksSubmit(s: {
  required: boolean;
  token: string | null;
  failed: boolean;
}): boolean {
  return s.required && !s.token && !s.failed;
}

export interface TurnstileState {
  /** False when no site key is configured: submit needs no token. */
  required: boolean;
  /** Submit waits for the widget; false once the check has failed for good. */
  blocksSubmit: boolean;
  token: string | null;
  /** The script or the check failed; the form should say so. */
  failed: boolean;
  /** No token after `TURNSTILE_SLOW_MS`, and the check still runs. */
  slow: boolean;
  /** Spend the token: clears it and asks the widget for a new one. */
  reset: () => void;
  widget: ReactNode;
}

export function useTurnstile(siteKey: string | undefined): TurnstileState {
  const [token, setToken] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [slow, setSlow] = useState(false);
  const [resetKey, setResetKey] = useState(0);
  const onToken = useCallback((next: string | null) => {
    setToken(next);
    if (next) setFailed(false);
  }, []);
  const onFailure = useCallback(() => setFailed(true), []);
  const reset = useCallback(() => {
    setToken(null);
    setResetKey((k) => k + 1);
  }, []);
  const required = Boolean(siteKey);
  const blocksSubmit = turnstileBlocksSubmit({ required, token, failed });
  useEffect(() => {
    if (!blocksSubmit) return;
    const timer = setTimeout(() => setSlow(true), TURNSTILE_SLOW_MS);
    return () => {
      clearTimeout(timer);
      setSlow(false);
    };
  }, [blocksSubmit]);
  return {
    required,
    blocksSubmit,
    token,
    failed,
    slow,
    reset,
    widget: (
      <TurnstileWidget
        siteKey={siteKey}
        onToken={onToken}
        onFailure={onFailure}
        resetKey={resetKey}
      />
    ),
  };
}
