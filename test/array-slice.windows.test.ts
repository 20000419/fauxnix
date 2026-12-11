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
const runnable = process.platform === 'win32' && !selection.error &&
  spawnSync(selection.executable, ['-NoProfile', '-Command', 'exit 0']).status === 0;

// Runtime expectations captured from Git Bash 5.2.37 (`bash --noprofile --norc -c`)
// before this suite was written. Negative length is the exception: bash prints
// the error, runs nothing, and aborts the non-interactive shell; fauxnix keeps
// the exit class and the message but still expands to zero words (echo's newline)
// and does not abort later `;` segments. See the tests below.
describe.skipIf(!runnable)('array slice on Windows (runtime parity)', { timeout: 30000 }, () => {
  let directory: string;
  let session: FauxnixSession;
  beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), 'fauxnix-arrslice-'));
    session = new FauxnixSession();
  });
  afterAll(async () => {
    await session?.dispose();
    if (directory) rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const run = (command: string) => session.run(translateCommandList(parseCommand(command)), { cwd: directory });

  it.each([
    // positive offset
    ['a=(w x y z); echo "${a[@]:1:2}"', 'x y\n'],
    // negative offset counts from the end: -1 last, -2 → y z, -4 → whole array
    ['a=(w x y z); echo "${a[@]: -2:2}"', 'y z\n'],
    ['a=(w x y z); echo "${a[@]: -1}"', 'z\n'],
    ['a=(w x y z); echo "${a[@]: -3:1}"', 'x\n'],
    ['a=(w x y z); echo "${a[@]: -4}"', 'w x y z\n'],
    ['a=(w x y z); echo "${a[@]: -2}"', 'y z\n'],
    // further than the start is empty, not clamped to 0
    ['a=(w x y z); set -- "${a[@]: -5}"; echo $#', '0\n'],
    ['a=(w x y z); set -- "${a[@]: -5:2}"; echo $#', '0\n'],
    ['a=(w x y z); set -- "${a[@]: -10:3}"; echo $#', '0\n'],
    // omitted length runs through the end; offset 0 is the whole array
    ['a=(w x y z); echo "${a[@]:1}"', 'x y z\n'],
    ['a=(w x y z); echo "${a[@]:0}"', 'w x y z\n'],
    // offset at/past the end, length 0, trailing colon: zero words (not one empty word)
    ['a=(w x y z); set -- "${a[@]:4}"; echo $#', '0\n'],
    ['a=(w x y z); set -- "${a[@]:5:2}"; echo $#', '0\n'],
    ['a=(w x y z); set -- "${a[@]:4:2}"; echo $#', '0\n'],
    ['a=(w x y z); set -- "${a[@]:100:1}"; echo $#', '0\n'],
    ['a=(w x y z); set -- "${a[@]:1:0}"; echo $#', '0\n'],
    ['a=(w x y z); set -- "${a[@]:1:}"; echo $#', '0\n'],
    ['a=(w x y z); set -- "${a[@]:0:0}"; echo $#', '0\n'],
    ['a=(w x y z); set -- "${a[@]:1: -0}"; echo $#', '0\n'],
    // length past the end clamps to the remaining elements
    ['a=(w x y z); echo "${a[@]:2:10}"', 'y z\n'],
    ['a=(w x y z); echo "${a[@]:1:3}"', 'x y z\n'],
    ['a=(w x y z); echo "${a[@]: -2:10}"', 'y z\n'],
    // first element
    ['a=(w x y z); echo "${a[@]:0:1}"', 'w\n'],
    // unquoted, no IFS whitespace in the elements — same words as the quoted form
    ['a=(w x y z); echo ${a[@]:1:2}', 'x y\n'],
    ['a=(w x y z); echo "P${a[@]:1:2}S"', 'Px yS\n'],
    ['a=(w x y z); echo A "${a[@]:1:2}" B', 'A x y B\n'],
    ['a=(w x y z); echo "${a[@]: 1 : 2 }"', 'x y\n'],
    ['a=(w x y z); echo "${a[@]: +1:2}"', 'x y\n'],
    // quoted form keeps spaces inside elements
    ['a=("hello world" "foo bar" baz); printf \'<%s>\' "${a[@]:0:2}"', '<hello world><foo bar>'],
    ['a=("hello world" "foo bar" baz); echo "${a[@]:1:2}"', 'foo bar baz\n'],
    ['a=("" y z); printf \'<%s>\' "${a[@]:0:2}"', '<><y>'],
    // $name operands
    ['a=(w x y z); n=1; m=2; echo "${a[@]:$n:$m}"', 'x y\n'],
    ['a=(w x y z); n=-2; echo "${a[@]:$n:2}"', 'y z\n'],
    // scalar assignment joins on the first IFS character (space, or the one we set)
    ['a=(w x y z); b="${a[@]:1:2}"; printf \'<%s>\' "$b"', '<x y>'],
    ['a=("hello world" "foo bar" baz); b="${a[@]:0:2}"; printf \'<%s>\' "$b"', '<hello world foo bar>'],
    ['a=(w x y z); IFS=,; b="${a[@]:1:2}"; printf \'<%s>\' "$b"; unset IFS', '<x,y>'],
    ['a=(); set -- "${a[@]:0:2}"; echo $#', '0\n'],
    ['a=(); echo "${a[@]: -1}"', '\n'],
    ['a=(only); echo "${a[@]:0:1}"; echo "${a[@]: -1}"', 'only\nonly\n'],
    ['a=(w x y z); set -- "${a[@]:1:2}"; echo $#; printf \'<%s><%s>\' "$1" "$2"', '2\n<x><y>'],
    // negative length is NOT an error once the offset is out of range
    ['a=(w x y z); echo "${a[@]:4:-1}"; echo ok', '\nok\n'],
    ['a=(w x y z); echo "${a[@]: -5:-1}"; echo ok', '\nok\n'],
    ['a=(); echo "${a[@]:0:-1}"; echo ok', '\nok\n'],
    // scalar substring and ${a[i]} stay on their old paths
    [
      'v=abcdef; a=(wxyz x y z); printf \'%s|\' "${v:1:2}" "${v: -2}" "${v:1:-1}" "${a[2]}" "${a:1:2}"',
      'bc|ef|bcde|y|xy|',
    ],
    // ${name[*]:offset:length}: unquoted splats; quoted joins on the first IFS character.
    // Captured from Git Bash 5.2.37 (`bash --noprofile --norc -c`).
    ['a=(w x y z); echo "${a[*]:1:2}"', 'x y\n'],
    ['a=(w x y z); echo ${a[*]:1:2}', 'x y\n'],
    ['a=(w x y z); echo "${a[*]: -2:2}"', 'y z\n'],
    ['a=(w x y z); echo "${a[*]:1}"', 'x y z\n'],
    ['a=(w x y z); n=1; m=2; echo "${a[*]:$n:$m}"', 'x y\n'],
    ['a=(w x y z); set -- "${a[*]:1:2}"; echo $#', '1\n'],
    ['a=(w x y z); set -- ${a[*]:1:2}; echo $#', '2\n'],
    ['a=(w x y z); set -- "${a[@]:1:2}"; echo $#', '2\n'],
    ['a=(w x y z); IFS=:; printf \'<%s>\' "${a[*]:1:2}"; unset IFS', '<x:y>'],
    ['a=(w x y z); IFS=:; printf \'<%s>\' "${a[@]:1:2}"; unset IFS', '<x><y>'],
    ['a=(w x y z); IFS=:; b="${a[*]:1:2}"; printf \'<%s>\' "$b"; unset IFS', '<x:y>'],
    ['a=(w x y z); printf \'<%s>\' "P${a[*]:1:2}S"', '<Px yS>'],
    ['a=(w x y z); printf \'<%s>\' "P${a[@]:1:2}S"', '<Px><yS>'],
  ])('%s', async (command, stdout) => {
    const result = await run(command);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toBe(stdout);
  });

  it('negative length fails loud when the offset is in range', async () => {
    const result = await run('a=(w x y z); echo "${a[@]:1:-1}"');
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe('bash: -1: substring expression < 0\n');
    // bash's stdout is empty because the command never runs. echo of zero words
    // still writes the newline here.
    expect(result.stdout).toBe('\n');
  });

  it('negative length taken from a variable reports the value and exits 1', async () => {
    const result = await run('a=(w x y z); n=-1; echo "${a[@]:1:$n}"');
    expect(result.exitCode).toBe(1);
    // bash's token is `$n`; the helper sees the expanded value.
    expect(result.stderr).toBe('bash: -1: substring expression < 0\n');
    expect(result.stdout).toBe('\n');
  });

  it('a negative-length error does not abort the rest of a ; list', async () => {
    const result = await run('a=(w x y z); echo "${a[@]:1:-1}"; echo AFTER');
    // bash -c would stop before AFTER and return 1. `;` here still runs.
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stderr).toBe('bash: -1: substring expression < 0\n');
    expect(result.stdout).toBe('\nAFTER\n');
  });

  it('unquoted slice keeps elements with spaces intact (no IFS split)', async () => {
    // bash word-splits this into <hello><world><foo><bar>. fauxnix splats
    // ${name[@]} without splitting, quoted or not.
    const result = await run('a=("hello world" "foo bar" baz); printf \'<%s>\' ${a[@]:0:2}');
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toBe('<hello world><foo bar>');
  });
});
