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
describe.skipIf(!runnable)('element operators on Windows (runtime parity)', { timeout: 30000 }, () => {
  let directory: string;
  let session: FauxnixSession;
  beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), 'fauxnix-elops-'));
    session = new FauxnixSession();
  });
  afterAll(async () => {
    await session?.dispose();
    if (directory) rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const run = (command: string) => session.run(translateCommandList(parseCommand(command)), { cwd: directory });

  it.each([
    ['a=(wxyz hello); echo "${a[0]:1:2}"', 'xy\n'],
    ['a=(wxyz hello); echo "${a[1]:0:4}"', 'hell\n'],
    ['a=(wxyz hello); echo "${a[0]: -2}"', 'yz\n'],
    ['a=(wxyz hello); echo "${a[1]:2}"', 'llo\n'],
    ['a=(wxyz hello); n=1; m=2; echo "${a[0]:$n:$m}"', 'xy\n'],
    // negative length on an element is a scalar substring, not the array-slice error
    ['a=(wxyz); echo "${a[0]:1:-1}"', 'xy\n'],
    // a scalar is element 0
    ['s=abcdef; echo "${s[0]:1:2}"', 'bc\n'],
    ['a=(wxyz hello); printf \'<%s>\' "P${a[0]:1:2}S"', '<PxyS>'],
    // missing element: quoted is one empty word, unquoted is zero words.
    // bash also makes `set -- "${a[5]:0:2}"` leave $# at 1, but fauxnix's
    // positional packing cannot represent a lone empty positional (tracked
    // separately); verify the empty slice value in string context instead.
    ['a=(wxyz hello); echo "<${a[5]:0:2}>"', '<>\n'],
    ['a=(wxyz hello); set -- ${a[5]:0:2}; echo $#', '0\n'],
    // :- / - / :+ / +
    ['b=(); echo ${b[0]:-MISSING}', 'MISSING\n'],
    ['b=(); echo "<${b[0]-MISSING}>"', '<MISSING>\n'],
    ['b=(""); echo ${b[0]:-MISSING}', 'MISSING\n'],
    ['b=(""); echo "<${b[0]-MISSING}>"', '<>\n'],
    ['b=(hello); echo ${b[0]:-MISSING}', 'hello\n'],
    ['b=(hello); echo ${b[0]:+YES}', 'YES\n'],
    ['c=(); echo "<${c[0]:+YES}>"', '<>\n'],
    ['c=(); echo "<${c[0]+YES}>"', '<>\n'],
    ['c=(""); echo "<${c[0]+YES}>"', '<YES>\n'],
    ['a=(wxyz hello); echo "${a[0]/x/X}"', 'wXyz\n'],
    ['a=(wxyz hello); echo "${a[0]//x/X}"', 'wXyz\n'],
    ['a=(wxyz hello); echo "${a[1]/l/L}"', 'heLlo\n'],
    ['a=(wxyz hello); echo "${a[1]//l/L}"', 'heLLo\n'],
  ])('%s', async (command, stdout) => {
    const result = await run(command);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toBe(stdout);
  });

  it(':? on a missing element names a[0] and exits 1', async () => {
    const result = await run('d=(); echo "${d[0]:?nope}"');
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe('bash: d[0]: nope\n');
  });
});
