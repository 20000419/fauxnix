import { describe, expect, it } from 'vitest';
import { parseCommand } from '../src/parser.js';
import { PURE_TRANSLATION, translateCommandList } from '../src/translator.js';
import '../src/commands/install-all.js';

function bodyOf(command: string): string {
  return translateCommandList(parseCommand(command), PURE_TRANSLATION)[0].body;
}

function firstArgs(command: string) {
  const simple = parseCommand(command).segments[0].pipeline.commands[0];
  if (simple.kind !== 'SimpleCommand') throw new Error('expected a simple command');
  return simple.args;
}

describe('${name[i]:offset:length} and element operators', () => {
  it('parses an element substring slice', () => {
    expect(firstArgs('echo ${a[0]:1:2}')[0]).toEqual([
      { kind: 'Var', name: 'a', index: '0', slice: { offset: '1', length: '2' } },
    ]);
    expect(firstArgs('echo "${a[1]: -2}"')[0]).toEqual([
      {
        kind: 'DoubleQuoted',
        parts: [{ kind: 'Var', name: 'a', index: '1', slice: { offset: '-2' } }],
      },
    ]);
    expect(firstArgs('echo ${a[0]:$n:$m}')[0]).toEqual([
      { kind: 'Var', name: 'a', index: '0', slice: { offset: '$n', length: '$m' } },
    ]);
  });

  it('parses :- / :+ / :? / - and / / // on an element', () => {
    expect(firstArgs('echo ${a[0]:-MISSING}')[0]).toEqual([
      { kind: 'Var', name: 'a', index: '0', param: { op: ':-', word: 'MISSING' } },
    ]);
    expect(firstArgs('echo ${a[0]:+YES}')[0]).toEqual([
      { kind: 'Var', name: 'a', index: '0', param: { op: ':+', word: 'YES' } },
    ]);
    expect(firstArgs('echo ${a[0]:?nope}')[0]).toEqual([
      { kind: 'Var', name: 'a', index: '0', param: { op: ':?', word: 'nope' } },
    ]);
    expect(firstArgs('echo ${a[0]-MISSING}')[0]).toEqual([
      { kind: 'Var', name: 'a', index: '0', param: { op: '-', word: 'MISSING' } },
    ]);
    expect(firstArgs('echo ${a[0]/x/X}')[0]).toEqual([
      { kind: 'Var', name: 'a', index: '0', replace: { global: false, pat: 'x', repl: 'X' } },
    ]);
    expect(firstArgs('echo ${a[0]//x/X}')[0]).toEqual([
      { kind: 'Var', name: 'a', index: '0', replace: { global: true, pat: 'x', repl: 'X' } },
    ]);
  });

  it('treats glued :- as a default, not a negative offset', () => {
    expect(firstArgs('echo ${a[0]:-2}')[0]).toEqual([
      { kind: 'Var', name: 'a', index: '0', param: { op: ':-', word: '2' } },
    ]);
  });

  it('still rejects := and # / % on an element', () => {
    expect(() => parseCommand('echo ${a[0]:=x}')).toThrow(/not supported/);
    expect(() => parseCommand('echo ${a[0]#x}')).toThrow(/not supported/);
    expect(() => parseCommand('echo ${a[0]##x}')).toThrow(/not supported/);
    expect(() => parseCommand('echo ${a[0]/%x/y}')).toThrow(/use \$\{name\/\/pat\/str\}/);
  });

  it('emits fx-slice / fx-subget, not a scalar slice of the array name', () => {
    const body = bodyOf('echo ${a[0]:1:2}');
    expect(body).toContain("fx-slice (fx-subget 'a' '0') '1' '2'");
    expect(body).not.toContain("fx-slice (fx-scalar0 'a')");
    expect(body).not.toContain('fx-arrslice');
  });

  it('emits param and replace against fx-subget, and :? names the element', () => {
    // param operators read unset-aware: out of range is $null for - / + / ?
    expect(bodyOf('echo ${a[0]:-MISSING}')).toContain("fx-subgetu 'a' '0'");
    expect(bodyOf('echo ${a[0]:-MISSING}')).not.toContain("fx-scalar0 'a'");
    expect(bodyOf('echo ${a[0]/x/X}')).toContain("fx-subst (fx-subget 'a' '0') 'x' 'X' $false");
    expect(bodyOf('echo ${a[0]//x/X}')).toContain("fx-subst (fx-subget 'a' '0') 'x' 'X' $true");
    expect(bodyOf('echo ${a[0]:?nope}')).toContain('bash: a[0]: nope');
  });

  it('leaves scalar ${v:1:2} and ${v:-x} on the fx-scalar0 path', () => {
    expect(bodyOf('echo ${v:1:2}')).toContain("fx-slice (fx-scalar0 'v') '1' '2'");
    expect(bodyOf('echo ${v:-x}')).toContain("fx-scalar0 'v'");
    expect(bodyOf('echo ${v:-x}')).not.toContain('fx-subget');
  });
});
