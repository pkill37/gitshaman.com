import { spawn, type ChildProcess } from 'node:child_process';

export function stopProcessGroup(
  child: ChildProcess,
  signal: NodeJS.Signals,
  onError: (error: unknown) => void
): void {
  if (!child.pid) return;
  try {
    if (process.platform === 'win32') child.kill(signal);
    else process.kill(-child.pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
    // Repeated terminal signals can race with group exit on macOS. Try the
    // immediate child before reporting failure and preserve the caller's cleanup.
    try {
      process.kill(child.pid, signal);
    } catch (cause) {
      if (!['ESRCH', 'EPERM'].includes((cause as NodeJS.ErrnoException).code ?? '')) onError(cause);
    }
  }
}

export function runIndexCommand(options: {
  command: string;
  args: string[];
  timeoutMs: number;
  env?: Partial<NodeJS.ProcessEnv>;
  log: (message: string) => void;
}): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(options.command, options.args, {
      env: { ...process.env, ...options.env },
      stdio: ['ignore', 'pipe', 'pipe'],
      // Kill the entire worker/engine process group on timeout on Unix.
      detached: process.platform !== 'win32',
    });
    let stderr = '';
    let timedOut = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const stop = (signal: NodeJS.Signals) =>
      stopProcessGroup(child, signal, (error) =>
        options.log(`Could not stop index worker: ${String(error)}`)
      );
    child.stdout.on('data', (data: Buffer) => options.log(data.toString().trimEnd()));
    child.stderr.on('data', (data: Buffer) => {
      stderr = (stderr + data.toString()).slice(-16000);
      options.log(data.toString().trimEnd());
    });
    const started = Date.now();
    const heartbeat = setInterval(
      () => options.log(`Index worker active for ${Math.round((Date.now() - started) / 1000)}s`),
      30_000
    );
    const timer = setTimeout(() => {
      timedOut = true;
      stop('SIGTERM');
      killTimer = setTimeout(() => stop('SIGKILL'), 5000);
      killTimer.unref();
      clearInterval(heartbeat);
      reject(new Error(`Index worker exceeded ${options.timeoutMs}ms timeout. ${stderr}`));
    }, options.timeoutMs);
    const cleanup = () => {
      clearInterval(heartbeat);
      clearTimeout(timer);
      process.removeListener('exit', onExit);
      process.removeListener('SIGINT', cancel);
      process.removeListener('SIGTERM', cancel);
    };
    const onExit = () => stop('SIGKILL');
    const cancel = () => {
      stop('SIGKILL');
      cleanup();
      reject(new Error('Index worker cancelled.'));
    };
    process.once('exit', onExit);
    process.once('SIGINT', cancel);
    process.once('SIGTERM', cancel);
    child.on('error', (error) => {
      cleanup();
      reject(error);
    });
    child.on('close', (code) => {
      cleanup();
      if (timedOut) return; // Keep escalation scheduled if descendants outlive the worker.
      clearTimeout(killTimer);
      if (code === 0) resolve();
      else {
        stop('SIGKILL');
        reject(new Error(`Index worker exited (${code}): ${stderr}`));
      }
    });
  });
}
