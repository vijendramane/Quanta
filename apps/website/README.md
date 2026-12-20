# Quanta website

The product website: home page, Quanta Studio, use cases, pricing, help center, contact, about,
changelog, documentation and the live demo. It is a static site, published to GitHub Pages by
`.github/workflows/pages.yml`.

```sh
(cd ../../packages/sdk-js && npm ci && npm run build)   # Studio and the widget use the SDK
npm ci
npm run serve        # build and serve on http://localhost:4321/Quanta/
npm test             # build, then check links, every page on desktop and phone, animations, forms, demo
SCREENSHOTS=1 npm test   # also refresh docs/screenshots/website-*.png
```

## Where things are

| Path | What it holds |
| --- | --- |
| `site.config.json` | Name, tagline, URLs, owner, contact email. Environment variables override it (see below). |
| `src/pages/*.html` | One file per page. A comment header sets `title`, `description`, `script` and `bg` (background strength: `hero`, `calm` or `quiet`). |
| `src/partials/` | Reusable blocks included with `{{> name}}`: `header`, `footer`, and one file per home page section in `home/`. |
| `src/styles/*.css` | Stylesheet modules, joined in file-name order into `assets/site.css`: tokens, base, background, components, header, pages, home. The build stops if a module has unbalanced braces. |
| `src/data/*.json` | Content kept out of the markup: `pricing.json`, `help.json` (help center topics and answers; `"home": true` also shows an answer on the home page) and `changelog.json`. |
| `src/docs/*.md` | Documentation pages. |
| `src/assets/js/` | ES modules: `background.js` (the WebGL background on every page), `site.js` (menus, theme, reveals), `home.js` and `home/*.js` (one module per home section), plus the scripts for the help center, contact form, get-started page and demo. |
| `src/assets/fonts/` | Inter, self-hosted (SIL Open Font License), so the site makes no third-party requests. |
| `src/assets/js/studio.js` | **Quanta Studio** (`studio.html`): CSV/JSON import, field mapping, building the index with the SDK in the browser, a live preview, the zip download and saved projects (IndexedDB). Nothing is uploaded. |
| *(build output)* | `assets/sdk/` (the SDK and engine for the browser), `assets/quanta-search.js` (the widget's short URL), `assets/bundles/demo/` (a live sample bundle used on the home page and in the docs) and `assets/samples/faq.json` (Studio's help-center sample). |
| `scripts/` | Renders the social preview image (`render-og.mjs`) and the 30-second intro film (`render-video.mjs`). |

## Settings

| `site.config.json` | Environment variable | Used for |
| --- | --- | --- |
| `siteUrl`, `base` | `SITE_URL`, `SITE_BASE` | Where the site is published. |
| `consoleUrl` | `CONSOLE_URL` | Your live Quanta Cloud console. Empty (the default): **Start free** opens Quanta Studio and **My projects** its saved projects; no server is needed. |
| `apiUrl` | `API_URL` | Shown in code samples. |
| `contactEmail` | `CONTACT_EMAIL` | Contact form and legal pages. Empty: the contact form opens a pre-filled GitHub issue instead of an email. |
| `owner`, `ownerUrl` | `SITE_OWNER`, `SITE_OWNER_URL` | The footer credit and the About page. |

## Motion and accessibility

Every animation pauses when off screen or when the tab is hidden, and the site honours
`prefers-reduced-motion`: the background draws one still frame and nothing moves. Without WebGL the
background falls back to a CSS gradient. Dark is the default theme; the toggle in the header
switches to light and remembers the choice.
