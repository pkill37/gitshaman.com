import { build } from 'esbuild';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';

const root = new URL('./', import.meta.url);
const src = new URL('src/', root);
const manifest = JSON.parse(await readFile(new URL('manifest.json', root), 'utf8'));
for (const browser of ['chrome', 'firefox']) {
  const output = new URL(`dist/${browser}/`, root);
  await mkdir(output, { recursive: true });
  await build({
    entryPoints: ['popup', 'devtools', 'panel'].map((name) => new URL(`${name}.mjs`, src).pathname),
    outdir: output.pathname,
    bundle: true,
    format: 'iife',
    target: ['chrome120', 'firefox140'],
  });
  for (const file of ['popup.html', 'devtools.html', 'panel.html', 'style.css']) {
    await cp(new URL(file, src), new URL(file, output));
  }
  const browserManifest = { ...manifest };
  if (browser === 'chrome') delete browserManifest.browser_specific_settings;
  await writeFile(
    new URL('manifest.json', output),
    `${JSON.stringify(browserManifest, null, 2)}\n`
  );
}
console.log('Built packages/webextension/dist/{chrome,firefox}');
