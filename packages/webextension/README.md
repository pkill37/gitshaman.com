# Gitshaman Source Companion

A Manifest V3 WebExtension for desktop Chrome and Firefox. The toolbar opens public
GitHub repositories, directories, and files in Gitshaman, preserving refs and line
locations using the website's shared URL parser.

The **Gitshaman** DevTools panel uses `devtools.inspectedWindow.getResources()` and
`Resource.getContent()` to inspect loaded JavaScript, TypeScript, CSS, and `.map`
resources on demand. It finds GitHub repository references, reports source-map
directives, and searches literal text with line locations that open in Sources.
This connects running web applications to source exploration without a server.

## Build and load

From the repository root:

```sh
npm run extension:build
npm run test:extension
```

- **Chrome:** open `chrome://extensions`, enable Developer mode, select **Load
  unpacked**, and choose `packages/webextension/dist/chrome`.
- **Firefox:** open `about:debugging#/runtime/this-firefox`, select **Load Temporary
  Add-on**, and choose `packages/webextension/dist/firefox/manifest.json`.

Open or reopen Developer Tools after installation, select **Gitshaman** (it may be
under the overflow menu), and click **Inspect source**. Reload the inspected page
if no resources appear. Enter a symbol or API name to search, then inspect again.
Use the toolbar icon on GitHub, or paste a supported GitHub URL in the popup.

Build outputs contain all runtime code; no remote scripts or dependencies are
loaded. The two builds differ only in Firefox's browser-specific manifest fields.
Temporary Firefox installations disappear on restart. Store publication, signing,
and final store artwork are separate release steps.

## Data and limits

Only `activeTab` is requested, to prefill the toolbar popup after the user opens
it. No content scripts, background worker, broad host permissions, storage, page
evaluation, or telemetry are used. Inspection stays in the DevTools panel's memory
and resets on navigation or closure. Clicking a repository link opens Gitshaman;
the source content itself is never sent there. Repository references may occur in
comments, licenses, or unused code and do not establish dependency provenance.

Inspection covers at most 150 distinct HTTP(S) resources with recognizable source
extensions, four at a time, with a five-second timeout for each content read. It
searches the first 1,000,000 characters per resource, returns up to 20 matching
lines, and bounds repository and source-map references to 40 each. Extensionless
endpoints, inline scripts, workers absent from the resource list, and unavailable
or encoded resources are not inspected. Resource content is supplied by the
browser before truncation, so very large bundles can still require memory.

Source-map directives are reported, including inline-map presence; remote maps
are not downloaded and inline maps are not decoded. Loaded `.map` files can be
searched as text, but original-source reconstruction is not implemented.

**Export report** downloads a versioned JSON report containing resource URLs,
repository clues, source-map references, search text, and matching snippets. URL
query strings, credentials, and fragments are excluded from resource metadata.
Source snippets and search text may contain sensitive information; review reports
before sharing. Reports are not an ingestion format for the native indexer.

Tests cover routing, extraction, limits, and packaged manifests. Chromium and
Firefox UI tests exercise their callback and promise API paths with controlled
DevTools fixtures; they do not replace testing inside each browser's real DevTools.

API references: [Chrome inspectedWindow](https://developer.chrome.com/docs/extensions/reference/api/devtools/inspectedWindow),
[Firefox DevTools extensions](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/Extending_the_developer_tools),
[Firefox manifest settings](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/manifest.json/browser_specific_settings).
