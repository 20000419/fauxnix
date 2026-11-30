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
describe.skipIf(!runnable)('awk builtins on Windows (GNU oracle)', { timeout: 120000 }, () => {
  let directory: string;
  let session: FauxnixSession;
  beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), 'fauxnix-awk-builtins-'));
    session = new FauxnixSession();
  });
  afterAll(async () => {
    await session?.dispose();
    if (directory) rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const run = (command: string) => session.run(translateCommandList(parseCommand(command)), { cwd: directory });

  it.each([
    // gsub: count on a temporary, and the same count when $0 changes
    [String.raw`awk 'BEGIN{print gsub(/a/,"X","abaca")}'`, '3\n'],
    [String.raw`printf 'abaca\n' | awk '{ print gsub(/a/, "X"); print }'`, '3\nXbXcX\n'],
    [String.raw`awk 'BEGIN { s="abaca"; c=gsub(/a/,"X",s); print c; print s }'`, '3\nXbXcX\n'],
    [String.raw`awk 'BEGIN { s="abaca"; print gsub(/a./, "[&]", s); print s }'`, '2\n[ab][ac]a\n'],
    [String.raw`printf 'a b a\n' | awk '{ gsub(/a/, "X"); print $1, $2, $3 }'`, 'X b X\n'],
    // sub: first match only, a miss, and $0 / $1
    [String.raw`awk 'BEGIN { s="abaca"; print sub(/a/, "X", s); print s }'`, '1\nXbaca\n'],
    [String.raw`awk 'BEGIN { s="bbb"; print sub(/a/, "X", s); print s }'`, '0\nbbb\n'],
    [String.raw`printf 'abaca\n' | awk '{ sub(/a/, "X"); print }'`, 'Xbaca\n'],
    [String.raw`printf 'a b a\n' | awk '{ sub(/a/, "X", $1); print }'`, 'X b a\n'],
    [String.raw`awk 'BEGIN { s="bac"; print sub(/a/, "X&Y", s); print s }'`, '1\nbXaYc\n'],
    // split: count, elements, empty field, record, overwrite
    [String.raw`awk 'BEGIN { n=split("a b c", a); print n; print a[1]; print a[2]; print a[3] }'`, '3\na\nb\nc\n'],
    [String.raw`awk 'BEGIN { n=split("a:b:c", a, ":"); print n; print a[1], a[2], a[3] }'`, '3\na b c\n'],
    [String.raw`awk 'BEGIN { n=split("a::b", a, ":"); print n; print "[" a[1] "]"; print "[" a[2] "]"; print "[" a[3] "]" }'`, '3\n[a]\n[]\n[b]\n'],
    [String.raw`printf 'a b c\n' | awk '{ print split($0, a), a[1], a[3] }'`, '3 a c\n'],
    [String.raw`awk 'BEGIN { split("a b", a); split("c", a); print "[" a[1] "]"; print "[" a[2] "]" }'`, '[c]\n[]\n'],
    [String.raw`awk 'BEGIN { n=split("  a  b  ", a); print n; print a[1]; print a[2] }'`, '2\na\nb\n'],
    // sprintf
    [String.raw`awk 'BEGIN { print sprintf("%d", 3.9); print sprintf("%d", -3.9) }'`, '3\n-3\n'],
    [String.raw`awk 'BEGIN { print sprintf("%s", "ab") }'`, 'ab\n'],
    [String.raw`awk 'BEGIN { print sprintf("%f", 1.5) }'`, '1.500000\n'],
    [String.raw`awk 'BEGIN { print sprintf("%s-%d", "n", 2) }'`, 'n-2\n'],
    [String.raw`awk 'BEGIN { print sprintf("%05d", 42) }'`, '00042\n'],
    // index is 1-based; a miss is 0; an empty needle is 1
    [String.raw`awk 'BEGIN { print index("banana","an") }'`, '2\n'],
    [String.raw`awk 'BEGIN { print index("banana","z") }'`, '0\n'],
    [String.raw`awk 'BEGIN { print index("banana","nana") }'`, '3\n'],
    [String.raw`awk 'BEGIN { print index("banana","") }'`, '1\n'],
    // int truncates toward 0
    [String.raw`awk 'BEGIN { print int(3.9) }'`, '3\n'],
    [String.raw`awk 'BEGIN { print int(-3.9) }'`, '-3\n'],
    [String.raw`awk 'BEGIN { print int(-0.1); print int(2.0) }'`, '0\n2\n'],
    // length of a string and of the record
    [String.raw`awk 'BEGIN { print length("ab"); print length("") }'`, '2\n0\n'],
    [String.raw`printf 'hello\n' | awk '{ print length; print length($0) }'`, '5\n5\n'],
    [String.raw`printf 'ab cd\n' | awk '{ print length($0) }'`, '5\n'],
    // sub inside a loop still sees the updated string
    [String.raw`awk 'BEGIN { s="abaca"; i=0; while (i<2) { sub(/a/, "X", s); i++ }; print s }'`, 'XbXca\n'],
  ])('%s matches gawk', async (command, stdout) => {
    const result = await run(command);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toBe(stdout);
  });
});
