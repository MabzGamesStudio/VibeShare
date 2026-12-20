// Starts the web client's backend: a service worker when the browser has them, the page
// itself otherwise.
import { APP_BASE } from '../util';

export type BackendMode = 'worker' | 'page';

/** The app folder as a URL ending in `/`; the base is always a folder, never a document. */
function appFolder(base: URL): URL {
  const folder = new URL(base.href);
  if (!folder.pathname.endsWith('/')) folder.pathname += '/';
  folder.search = '';
  folder.hash = '';
  return folder;
}

/**
 * The worker script is beside the app's assets, resolved from the script's own folder
 * rather than from the document. A slash-less in-app URL (for example
 * `…/vibeShare?watch=…`) would otherwise register `…/pages/sw.js` for scope
 * `…/pages/`, leaving the worker unable to intercept `…/vibeShare/api/…` requests.
 */
export function workerScriptUrl(base: URL = APP_BASE): string {
  return new URL('sw.js', appFolder(base)).href;
}

/** The scope of the worker: the whole app folder, including its trailing slash. */
export function workerScope(base: URL = APP_BASE): string {
  return appFolder(base).pathname;
}

function controllerChange(timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    navigator.serviceWorker.addEventListener(
      'controllerchange',
      () => {
        clearTimeout(timer);
        resolve(true);
      },
      { once: true }
    );
  });
}

async function startWorker(): Promise<boolean> {
  await navigator.serviceWorker.register(workerScriptUrl(), { scope: workerScope() });
  const registration = await navigator.serviceWorker.ready;
  if (navigator.serviceWorker.controller) return true;
  // First visit (the worker takes over open pages when it activates) or a hard reload.
  const changed = controllerChange(4000);
  if (navigator.serviceWorker.controller) return true;
  registration.active?.postMessage('claim');
  return changed;
}

export async function startBackend(): Promise<BackendMode> {
  if ('serviceWorker' in navigator && window.isSecureContext) {
    try {
      // Browsers that block workers can leave registration pending forever.
      const timeout = new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 8000));
      if (await Promise.race([startWorker(), timeout])) return 'worker';
    } catch (error) {
      console.warn('No service worker; the client runs in the page', error);
    }
  }
  const { startInPage } = await import('./local');
  await startInPage();
  return 'page';
}
