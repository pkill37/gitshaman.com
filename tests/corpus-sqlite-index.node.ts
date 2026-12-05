import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { test } from 'node:test';
import { CODE_INDEX_VERSION, MIN_SUPPORTED_CODE_INDEX_VERSION } from '../src/lib/code-index';
import { CURATED_REPOS } from '../src/lib/curated-repos';
import { CORPUS_REPOS_DIR } from '../scripts/static-asset-paths';

test('cached curated indexes match their manifest, revision, file count, and supported schema', (t) => {
  const repositories = CURATED_REPOS.filter((repo) =>
    fs.existsSync(
      path.join(CORPUS_REPOS_DIR, repo.owner, repo.repo, repo.revision, 'code-index.sqlite')
    )
  );
  if (!repositories.length) {
    t.skip('No local corpus indexes; run npm run corpus:sync to validate cached artifacts');
    return;
  }
  for (const repo of repositories) {
    const directory = path.join(CORPUS_REPOS_DIR, repo.owner, repo.repo, repo.revision);
    const manifest = JSON.parse(
      fs.readFileSync(path.join(directory, 'repo-manifest.json'), 'utf8')
    );
    const db = new Database(path.join(directory, 'code-index.sqlite'), {
      readonly: true,
      fileMustExist: true,
    });
    try {
      const metadata = db.prepare('SELECT * FROM Metadata LIMIT 1').get();
      assert.ok(metadata, repo.id);
      assert.ok(
        Number(metadata.Version) >= MIN_SUPPORTED_CODE_INDEX_VERSION &&
          Number(metadata.Version) <= CODE_INDEX_VERSION,
        repo.id
      );
      assert.equal(metadata.Owner, repo.owner, repo.id);
      assert.equal(metadata.Repo, repo.repo, repo.id);
      assert.equal(metadata.Branch, repo.revision, repo.id);
      assert.equal(metadata.BuildSignature, manifest.buildSignature, repo.id);
      assert.ok(Number.isFinite(Date.parse(String(metadata.CreatedAt))), repo.id);
      assert.equal(
        metadata.FileCount,
        db.prepare('SELECT count(*) AS Count FROM Files').get()?.Count,
        repo.id
      );
      const objects = new Set(
        db
          .prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view')")
          .all()
          .map((row) => row.name)
      );
      for (const name of [
        'Files',
        'Symbols',
        'References',
        'FileSearch',
        'SymbolSearch',
        ...(Number(metadata.Version) >= 3
          ? ['Edges', 'GuideLinks', 'Concepts', 'ConceptLinks']
          : []),
      ])
        assert.ok(objects.has(name), `${repo.id}: missing ${name}`);
    } finally {
      db.close();
    }
  }
});
