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

// Runtime expectations captured from Git Bash GNU Awk 5.3.2
// (`"C:\Program Files\Git\bin\bash.exe" --noprofile --norc`) before this suite.
describe.skipIf(!runnable)('awk control flow on Windows (GNU oracle)', { timeout: 60000 }, () => {
  let directory: string;
  let session: FauxnixSession;
  beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), 'fauxnix-awk-flow-'));
    session = new FauxnixSession();
  });
  afterAll(async () => {
    await session?.dispose();
    if (directory) rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const run = (command: string) => session.run(translateCommandList(parseCommand(command)), { cwd: directory });

  it.each([
    // if / else, semicolon before else — gawk accepts it
    [String.raw`printf '1\n2\n3\n' | awk '{if ($1>1) print "big"; else print "small"}'`, 'small\nbig\nbig\n'],
    // nested else-if
    [String.raw`printf '1\n5\n9\n' | awk '{ if ($1<3) print "low"; else if ($1<7) print "mid"; else print "high" }'`, 'low\nmid\nhigh\n'],
    // && binds tighter than ||
    [String.raw`printf '1 a\n2 b\n3 a\n' | awk '{ if ($1>1 && $2=="a" || $1==1) print "y"; else print "n" }'`, 'y\nn\ny\n'],
    // compound &&
    [String.raw`printf '1\n2\n3\n4\n' | awk '{ if ($1>1 && $1<4) print "in"; else print "out" }'`, 'out\nin\nin\nout\n'],
    // compound ||
    [String.raw`printf '0\n1\n2\n' | awk '{ if ($1==0 || $1==2) print "edge"; else print "mid" }'`, 'edge\nmid\nedge\n'],
    // while + assignment
    [String.raw`awk 'BEGIN { i=0; while (i<3) { print i; i=i+1 } }'`, '0\n1\n2\n'],
    // printf inside while, printf after the loop
    [String.raw`awk 'BEGIN { i=0; while (i<3) { printf "%s,", i; i++ } printf "\n" }'`, '0,1,2,\n'],
    // C-style for
    [String.raw`awk 'BEGIN { for (i=0; i<3; i++) print i }'`, '0\n1\n2\n'],
    // printf inside for; the print is NOT part of the loop
    [String.raw`awk 'BEGIN { for (i=0; i<3; i++) printf "%d", i; print "" }'`, '012\n'],
    // assignment visible to the for condition and the sum
    [String.raw`awk 'BEGIN { n=3; s=0; for (i=1; i<=n; i++) s=s+i; print s }'`, '6\n'],
    // ternary in print
    [String.raw`printf '1\n2\n' | awk '{ print ($1>1 ? "big" : "small") }'`, 'small\nbig\n'],
    // && inside a ternary, and a right-associative nested ternary
    [String.raw`awk 'BEGIN { x=5; print (x>3 && x<10 ? "in" : "out"); print (x<0 ? "neg" : x>3 ? "gt" : "le") }'`, 'in\ngt\n'],
    // if interacts with += ; s+0 forces a numeric 0 when unset, here the sum
    [String.raw`printf '1\n2\n3\n4\n' | awk '{ if ($1 % 2 == 0) s += $1 } END { print s+0 }'`, '6\n'],
    // nested for/while with printf
    [String.raw`awk 'BEGIN { for (i=1; i<=2; i++) { j=1; while (j<=2) { printf "%d%d\n", i, j; j++ } } }'`, '11\n12\n21\n22\n'],
    // dangling else
    [String.raw`awk 'BEGIN { a=1; b=0; if (a) if (b) print "both"; else print "only-a" }'`, 'only-a\n'],
    // block body with two prints
    [String.raw`printf '2 x\n' | awk '{ if ($1>1) { print "big"; print $1 } else print "small" }'`, 'big\n2\n'],
    // loop variable survives the for and is visible after it
    [String.raw`awk 'BEGIN { for (i=0; i<3; i++) print i; print "after", i }'`, '0\n1\n2\nafter 3\n'],
    // field rebuild inside if
    [String.raw`printf '  1   x\n0 y\n' | awk '{ if ($1>0) { $1=$1; print } }'`, '1 x\n'],
    // if/else inside while, with i++
    [String.raw`awk 'BEGIN { i=1; while (i<=4) { if (i%2==0) print "even"; else print "odd"; i++ } }'`, 'odd\neven\nodd\neven\n'],
    // BEGIN assignment feeds a per-record for
    [String.raw`printf 'a\nb\n' | awk 'BEGIN { n=2 } { for (i=1; i<=n; i++) print $1, i }'`, 'a 1\na 2\nb 1\nb 2\n'],
    // prefix ++ in the for step
    [String.raw`awk 'BEGIN { for (i=0; i<3; ++i) print i }'`, '0\n1\n2\n'],
    // postfix ++ in the while condition
    [String.raw`awk 'BEGIN { i=0; while (i++ < 3) print i }'`, '1\n2\n3\n'],
  ])('%s matches gawk', async (command, stdout) => {
    const result = await run(command);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toBe(stdout);
  });

  it('runs END and keeps the exit status of exit inside if', async () => {
    const result = await run(String.raw`awk 'BEGIN { if (1) exit 4 } END { print "end" }'`);
    expect(result.exitCode, result.stderr).toBe(4);
    expect(result.stderr).toBe('');
    expect(result.stdout).toBe('end\n');
  });

  it('stops a while on exit and does not run the increment or later statements', async () => {
    const result = await run(
      String.raw`awk 'BEGIN { i=0; while (i<5) { if (i==2) exit 6; print i; i++ } }'`,
    );
    expect(result.exitCode, result.stderr).toBe(6);
    expect(result.stderr).toBe('');
    expect(result.stdout).toBe('0\n1\n');
  });
});
