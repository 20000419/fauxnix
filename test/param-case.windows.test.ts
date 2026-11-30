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
// ASCII only; the helper uses ToUpperInvariant / ToLowerInvariant.
describe.skipIf(!runnable)('case conversion on Windows (runtime parity)', { timeout: 30000 }, () => {
  let directory: string;
  let session: FauxnixSession;
  beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), 'fauxnix-casemap-'));
    session = new FauxnixSession();
  });
  afterAll(async () => {
    await session?.dispose();
    if (directory) rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const run = (command: string) => session.run(translateCommandList(parseCommand(command)), { cwd: directory });

  it.each([
    ['v=AbC; echo ${v^^}; echo ${v,,}; echo ${v^}; echo ${v,}', 'ABC\nabc\nAbC\nabC\n'],
    ['v=abc; echo ${v,}; echo ${v^}', 'abc\nAbc\n'],
    ['v=; echo "<${v^^}>"', '<>\n'],
    ['unset Z; echo "<${Z^^}>"', '<>\n'],
    ['v=aBcDe; echo ${v^^}; echo ${v,,}', 'ABCDE\nabcde\n'],
  ])('%s', async (command, stdout) => {
    const result = await run(command);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toBe(stdout);
  });
});
