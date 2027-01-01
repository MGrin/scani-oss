/**
 * Recovery for an entry script that does not arrive.
 *
 * Every other failed load is handled by code inside the bundle, which is no
 * help when the bundle itself is missing. That happens just after a deploy: the
 * page names the new `/assets/index-*.js` while the edge that answers still
 * has the previous release, or an old cached page names a file that is gone.
 * The screen then stays blank, and the installed app has no reload button.
 *
 * A file of its own, because the CSP allows no inline script, and in English
 * because no translation has loaded yet.
 */
(() => {
  const KEY = 'scani.boot-reload';
  const DELAYS_MS = [1000, 3000, 10000, 30000];

  function isEntry(target) {
    return (
      target instanceof HTMLScriptElement &&
      target.type === 'module' &&
      new URL(target.src, location.href).pathname.startsWith('/assets/')
    );
  }

  /** Reloads already spent in this tab; all of them when that cannot be recorded. */
  function takeAttempt() {
    try {
      const spent = Number(sessionStorage.getItem(KEY)) || 0;
      if (spent < DELAYS_MS.length) sessionStorage.setItem(KEY, String(spent + 1));
      return spent;
    } catch {
      return DELAYS_MS.length;
    }
  }

  function show(retrying) {
    const root = document.getElementById('root');
    if (!root || root.childElementCount > 0) return;
    const box = document.createElement('div');
    box.setAttribute('role', 'alert');
    box.style.cssText =
      'min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:16px;padding:16px;text-align:center;font:16px system-ui,sans-serif;background:#0d0e11;color:#f5f5f5';
    const text = document.createElement('p');
    text.textContent = retrying
      ? 'Scani is taking a moment to load. Trying again…'
      : 'Scani could not load. Check your connection and try again.';
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'Reload';
    button.style.cssText =
      'min-height:44px;padding:0 24px;border:0;border-radius:8px;font:inherit;background:#f5f5f5;color:#0d0e11';
    button.addEventListener('click', () => location.reload());
    box.append(text, button);
    root.append(box);
  }

  // Capture, because neither event bubbles from a script element.
  document.addEventListener(
    'error',
    (event) => {
      if (!isEntry(event.target)) return;
      const delay = DELAYS_MS[takeAttempt()];
      show(delay !== undefined);
      if (delay !== undefined) {
        setTimeout(() => location.reload(), delay);
        return;
      }
      // Out of automatic reloads: ask again only when the reader comes back.
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') location.reload();
      });
    },
    true
  );

  document.addEventListener(
    'load',
    (event) => {
      if (!isEntry(event.target)) return;
      try {
        sessionStorage.removeItem(KEY);
      } catch {
        // Nothing was recorded, so there is nothing to clear.
      }
    },
    true
  );
})();
