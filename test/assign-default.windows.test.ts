import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FauxnixSession } from '../src/executor.js';
import { parseCommand } from '../src/parser.js';
import { resolvePowerShell } from '../src/powershell.js';
import { translateCommandList } from '../src/translator.js';
import '../src/commands/install-all.js';

const selection = resolvePowerShell();
const runnable =
  process.platform === 'win32' &&
  !selection.error &&
  spawnSync(selection.executable, ['-NoProfile', '-Command', 'exit 0']).status === 0;

// Runtime expectations captured from Git Bash 5.2.37 (`bash --noprofile --norc -c`).
describe.skipIf(!runnable)('${name:=word} on Windows (runtime parity)', { timeout: 30000 }, () => {
  let directory: string;
  let session: FauxnixSession;
  beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), 'fauxnix-assigndef-'));
    session = new FauxnixSession();
  });
  afterAll(async () => {
    await session?.dispose();
    if (directory) rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const run = (command: string) => session.run(translateCommandList(parseCommand(command)), { cwd: directory });

  it.each([
    ['unset X; echo ${X:=def}; echo $X', 'def\ndef\n'],
    ['X=; echo ${X:=def}; echo $X', 'def\ndef\n'],
    ['X=hi; echo ${X:=def}; echo $X; unset X', 'hi\nhi\n'],
    ['unset Y; echo ${Y=def}; echo $Y', 'def\ndef\n'],
    ['Y=; echo "<${Y=def}>"; echo "<$Y>"; unset Y', '<>\n<>\n'],
    ['Y=hi; echo ${Y=def}; echo $Y; unset Y', 'hi\nhi\n'],
    ['unset A; B=zz; echo ${A:=$B}; echo $A; unset A; unset B', 'zz\nzz\n'],
    ['unset Z; echo "<${Z:=}>"; echo "<$Z>"; unset Z', '<>\n<>\n'],
    // same binding path as a plain assignment: local is restored on return
    ['f() { local v; echo "exp:${v:=x}"; echo "in:$v"; }; f; echo "out:${v-unset}"', 'exp:x\nin:x\nout:unset\n'],
  ])('%s', async (command, stdout) => {
    const result = await run(command);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toBe(stdout);
  });
});
