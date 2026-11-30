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

// Expectations copied from GNU bash 5.2 (Git Bash) on these scripts:
// unset A+=text is a scalar; unset A+=(…) is an array; A+=text on an
// existing array concatenates onto element 0; ((expr)) status matches bash.
describe.skipIf(!runnable)('+= append on Windows (runtime parity)', { timeout: 30000 }, () => {
  let directory: string;
  let session: FauxnixSession;
  beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), 'fauxnix-append-'));
    session = new FauxnixSession();
  });
  afterAll(async () => {
    await session?.dispose();
    if (directory) rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const run = (command: string) => session.run(translateCommandList(parseCommand(command)), { cwd: directory });

  it.each([
    ['unset A; A+=x; echo "$A"', 'x\n'],
    ['A=ab; A+=cd; echo "$A"', 'abcd\n'],
    ['A=(a b); A+=(c d); echo "${A[@]}"', 'a b c d\n'],
    ["unset A; A+=(y z); printf '%s\\n' \"${A[@]}\"", 'y\nz\n'],
    ["unset A; A+='x y'; printf '<%s>\\n' \"$A\"", '<x y>\n'],
    ["A=ab; A+='x y'; printf '<%s>\\n' \"$A\"", '<abx y>\n'],
    ["A=(a b); A+='x y'; printf '<%s>\\n' \"${A[@]}\"", '<ax y>\n<b>\n'],
    ["A=(a b); A+=('x y'); printf '<%s>\\n' \"${A[@]}\"", '<a>\n<b>\n<x y>\n'],
    ["b='x y'; unset a; a+=$b; printf '<%s>\\n' \"$a\"", '<x y>\n'],
    ["b='x y'; a=ab; a+=$b; printf '<%s>\\n' \"$a\"", '<abx y>\n'],
    ["b='x y'; A=(a); A+=$b; printf '<%s>\\n' \"${A[@]}\"", '<ax y>\n'],
    ['A=1; A+=2; echo "$A"', '12\n'],
    ['unset A; A+=x; A+=y; echo "$A"', 'xy\n'],
    ['A=a; A+=b A+=$A; echo "$A"', 'abab\n'],
    ["A=(a b); A+=c; printf '<%s>\\n' \"${A[@]}\"", '<ac>\n<b>\n'],
    ["A=hello; A+=(world); printf '<%s>\\n' \"${A[@]}\"", '<hello>\n<world>\n'],
    ["A=(); A+=c; printf '<%s>\\n' \"${A[@]}\"", '<c>\n'],
    ['unset A; A+=(); echo ${#A[@]}', '0\n'],
    ['i=0; ((i+=1)); echo "$i"', '1\n'],
    ['i=0; (( i += 1 )); echo "$i"', '1\n'],
    ['i=3; echo "$((i+=1))"; echo "$i"', '4\n4\n'],
    ['i=1; ((i=0)); echo $?', '1\n'],
    ['((1)) && echo yes', 'yes\n'],
    ['((0)) || echo no', 'no\n'],
    ['A=ab; A+=cd printenv A; echo "after=$A"', 'abcd\nafter=ab\n'],
  ])('%s', async (command, stdout) => {
    const result = await run(command);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toBe(stdout);
  });

  it('((1+)) fails through fx-arith and sets status 1', async () => {
    const result = await run('((1+))');
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toMatch(/integer expression expected/);
  });
});
