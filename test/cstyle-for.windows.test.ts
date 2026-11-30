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

// Lines captured from Git Bash (GNU bash 5.2) via
// bash --noprofile --norc before this suite was written.
describe.skipIf(!runnable)('C-style for on Windows (runtime parity)', { timeout: 30000 }, () => {
  let directory: string;
  let session: FauxnixSession;
  beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), 'fauxnix-cstyle-for-'));
    session = new FauxnixSession();
  });
  afterAll(async () => {
    await session?.dispose();
    if (directory) rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const run = (command: string) => session.run(translateCommandList(parseCommand(command)), { cwd: directory });

  it.each([
    ['for ((i=0;i<3;i++)); do echo $i; done', '0\n1\n2\n', 0],
    ['for (( i = 0 ; i < 3 ; i++ )); do echo $i; done', '0\n1\n2\n', 0],
    ['for ((i=0;i<3;i++)) do echo $i; done', '0\n1\n2\n', 0],
    ['for((i=0;i<3;i++)); do echo $i; done', '0\n1\n2\n', 0],
    ['for ((i=0;i<3;i++))\ndo\necho $i\ndone', '0\n1\n2\n', 0],
    ['for ((i=3;i>0;i--)); do echo $i; done', '3\n2\n1\n', 0],
    ['for ((i=0;i<2;i++)); do for ((j=0;j<2;j++)); do echo "$i$j"; done; done', '00\n01\n10\n11\n', 0],
    ['for ((i=0;i<5;i++)); do echo $i; if [ $i -eq 1 ]; then break; fi; done', '0\n1\n', 0],
    ['for ((i=0;i<5;i++)); do if [ $((i%2)) -eq 0 ]; then continue; fi; echo $i; done', '1\n3\n', 0],
    [
      'for ((i=0;i<4;i++)); do echo "b$i"; if [ $i -eq 1 ]; then continue; fi; echo "a$i"; done',
      'b0\na0\nb1\nb2\na2\nb3\na3\n',
      0,
    ],
    ['for ((i=0;;i++)); do echo $i; if [ $i -eq 2 ]; then break; fi; done', '0\n1\n2\n', 0],
    ['for ((;;)); do echo once; break; done', 'once\n', 0],
    ['for (( ; ; )); do echo bare; break; done', 'bare\n', 0],
    ['for ((i=0;i<3;i++)); do for ((j=0;j<3;j++)); do if [ $j -eq 1 ]; then continue; fi; echo "$i$j"; done; done', '00\n02\n10\n12\n20\n22\n', 0],
    ['for ((i=0;i<3;i++)); do for ((j=0;j<3;j++)); do if [ $j -eq 1 ]; then break; fi; echo "$i$j"; done; echo "o$i"; done', '00\no0\n10\no1\n20\no2\n', 0],
    ['for ((i=0;i<5;i++)); do if [ $i -eq 1 ]; then continue; fi; if [ $i -eq 3 ]; then break; fi; echo $i; done', '0\n2\n', 0],
    ['i=1; for ((;i<3;i++)); do echo $i; done', '1\n2\n', 0],
    ['for ((i=0,j=10;i<3;i++,j--)); do echo "$i $j"; done', '0 10\n1 9\n2 8\n', 0],
    ['n=3; for ((i=0;i<n;i++)); do echo $i; done', '0\n1\n2\n', 0],
    ['n=3; for ((i=0;i<$n;i++)); do echo $i; done', '0\n1\n2\n', 0],
    ['for ((i=0;i<$(echo 3);i++)); do echo $i; done', '0\n1\n2\n', 0],
    ['for ((i=0;i<3;i++)); do echo $i; done; echo "iafter:$i"', '0\n1\n2\niafter:3\n', 0],
    ['for x in a b c; do echo $x; done', 'a\nb\nc\n', 0],
    ['false; for ((i=0;i<0;i++)); do echo no; done; echo $?', '0\n', 0],
    ['for ((i=0;i<2;i++)); do false; done', '', 1],
    ['false; for ((i=0;i<2;i++)); do echo "q$?"; false; done', 'q1\nq1\n', 1],
    ['true; for ((i=0;i<2;i++)); do echo "q$?"; done', 'q0\nq0\n', 0],
    ['false; for ((i=0;i<3;i++)); do false; break; done; echo "breakstat:$?"', 'breakstat:0\n', 0],
    ['for ((i=0;i<2;i++)); do false; continue; done; echo "contstat:$?"', 'contstat:0\n', 0],
    ['for ((i=0;i<bar;i++)); do echo "c$i"; done; echo "conderr:$?"', 'conderr:0\n', 0],
  ])('%s', async (command, stdout, code) => {
    const result = await run(command);
    expect(result.exitCode, result.stderr + result.stdout).toBe(code);
    expect(result.stdout).toBe(stdout);
    if (code === 0) expect(result.stderr).toBe('');
  });

  it('stops on an arithmetic error without spinning', async () => {
    const init = await run('for ((i=1/0;i<3;i++)); do echo should-not; done');
    expect(init.stdout).toBe('');
    expect(init.exitCode).toBe(1);
    expect(init.stderr).toMatch(/integer expression expected/);
    const step = await run('for ((i=0;i<3;j=1/0)); do echo "d$i"; done');
    expect(step.stdout).toBe('d0\n');
    expect(step.exitCode).toBe(1);
    expect(step.stderr).toMatch(/integer expression expected/);
  });
});
