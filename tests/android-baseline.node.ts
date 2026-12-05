import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildAndroidWorkspace } from '../scripts/android-workspace';
import { ANDROID_BASE_REVISION } from '../src/lib/android/workspace';
import { CURATED_REPOS } from '../src/lib/curated-repos';

test('stock AOSP and both distributions track the same Android release', () => {
  const configs = CURATED_REPOS.filter((repo) => repo.androidWorkspace);
  assert.equal(configs.length, 3);
  for (const config of configs) {
    assert.equal(config.androidWorkspace!.aospRevision, ANDROID_BASE_REVISION);
    const lock = JSON.parse(fs.readFileSync(`src/curated/android-locks/${config.id}.json`, 'utf8'));
    assert.equal(lock.manifestCommit, config.revision);
    for (const project of lock.projects) {
      if (project.url.startsWith('https://android.googlesource.com/'))
        assert.equal(project.revision, ANDROID_BASE_REVISION);
    }
  }
  const stock = configs.find((config) => config.owner === 'aosp-mirror')!;
  assert.equal(`refs/tags/${stock.ref}`, ANDROID_BASE_REVISION);
});

test('workspace builds reject a different Android baseline before checkout', async () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'gitshaman-baseline-'));
  try {
    const config = {
      ...CURATED_REPOS.find((repo) => repo.owner === 'aosp-mirror')!,
      androidWorkspace: {
        projects: ['build/blueprint'],
        manifestUrl: 'https://android.googlesource.com/platform/manifest',
        aospRevision: ANDROID_BASE_REVISION,
      },
    };
    const root = path.join(temporary, config.owner, config.repo, config.revision);
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(
      path.join(root, 'default.xml'),
      '<manifest><remote name="aosp" fetch=".."/><default remote="aosp" revision="refs/tags/android-16.0.0_r1"/><project name="platform/build/blueprint" path="build/blueprint"/></manifest>'
    );
    await assert.rejects(
      buildAndroidWorkspace(config, {
        corpusRoot: temporary,
        lockRoot: temporary,
        runRepo: async (args) => {
          assert.notEqual(args[0], 'sync', 'must reject before repo sync');
          if (args[0] === 'manifest')
            fs.writeFileSync(
              args[args.indexOf('-o') + 1],
              fs.readFileSync(path.join(root, 'default.xml'))
            );
        },
      }),
      /Android baseline mismatch/
    );
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});
