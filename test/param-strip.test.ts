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

describe('${name#pat} / ${name##pat} / ${name%pat} / ${name%%pat}', () => {
  it('parses # / ## / % / %% as strip, not literal text', () => {
    expect(firstArgs('echo ${v#*.}')[0]).toEqual([
      { kind: 'Var', name: 'v', strip: { side: 'prefix', greedy: false, pat: '*.' } },
    ]);
    expect(firstArgs('echo ${v##*.}')[0]).toEqual([
      { kind: 'Var', name: 'v', strip: { side: 'prefix', greedy: true, pat: '*.' } },
    ]);
    expect(firstArgs('echo ${v%.*}')[0]).toEqual([
      { kind: 'Var', name: 'v', strip: { side: 'suffix', greedy: false, pat: '.*' } },
    ]);
    expect(firstArgs('echo ${v%%.*}')[0]).toEqual([
      { kind: 'Var', name: 'v', strip: { side: 'suffix', greedy: true, pat: '.*' } },
    ]);
    expect(firstArgs('echo ${v#}')[0]).toEqual([
      { kind: 'Var', name: 'v', strip: { side: 'prefix', greedy: false, pat: '' } },
    ]);
  });

  it('does not steal ${#name} or ${name/#pat/str}', () => {
    expect(firstArgs('echo ${#v}')[0]).toEqual([{ kind: 'Var', name: 'v', length: true }]);
    expect(() => parseCommand('echo ${v/#a/b}')).toThrow(/use \$\{name\/\/pat\/str\}/);
  });

  it('emits fx-strip and includes the helper only when used', () => {
    const body = bodyOf('echo ${v#*.}');
    expect(body).toContain("fx-strip (fx-scalar0 'v') '*.' $false $false");
    const long = bodyOf('echo ${v##*.}');
    expect(long).toContain("fx-strip (fx-scalar0 'v') '*.' $false $true");
    const suf = bodyOf('echo ${v%%.*}');
    expect(suf).toContain("fx-strip (fx-scalar0 'v') '.*' $true $true");
    const script = translateCommandList(parseCommand('echo ${v#a}'), PURE_TRANSLATION)[0].script;
    expect(script).toContain('function fx-strip');
    const plain = translateCommandList(parseCommand('echo hi'), PURE_TRANSLATION)[0].script;
    expect(plain).not.toContain('function fx-strip');
  });
});
