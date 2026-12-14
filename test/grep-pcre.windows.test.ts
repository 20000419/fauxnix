import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FauxnixSession } from '../src/executor.js';
import { parseCommand } from '../src/parser.js';
import { resolvePowerShell } from '../src/powershell.js';
import { translateCommandList } from '../src/translator.js';
import '../src/commands/install-all.js';

const bash = 'C:\\Program Files\\Git\\bin\\bash.exe';
const selection = resolvePowerShell();
const runnable =
  process.platform === 'win32' &&
  existsSync(bash) &&
  !selection.error &&
  spawnSync(selection.executable, ['-NoProfile', '-Command', 'exit 0']).status === 0;

// Git Bash can ship different grep / PCRE builds (#316). C.UTF-8 may
// enable Unicode properties; C pins the documented ASCII-only probes.
// Patterns go through -f. MSYS re-parses a Windows command line and eats
// backslashes inside quotes (`(\w)\1` would arrive as `(w)1`).
function oracle(
  args: string[],
  cwd: string,
  locale: 'C' | 'C.UTF-8' = 'C.UTF-8',
): { stdout: string; stderr: string; status: number } {
  const result = spawnSync(
    bash,
    ['--noprofile', '--norc', '-c', 'export LC_ALL="$1" LANG="$1"; shift; exec grep "$@"', 'grep', locale, ...args],
    { cwd, encoding: 'utf8', windowsHide: true },
  );
  if (result.error) throw result.error;
  if (result.status === null) throw new Error('grep oracle terminated: ' + result.signal);
  return {
    stdout: (result.stdout ?? '').replace(/\r\n/g, '\n'),
    stderr: (result.stderr ?? '').replace(/\r\n/g, '\n'),
    status: result.status,
  };
}

interface PcreCase {
  name: string;
  args: string[];
  pattern: string;
  input: string;
  // Only the *oracle* has two profiles. Fauxnix must always match ascii.
  profiles?: { ascii: string; unicode: { stdout: string; status: number } };
}

const cases: PcreCase[] = [
  { name: 'dot', args: ['-P'], pattern: 'f.o', input: 'foo\nbar\n' },
  { name: 'named group -o', args: ['-P', '-o'], pattern: '(?<word>[a-z]+)', input: 'hello world\n' },
  { name: '(?P<name>) -o', args: ['-P', '-o'], pattern: '(?P<w>[a-z]+)', input: 'Hi There\n' },
  { name: 'ascii digits', args: ['-P', '-o'], pattern: '\\d+', input: '\uFF11\uFF1212\nzz\n' },
  {
    name: 'ascii word', args: ['-P', '-o'], pattern: '\\w+', input: 'ab_12 caf\u00e9\n',
    profiles: { ascii: 'ab_12\ncaf\n', unicode: { stdout: 'ab_12\ncaf\u00e9\n', status: 0 } },
  },
  {
    name: 'ascii space', args: ['-P', '-o'], pattern: '\\s+', input: 'a\u00A0b c\t\n',
    profiles: { ascii: ' \n\t\n', unicode: { stdout: '\u00A0\n \n\t\n', status: 0 } },
  },
  { name: 'fixed lookbehind', args: ['-P', '-o'], pattern: '(?<=foo)bar', input: 'foobar xbar\n' },
  { name: 'alternation lookbehind', args: ['-P', '-o'], pattern: '(?<=a|ab)b', input: 'ab\naab\n' },
  { name: 'lookahead', args: ['-P', '-o'], pattern: 'foo(?=bar)', input: 'foobar foo\n' },
  { name: 'negative lookbehind', args: ['-P', '-o'], pattern: '(?<!foo)bar', input: 'foobar xbar\n' },
  { name: 'no match', args: ['-P'], pattern: 'zzz', input: 'foo\nbar\n' },
  { name: 'line number', args: ['-P', '-n'], pattern: '\\d+', input: 'a\nb2\nc\n' },
  { name: 'only matching digits', args: ['-P', '-o'], pattern: '\\d', input: 'a1b2\n' },
  { name: 'number and only', args: ['-P', '-n', '-o'], pattern: '\\w+', input: 'ab cd\nxy\n' },
  { name: 'backreference', args: ['-P', '-o'], pattern: '(\\w)\\1', input: 'abba book\n' },
  { name: 'named backreference', args: ['-P', '-o'], pattern: '(?<d>\\d)\\k<d>', input: '112 13 44\n' },
  { name: 'brace named backreference', args: ['-P', '-o'], pattern: '(?<d>\\d)\\k{d}', input: '112 13 44\n' },
  { name: '(?P=name)', args: ['-P', '-o'], pattern: '(?P<w>ab) (?P=w)', input: 'ab ab\nab cd\n' },
  { name: 'ignore case', args: ['-P', '-i'], pattern: 'foo', input: 'Foo\nbar\nFOO\n' },
  { name: 'invert', args: ['-P', '-v'], pattern: 'b', input: 'abc\nxyz\n' },
  { name: 'word regexp', args: ['-P', '-w'], pattern: 'cat', input: 'cat catalog\n' },
  {
    name: 'word regexp before non-ascii', args: ['-P', '-w'], pattern: 'caf', input: 'caf\u00e9\n',
    profiles: { ascii: 'caf\u00e9\n', unicode: { stdout: '', status: 1 } },
  },
  { name: 'quoted literal', args: ['-P', '-o'], pattern: '\\Qa.b\\E', input: 'a.b\naXb\n' },
  { name: 'posix digit', args: ['-P', '-o'], pattern: '[[:digit:]]+', input: 'ab12\n' },
  { name: 'possessive', args: ['-P', '-o'], pattern: 'a++X', input: 'aaaX\naaX\n' },
  { name: 'anchors', args: ['-P'], pattern: '^a.*c$', input: 'abc\nab\nac\n' },
  { name: 'lazy', args: ['-P', '-o'], pattern: 'a.+?b', input: 'axb ayb\n' },
  { name: 'zero-length -o', args: ['-P', '-o'], pattern: 'a*', input: 'b\n' },
  { name: 'word boundary -o', args: ['-P', '-o'], pattern: '\\b', input: 'ab\n' },
];

describe.skipIf(!runnable)('grep -P on Windows (GNU grep oracle)', { timeout: 60000 }, () => {
  let directory: string;
  let session: FauxnixSession;
  beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), 'fauxnix-grep-p-'));
    session = new FauxnixSession();
  });
  afterAll(async () => {
    await session?.dispose();
    if (directory) rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const run = (command: string) => session.run(translateCommandList(parseCommand(command)), { cwd: directory });

  it.each(cases.map((c, i) => ({ ...c, file: 'p' + String(i) + '.txt' })))(
    '$name',
    async ({ args, pattern, input, file, profiles }) => {
      writeFileSync(join(directory, file), input, 'utf8');
      const patFile = file + '.pat';
      writeFileSync(join(directory, patFile), pattern + '\n', 'utf8');
      const got = await run('grep ' + args.join(' ') + " -e '" + pattern + "' " + file);
      const argv = [...args, '-f', patFile, file];
      const utf8 = oracle(argv, directory);
      const exp = profiles ? oracle(argv, directory, 'C') : utf8;
      if (profiles) {
        // Keep the original UTF-8 probe. Unknown outputs still fail, and a
        // Unicode-aware oracle may never relax the checks on Fauxnix.
        expect(exp).toEqual({ stdout: profiles.ascii, stderr: '', status: 0 });
        expect([exp, { ...profiles.unicode, stderr: '' }]).toContainEqual(utf8);
      }
      expect(exp.stderr, pattern).toBe('');
      expect(got.exitCode, got.stderr + '\noracle: ' + exp.stderr).toBe(exp.status);
      expect(got.stdout).toBe(exp.stdout);
      expect(got.stderr).toBe('');
    },
  );

  it('reports conflicting matchers the way grep -P does', async () => {
    writeFileSync(join(directory, 'one.txt'), 'a\n', 'utf8');
    const got = await run('grep -P -E -e a one.txt');
    const exp = oracle(['-P', '-E', '-e', 'a', 'one.txt'], directory);
    expect(exp.status).toBe(2);
    expect(got.exitCode).toBe(2);
    expect(got.stderr).toContain('conflicting matchers specified');
    expect(exp.stderr).toContain('conflicting matchers specified');
  });

  it('rejects a second -P pattern the way grep -P does', async () => {
    writeFileSync(join(directory, 'two.txt'), 'a\nb\n', 'utf8');
    const got = await run('grep -P -e a -e b two.txt');
    const exp = oracle(['-P', '-e', 'a', '-e', 'b', 'two.txt'], directory);
    expect(exp.status).toBe(2);
    expect(got.exitCode).toBe(2);
    expect(got.stderr).toContain('only supports a single pattern');
    expect(exp.stderr).toContain('only supports a single pattern');
  });
});
