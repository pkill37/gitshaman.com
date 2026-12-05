import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { safeAndroidPath, type AndroidProject } from '../src/lib/android/workspace';

type ExportElement = Record<string, string> & {
  project?: ExportElement[];
  copyfile?: ExportElement[];
  linkfile?: ExportElement[];
};

/** Read metadata from `repo manifest` output. Repo resolves the source manifests. */
export function parseRepoManifest(xml: string, manifestUrl: string): AndroidProject[] {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml) || XMLValidator.validate(xml) !== true)
    throw new Error('Invalid repo manifest export');
  const parsed = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '',
    parseAttributeValue: false,
    isArray: (name, _path, _leaf, attribute) =>
      !attribute && ['remote', 'project', 'copyfile', 'linkfile'].includes(name),
  }).parse(xml);
  const manifest = parsed.manifest;
  if (!manifest || typeof manifest !== 'object') throw new Error('Missing repo manifest root');
  if (['include', 'extend-project', 'remove-project', 'submanifest'].some((key) => key in manifest))
    throw new Error('Expected a resolved export from repo manifest');
  const remotes = new Map<string, Record<string, string>>(
    (manifest.remote ?? []).map((remote: Record<string, string>) => [remote.name, remote])
  );
  const paths = new Set<string>();
  const readProjects = (
    entries: ExportElement[],
    parentPath = '',
    parentName = ''
  ): AndroidProject[] =>
    entries.flatMap((project) => {
      const name = parentName ? `${parentName}/${project.name}` : project.name;
      const mount = project.path || project.name;
      const path = safeAndroidPath(parentPath ? `${parentPath}/${mount}` : mount);
      if (paths.has(path)) throw new Error(`Duplicate repo project path: ${path}`);
      paths.add(path);
      const remote = remotes.get(project.remote || manifest.default?.remote);
      const revision = project.revision || remote?.revision || manifest.default?.revision;
      if (!remote?.fetch || !revision) throw new Error(`Incomplete repo project export: ${path}`);
      const base = new URL(remote.fetch, manifestUrl.replace(/\.git$/, ''));
      const mappings = (['copyfile', 'linkfile'] as const).flatMap((kind) =>
        (project[kind] ?? []).map((mapping) => ({
          kind,
          src: mapping.src === '.' ? '.' : safeAndroidPath(mapping.src),
          dest: safeAndroidPath(mapping.dest),
        }))
      );
      return [
        {
          path,
          name,
          revision,
          mappings,
          url: new URL(name, `${base.href.replace(/\/$/, '')}/`).href,
        },
        ...readProjects(project.project ?? [], path, name),
      ];
    });
  return readProjects(manifest.project ?? []);
}
