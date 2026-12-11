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
// Glob subset matches fx-subst: * and ? only. [abc] is not a character class.
describe.skipIf(!runnable)('prefix/suffix strip on Windows (runtime parity)', { timeout: 30000 }, () => {
  let directory: string;
  let session: FauxnixSession;
  beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), 'fauxnix-strip-'));
    session = new FauxnixSession();
  });
  afterAll(async () => {
    await session?.dispose();
    if (directory) rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const run = (command: string) => session.run(translateCommandList(parseCommand(command)), { cwd: directory });

  it.each([
    ['v=foo.tar.gz; echo ${v#*.}; echo ${v##*.}; echo ${v%.*}; echo ${v%%.*}', 'tar.gz\ngz\nfoo.tar\nfoo\n'],
    ['v=abc; echo ${v#a}; echo ${v##a}; echo ${v#x}; echo ${v%c}; echo ${v%%c}', 'bc\nbc\nabc\nab\nab\n'],
    // shortest * is an empty match (no-op); longest * consumes the whole string
    ['v=abc; echo ${v#*}; echo "<${v##*}>"; echo ${v%*}; echo "<${v%%*}>"', 'abc\n<>\nabc\n<>\n'],
    ['v=abc; echo "<${v#}>"', '<abc>\n'],
    ['v=abc; echo ${v#?}; echo ${v##?}', 'bc\nbc\n'],
    ['v=aaab; echo ${v#a*}; echo "<${v##a*}>"; echo "<${v#a*b}>"; echo "<${v##a*b}>"', 'aab\n<>\n<>\n<>\n'],
    ['unset Z; echo "<${Z#foo}>"', '<>\n'],
  ])('%s', async (command, stdout) => {
    const result = await run(command);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toBe(stdout);
  });
});
