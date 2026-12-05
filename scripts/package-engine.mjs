import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
const destination = path.resolve('.cache/releases', `${process.platform}-${process.arch}`);
const stage = path.join(destination, 'package');
fs.rmSync(stage, { recursive: true, force: true });
fs.mkdirSync(stage, { recursive: true });
const manifest = JSON.parse(fs.readFileSync('packages/cli/package.json', 'utf8'));
manifest.os = [process.platform];
manifest.cpu = [process.arch];
delete manifest.scripts;
fs.writeFileSync(path.join(stage, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
fs.copyFileSync('packages/cli/README.md', path.join(stage, 'README.md'));
fs.cpSync('packages/cli/dist', path.join(stage, 'dist'), { recursive: true });
const packed = spawnSync(
  process.platform === 'win32' ? 'npm.cmd' : 'npm',
  ['pack', '--json', '--pack-destination', destination],
  { cwd: stage, encoding: 'utf8', shell: process.platform === 'win32' }
);
if (packed.error || packed.status !== 0) throw new Error(packed.error?.message ?? packed.stderr);
const result = JSON.parse(packed.stdout);
const metadata = (Array.isArray(result) ? result : Object.values(result)).find(
  (entry) => entry.name === manifest.name
);
if (
  !metadata ||
  typeof metadata.filename !== 'string' ||
  path.basename(metadata.filename) !== metadata.filename
)
  throw new Error('npm pack returned invalid archive metadata.');
const { filename } = metadata;
const archive = path.join(destination, filename);
const hash = crypto.createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
fs.writeFileSync(path.join(destination, 'SHA256SUMS'), `${hash}  ${filename}\n`);
console.log(archive);
