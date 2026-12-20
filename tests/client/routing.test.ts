// The client's route contract: every route is a query parameter on the app folder, so it
// works on a static host with no path fallback. Legacy path and hash links redirect here.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// gui/src/util.ts is browser code (it also holds the clipboard helper), so the Node test
// program does not typecheck it through a static import; the test loads it the way the
// other browser-module tests do and checks the exact string contract the client relies on.
interface ClientRoutes {
  readonly CLIENT_VIEWS: readonly string[];
  queryPath(params: Record<string, string | undefined>, hash?: string): string;
  viewPath(view: string, params?: Record<string, string | undefined>, hash?: string): string;
  searchPath(q?: string): string;
  watchPath(id: string): string;
  creatorPath(id: string): string;
  groupPath(id: string): string;
  topicPath(id: string): string;
  pagePath(pageId: string): string;
  profilePath(kind: string | undefined, id: string): string;
  legacyRoute(pathname: string, search?: string, hash?: string): string;
  canonicalAppFolder(basePath: string, pathname: string, search: string, hash: string): string | null;
  routeKey(search: string): string;
  routeKeyOf(to: string): string;
  pastedWatchId(text: string): string | null;
}

const routes = (await import(pathToFileURL(resolve(import.meta.dirname, '../../gui/src/util.ts')).href)) as ClientRoutes;
const {
  CLIENT_VIEWS,
  canonicalAppFolder,
  creatorPath,
  groupPath,
  legacyRoute,
  pagePath,
  pastedWatchId,
  profilePath,
  queryPath,
  routeKey,
  routeKeyOf,
  searchPath,
  topicPath,
  viewPath,
  watchPath,
} = routes;

describe('client routes live in query parameters', () => {
  it('lists the views the root dispatcher understands', () => {
    assert.deepEqual([...CLIENT_VIEWS], [
      'search',
      'subscriptions',
      'subscriptions-all',
      'publish',
      'devdata',
      'library',
      'history',
      'nodes',
      'wallet',
      'earn',
      'settings',
    ]);
  });

  it('builds query paths in the order given, leaving out empty values', () => {
    assert.equal(queryPath({ view: 'settings', tab: 'privacy' }), '/?view=settings&tab=privacy');
    assert.equal(queryPath({ q: 'cats & dogs', empty: '', missing: undefined }), '/?q=cats%20%26%20dogs');
    assert.equal(queryPath({}), '/');
  });

  it('puts the view first and keeps the other params in order', () => {
    assert.equal(viewPath('settings', { tab: 'privacy', section: 'sharing' }), '/?view=settings&tab=privacy&section=sharing');
    assert.equal(viewPath('subscriptions-all'), '/?view=subscriptions-all');
    assert.equal(viewPath('search', { q: 'cats' }), '/?view=search&q=cats');
  });

  it('builds a search path with and without a query', () => {
    assert.equal(searchPath(), '/?view=search');
    assert.equal(searchPath(''), '/?view=search');
    assert.equal(searchPath('cats & dogs'), '/?view=search&q=cats%20%26%20dogs');
  });

  it('puts the video page on the root and every other page in ?page=', () => {
    assert.equal(pagePath('videos'), '/');
    assert.equal(pagePath('home'), '/');
    assert.equal(pagePath('shorts'), '/?page=shorts');
    assert.equal(pagePath('name:friend'), '/?page=name%3Afriend');
  });

  it('builds content and profile paths as query parameters', () => {
    assert.equal(watchPath('vs1abc~yt:dQw4w9WgXcQ'), '/?watch=vs1abc~yt%3AdQw4w9WgXcQ');
    assert.equal(creatorPath('name:friend'), '/?creator=name%3Afriend');
    assert.equal(groupPath('grp1'), '/?group=grp1');
    assert.equal(topicPath('tp1'), '/?topic=tp1');
    assert.equal(profilePath('creator', 'name:friend'), '/?creator=name%3Afriend');
    assert.equal(profilePath('group', 'grp1'), '/?group=grp1');
    assert.equal(profilePath('topic', 'tp1'), '/?topic=tp1');
    assert.equal(profilePath(undefined, 'name:friend'), '/?creator=name%3Afriend', 'a plain profile is a creator page');
  });

  it('reads the active route from the query string with a fixed precedence', () => {
    // No route at all is the videos home page.
    assert.equal(routeKey(''), 'page:videos');
    assert.equal(routeKey('?'), 'page:videos');
    assert.equal(routeKey('?foo=bar'), 'page:videos');
    assert.equal(routeKey('?view=nope'), 'page:videos');

    assert.equal(routeKey('?view=settings&tab=privacy'), 'view:settings');
    assert.equal(routeKey('?view=subscriptions'), 'view:subscriptions');
    assert.equal(routeKey('?view=subscriptions-all'), 'view:subscriptions-all');
    assert.equal(routeKey('?page=shorts'), 'page:shorts');
    assert.equal(routeKey('?page=videos'), 'page:videos');
    assert.equal(routeKey('?watch=vs1x&p=foo'), 'watch:vs1x');
    assert.equal(routeKey('?creator=name:friend'), 'creator:name:friend');
    assert.equal(routeKey('?group=grp1'), 'group:grp1');
    assert.equal(routeKey('?topic=tp1'), 'topic:tp1');

    // watch, creator, group, topic, page, then view.
    assert.equal(routeKey('?watch=vs1x&creator=name:friend&page=shorts&view=settings'), 'watch:vs1x');
    assert.equal(routeKey('?creator=name:friend&group=grp1&topic=tp1&page=shorts&view=settings'), 'creator:name:friend');
    assert.equal(routeKey('?group=grp1&topic=tp1&page=shorts&view=settings'), 'group:grp1');
    assert.equal(routeKey('?topic=tp1&page=shorts&view=settings'), 'topic:tp1');
    assert.equal(routeKey('?page=shorts&view=settings'), 'page:shorts');

    // Empty id values do not take part in the match.
    assert.equal(routeKey('?watch=&creator=name:friend'), 'creator:name:friend');
    assert.equal(routeKey('?page=&view=settings'), 'view:settings');

    // The dispatcher decodes values, so an encoded id keeps its real form.
    assert.equal(routeKey('?watch=vs1abc~yt%3AdQw4w9WgXcQ'), 'watch:vs1abc~yt:dQw4w9WgXcQ');
  });

  it('reads the active route from any link, query or legacy path', () => {
    assert.equal(routeKeyOf('/search?q=cat'), 'view:search');
    assert.equal(routeKeyOf('/watch/vs1x'), 'watch:vs1x');
    assert.equal(routeKeyOf('/p/shorts'), 'page:shorts');
    assert.equal(routeKeyOf('/?creator=name:friend'), 'creator:name:friend');
    assert.equal(routeKeyOf('/settings#history'), 'view:settings');
    assert.equal(routeKeyOf('/creator/name:friend'), 'creator:name:friend');
    assert.equal(routeKeyOf('/group/grp1'), 'group:grp1');
    assert.equal(routeKeyOf('/topic/tp1'), 'topic:tp1');
    assert.equal(routeKeyOf('/subscriptions/all'), 'view:subscriptions-all');
    assert.equal(routeKeyOf('/'), 'page:videos');
    assert.equal(routeKeyOf('/?watch=vs1x&p=foo'), 'watch:vs1x');
    assert.equal(routeKeyOf('/watch/vs1x?p=foo'), 'watch:vs1x');
  });

  it('redirects a legacy path to the canonical query route, keeping useful params', () => {
    assert.equal(legacyRoute('/watch/vs1x', '?p=foo'), '/?watch=vs1x&p=foo');
    assert.equal(legacyRoute('/creator/name:friend'), '/?creator=name%3Afriend');
    assert.equal(legacyRoute('/group/grp1'), '/?group=grp1');
    assert.equal(legacyRoute('/topic/tp1'), '/?topic=tp1');
    assert.equal(legacyRoute('/p/shorts'), '/?page=shorts');
    assert.equal(legacyRoute('/search', '?q=cat'), '/?view=search&q=cat');
    assert.equal(legacyRoute('/subscriptions'), '/?view=subscriptions');
    assert.equal(legacyRoute('/subscriptions/all'), '/?view=subscriptions-all');
    assert.equal(legacyRoute('/publish'), '/?view=publish');
    assert.equal(legacyRoute('/devdata'), '/?view=devdata');
    assert.equal(legacyRoute('/library'), '/?view=library');
    assert.equal(legacyRoute('/history'), '/?view=history');
    assert.equal(legacyRoute('/nodes'), '/?view=nodes');
    assert.equal(legacyRoute('/wallet'), '/?view=wallet');
    assert.equal(legacyRoute('/earn'), '/?view=earn');
    assert.equal(legacyRoute('/settings'), '/?view=settings');
    assert.equal(legacyRoute('/settings', '?tab=privacy', '#history'), '/?view=settings&tab=privacy#history');

    // Trailing slashes are tolerated.
    assert.equal(legacyRoute('/watch/vs1x/'), '/?watch=vs1x');
    assert.equal(legacyRoute('/settings/'), '/?view=settings');

    // The root itself is already the canonical page; query routes are left alone.
    assert.equal(legacyRoute('/'), '/');
    assert.equal(legacyRoute('/', '?watch=vs1x&p=foo'), '/?watch=vs1x&p=foo');
    assert.equal(legacyRoute('/', '?view=settings&tab=privacy'), '/?view=settings&tab=privacy');

    // An unknown path falls back to the home page, keeping the query.
    assert.equal(legacyRoute('/does-not-exist'), '/');
    assert.equal(legacyRoute('/does-not-exist', '?foo=bar'), '/?foo=bar');
  });

  it('canonicalizes a slash-less app folder in place, keeping the destination and query', () => {
    // GitHub Pages serves the folder, but an in-app history entry or shared link can be
    // slash-less. Adding the slash must not change the query route or its fragment.
    assert.equal(
      canonicalAppFolder('/WebPages/pages/vibeShare', '/WebPages/pages/vibeShare', '?watch=vs1x', ''),
      '/WebPages/pages/vibeShare/?watch=vs1x'
    );
    assert.equal(
      canonicalAppFolder('/WebPages/pages/vibeShare', '/WebPages/pages/vibeShare', '?view=settings&tab=privacy', '#history'),
      '/WebPages/pages/vibeShare/?view=settings&tab=privacy#history'
    );
    assert.equal(canonicalAppFolder('/WebPages/pages/vibeShare', '/WebPages/pages/vibeShare', '', ''), '/WebPages/pages/vibeShare/');

    // Already the folder, a route inside it, or the domain root: nothing to rewrite.
    assert.equal(canonicalAppFolder('/WebPages/pages/vibeShare', '/WebPages/pages/vibeShare/', '?watch=vs1x', ''), null);
    assert.equal(canonicalAppFolder('/WebPages/pages/vibeShare', '/WebPages/pages/vibeShare/watch/vs1x', '', ''), null);
    assert.equal(canonicalAppFolder('/WebPages/pages/vibeShare', '/WebPages/pages/other', '', ''), null);
    assert.equal(canonicalAppFolder('/', '/', '?watch=vs1x', ''), null);
    assert.equal(canonicalAppFolder('/web', '/web', '?watch=vs1x', ''), '/web/?watch=vs1x');
  });

  it('turns old #/ links into canonical query routes', () => {
    assert.equal(legacyRoute('/', '', '#/watch/vs1x'), '/?watch=vs1x');
    assert.equal(legacyRoute('/', '', '#/creator/name:friend'), '/?creator=name%3Afriend');
    assert.equal(legacyRoute('/', '', '#/settings'), '/?view=settings');
    assert.equal(legacyRoute('/', '', '#/search?q=cat'), '/?view=search&q=cat');
    assert.equal(legacyRoute('/', '', '#/p/shorts'), '/?page=shorts');
    assert.equal(legacyRoute('/settings', '', '#history'), '/?view=settings#history', 'a plain hash is not a route and stays');
  });

  it('opens pasted web URLs as their source ids, but still searches plain text', () => {
    assert.equal(pastedWatchId('  https://example.com/videos/a.mp4?x=1  '), `url:${encodeURIComponent('https://example.com/videos/a.mp4?x=1')}`);
    assert.equal(pastedWatchId('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), 'yt:dQw4w9WgXcQ');
    assert.equal(pastedWatchId('vs12thryuvl3ed3zrbmr2eu6jpm4ykeqb3arczxajt57qnrgkjkiwha'), 'vs12thryuvl3ed3zrbmr2eu6jpm4ykeqb3arczxajt57qnrgkjkiwha');
    assert.equal(pastedWatchId('url:https%3A%2F%2Fexample.com%2Fa.mp4'), 'url:https%3A%2F%2Fexample.com%2Fa.mp4');
    assert.equal(pastedWatchId('cat videos'), null, 'ordinary text stays a search');
    assert.equal(pastedWatchId('http://'), null, 'a malformed URL is not a destination');
    assert.equal(pastedWatchId('   '), null);
  });

  it('canonicalizes a slash-less app folder whose destination is an old #/ route', () => {
    // main.tsx rewrites the hash route first and then canonicalizes the exact app folder.
    // The combined old-link case lands on the slashed folder with the query route intact.
    const target = legacyRoute('/WebPages/pages/vibeShare', '', '#/watch/vs1x');
    assert.equal(target, '/?watch=vs1x');
    const search = target.slice(target.indexOf('?'));
    assert.equal(
      canonicalAppFolder('/WebPages/pages/vibeShare', '/WebPages/pages/vibeShare', search, ''),
      '/WebPages/pages/vibeShare/?watch=vs1x'
    );
  });
});
