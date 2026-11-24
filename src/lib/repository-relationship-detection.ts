import { load as loadYaml } from 'js-yaml';
import {
  mergeRelationshipCatalogs,
  normalizeRepositoryUrl,
  type RelationshipCatalog,
  type RepositoryRelationship,
} from './repository-relationship-types';

export interface RelationshipManifest {
  repositoryUrl: string;
  revision: string;
  path: string;
  content: string;
  evidenceUrl: string;
}

/** Parse direct declarations only. No dependency traversal or repository equivalence inference. */
export function detectRepositoryRelationships(input: RelationshipManifest): RelationshipCatalog {
  const source = normalizeRepositoryUrl(input.repositoryUrl);
  const result: RelationshipCatalog = { repositories: source ? [source] : [], relationships: [] };
  if (!source) return result;
  function add(
    url: string,
    kind: RepositoryRelationship['kind'],
    label: string,
    context: string,
    revision?: string
  ) {
    const target = normalizeRepositoryUrl(url, source!.url);
    if (!target || target.id === source!.id) return;
    result.repositories.push(target);
    result.relationships.push({
      source: source!.id,
      target: target.id,
      kind,
      label,
      context,
      origin: 'manifest',
      evidence: [
        {
          url: input.evidenceUrl,
          description: `${input.path}: ${context}`,
          revision: input.revision,
          path: input.path,
          declaration: context,
          dependencyRevision: revision,
        },
      ],
    });
  }
  if (input.path === '.gitmodules') {
    for (const block of input.content.split(/\[submodule\s+"[^"\n]+"\]/).slice(1)) {
      const url = block.match(/^\s*url\s*=\s*(.+?)\s*$/m)?.[1]?.replace(/^"(.*)"$/, '$1');
      const path = block.match(/^\s*path\s*=\s*(.+?)\s*$/m)?.[1];
      const branch = block.match(/^\s*branch\s*=\s*(.+?)\s*$/m)?.[1];
      if (url && path)
        add(
          url,
          'submodule',
          'includes submodule',
          `path = ${path}; url = ${url}${branch ? `; branch = ${branch}` : ''}`,
          branch
        );
    }
  } else if (input.path === 'package.json') {
    try {
      const json = JSON.parse(input.content);
      for (const field of ['dependencies', 'optionalDependencies', 'devDependencies'] as const) {
        const dependencies = json?.[field];
        if (!dependencies || typeof dependencies !== 'object' || Array.isArray(dependencies))
          continue;
        for (const [name, value] of Object.entries(dependencies)) {
          if (typeof value !== 'string') continue;
          if (
            field === 'dependencies' &&
            json.optionalDependencies &&
            Object.hasOwn(json.optionalDependencies, name)
          )
            continue;
          // Registry versions and tarball URLs do not establish a repository identity.
          const explicit =
            /^(?:git\+|git:|ssh:|git@|github:|gitlab:|bitbucket:)/.test(value) ||
            /^https:\/\/[^#]+\.git(?:#.*)?$/.test(value);
          if (explicit)
            add(
              value,
              field === 'devDependencies'
                ? 'dev-dependency'
                : field === 'optionalDependencies'
                  ? 'optional-dependency'
                  : 'dependency',
              field === 'devDependencies'
                ? 'declares dev dependency'
                : field === 'optionalDependencies'
                  ? 'declares optional dependency'
                  : 'declares dependency',
              `${field}.${name} = ${value}`,
              value.includes('#') ? value.slice(value.indexOf('#') + 1) : undefined
            );
        }
      }
    } catch {
      /* An unsupported or malformed manifest supplies no evidence. */
    }
  } else if (input.path === 'west.yml') {
    try {
      const document = loadYaml(input.content) as {
        manifest?: {
          defaults?: { remote?: string; revision?: string };
          remotes?: { name: string; 'url-base': string }[];
          projects?: {
            name: string;
            url?: string;
            remote?: string;
            'repo-path'?: string;
            revision?: string;
            path?: string;
            groups?: string[];
          }[];
        };
      };
      const manifest = document?.manifest;
      if (!Array.isArray(manifest?.projects)) return result;
      const remotes = new Map<string, string>();
      if (Array.isArray(manifest.remotes))
        for (const remote of manifest.remotes) {
          if (remote && typeof remote.name === 'string' && typeof remote['url-base'] === 'string')
            remotes.set(remote.name, remote['url-base']);
        }
      for (const project of manifest.projects) {
        if (!project || typeof project.name !== 'string') continue;
        const base = remotes.get(project.remote ?? manifest.defaults?.remote ?? '');
        const repoPath = project['repo-path'] ?? project.name;
        // Resolve exactly the selected remote; a mirror is a distinct repository.
        const url =
          typeof project.url === 'string'
            ? project.url
            : base && typeof repoPath === 'string'
              ? `${base.replace(/\/$/, '')}/${repoPath}`
              : undefined;
        if (!url) continue;
        const revision = project.revision ?? manifest.defaults?.revision;
        if (revision !== undefined && typeof revision !== 'string') continue;
        const groups = Array.isArray(project.groups)
          ? project.groups.filter((value) => typeof value === 'string').join(', ')
          : '';
        add(
          url,
          'contains',
          'declares project',
          `projects.${project.name}: url = ${url}${revision ? `; revision = ${revision}` : ''}${project.path ? `; path = ${project.path}` : ''}${groups ? `; groups = ${groups}` : ''}`,
          revision
        );
      }
    } catch {
      /* Malformed YAML cannot establish dependencies. */
    }
  } else if (input.path.endsWith('CMakeLists.txt') || input.path.endsWith('.cmake')) {
    // Tokenize declarations without executing CMake or treating strings/comments as commands.
    for (const { name: command, args } of cmakeCommands(input.content)) {
      if (
        !['fetchcontent_declare', 'externalproject_add', 'fetch_remote_library'].includes(command)
      )
        continue;
      const value = (key: string) => {
        const index = args.indexOf(key);
        return index < 0 ? undefined : args[index + 1];
      };
      const remote = value('GIT_REPOSITORY');
      if (!remote || remote.includes('$')) continue;
      const revision = value('GIT_TAG');
      const name = value('LIB_NAME') ?? args[0];
      add(
        remote,
        'dependency',
        'declares Git dependency',
        `${name}: GIT_REPOSITORY ${remote}${revision ? `; GIT_TAG ${revision}` : ''}`,
        revision
      );
    }
  } else if (input.path.endsWith('-android-lock.json')) {
    try {
      const lock = JSON.parse(input.content);
      if (lock.version !== 1 || !Array.isArray(lock.projects)) return result;
      if (
        `${lock.owner}/${lock.repo}`.toLowerCase() !== source.id ||
        lock.manifestCommit !== input.revision
      )
        return result;
      for (const project of lock.projects) {
        if (
          typeof project.url === 'string' &&
          typeof project.path === 'string' &&
          /^[a-f0-9]{40}$/.test(project.commit)
        )
          add(
            project.url,
            'contains',
            'selects project',
            `${project.path} @ ${project.commit}`,
            project.commit
          );
      }
    } catch {
      /* Invalid locks do not produce edges. */
    }
  }
  return mergeRelationshipCatalogs(result);
}

/** Read command arguments as literals. Never inspect the contents of quoted/bracket arguments as code. */
function cmakeCommands(content: string): { name: string; args: string[] }[] {
  const commands: { name: string; args: string[] }[] = [];
  let cursor = 0;
  function bracket(): string | undefined {
    const opener = content.slice(cursor).match(/^\[(=*)\[/);
    if (!opener) return undefined;
    const start = cursor + opener[0].length;
    const closing = `]${opener[1]}]`;
    const end = content.indexOf(closing, start);
    cursor = end < 0 ? content.length : end + closing.length;
    return content.slice(start, end < 0 ? content.length : end);
  }
  function whitespace() {
    while (cursor < content.length) {
      if (/\s/.test(content[cursor])) {
        cursor++;
        continue;
      }
      if (content[cursor] !== '#') break;
      cursor++;
      if (bracket() === undefined) {
        const end = content.indexOf('\n', cursor);
        cursor = end < 0 ? content.length : end + 1;
      }
    }
  }
  while (cursor < content.length) {
    whitespace();
    const command = content.slice(cursor).match(/^([a-z_][a-z0-9_]*)\s*\(/i);
    if (!command) {
      cursor++;
      continue;
    }
    cursor += command[0].length;
    const args: string[] = [];
    let depth = 1;
    while (cursor < content.length && depth > 0) {
      whitespace();
      const character = content[cursor];
      if (character === '(') {
        depth++;
        cursor++;
        continue;
      }
      if (character === ')') {
        depth--;
        cursor++;
        continue;
      }
      const literal = bracket();
      if (literal !== undefined) {
        args.push(literal);
        continue;
      }
      if (character === '"') {
        cursor++;
        let value = '';
        while (cursor < content.length && content[cursor] !== '"') {
          if (content[cursor] === '\\' && cursor + 1 < content.length) cursor++;
          value += content[cursor++];
        }
        if (content[cursor] === '"') cursor++;
        args.push(value);
        continue;
      }
      const start = cursor;
      while (cursor < content.length && !/[\s()#]/.test(content[cursor])) cursor++;
      if (cursor > start) args.push(content.slice(start, cursor));
    }
    if (depth === 0) commands.push({ name: command[1].toLowerCase(), args });
  }
  return commands;
}
