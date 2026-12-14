/**
 * The wrapper a launched second reader runs under (src/investigate/readerrun.ts).
 *
 *   node readerchild.js <reader-run.json> <run>
 *
 * It starts the agent's command line as the run file says, keeps what the
 * session prints in the run's files, ends it at the wall time, and writes
 * the result file last. It is detached from the command that started it, so
 * it prints nothing and never asks: whatever happens ends in a result file.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

interface RunFile {
  version: number;
  investigation: string;
  run: string;
  agent: string;
  wallMs: number;
  cwd: string;
  file: string;
  args: string[];
  verbatim?: boolean;
}

function main(): void {
  const [runPath, runName] = process.argv.slice(2);
  if (!runPath || !/^[0-9a-f]{12}$/.test(runName ?? '')) process.exit(2);
  let run: RunFile;
  try {
    run = JSON.parse(fs.readFileSync(runPath, 'utf8')) as RunFile;
  } catch {
    process.exit(2);
  }
  if (run.version !== 1 || run.run !== runName || typeof run.file !== 'string' || !Array.isArray(run.args)) process.exit(2);
  const dir = path.join(path.dirname(runPath), 'reader');
  fs.mkdirSync(dir, { recursive: true });
  const file = (what: string) => path.join(dir, `${run.run}.${what}`);
  let ended = false;
  let timedOut = false;
  const end = (code: number | null, error?: string): void => {
    if (ended) return;
    ended = true;
    const result = { version: 1, run: run.run, code, timedOut, finishedAt: new Date().toISOString(), ...(error ? { error } : {}) };
    const tmp = file('result.json') + '.tmp';
    try {
      fs.writeFileSync(tmp, JSON.stringify(result, null, 2) + '\n');
      fs.renameSync(tmp, file('result.json'));
    } catch {
      /* nothing more to do: the command that waits calls the run lost */
    }
    process.exit(0);
  };
  let child: ChildProcess;
  try {
    const out = fs.openSync(file('out'), 'w');
    const err = fs.openSync(file('err'), 'w');
    // its own process group where there is one, so that ending the reading ends what the session started too
    child = spawn(run.file, run.args, { cwd: run.cwd, env: process.env, stdio: ['ignore', out, err], windowsHide: true, windowsVerbatimArguments: run.verbatim === true, detached: process.platform !== 'win32' });
  } catch (e) {
    return end(null, (e as Error).message.split('\n')[0]);
  }
  const stop = (): void => {
    try {
      // the session and everything it started: a command script on Windows runs the real program as its child
      if (process.platform === 'win32') {
        if (child.pid) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 10_000, stdio: 'ignore' });
      } else if (child.pid) process.kill(-child.pid, 'SIGKILL');
    } catch {
      /* gone already, or no group: the process itself, below */
    }
    try {
      child.kill('SIGKILL');
    } catch {
      /* gone already */
    }
  };
  const timer = setTimeout(() => {
    timedOut = true;
    stop();
  }, Math.max(1000, Number(run.wallMs) || 0));
  // the reading ends with its wrapper
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
    process.on(sig, () => {
      stop();
      end(null, `ended by ${sig}`);
    });
  }
  child.on('error', (e) => {
    clearTimeout(timer);
    end(null, e.message.split('\n')[0]);
  });
  child.on('close', (code) => {
    clearTimeout(timer);
    end(code);
  });
}

main();
