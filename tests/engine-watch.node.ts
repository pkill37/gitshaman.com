import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { currentGeneration } from '../packages/cli/src/analysis';
import { watchAnalysis } from '../packages/cli/src/watch';
import { cliFixture } from './helpers/cli-fixture';

test(
  'watch publishes edits and stops with a complete immutable generation',
  { timeout: 20000 },
  async (t) => {
    const root = cliFixture();
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const controller = new AbortController();
    t.after(() => controller.abort());
    const signatures: string[] = [];
    await watchAnalysis(
      root,
      {},
      (snapshot) => {
        signatures.push(snapshot.signature);
        if (signatures.length === 1)
          fs.appendFileSync(
            path.join(root, 'src/auth.ts'),
            '\nexport function watch_added() { return 1; }\n'
          );
        else if (signatures[0] !== snapshot.signature) controller.abort();
      },
      controller.signal
    );
    assert.ok(signatures.length >= 2);
    assert.notEqual(signatures[0], signatures.at(-1));
    const { directory } = currentGeneration(root);
    assert.match(
      fs.readFileSync(path.join(directory, 'source/src/auth.ts'), 'utf8'),
      /watch_added/
    );
    assert.ok(!fs.existsSync(path.join(root, '.gitshaman/writer.lock')));
  }
);
