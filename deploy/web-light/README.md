# Web-light on a static host (Cloudflare Pages)

`npm run build:web` builds the client with `VITE_APILIX_LIGHT=1` and copies `_headers`
next to `index.html`. Publish `packages/client/dist` on any HTTPS static host.

- `_headers` is the Cloudflare Pages format: a Content-Security-Policy, `nosniff`,
  no referrer, `frame-ancestors 'none'`.
- Checked in Chrome with these headers (served locally): import, Runner with a CSV, scripts in
  the Worker, no CSP violation. Not checked: the deployed site with Chrome's local network
  permission, Firefox, Safari.
- Local agent from an HTTPS page: start it with the site's exact origin,
  `npm run agent -- https://<your-site>`.
- Nothing here publishes anything: no workflow, no token.
