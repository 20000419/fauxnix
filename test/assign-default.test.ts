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

describe('${name:=word} and ${name=word}', () => {
  it('parses := and = as param operators, not literal text or a slice', () => {
    expect(firstArgs('echo ${X:=def}')[0]).toEqual([
      { kind: 'Var', name: 'X', param: { op: ':=', word: 'def' } },
    ]);
    expect(firstArgs('echo ${X=def}')[0]).toEqual([
      { kind: 'Var', name: 'X', param: { op: '=', word: 'def' } },
    ]);
    expect(firstArgs('echo ${X:=}')[0]).toEqual([
      { kind: 'Var', name: 'X', param: { op: ':=', word: '' } },
    ]);
    // still not a slice
    const colon = firstArgs('echo ${X:-def}')[0][0];
    expect(colon.kind).toBe('Var');
    if (colon.kind === 'Var') expect(colon.slice).toBeUndefined();
  });

  it('emits emitScalarBind only on the default path', () => {
    const assign = bodyOf('echo ${X:=def}');
    expect(assign).toContain("fx-scalar0 'X'");
    expect(assign).toContain("$env:X = $fx_nv");
    expect(assign).toContain('fx-arrdrop');
    expect(assign).toContain('FAUXNIX_SETVARS');
    expect(assign).toContain("$fx_nv = 'def'");
    const plain = bodyOf('echo ${X:-def}');
    expect(plain).not.toContain('$env:X = $fx_nv');
    const eq = bodyOf('echo ${X=def}');
    expect(eq).toContain("$env:X = $fx_nv");
    expect(eq).toContain('($null -eq $fx_pv)');
    expect(eq).not.toContain("[string]$fx_pv -eq ''");
  });

  it('still leaves ${name[i]:=word} as a parse error', () => {
    expect(() => parseCommand('echo ${A[0]:=def}')).toThrow();
  });
});
