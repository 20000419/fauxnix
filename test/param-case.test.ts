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

describe('${name^^} / ${name,,} / ${name^} / ${name,}', () => {
  it('parses the four unpatterned forms', () => {
    expect(firstArgs('echo ${v^^}')[0]).toEqual([
      { kind: 'Var', name: 'v', casemap: { all: true, upper: true } },
    ]);
    expect(firstArgs('echo ${v,,}')[0]).toEqual([
      { kind: 'Var', name: 'v', casemap: { all: true, upper: false } },
    ]);
    expect(firstArgs('echo ${v^}')[0]).toEqual([
      { kind: 'Var', name: 'v', casemap: { all: false, upper: true } },
    ]);
    expect(firstArgs('echo ${v,}')[0]).toEqual([
      { kind: 'Var', name: 'v', casemap: { all: false, upper: false } },
    ]);
  });

  it('fail-loud on a pattern rather than leaving it literal', () => {
    expect(() => parseCommand('echo ${v^^[ac]}')).toThrow(/pattern forms are not supported/);
    expect(() => parseCommand('echo ${v,[ab]}')).toThrow(/pattern forms are not supported/);
  });

  it('emits fx-casemap and includes the helper only when used', () => {
    expect(bodyOf('echo ${v^^}')).toContain("fx-casemap (fx-scalar0 'v') $true $true");
    expect(bodyOf('echo ${v,,}')).toContain("fx-casemap (fx-scalar0 'v') $true $false");
    expect(bodyOf('echo ${v^}')).toContain("fx-casemap (fx-scalar0 'v') $false $true");
    expect(bodyOf('echo ${v,}')).toContain("fx-casemap (fx-scalar0 'v') $false $false");
    const script = translateCommandList(parseCommand('echo ${v^^}'), PURE_TRANSLATION)[0].script;
    expect(script).toContain('function fx-casemap');
    const plain = translateCommandList(parseCommand('echo hi'), PURE_TRANSLATION)[0].script;
    expect(plain).not.toContain('function fx-casemap');
  });
});
