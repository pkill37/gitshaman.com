import fs from 'node:fs';
import path from 'node:path';
import { readConfig, workingFiles } from './repository';
import { analyze, type Snapshot } from './analysis';

export async function watchAnalysis(
  root: string,
  options: Parameters<typeof analyze>[1],
  publish: (snapshot: Snapshot) => void,
  signal: AbortSignal
): Promise<void> {
  let dirty = true,
    running = false;
  let task: Promise<void> = Promise.resolve();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const run = async () => {
    if (running || signal.aborted) return;
    running = true;
    try {
      while (dirty && !signal.aborted) {
        dirty = false;
        try {
          publish(await analyze(root, { ...options, signal }));
        } catch (error) {
          if (signal.aborted) break;
          process.stderr.write(
            `Analysis failed; previous snapshot retained: ${error instanceof Error ? error.message : String(error)}\n`
          );
        }
      }
    } finally {
      running = false;
    }
  };
  const watchers = new Map<string, fs.FSWatcher>();
  const refresh = () => {
    const directories = new Set([root]);
    for (const file of workingFiles(root, readConfig(root).analysis).files) {
      let directory = path.dirname(path.join(root, file));
      while (directory !== root && directory.startsWith(root + path.sep)) {
        directories.add(directory);
        directory = path.dirname(directory);
      }
    }
    for (const [directory, watcher] of watchers)
      if (!directories.has(directory)) {
        watcher.close();
        watchers.delete(directory);
      }
    for (const directory of directories)
      if (!watchers.has(directory)) {
        try {
          const watcher = fs.watch(directory, (_event, file) => {
            if (
              !file ||
              /^(?:\.git(?:shaman)?|node_modules|target|dist|build|\.cache)$/.test(String(file))
            )
              return;
            dirty = true;
            clearTimeout(timer);
            timer = setTimeout(() => {
              if (signal.aborted) return;
              try {
                refresh();
              } catch (error) {
                process.stderr.write(`Watch scan failed: ${String(error)}\n`);
              }
              if (!running) task = run();
            }, 150);
          });
          watcher.on('error', (error) => {
            process.stderr.write(`Source watch failed: ${error.message}\n`);
          });
          watchers.set(directory, watcher);
        } catch (error) {
          for (const watcher of watchers.values()) watcher.close();
          throw error;
        }
      }
  };
  refresh();
  try {
    task = run();
    await task;
    if (!signal.aborted)
      await new Promise<void>((resolve) =>
        signal.addEventListener('abort', () => resolve(), { once: true })
      );
  } finally {
    for (const watcher of watchers.values()) watcher.close();
    clearTimeout(timer);
    await task;
  }
}
