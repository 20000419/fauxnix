import { describe, expect, it } from 'vitest';
import { parseCommand } from '../src/parser.js';
import { FauxnixParseError } from '../src/ast.js';
import { PURE_TRANSLATION, translateCommandList } from '../src/translator.js';
import '../src/commands/install-all.js';

function plansOf(command: string) {
  return translateCommandList(parseCommand(command), PURE_TRANSLATION);
}

function bodyOf(command: string): string {
  return plansOf(command)[0].body;
}

function fnCmd(command: string) {
  const cmd = parseCommand(command).segments[0].pipeline.commands[0];
  if (cmd.kind !== 'Function') throw new Error('expected Function, got ' + cmd.kind);
  return cmd;
}

describe('bash function parsing', () => {
  it('parses foo() { ...; } and keeps the body', () => {
    const fn = fnCmd('foo() { echo hi; echo $1; }');
    expect(fn.name).toBe('foo');
    expect(fn.body.segments).toHaveLength(2);
  });

  it('parses the bash function keyword, spaced parens, and a glued brace', () => {
    expect(fnCmd('function bar { echo x; }').name).toBe('bar');
    expect(fnCmd('function baz() { echo x; }').name).toBe('baz');
    expect(fnCmd('qux () { echo x; }').name).toBe('qux');
    expect(fnCmd('zap(){ echo x; }').name).toBe('zap');
  });

  it('allows a hyphen in the name and a newline before the brace', () => {
    expect(fnCmd('foo-bar() { echo x; }').name).toBe('foo-bar');
    expect(fnCmd('foo()\n{\n  echo x\n}').name).toBe('foo');
  });

  it('fails loud on an empty body, a subshell body, a definition redirect, and a pipeline', () => {
    expect(() => parseCommand('foo() { }')).toThrow(FauxnixParseError);
    expect(() => parseCommand('foo() { }')).toThrow(/unexpected token `}'/);
    expect(() => parseCommand('foo() ( echo hi )')).toThrow(/function body must be/);
    expect(() => parseCommand('foo() { echo hi; } > out.txt')).toThrow(/redirect the call/);
    expect(() => parseCommand('echo hi | foo() { cat; }')).toThrow(/pipeline/);
    expect(() => parseCommand('foo() { echo hi; } &')).not.toThrow();
    expect(() => translateCommandList(parseCommand('foo() { echo hi; } &'))).toThrow(/background/);
  });
});

describe('bash function translation', () => {
  it('emits one global PowerShell function and registers the exact name', () => {
    const body = bodyOf('foo() { echo hi; }');
    // base64('foo') without padding is Zm9v — case-sensitive, stable across calls
    expect(body).toContain('function global:fx-fn-Zm9v');
    expect(body).toContain("$global:fx_fnmap['foo'] = 'fx-fn-Zm9v'");
    expect(body).toContain('$script:fx_exit = 0');
  });

  it('dispatches call sites and leaves an unknown name on the normal path', () => {
    const call = plansOf('foo() { echo hi; }; foo x')[1].body;
    expect(call).toContain("ContainsKey('foo')");
    expect(call).toContain("fx-fncall 'fx-fn-Zm9v'");
    expect(call).toContain('fx-native');
  });

  it('keeps a plain assignment on the global env path (not fx-local)', () => {
    const body = bodyOf('foo() { A=1; }');
    expect(body).toContain('$env:A');
    expect(body).toContain('FAUXNIX_SETVARS');
    expect(body).not.toContain('fx-local');
  });

  it('compiles $1 inside the function through the positional helper', () => {
    expect(bodyOf('foo() { echo $1; }')).toContain('fx-posget');
  });

  it('compiles local as a scoped bind and rejects namerefs', () => {
    const body = bodyOf('foo() { local A=1 B=2; }');
    expect(body).toContain("fx-local 'A' $true");
    expect(body).toContain("fx-local 'B' $true");
    expect(bodyOf('foo() { local A; }')).toContain("fx-local 'A' $false");
    expect(bodyOf('foo() { local -n R=B; }')).toContain('namerefs');
    expect(bodyOf('foo() { local -a A; }')).toContain('not supported');
  });

  it('returns from the function with throw, and from $(...) with the subshell flag', () => {
    expect(bodyOf('foo() { return 3; }')).toContain("throw 'FAUXNIX_RETURN'");
    expect(bodyOf('foo() { return 3; }')).toContain('$script:fx_exit = 3');
    expect(bodyOf('foo() { return; }')).toContain('$fx_prev');
    const sub = bodyOf('foo() { x=$(return 4); }');
    expect(sub).toContain('$script:fx_csub_stop = $true');
    expect(sub).not.toContain("throw 'FAUXNIX_RETURN'");
  });

  it('fails loud for return outside a function, declare -g, and trap', () => {
    expect(bodyOf('return 1')).toContain('can only');
    expect(bodyOf('return 1')).not.toContain('FAUXNIX_RETURN');
    expect(bodyOf('declare -g A=1')).toContain('declare -g');
    expect(bodyOf('trap "echo x" EXIT')).toContain('trap is not supported');
  });

  it('rejects local inside a command substitution', () => {
    expect(() => bodyOf('foo() { x=$(local A=1); }')).toThrow(/local inside/);
  });

  it('lets command skip function dispatch and still name a function with -v (#299)', () => {
    const run = bodyOf('command foo');
    expect(run).toContain('fx-native');
    expect(run).not.toContain('fx-fncall');
    expect(run).not.toContain('fx_fnmap');
    const bare = bodyOf('foo');
    expect(bare).toContain('fx-fncall');
    const dyn = bodyOf('command "$NAME"');
    expect(dyn).toContain('fx-native $fx_dn');
    expect(dyn).not.toContain('fx-fncall');
    expect(bodyOf('command -v foo')).toContain('fx_fnmap');
    expect(bodyOf('command -v foo')).not.toContain('is a function');
    expect(bodyOf('command -V foo')).toContain('is a function');
    expect(bodyOf('command -v echo')).toContain('/usr/bin/');
    expect(bodyOf('type foo')).toContain('fx_fnmap');
    expect(bodyOf('type foo')).toContain('is a function');
    expect(bodyOf('type echo')).toContain('/usr/bin/');
  });
});
