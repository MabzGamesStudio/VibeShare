# VibeShare web client

`web/` is the VibeShare client as a static website: the same app as the desktop client (pages, shorts, search, subscriptions, publishing, credits, sharing). Every client route is a query parameter on the site root, so any static host can serve it, GitHub Pages included. Shared links and QR codes open it on the shared content:

```
https://mabzgamesstudio.github.io/WebPages/pages/vibeShare/?watch=<content id>
```

The other routes work the same way: `?creator=<creator id>`, `?group=<group id>`, `?topic=<topic id>`, `?page=<page id>` (a page configured in *Settings → Pages*) and `?view=search|subscriptions|subscriptions-all|publish|devdata|library|history|nodes|wallet|earn|settings`.

There is no server behind it. The client's backend runs in the visitor's browser, in a service worker: it keeps the visitor's keys, node list and settings in the browser, talks to provider and algorithm nodes directly, checks every chunk against its hash and streams video with seeking, exactly like the desktop client does.

## What is in here

| | |
|---|---|
| `config.json` | What a first-time visitor starts with: the nodes to add and where shared links point. Copied into `web/` by the build. |
| `web/` | The built site: `index.html`, `assets/`, `sw.js` (the service worker), `config.json`, `.nojekyll`, `favicon.svg` and an optional `404.html` fallback page. Commit it after building; CI checks that it matches the sources. |

## Point it at your nodes

Replace the placeholders in `config.json` with the references of your provider and algorithm nodes (each node prints its reference when it starts; `vibeshare info --data <data dir>` prints it too):

```json
{
  "shareBaseUrl": "https://mabzgamesstudio.github.io/WebPages/pages/vibeShare",
  "defaultNodes": [
    "vs:provider:vk1…@https://cdn.example.org",
    "vs:algorithm:vk1…@https://feed.example.org"
  ]
}
```

- `defaultNodes` are added on a visitor's first visit (nodes that are offline then are added anyway and checked again later). Visitors can add, remove and reorder nodes afterwards like in the desktop app; references that do not parse (like the placeholders) are skipped.
- `shareBaseUrl` is where shared links and QR codes point: the site root, without a trailing slash or `index.html`. Without it, they point to wherever the site is hosted. Visitors can change it in *Settings → Sharing*, like desktop users.
- `config.json` can also be edited in the hosting repository without rebuilding; it applies to browsers that have not opened the client yet.

The nodes must be reachable from browsers **over HTTPS**: an https page may not call http addresses (except on the visitor's own computer). Put each node behind a reverse proxy with TLS ([docs/OPERATORS.md](../docs/OPERATORS.md)). Node APIs already accept cross-origin requests from any site (they authenticate with tokens, never cookies).

## Build

```bash
npm install && npm --prefix gui install
npm run build:web          # writes distribution/web
```

The output folder can be overridden without editing the project. A folder on the command line wins over the `VIBESHARE_WEB_OUT` environment variable:

```bash
npm run build:web -- ../../../folder1/folder2/folder3
VIBESHARE_WEB_OUT=/some/default/path npm run build:web
```

The built page looks for the shared favicons relative to the deployed folder — first
`../../favicons/vibeShare/favicon.ico`, then `../../favicons/Mabz/favicon.ico`, then the
bundled `./favicon.svg`. That lets the Pages publish use the repository's existing
`favicons/` folder without copying the `.ico` files into VibeShare. See
[BUILDING.md](../docs/BUILDING.md#5-static-web-client-and-favicon) for details; the admin
console keeps its own favicon.

To try it locally, serve the folder over http on localhost (service workers need https or localhost), for example `npx http-server distribution/web -p 8090`, and open http://localhost:8090. With `vibeshare demo` running, put the demo's two references (printed at start) in `config.json` first.

## Publish on GitHub Pages

Copy the contents of `web/` (including the hidden `.nojekyll`) into the `vibeShare/` folder of the Pages repository and push. Publishing replaces the folder's contents with the built site:

```bash
rsync -a --delete distribution/web/ ../WebPages/pages/vibeShare/
cd ../WebPages && git add pages/vibeShare && git commit -m "Update VibeShare" && git push
```

Or let GitHub Actions do it: add a repository secret `WEBPAGES_TOKEN` (a fine-grained token with *Contents: read and write* on the Pages repository), then run the **Web client** workflow by hand. It builds the site and pushes it to `MabzGamesStudio/WebPages`, folder `pages/vibeShare` (both can be changed when starting the run). On pushes to `main` the workflow only builds the site and keeps it as a downloadable artifact.

## Links and static hosting

Every route is a query parameter on the site root, so every shared link requests the site's `index.html` and the app reads the route from the query string. GitHub Pages project sites, plain nginx, object storage and any other static host serve those links without rewrite rules. Query routes also mean a refresh or a pasted link never asks the host for a path that does not exist.

Links written by earlier builds used paths (`.../watch/<id>`, `.../creator/<id>`, `.../p/<id>`) or `#/` hashes. The app redirects them to the query form once `index.html` has loaded, so they only open on a host that serves `index.html` for those paths:

- **GitHub Pages project sites** serve a project site's custom 404 page only from `404.html` at the **repository root**, not from the site's folder. A deep path link to `pages/vibeShare/...` (such as the old `pages/vibeShare/watch/<id>` links) would otherwise get GitHub's 404 before the app runs. The build's `pages/vibeShare/404.html` is not used for those requests. The **Web client** workflow copies it to the Pages repository root when that root has no `404.html` of its own; for a manual publish, copy `distribution/web/404.html` to the Pages repository root as well. The page walks up to the folder holding `sw.js`, boots the client from there and lets it rewrite the old path to its query URL. A host with its own error page (for example an nginx fallback) needs no extra file; query links need no such fallback either.
- **nginx** serves a path only if a file matches it unless the site has a fallback such as `try_files $uri $uri/ /index.html;` in its `location` block. Without it, path links 404; query links work. The generated `404.html` works only if the server is configured to use it as the error page.
- **`#/` links** never reach the server and keep working once the site's `index.html` loads.

Publishing replaces `pages/vibeShare/`, so a separate folder that an earlier build published under it, such as `pages/vibeShare/web/`, is removed. URLs and shared links in that old form are not redirected by the new build; add redirects in the Pages repository if they should keep opening the current client.

## Good to know

- **Keys live in the browser.** Each visitor gets an identity on their first visit, stored in the site's IndexedDB. Clearing the site's data deletes it: *Settings → Identity* shows the backup, which restores it in any client (web or desktop).
- **The origin is shared.** Everything under `https://mabzgamesstudio.github.io/` is one origin, so every Pages site of the account can read what the web client stores. Only host pages you trust there, or give the web client its own domain.
- **Earning by storing data** for providers needs a client that keeps running, so it is only in the desktop app and `vibeshare client`.
- **Without service workers** (some private windows, plain http), the backend runs in the page instead: everything works, but videos load completely before they play.
