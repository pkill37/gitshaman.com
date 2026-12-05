import { parseArgs } from 'node:util';
import { safeRelative } from './repository';

export function parseCommandLine(args: string[]) {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      json: { type: 'boolean' },
      repo: { type: 'string' },
      committed: { type: 'boolean' },
      watch: { type: 'boolean' },
      mode: { type: 'string' },
      anchors: { type: 'string' },
      'max-tokens': { type: 'string' },
      scope: { type: 'string' },
      force: { type: 'boolean' },
      port: { type: 'string' },
      'no-open': { type: 'boolean' },
    },
  });
  if (values.help || !positionals.length) {
    return { values, help: true };
  }
  const [command, target, ...extra] = positionals;
  const commands = new Set([
    'init',
    'analyze',
    'viz',
    'parser',
    'version',
    'verify',
    'checksum',
    'query',
  ]);
  if (!commands.has(command)) throw new Error(`Unknown command: ${command}. Run gitshaman --help.`);
  if (extra.length || (target && !['parser', 'query'].includes(command)))
    throw new Error(`Unexpected argument for ${command}.`);
  const flags: Record<string, string[]> = {
    analyze: ['committed', 'force', 'watch'],
    viz: ['port', 'no-open'],
    query: ['mode', 'anchors', 'max-tokens', 'scope'],
  };
  for (const flag of Object.keys(values))
    if (!['repo', 'json', 'help'].includes(flag) && !flags[command]?.includes(flag))
      throw new Error(`--${flag} is not supported by ${command}.`);
  if (command === 'query' && !target?.trim()) throw new Error('query requires a search string.');
  if (
    values.mode &&
    !['structural', 'entities', 'definition', 'references', 'callers', 'callees'].includes(
      values.mode
    )
  )
    throw new Error('Unknown query mode.');
  if (
    values['max-tokens'] !== undefined &&
    (!/^\d+$/.test(values['max-tokens']) ||
      Number(values['max-tokens']) < 1 ||
      Number(values['max-tokens']) > 65536)
  )
    throw new Error('--max-tokens must be 1–65536.');
  if (values.scope && !safeRelative(values.scope))
    throw new Error('--scope must be repository-relative.');
  let port = 0;
  if (command === 'viz') {
    if (values.port !== undefined && (!/^\d+$/.test(values.port) || Number(values.port) > 65535))
      throw new Error('--port must be an integer between 0 and 65535.');
    port = Number(values.port ?? 0);
  }
  let parserPath: string | undefined = target;
  if (command === 'parser' && target) {
    parserPath = target.replace(/\/+$/, '').replace(/^(?:\.\/)+/, '');
    if (parserPath === '.') parserPath = undefined;
    else if (!safeRelative(parserPath)) throw new Error('Parser path must be repository-relative.');
  }
  return { values, command, target: command === 'parser' ? parserPath : target, port };
}
