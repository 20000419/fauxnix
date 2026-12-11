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

// Strings below were captured from Git Bash (GNU bash) on the same scripts:
//   bash --noprofile --norc -c '...'
// fib 6/0/1/7 → 8, 0, 1, 13. Plain assignment inside a function is global.
// `local` restores the previous value on return and is dynamically scoped:
// a callee's plain assignment updates the caller's local, not the outer global.
describe.skipIf(!runnable)('bash functions on Windows', { timeout: 60000 }, () => {
  let directory: string;
  let session: FauxnixSession;
  beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), 'fauxnix-fn-'));
    session = new FauxnixSession();
  });
  afterAll(async () => {
    await session?.dispose();
    if (directory) rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const run = (command: string) => session.run(translateCommandList(parseCommand(command)), { cwd: directory });

  it('defines and calls foo() { }', async () => {
    const result = await run('fn_hi() { echo hello; }; fn_hi');
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toBe('hello\n');
  });

  it('accepts the function keyword form', async () => {
    const result = await run('function fn_kw { echo kw-$1; }; fn_kw zz');
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toBe('kw-zz\n');
  });

  it('does not run a call that appears before the definition', async () => {
    const missing = await run('fn_before_def');
    expect(missing.exitCode, missing.stderr).toBe(127);
    expect(missing.stderr).toContain('command not found');
    const result = await run('fn_before_def; echo status:$?; fn_before_def() { echo now; }; fn_before_def');
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toBe('status:127\nnow\n');
    expect(result.stderr).toContain('command not found');
  });

  it('gives the call its own $1 $2 and restores the script positionals', async () => {
    const result = await run(
      'set -- a b; fn_pos() { echo "f:$1,$2,$#"; shift; echo "sh:$1,$#"; }; fn_pos x y z; echo "s:$1,$2,$#"',
    );
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toBe('f:x,y,3\nsh:y,2\ns:a,b,2\n');
  });

  it('lets one function call another', async () => {
    const result = await run('fn_a() { echo A-$1; fn_b "$1" x; }; fn_b() { echo B-$1-$2; }; fn_a hi');
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toBe('A-hi\nB-hi-x\n');
  });

  it('recurses: fibonacci returns via echo (bash: 6→8, 0→0, 1→1, 7→13)', async () => {
    // local a/b: $(...) is not a subshell here, so bare assignments would
    // clobber the caller. Bash accepts the same local form and prints 8/0/1/13.
    const result = await run(
      'fn_fib() { if [ "$1" -le 1 ]; then echo "$1"; else local a; local b; a=$(fn_fib $(($1-1))); b=$(fn_fib $(($1-2))); echo $((a+b)); fi; }; echo $(fn_fib 6); echo $(fn_fib 0); echo $(fn_fib 1); echo $(fn_fib 7)',
    );
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toBe('8\n0\n1\n13\n');
  });

  it('keeps a plain assignment global', async () => {
    const result = await run('fn_set() { FN_PLAIN=1; }; FN_PLAIN=0; fn_set; echo "[$FN_PLAIN]"');
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toBe('[1]\n');
  });

  it('local does not leak, and a callee assignment updates that local (dynamic scope)', async () => {
    const hidden = await run('fn_loc() { local FN_L=1; echo "in:$FN_L"; }; FN_L=0; fn_loc; echo "out:$FN_L"');
    expect(hidden.exitCode, hidden.stderr).toBe(0);
    expect(hidden.stderr).toBe('');
    expect(hidden.stdout).toBe('in:1\nout:0\n');

    const dyn = await run(
      'fn_outer() { local FN_D=1; fn_inner; echo "foo:$FN_D"; }; fn_inner() { echo "bar:$FN_D"; FN_D=2; echo "bar2:$FN_D"; }; FN_D=0; fn_outer; echo "out:$FN_D"',
    );
    expect(dyn.exitCode, dyn.stderr).toBe(0);
    expect(dyn.stderr).toBe('');
    expect(dyn.stdout).toBe('bar:1\nbar2:2\nfoo:2\nout:0\n');

    const nest = await run(
      'fn_o2() { local FN_N=1; fn_i2; echo "foo:$FN_N"; }; fn_i2() { local FN_N=2; echo "bar:$FN_N"; }; FN_N=9; fn_o2; echo "out:$FN_N"',
    );
    expect(nest.exitCode, nest.stderr).toBe(0);
    expect(nest.stdout).toBe('bar:2\nfoo:1\nout:9\n');
  });

  it('rejects local outside a function and local -n', async () => {
    const outside = await run('local FN_OUT=1');
    expect(outside.exitCode).toBe(1);
    expect(outside.stderr).toContain('can only be used in a function');
    const nameref = await run('fn_nr() { local -n R=B; }; fn_nr');
    expect(nameref.exitCode, nameref.stderr).toBe(1);
    expect(nameref.stderr).toContain('nameref');
  });

  it('return skips the rest of the function and sets the status', async () => {
    const result = await run('fn_ret() { echo before; return 3; echo after; }; fn_ret; echo status:$?');
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toBe('before\nstatus:3\n');
    expect(result.stdout).not.toContain('after');
  });

  it('sees $? from the command before the call', async () => {
    const result = await run('fn_q() { echo first:$?; }; false; fn_q');
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toBe('first:1\n');
  });

  it('remembers a function defined in an earlier session call', async () => {
    const defined = await run('fn_persist() { echo persisted; }');
    expect(defined.exitCode, defined.stderr).toBe(0);
    const called = await run('fn_persist');
    expect(called.exitCode, called.stderr).toBe(0);
    expect(called.stdout).toBe('persisted\n');
  });

  it('command skips a session function; command -v still names it (#299)', async () => {
    const skipped = await run('fn_cmdskip() { echo from-fn; }; command fn_cmdskip; echo status:$?');
    expect(skipped.exitCode, skipped.stderr).toBe(0);
    expect(skipped.stdout).toBe('status:127\n');
    expect(skipped.stdout).not.toContain('from-fn');
    expect(skipped.stderr).toContain('command not found');
    const calledAgain = await run('fn_cmdskip');
    expect(calledAgain.exitCode, calledAgain.stderr).toBe(0);
    expect(calledAgain.stdout).toBe('from-fn\n');
    const identify = await run('command -v fn_cmdskip; command -V fn_cmdskip');
    expect(identify.exitCode, identify.stderr).toBe(0);
    expect(identify.stdout).toBe('fn_cmdskip\nfn_cmdskip is a function\n');
    const typed = await run('type fn_cmdskip');
    expect(typed.exitCode, typed.stderr).toBe(0);
    expect(typed.stdout).toBe('fn_cmdskip is a function\n');
  });
});
