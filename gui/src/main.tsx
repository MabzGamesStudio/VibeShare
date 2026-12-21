import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { App } from './App';
import { AppProvider } from './state';
import { APP_BASE_PATH, canonicalAppFolder, legacyRoute } from './util';
import './styles.css';
import './mobileInputs.css';

const root = createRoot(document.getElementById('root')!);

/**
 * The folder the client is served from ('/' at the root): every route is relative to it,
 * so the same build works at a domain root and in any folder of a static host. It is the
 * folder the script came from — never the document's URL, which on a deep link served as
 * the app (the daemon's fallback) sits inside the routes and would make every link grow
 * another /p on each visit.
 */
const base = APP_BASE_PATH;
const routeBase = base === '/' ? '/' : `${base}/`;

// Links made before the routes moved to the query string (`…/#/watch/x`) still open.
if (/^#\//.test(location.hash)) {
  const target = legacyRoute(location.pathname, location.search, location.hash);
  history.replaceState(null, '', `${base === '/' ? '' : base}${target}`);
}

// A static host may hand the app folder over without its trailing slash (GitHub Pages
// redirects that URL, but an in-app history entry or a shared link can still be slash-less).
// Canonicalize the exact folder to `…/` before rendering: the router's basename is the
// folder with its slash, and every relative URL then resolves inside the folder. The query
// and hash are kept, so the destination itself does not change.
const canonical = canonicalAppFolder(base, location.pathname, location.search, location.hash);
if (canonical) history.replaceState(history.state, '', canonical);

function render() {
  root.render(
    <StrictMode>
      <BrowserRouter basename={routeBase}>
        <AppProvider>
          <App />
        </AppProvider>
      </BrowserRouter>
    </StrictMode>
  );
}

if (__VIBESHARE_WEB__) {
  // The web client: every destination is the same served page with a different query
  // string, so the static host never has to resolve a route path; backend in the browser.
  root.render(<div className="boot">Starting VibeShare…</div>);
  import('./web/start')
    .then(({ startBackend }) => startBackend())
    .then(() => render())
    .catch((error: Error) => root.render(<div className="boot">VibeShare could not start: {error.message}</div>));
} else {
  render();
}
