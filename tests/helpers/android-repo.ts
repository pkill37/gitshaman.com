import fs from 'node:fs';
import path from 'node:path';
import { XMLBuilder } from 'fast-xml-parser';
import type { AndroidLockedProject } from '../../src/lib/android/workspace';
import type { RepoCommandRunner } from '../../scripts/android-repo';

export function repoManifestFixture(projects: AndroidLockedProject[], pinned = false): string {
  return new XMLBuilder({ ignoreAttributes: false }).build({
    manifest: {
      remote: { '@_name': 'upstream', '@_fetch': 'https://source.example/' },
      project: projects.map((project) => ({
        '@_name': project.name,
        '@_path': project.path,
        '@_remote': 'upstream',
        '@_revision': pinned ? project.commit : project.revision,
        copyfile: project.mappings
          .filter((mapping) => mapping.kind === 'copyfile')
          .map((mapping) => ({ '@_src': mapping.src, '@_dest': mapping.dest })),
        linkfile: project.mappings
          .filter((mapping) => mapping.kind === 'linkfile')
          .map((mapping) => ({ '@_src': mapping.src, '@_dest': mapping.dest })),
      })),
    },
  });
}

export function androidRepoFixture(options: {
  projects: AndroidLockedProject[];
  manifestFiles?: Record<string, string>;
  events?: string[];
  sync?: (cwd: string) => Promise<void>;
}): RepoCommandRunner {
  return async (args, cwd) => {
    options.events?.push(args.join(' '));
    if (args[0] === 'init') {
      const manifestRoot = path.join(cwd, '.repo', 'manifests');
      fs.mkdirSync(manifestRoot, { recursive: true });
      for (const [file, content] of Object.entries(
        options.manifestFiles ?? { 'default.xml': '<manifest/>' }
      ))
        fs.writeFileSync(path.join(manifestRoot, file), content);
    } else if (args[0] === 'manifest') {
      const exclusions = path.join(cwd, '.repo/local_manifests/gitshaman-exclude.xml');
      const excluded = fs.existsSync(exclusions) ? fs.readFileSync(exclusions, 'utf8') : '';
      fs.writeFileSync(
        args[args.indexOf('-o') + 1],
        repoManifestFixture(
          options.projects.filter((project) => !excluded.includes(`path="${project.path}"`)),
          args.includes('-r')
        )
      );
    } else if (args[0] === 'sync') {
      await options.sync?.(cwd);
    } else throw new Error(`Unexpected repo command: ${args.join(' ')}`);
  };
}
