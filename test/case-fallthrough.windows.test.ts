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

// Runtime expectations captured from Git Bash (GNU bash 5.2) on the same
// scripts before this suite was written. ;; stops; ;& runs the next body
// without testing its pattern; ;;& keeps testing later patterns on the
// original word. Empty executed arms yield status 0 and do not change $?.
describe.skipIf(!runnable)('case fallthrough on Windows (runtime parity)', { timeout: 120000 }, () => {
  let directory: string;
  let session: FauxnixSession;
  beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), 'fauxnix-case-ft-'));
    session = new FauxnixSession();
  });
  afterAll(async () => {
    await session?.dispose();
    if (directory) rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const run = (command: string) => session.run(translateCommandList(parseCommand(command)), { cwd: directory });

  it.each([
    [';; stops after the matching arm', 'x=a\ncase $x in\n  a) echo A ;;\n  b) echo B ;;\n  c) echo C ;;\nesac', 'A\n', 0],
    [';; no match is status 0', 'x=z\ncase $x in\n  a) echo A ;;\n  b) echo B ;;\nesac', '', 0],
    [';; status is the arm command', 'x=a\ncase $x in\n  a) false ;;\nesac', '', 1],
    [';; empty arm after false is 0', 'false\ncase a in\n  a) ;;\nesac', '', 0],
    [';& runs the next body and stops at ;;', 'x=a\ncase $x in\n  a) echo A ;&\n  b) echo B ;;\n  c) echo C ;;\nesac', 'A\nB\n', 0],
    [';& is not taken from a missed arm', 'x=b\ncase $x in\n  a) echo A ;&\n  b) echo B ;;\n  c) echo C ;;\nesac', 'B\n', 0],
    [';& chains until a ;;', 'x=a\ncase $x in\n  a) echo A ;&\n  b) echo B ;&\n  c) echo C ;;\nesac', 'A\nB\nC\n', 0],
    [';;& retests the original word', 'x=a\ncase $x in\n  a) echo A ;;&\n  a|b) echo B ;;\n  *) echo Z ;;\nesac', 'A\nB\n', 0],
    [';;& skips a later miss', 'x=a\ncase $x in\n  a) echo A ;;&\n  b) echo B ;;\n  *) echo Z ;;\nesac', 'A\nZ\n', 0],
    [';;& can match several patterns', 'x=ab\ncase $x in\n  a*) echo A ;;&\n  *b) echo B ;;&\n  *) echo Z ;;\nesac', 'A\nB\nZ\n', 0],
    ['mix ;& then ;;&', 'x=a\ncase $x in\n  a) echo A ;&\n  b) echo B ;;&\n  a) echo C ;;\n  *) echo D ;;\nesac', 'A\nB\nC\n', 0],
    ['mix ;;& does not take a later ;&', 'x=a\ncase $x in\n  a) echo A ;;&\n  b) echo B ;&\n  c) echo C ;;\n  *) echo Z ;;\nesac', 'A\nZ\n', 0],
    ['mix of ;; ;& ;;& for b', 'x=b\ncase $x in\n  a) echo A ;;\n  b) echo B ;&\n  c) echo C ;;&\n  *) echo D ;;\nesac', 'B\nC\nD\n', 0],
    ['mix stops at the second match ;;', 'x=c\ncase $x in\n  a) echo A ;;\n  b) echo B ;&\n  c) echo C ;;&\n  c) echo C2 ;;\n  *) echo D ;;\nesac', 'C\nC2\n', 0],
    ['mix falls to *', 'x=z\ncase $x in\n  a) echo A ;;\n  b) echo B ;&\n  c) echo C ;;&\n  c) echo C2 ;;\n  *) echo D ;;\nesac', 'D\n', 0],
    ['mix ;; on the first hit stops', 'x=a\ncase $x in\n  a) echo A ;;\n  b) echo B ;&\n  c) echo C ;;&\n  *) echo D ;;\nesac', 'A\n', 0],
    ['status is the last command after ;&', 'x=a\ncase $x in\n  a) false ;&\n  b) true ;;\nesac', '', 0],
    ['status stays on the fallen-into failure', 'x=a\ncase $x in\n  a) true ;&\n  b) false ;;\nesac', '', 1],
    [';;& status comes from the later match', 'x=a\ncase $x in\n  a) false ;;&\n  b) true ;;\n  *) echo Z ;;\nesac', 'Z\n', 0],
    [';;& with no later match keeps the arm status', 'x=a\ncase $x in\n  a) echo A ;;&\n  b) false ;;\nesac', 'A\n', 0],
    [';;& runs both matching arms, last wins', 'x=a\ncase $x in\n  a) false ;;&\n  a) true ;;\nesac', '', 0],
    [';;& last arm failure wins', 'x=a\ncase $x in\n  a) true ;;&\n  a) false ;;\nesac', '', 1],
    ['empty ;& arm still runs the next body', 'x=a\ncase $x in\n  a) ;&\n  b) echo B ;;\nesac', 'B\n', 0],
    [';& into an empty arm', 'x=a\ncase $x in\n  a) echo A ;&\n  b) ;;\nesac', 'A\n', 0],
    ['false ;& empty arm is status 0', 'x=a\ncase $x in\n  a) false ;&\n  b) ;;\nesac', '', 0],
    ['two empty fallthrough arms are status 0', 'x=a\ncase $x in\n  a) ;&\n  b) ;;\nesac', '', 0],
    ['false ;;& empty * is status 0', 'x=a\ncase $x in\n  a) false ;;&\n  *) ;;\nesac', '', 0],
    ['false ;& through empty arms is status 0', 'x=a\ncase $x in\n  a) false ;&\n  b) ;&\n  c) ;;\nesac', '', 0],
    ['empty * ;& still runs the next body', 'x=a\ncase $x in\n  a) false ;;&\n  *) ;&\n  z) echo Z ;;\nesac', 'Z\n', 0],
    ['trailing ;& before esac', 'x=a\ncase $x in\n  a) echo A ;&\nesac', 'A\n', 0],
    ['trailing ;;& before esac', 'x=a\ncase $x in\n  a) echo A ;;&\nesac', 'A\n', 0],
    ['last arm may omit ;; after ;&', 'x=a\ncase $x in\n  a) echo A ;&\n  b) echo B\nesac', 'A\nB\n', 0],
    ['newline before ;&', 'x=a\ncase $x in\n  a) echo A\n  ;&\n  b) echo B ;;\nesac', 'A\nB\n', 0],
    ['glued ;& and ;;', 'x=a\ncase $x in\n  a) echo A;&\n  b) echo B;;\nesac', 'A\nB\n', 0],
    ['comment after ;&', 'x=a\ncase $x in\n  a) echo A ;& # fall\n  b) echo B ;;\nesac', 'A\nB\n', 0],
    [';;& expands the next pattern after the body', 'x=a\ny=z\ncase $x in\n  a) y=a ;;&\n  $y) echo HIT ;;\n  *) echo MISS ;;\nesac', 'HIT\n', 0],
    ['case word is not re-expanded', 'x=a\ncase $x in\n  a) x=b ;;&\n  b) echo B ;;\n  *) echo MISS ;;\nesac', 'MISS\n', 0],
    [';& runs the next body with the updated variable', 'x=a\ncase $x in\n  a) x=b ;&\n  b) echo WORD:$x ;;\nesac', 'WORD:b\n', 0],
    ['$? at the first arm, then after its command', 'false\ncase a in\n  a) echo S:$? ;&\n  b) echo T:$? ;;\nesac', 'S:1\nT:0\n', 0],
    ['empty arm does not clear $?', 'case a in\n  a) false ;&\n  b) ;&\n  c) echo S:$? ;;\nesac', 'S:1\n', 0],
    ['true between arms clears $?', 'case a in\n  a) false ;&\n  b) true ;&\n  c) echo S:$? ;;\nesac', 'S:0\n', 0],
    [': between arms clears $?', 'case a in\n  a) false ;&\n  b) : ;&\n  c) echo S:$? ;;\nesac', 'S:0\n', 0],
    [';;& skip leaves $? at the command that ran', 'case a in\n  a) false ;;&\n  b) echo NO ;;\n  *) echo S:$? ;;\nesac', 'S:1\n', 0],
    ['&& failure still falls through', 'x=a\ncase $x in\n  a) false && echo NO ;&\n  b) echo YES ;;\nesac', 'YES\n', 0],
    ['&& failure with ;; is status 1', 'x=a\ncase $x in\n  a) false && echo NO ;;\nesac', '', 1],
    ['last command of the fallen-into arm', 'x=a\ncase $x in\n  a) echo A; false ;&\n  b) echo B; false ;;\nesac', 'A\nB\n', 1],
    ['* ;& does not test the next pattern', 'x=z\ncase $x in\n  a) echo A ;;\n  *) echo STAR ;&\n  b) echo B ;;\nesac', 'STAR\nB\n', 0],
    ['alternation ;&', 'x=b\ncase $x in\n  a|b) echo AB ;&\n  c) echo C ;;\nesac', 'AB\nC\n', 0],
    ['fallthrough does not return to an earlier arm', 'x=b\ncase $x in\n  a) echo A ;;\n  b) echo B ;&\n  a) echo A2 ;;\nesac', 'B\nA2\n', 0],
    [';;& gap then *', 'x=a\ncase $x in\n  a) echo A ;;&\n  b) echo B ;;&\n  a) echo C ;;&\n  *) echo D ;;\nesac', 'A\nC\nD\n', 0],
    ['quoted ;& is text', "case a in\n  a) echo ';&' ;;\nesac", ';&\n', 0],
    ['continue still targets the for loop', 'for i in 1 2; do\n  case $i in\n    1) echo A ;&\n    *) echo STAR; continue ;;\n  esac\n  echo after\ndone\necho done', 'A\nSTAR\nSTAR\ndone\n', 0],
    ['break in a ;& body still targets the while', 'while true; do\n  case y in\n    y) echo hit ;&\n    z) break ;;\n  esac\n  echo after\ndone\necho out', 'hit\nout\n', 0],
    ['nested ;&', 'case a in\n  a) case b in\n       b) echo I ;&\n       c) echo J ;;\n     esac ;&\n  d) echo K ;;\nesac', 'I\nJ\nK\n', 0],
    ['assignment survives ;&', 'x=a\ncase $x in\n  a) y=1 ;&\n  b) echo Y:$y ;;\nesac', 'Y:1\n', 0],
    ['missed ;& arms are skipped', 'x=c\ncase $x in\n  a) echo A ;&\n  b) echo B ;&\n  c) echo C ;;\nesac', 'C\n', 0],
    ['empty word ;&', 'x=\ncase $x in\n  "") echo EMPTY ;&\n  *) echo STAR ;;\nesac', 'EMPTY\nSTAR\n', 0],
    ['both globs match under ;;&', 'x=abc\ncase $x in\n  a*) echo A ;;&\n  *c) echo C ;;\n  *) echo Z ;;\nesac', 'A\nC\n', 0],
  ])('%s', async (_name, command, stdout, exitCode) => {
    const result = await run(command);
    expect(result.exitCode, result.stderr + result.stdout).toBe(exitCode);
    expect(result.stderr).toBe('');
    expect(result.stdout).toBe(stdout);
  });
});
