import { analyzeSource, isSourceResource, MAX_RESOURCES, repositoryTarget } from './signals';

const api = globalThis.browser ?? globalThis.chrome;
const inspected = api.devtools.inspectedWindow;
const status = document.querySelector('#status');
const results = document.querySelector('#results');
const scan = document.querySelector('#scan');
const exportButton = document.querySelector('#export');
let generation = 0;
let report = null;

// Firefox exposes promises, Chrome's long-standing chrome.* DevTools API uses callbacks.
function resources() {
  if (globalThis.browser) return inspected.getResources();
  return new Promise((resolve, reject) => {
    inspected.getResources((items) => {
      const error = api.runtime.lastError;
      if (error) reject(new Error(error.message));
      else resolve(items);
    });
  });
}

function content(resource) {
  const pending = globalThis.browser
    ? resource.getContent()
    : new Promise((resolve, reject) => {
        resource.getContent((text, encoding) => {
          const error = api.runtime.lastError;
          if (error) reject(new Error(error.message));
          else resolve([text, encoding]);
        });
      });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Resource timed out')), 5000);
    Promise.resolve(pending).then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

function element(tag, text, parent) {
  const node = document.createElement(tag);
  node.textContent = text;
  parent.append(node);
  return node;
}

function link(text, href, parent) {
  const node = element('a', text, parent);
  node.href = href;
  node.target = '_blank';
  node.rel = 'noopener noreferrer';
}

function render(item) {
  const card = element('article', '', results);
  element('h2', item.url, card);
  for (const repository of item.repositories) {
    const target = repositoryTarget(repository);
    if (target) link(`Explore ${new URL(repository).pathname.slice(1)} ↗`, target, card);
  }
  for (const map of item.sourceMaps) element('p', `Source map: ${map}`, card);
  for (const match of item.matches) {
    const button = element('button', `Open line ${match.line} in Sources`, card);
    button.type = 'button';
    button.addEventListener('click', () => {
      api.devtools.panels.openResource(item.originalUrl, match.line - 1);
    });
    element('pre', match.preview, card);
  }
  if (item.truncated) element('p', 'Source inspection truncated at 1,000,000 characters.', card);
  if (item.error) element('p', 'Source unavailable, encoded, or timed out.', card);
}

document.querySelector('#scan-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const current = ++generation;
  scan.disabled = true;
  exportButton.disabled = true;
  report = null;
  results.replaceChildren();
  status.textContent = 'Reading loaded source…';
  const query = document.querySelector('#query').value.trim();
  try {
    const loaded = await resources();
    if (current !== generation) return;
    const seen = new Set();
    const eligible = loaded.filter((resource) => {
      if (!isSourceResource(resource.url) || seen.has(resource.url)) return false;
      seen.add(resource.url);
      return true;
    });
    const selected = eligible.slice(0, MAX_RESOURCES);
    const items = [];
    let next = 0;
    // Bound concurrent resource reads; a navigation invalidates all pending work.
    await Promise.all(
      Array.from({ length: Math.min(4, selected.length) }, async () => {
        while (next < selected.length && current === generation) {
          const resource = selected[next++];
          let item;
          try {
            const [text, encoding] = await content(resource);
            if (encoding || typeof text !== 'string') throw new Error('Unsupported content');
            item = analyzeSource(resource.url, text, query);
          } catch {
            item = { ...analyzeSource(resource.url, '', query), error: true };
          }
          if (current !== generation) return;
          items.push(item);
          render({ ...item, originalUrl: resource.url });
          status.textContent = `Inspected ${items.length} / ${selected.length} resources…`;
        }
      })
    );
    if (current !== generation) return;
    report = {
      version: 1,
      capturedAt: new Date().toISOString(),
      query,
      eligible: eligible.length,
      resources: items,
    };
    exportButton.disabled = false;
    const unavailable = items.filter((item) => item.error).length;
    status.textContent = `Inspected ${items.length} resources. ${unavailable} unavailable. ${Math.max(0, eligible.length - MAX_RESOURCES)} omitted by limit.`;
    if (!items.length)
      status.textContent =
        'No supported source URLs found. Reload the page with DevTools open, then inspect again.';
  } catch {
    if (current === generation)
      status.textContent = 'Could not read resources. Reopen DevTools and try again.';
  } finally {
    if (current === generation) scan.disabled = false;
  }
});

api.devtools.network.onNavigated.addListener(() => {
  generation++;
  report = null;
  results.replaceChildren();
  scan.disabled = false;
  exportButton.disabled = true;
  status.textContent = 'Page navigated. Inspect again to read the new source.';
});

exportButton.addEventListener('click', () => {
  if (!report) return;
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' })
  );
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = 'gitshaman-source-report.json';
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});
