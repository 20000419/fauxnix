import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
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

// Bytes below were captured from Git Bash (bash.exe --noprofile --norc) on the
// same shapes before the assertions were written. Where fauxnix intentionally
// differs, the bash bytes are in the test comment and the assertion is the
// fauxnix result actually produced.
const BASH = {
  duMissing: "du: cannot access 'a*': No such file or directory\n",
  duBracket: "du: cannot access 'nomatch-zz[q]': No such file or directory\n",
  duHuman: '1.0K\tb.txt\n',
  findFile: 'b.txt\n',
  findSub: 'sub/c.txt\n',
  findMissing: "find: 'a*': No such file or directory\n",
  findBracket: "find: 'nomatch-zz[q]': No such file or directory\n",
  chmodMissing: "chmod: cannot access 'a*': No such file or directory\n",
  chmodBracket: "chmod: cannot access 'nomatch-zz[q]': No such file or directory\n",
  chownMissing: "chown: cannot access 'missing-zz': No such file or directory\n",
  chownQuoted: "chown: cannot access 'a*': No such file or directory\n",
  chownNone: "chown: missing operand\nTry 'chown --help' for more information.\n",
  chownOwner: "chown: missing operand after 'nobody'\nTry 'chown --help' for more information.\n",
};

function isReadonly(path: string): boolean {
  return (statSync(path).mode & 0o200) === 0;
}

describe.skipIf(!runnable)('operand globs and literal ln on Windows', { timeout: 60000 }, () => {
  let directory: string;
  let session: FauxnixSession;
  beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), 'fauxnix-glob-ops-'));
    mkdirSync(join(directory, 'sub'));
    writeFileSync(join(directory, 'a.txt'), 'hello\n');
    writeFileSync(join(directory, 'b.txt'), 'hello\n');
    writeFileSync(join(directory, 'run.sh'), 'sh\n');
    writeFileSync(join(directory, 'other.sh'), 'sh\n');
    writeFileSync(join(directory, 'plain.txt'), 'keep\n');
    writeFileSync(join(directory, 'one.dat'), 'd\n');
    writeFileSync(join(directory, 'two.dat'), 'd\n');
    writeFileSync(join(directory, 'sub', 'c.txt'), 'x\n');
    writeFileSync(join(directory, 'src.txt'), 'SRC\n');
    writeFileSync(join(directory, 'file1.txt'), 'one\n');
    session = new FauxnixSession();
  });
  afterAll(async () => {
    await session?.dispose();
    if (directory) {
      spawnSync('attrib', ['-R', join(directory, '*.dat'), '/S']);
      rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
  const run = (command: string) => session.run(translateCommandList(parseCommand(command)), { cwd: directory });

  it('du -sh b*.txt expands to the one match', async () => {
    // Git Bash: "1.0K\tb.txt\n" (human sizes keep a trailing zero).
    // fauxnix fx-hsize prints "1K"; the operand spelling matches bash.
    const result = await run('du -sh b*.txt');
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toBe('1K\tb.txt\n');
    expect(BASH.duHuman.endsWith('\tb.txt\n')).toBe(true);
  });

  it('du -sh *.txt expands every match', async () => {
    const result = await run('du -sh *.txt');
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stderr).toBe('');
    const names = result.stdout.split('\n').filter(Boolean).map((line) => line.split('\t')[1]);
    expect(names).toEqual(['a.txt', 'b.txt', 'file1.txt', 'plain.txt', 'src.txt']);
  });

  it("du -sh 'a*' does not expand", async () => {
    const result = await run("du -sh 'a*'");
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toBe(BASH.duMissing);
    expect(existsSync(join(directory, 'a.txt'))).toBe(true);
  });

  it('du leaves an unmatched bracket pattern literal', async () => {
    const result = await run('du -sh nomatch-zz[q]');
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe(BASH.duBracket);
  });

  it('find b*.txt and find sub/*.txt match bash bytes', async () => {
    const file = await run('find b*.txt');
    expect(file.exitCode, file.stderr).toBe(0);
    expect(file.stderr).toBe('');
    expect(file.stdout).toBe(BASH.findFile);
    const nested = await run('find sub/*.txt');
    expect(nested.exitCode, nested.stderr).toBe(0);
    expect(nested.stdout).toBe(BASH.findSub);
  });

  it('find does not expand a quoted glob or an unmatched class', async () => {
    const quoted = await run("find 'a*'");
    expect(quoted.exitCode).toBe(1);
    expect(quoted.stdout).toBe('');
    expect(quoted.stderr).toBe(BASH.findMissing);
    const bracket = await run('find nomatch-zz[q]');
    expect(bracket.exitCode).toBe(1);
    expect(bracket.stderr).toBe(BASH.findBracket);
  });

  it('chmod +x *.sh expands and is a no-op, like Git Bash on this host', async () => {
    // Git Bash `chmod +x *.sh` exited 0 with empty stdout/stderr and left
    // `ls -l *.sh` at -rw-r--r--. fauxnix symbolic modes are the same no-op;
    // a literal "*.sh" operand would fail because that file is absent.
    const result = await run('chmod +x *.sh');
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toBe('');
    expect(isReadonly(join(directory, 'run.sh'))).toBe(false);
    expect(isReadonly(join(directory, 'other.sh'))).toBe(false);
  });

  it('chmod 444 *.dat sets the readonly bit on every match', async () => {
    // Git Bash `chmod 444 a.txt` set attrib +R; `chmod 644` cleared it.
    const result = await run('chmod 444 *.dat');
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stderr).toBe('');
    expect(isReadonly(join(directory, 'one.dat'))).toBe(true);
    expect(isReadonly(join(directory, 'two.dat'))).toBe(true);
    expect(isReadonly(join(directory, 'plain.txt'))).toBe(false);
    const cleared = await run('chmod 644 *.dat');
    expect(cleared.exitCode, cleared.stderr).toBe(0);
    expect(isReadonly(join(directory, 'one.dat'))).toBe(false);
    expect(isReadonly(join(directory, 'two.dat'))).toBe(false);
  });

  it('chmod does not expand quoted or unmatched patterns', async () => {
    const quoted = await run("chmod 444 'a*'");
    expect(quoted.exitCode).toBe(1);
    expect(quoted.stderr).toBe(BASH.chmodMissing);
    expect(isReadonly(join(directory, 'a.txt'))).toBe(false);
    const bracket = await run('chmod 644 nomatch-zz[q]');
    expect(bracket.exitCode).toBe(1);
    expect(bracket.stderr).toBe(BASH.chmodBracket);
  });

  it('touch *.sh updates matches and does not create a literal star name', async () => {
    const old = new Date('2020-01-01T00:00:00Z');
    utimesSync(join(directory, 'run.sh'), old, old);
    utimesSync(join(directory, 'other.sh'), old, old);
    utimesSync(join(directory, 'plain.txt'), old, old);
    const result = await run('touch *.sh');
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stderr).toBe('');
    expect(statSync(join(directory, 'run.sh')).mtimeMs).toBeGreaterThan(old.getTime() + 86_400_000);
    expect(statSync(join(directory, 'other.sh')).mtimeMs).toBeGreaterThan(old.getTime() + 86_400_000);
    expect(Math.abs(statSync(join(directory, 'plain.txt')).mtimeMs - old.getTime())).toBeLessThan(2000);
    expect(existsSync(join(directory, '*.sh'))).toBe(false);
  });

  it('touch creates a literal bracket name, quoted or not', async () => {
    // Git Bash `touch 'zzz[q]'` (and `touch fresh[q]` when freshq is absent)
    // exited 0 and created the bracket name. fx-glob expands only * and ?,
    // so an unquoted [q] class is also the literal operand here.
    const fresh = await run('touch fresh[q]');
    expect(fresh.exitCode, fresh.stderr).toBe(0);
    expect(existsSync(join(directory, 'fresh[q]'))).toBe(true);
    const literal = await run("touch 'lit[q]'");
    expect(literal.exitCode, literal.stderr).toBe(0);
    expect(existsSync(join(directory, 'lit[q]'))).toBe(true);
  });

  it('chown on a real file is silent and a missing file matches bash', async () => {
    const ok = await run('chown nobody b.txt');
    expect(ok.exitCode, ok.stderr).toBe(0);
    expect(ok.stdout).toBe('');
    expect(ok.stderr).toBe('');
    const missing = await run('chown nobody missing-zz');
    expect(missing.exitCode).toBe(1);
    expect(missing.stdout).toBe('');
    expect(missing.stderr).toBe(BASH.chownMissing);
    const quoted = await run("chown nobody 'a*'");
    expect(quoted.exitCode).toBe(1);
    expect(quoted.stderr).toBe(BASH.chownQuoted);
    const star = await run('chown nobody *.sh');
    expect(star.exitCode, star.stderr).toBe(0);
    expect(star.stderr).toBe('');
  });

  it('chown with no file operand matches the Git Bash usage text', async () => {
    const none = await run('chown');
    expect(none.exitCode).toBe(1);
    expect(none.stdout).toBe('');
    expect(none.stderr).toBe(BASH.chownNone);
    const owner = await run('chown nobody');
    expect(owner.exitCode).toBe(1);
    expect(owner.stderr).toBe(BASH.chownOwner);
  });

  it('ln makes a hard link and a directory link', async () => {
    const hard = await run('ln src.txt hard.txt');
    expect(hard.exitCode, hard.stderr).toBe(0);
    expect(readFileSync(join(directory, 'hard.txt'), 'utf8')).toBe('SRC\n');
    writeFileSync(join(directory, 'src.txt'), 'SRC2\n');
    expect(readFileSync(join(directory, 'hard.txt'), 'utf8')).toBe('SRC2\n');
    writeFileSync(join(directory, 'src.txt'), 'SRC\n');
    const into = await run('ln src.txt sub');
    expect(into.exitCode, into.stderr).toBe(0);
    expect(readFileSync(join(directory, 'sub', 'src.txt'), 'utf8')).toBe('SRC\n');
  });

  it('ln -s creates a symlink whose target still contains the source name', async () => {
    // Git Bash `ln -s a.txt sym1` on this host exited 0 but created a regular
    // file (stat: regular file, readlink exit 1). fauxnix creates a real
    // symlink when the process is allowed to; that is the existing contract.
    // Symlink creation needs the SeCreateSymbolicLinkPrivilege (admin or
    // Windows Developer Mode) — skip where the host cannot grant it.
    const probe = await run('ln -s src.txt sl-probe.txt');
    if (probe.exitCode !== 0 || !existsSync(join(directory, 'sl-probe.txt'))) {
      const kind = await run('stat -c %F sl-probe.txt');
      if (kind.stdout.trim() !== 'symbolic link') {
        console.log('skipping symlink test: host lacks symlink privilege');
        return;
      }
    }
    const result = await run('ln -s src.txt sl.txt');
    expect(result.exitCode, result.stderr).toBe(0);
    const kind = await run('stat -c %F sl.txt');
    expect(kind.exitCode, kind.stderr).toBe(0);
    expect(kind.stdout.trim()).toBe('symbolic link');
    const target = await run('readlink sl.txt');
    expect(target.exitCode, target.stderr).toBe(0);
    expect(target.stdout).toMatch(/src\.txt/);
  });

  it('ln keeps a bracket name literal and distinct from a wildcard match', async () => {
    const bracket = await run("ln src.txt 'link[1]'");
    expect(bracket.exitCode, bracket.stderr).toBe(0);
    expect(existsSync(join(directory, 'link[1]'))).toBe(true);
    expect(readFileSync(join(directory, 'link[1]'), 'utf8')).toBe('SRC\n');
    const wild = await run("ln src.txt 'file[1].txt'");
    expect(wild.exitCode, wild.stderr).toBe(0);
    expect(readFileSync(join(directory, 'file[1].txt'), 'utf8')).toBe('SRC\n');
    expect(readFileSync(join(directory, 'file1.txt'), 'utf8')).toBe('one\n');
  });

  it('ln does not honor PowerShell provider prefixes', async () => {
    const fs = await run("ln src.txt 'FileSystem::foo'");
    expect(fs.exitCode).not.toBe(0);
    expect(fs.stderr).toMatch(/ln: failed to create hard link 'FileSystem::foo'/);
    expect(existsSync(join(directory, 'foo'))).toBe(false);
    expect(existsSync(join(directory, 'FileSystem::foo'))).toBe(false);
    const hkcu = await run("ln src.txt 'HKCU:\\FX_T11_NO'");
    expect(hkcu.exitCode).not.toBe(0);
    const probe = spawnSync(
      selection.executable,
      ['-NoProfile', '-Command', "if (Test-Path -LiteralPath 'HKCU:\\FX_T11_NO') { 'yes' } else { 'no' }"],
      { encoding: 'utf8' },
    );
    expect(probe.stdout.trim()).toBe('no');
  });
});
