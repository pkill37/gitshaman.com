import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { currentGeneration, freshness } from './analysis';
import { queryRepository } from './query';
import { CLI_VERSION, safeRelative } from './repository';

const queryProperties = {
  query: { type: 'string', minLength: 1, maxLength: 2000 },
  anchors: { type: 'array', items: { type: 'string' }, maxItems: 32 },
  knownSymbols: { type: 'array', items: { type: 'string' }, maxItems: 256 },
  maxTokens: { type: 'integer', minimum: 1, maximum: 65536, default: 4096 },
  limit: { type: 'integer', minimum: 1, maximum: 1000 },
  scope: { type: 'string' },
  sourcePath: { type: 'string', description: 'Call-site path for contextual disambiguation.' },
  line: { type: 'integer', minimum: 1 },
};
const tools = [
  {
    name: 'files',
    description:
      'List indexed file paths in sorted order, optionally within a file or directory scope.',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 200, default: 100 },
        offset: { type: 'integer', minimum: 0, default: 0 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'search',
    description:
      'Find literal text in indexed source. Returns one match per line with one-based line and column citations; previews are capped at 2000 characters.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 2000 },
        scope: { type: 'string' },
        caseSensitive: { type: 'boolean', default: true },
        limit: { type: 'integer', minimum: 1, maximum: 200, default: 100 },
        offset: { type: 'integer', minimum: 0, default: 0 },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'symbols',
    description:
      'Explore indexed definitions and their resolved call graph. Omit query to browse the symbol catalog; use scope to inspect a file or directory.',
    inputSchema: {
      type: 'object',
      properties: queryProperties,
      additionalProperties: false,
    },
  },
  {
    name: 'query',
    description:
      'Retrieve ranked source with citations from the indexed snapshot. Pass exact symbols as anchors and already-read symbols as knownSymbols. Structural mode never calls a model.',
    inputSchema: {
      type: 'object',
      properties: {
        ...queryProperties,
        mode: { type: 'string', enum: ['structural', 'hybrid', 'entities'], default: 'structural' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  ...(['definition', 'references', 'callers', 'callees'] as const).map((name) => ({
    name,
    description: `Find ${name} with syntax evidence; unresolved or ambiguous calls are not presented as confirmed edges.`,
    inputSchema: {
      type: 'object',
      properties: queryProperties,
      required: ['query'],
      additionalProperties: false,
    },
  })),
  {
    name: 'read',
    description:
      'Read a repository-relative source range from the indexed snapshot, not the changing working tree.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        startLine: { type: 'integer', minimum: 1 },
        endLine: { type: 'integer', minimum: 1 },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'status',
    description:
      'Inspect snapshot capabilities and compare the working tree with the indexed snapshot. This can scan repository files.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
].map((tool) => ({
  ...tool,
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
}));

function validateArguments(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Tool arguments must be an object.');
  return value as Record<string, unknown>;
}

function scopedFiles(files: Record<string, string>, scope: unknown): string[] {
  if (scope !== undefined && (typeof scope !== 'string' || !safeRelative(scope)))
    throw new Error('scope must be repository-relative.');
  return Object.keys(files)
    .filter((file) => scope === undefined || file === scope || file.startsWith(`${scope}/`))
    .sort();
}

function snapshotFile(directory: string, file: string): string {
  const source = fs.realpathSync(path.join(directory, 'source'));
  const resolved = fs.realpathSync(path.join(source, file));
  if (!resolved.startsWith(`${source}${path.sep}`)) throw new Error('Source escapes snapshot.');
  return resolved;
}

export async function callTool(
  root: string,
  name: string,
  value: unknown,
  signal?: AbortSignal
): Promise<unknown> {
  signal?.throwIfAborted();
  const args = validateArguments(value ?? {});
  const tool = tools.find((entry) => entry.name === name);
  if (!tool) throw new Error(`Unknown tool: ${name}`);
  for (const key of Object.keys(args))
    if (!Object.hasOwn(tool.inputSchema.properties, key))
      throw new Error(`Unknown argument: ${key}`);
  if (name === 'files' || name === 'search') {
    const limit = args.limit ?? 100;
    const offset = args.offset ?? 0;
    if (!Number.isInteger(limit) || Number(limit) < 1 || Number(limit) > 200)
      throw new Error('limit must be 1–200.');
    if (!Number.isSafeInteger(offset) || Number(offset) < 0)
      throw new Error('offset must be a non-negative safe integer.');
    if (name === 'search') {
      if (typeof args.query !== 'string' || !args.query.length || args.query.length > 2000)
        throw new Error('query requires 1–2000 characters.');
      if (args.caseSensitive !== undefined && typeof args.caseSensitive !== 'boolean')
        throw new Error('caseSensitive must be a boolean.');
    }
    const { directory, snapshot } = currentGeneration(root);
    const files = scopedFiles(snapshot.files, args.scope);
    if (name === 'files') {
      const end = Number(offset) + Number(limit);
      return {
        snapshot: snapshot.signature,
        files: files.slice(Number(offset), end),
        total: files.length,
        nextOffset: end < files.length ? end : null,
      };
    }
    const results: Array<{ path: string; line: number; column: number; preview: string }> = [];
    // Escaping makes this a literal search. RegExp's case folding preserves source offsets.
    const pattern = new RegExp(
      (args.query as string).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
      args.caseSensitive === false ? 'i' : ''
    );
    let matched = 0;
    for (const file of files) {
      signal?.throwIfAborted();
      const source = await fs.promises.readFile(snapshotFile(directory, file), 'utf8');
      signal?.throwIfAborted();
      const lines = source.split(/\r?\n/);
      for (let index = 0; index < lines.length; index++) {
        const match = pattern.exec(lines[index]);
        if (!match) continue;
        if (matched++ < Number(offset)) continue;
        if (results.length === limit)
          return {
            snapshot: snapshot.signature,
            results,
            nextOffset: Number(offset) + results.length,
          };
        results.push({
          path: file,
          line: index + 1,
          column: match.index + 1,
          preview: lines[index].slice(match.index, match.index + 2000),
        });
      }
    }
    return { snapshot: snapshot.signature, results, nextOffset: null };
  }
  if (name === 'status') {
    const { snapshot } = currentGeneration(root);
    return {
      snapshot,
      ...freshness(root, snapshot),
      references:
        'Resolved call sites only; dynamic calls and non-call references are not complete.',
    };
  }
  if (name === 'read') {
    if (typeof args.path !== 'string' || !safeRelative(args.path))
      throw new Error('Read requires an eligible repository-relative path.');
    const { directory, snapshot } = currentGeneration(root);
    if (!Object.hasOwn(snapshot.files, args.path))
      throw new Error('Source is excluded or unavailable in the snapshot.');
    const start = args.startLine ?? 1,
      end = args.endLine ?? Number(start) + 199;
    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      Number(start) < 1 ||
      Number(end) < Number(start) ||
      Number(end) - Number(start) > 2000
    )
      throw new Error('Read requires a range of at most 2001 lines.');
    const file = snapshotFile(directory, args.path);
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    const content = lines.slice(Number(start) - 1, Number(end)).join('\n');
    if (Buffer.byteLength(content) > 256 * 1024)
      throw new Error('Source range is too large; request fewer lines.');
    return {
      path: args.path,
      startLine: start,
      endLine: Math.min(Number(end), lines.length),
      snapshot: snapshot.signature,
      content,
    };
  }
  if (name === 'symbols' && args.query === undefined) args.query = '*';
  if (typeof args.query !== 'string' || !args.query.trim() || args.query.length > 2000)
    throw new Error('query requires 1–2000 characters.');
  if (
    args.maxTokens !== undefined &&
    (!Number.isInteger(args.maxTokens) ||
      Number(args.maxTokens) < 1 ||
      Number(args.maxTokens) > 65536)
  )
    throw new Error('maxTokens must be 1–65536.');
  if (
    args.limit !== undefined &&
    (!Number.isInteger(args.limit) || Number(args.limit) < 1 || Number(args.limit) > 1000)
  )
    throw new Error('limit must be 1–1000.');
  for (const [field, limit] of [
    ['anchors', 32],
    ['knownSymbols', 256],
  ] as const)
    if (
      args[field] !== undefined &&
      (!Array.isArray(args[field]) ||
        args[field].length > limit ||
        !args[field].every((entry: unknown) => typeof entry === 'string' && entry.length <= 2000))
    )
      throw new Error(`Invalid ${field}.`);
  if (args.scope !== undefined && (typeof args.scope !== 'string' || !safeRelative(args.scope)))
    throw new Error('scope must be repository-relative.');
  if (
    name === 'query' &&
    args.mode !== undefined &&
    !['structural', 'hybrid', 'entities'].includes(String(args.mode))
  )
    throw new Error('Unknown retrieval mode.');
  if (
    args.sourcePath !== undefined &&
    (typeof args.sourcePath !== 'string' || !safeRelative(args.sourcePath))
  )
    throw new Error('sourcePath must be repository-relative.');
  if (args.line !== undefined && (!Number.isInteger(args.line) || Number(args.line) < 1))
    throw new Error('line must be positive.');
  return queryRepository(
    root,
    {
      query: args.query,
      sourcePath: args.sourcePath as string | undefined,
      line: args.line as number | undefined,
      anchors: args.anchors as string[] | undefined,
      knownSymbols: args.knownSymbols as string[] | undefined,
      maxTokens: args.maxTokens as number | undefined,
      limit: args.limit as number | undefined,
      scope: args.scope as string | undefined,
      mode:
        name === 'symbols'
          ? 'entities'
          : name === 'query'
            ? (args.mode as 'structural' | 'hybrid' | 'entities' | undefined)
            : (name as 'definition' | 'references' | 'callers' | 'callees'),
    },
    signal
  );
}
/** Newline-delimited JSON-RPC over stdio; stdout contains protocol messages only. */
export async function serveMcp(
  root: string,
  input: Readable = process.stdin,
  output: Writable = process.stdout,
  signal?: AbortSignal
): Promise<void> {
  const lines = createInterface({ input, crlfDelay: Infinity });
  const active = new Map<string, AbortController>();
  const send = (value: unknown) => output.write(`${JSON.stringify(value)}\n`);
  const abort = () => {
    for (const controller of active.values()) controller.abort();
    lines.close();
  };
  signal?.addEventListener('abort', abort, { once: true });
  const pending = new Set<Promise<void>>();
  lines.on('line', (line) => {
    const work = (async () => {
      let request: Record<string, unknown>;
      try {
        if (Buffer.byteLength(line) > 2 * 1024 * 1024) throw new Error();
        request = JSON.parse(line);
      } catch {
        send({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Invalid JSON request' },
        });
        return;
      }
      if (
        !request ||
        Array.isArray(request) ||
        request.jsonrpc !== '2.0' ||
        typeof request.method !== 'string'
      ) {
        send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } });
        return;
      }
      const params = request.params as Record<string, unknown> | undefined;
      if (request.method === 'notifications/cancelled') {
        active.get(String(params?.requestId))?.abort();
        return;
      }
      if (request.id === undefined) return;
      const id = request.id;
      if (typeof id !== 'number' && typeof id !== 'string') {
        send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request id' } });
        return;
      }
      try {
        let result: unknown;
        if (request.method === 'initialize')
          result = {
            protocolVersion: '2025-11-25',
            serverInfo: { name: 'gitshaman', version: CLI_VERSION },
            capabilities: { tools: { listChanged: false } },
            instructions:
              'All tools read an immutable snapshot. Use status to check working-tree freshness. Unknown receivers remain unresolved.',
          };
        else if (request.method === 'ping') result = {};
        else if (request.method === 'tools/list') result = { tools };
        else if (request.method === 'tools/call') {
          const controller = new AbortController();
          active.set(String(id), controller);
          try {
            const value = await callTool(
              root,
              String(params?.name ?? ''),
              params?.arguments ?? {},
              controller.signal
            );
            result = {
              content: [{ type: 'text', text: JSON.stringify(value) }],
              structuredContent: value,
            };
          } catch (error) {
            result = {
              isError: true,
              content: [
                { type: 'text', text: error instanceof Error ? error.message : String(error) },
              ],
            };
          } finally {
            active.delete(String(id));
          }
        } else {
          send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
          return;
        }
        send({ jsonrpc: '2.0', id, result });
      } catch (error) {
        send({
          jsonrpc: '2.0',
          id,
          error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
        });
      }
    })();
    pending.add(work);
    void work.finally(() => pending.delete(work));
  });
  try {
    await new Promise<void>((resolve) => lines.once('close', resolve));
    await Promise.allSettled(pending);
  } finally {
    signal?.removeEventListener('abort', abort);
    abort();
  }
}
