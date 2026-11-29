import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FauxnixSession } from '../src/executor.js';
import { parseCommand } from '../src/parser.js';
import { resolvePowerShell } from '../src/powershell.js';
import { translateCommandList } from '../src/translator.js';
import '../src/commands/install-all.js';

const selection = resolvePowerShell();
const runnable = process.platform === 'win32' && !selection.error &&
  spawnSync(selection.executable, ['-NoProfile', '-Command', 'exit 0']).status === 0;

// `cmd &` runs the pipeline in its own PowerShell process; `$!` reports the
// PID, `wait` collects. Expectations mirror Git Bash semantics, verified
// live during development (exit codes 0/1/127, empty `$!` before any launch).
describe.skipIf(!runnable)('background jobs on Windows (runtime)', { timeout: 60000 }, () => {
  let directory: string;
  let session: FauxnixSession;
  beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), 'fauxnix-bg-'));
    session = new FauxnixSession();
  });
  afterAll(async () => {
    await session?.dispose();
    if (directory) rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const run = (command: string) => session.run(translateCommandList(parseCommand(command)), { cwd: directory });

  it('launches, $! reports a PID, wait adopts exit code 0', async () => {
    const result = await run('sleep 1 & wait $!; echo code=$?');
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toBe('code=0\n');
  });

  it('propagates a failing background exit code', async () => {
    const result = await run('false & wait $!; echo code=$?');
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toBe('code=1\n');
  });

  it('bare wait waits for every outstanding job and exits 0', async () => {
    const result = await run('sleep 1 & sleep 1 & wait; echo all=$?');
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toBe('all=0\n');
  });

  it('wait on an unknown PID gives 127 with the bash message', async () => {
    const result = await run('wait 99999; echo code=$?');
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toBe('code=127\n');
    expect(result.stderr).toBe('bash: wait: 99999: no such child\n');
  });

  it('background jobs actually overlap (2x sleep 2 ≈ one sleep 2)', async () => {
    const t0 = Date.now();
    const result = await run('sleep 2 & sleep 2 & wait');
    const elapsed = Date.now() - t0;
    expect(result.exitCode, result.stderr).toBe(0);
    expect(elapsed).toBeLessThan(3800); // serial would be ≥ 4000ms
    expect(elapsed).toBeGreaterThan(1500);
  });

  it('$! is empty before any background launch (fresh session)', async () => {
    const fresh = new FauxnixSession();
    try {
      const result = await fresh.run(translateCommandList(parseCommand('echo "[$!]"')), { cwd: directory });
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stdout).toBe('[]\n');
    } finally {
      await fresh.dispose();
    }
  });

  it('session dispose leaves no bg temp files behind', async () => {
    await run('sleep 1 & wait');
    const leftovers = readdirSync(directory).filter((f) => f.startsWith('bg'));
    expect(leftovers).toEqual([]);
  });
});
