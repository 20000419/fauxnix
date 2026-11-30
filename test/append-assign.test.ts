import { describe, expect, it } from 'vitest';
import { parseCommand } from '../src/parser.js';
import { FauxnixParseError } from '../src/ast.js';
import { PURE_TRANSLATION, translateCommandList } from '../src/translator.js';
import '../src/commands/install-all.js';

function bodyOf(command: string): string {
  return translateCommandList(parseCommand(command), PURE_TRANSLATION)[0].body;
}

function firstSimple(command: string) {
  const cmd = parseCommand(command).segments[0].pipeline.commands[0];
  if (cmd.kind !== 'SimpleCommand') throw new Error('expected SimpleCommand');
  return cmd;
}

describe('+= append parsing', () => {
  it('parses a scalar append, including an empty suffix', () => {
    const cmd = firstSimple('A+=x');
    expect(cmd.name).toBeNull();
    expect(cmd.assignments[0]).toMatchObject({ name: 'A', append: true });
    expect(cmd.assignments[0].values).toBeUndefined();
    expect(firstSimple('A+=').assignments[0].value).toEqual([]);
  });

  it('parses A+=(y z) as a compound append and keeps quoted spaces as one element', () => {
    const many = firstSimple('A+=(y z)');
    expect(many.assignments[0].append).toBe(true);
    expect(many.assignments[0].values).toHaveLength(2);
    const quoted = firstSimple("A+=('x y')");
    expect(quoted.assignments[0].values).toHaveLength(1);
    const scalarQuote = firstSimple("A+='x y'");
    expect(scalarQuote.assignments[0].values).toBeUndefined();
    expect(scalarQuote.assignments[0].value).toEqual([{ kind: 'SingleQuoted', text: 'x y' }]);
  });

  it('parses a+=$b as a scalar append of one variable', () => {
    const cmd = firstSimple('a+=$b');
    expect(cmd.assignments[0]).toMatchObject({ name: 'a', append: true });
    expect(cmd.assignments[0].value).toEqual([{ kind: 'Var', name: 'b' }]);
  });

  it('does not treat += inside (( )) as an assignment', () => {
    const cmd = firstSimple('((i+=1))');
    expect(cmd.assignments).toEqual([]);
    expect(cmd.name).toEqual([{ kind: 'Text', text: '((' }]);
  });

  it('still rejects C-style for (( ;; ))', () => {
    expect(() => parseCommand('for ((i=0; i<3; i++)); do echo x; done')).toThrow(FauxnixParseError);
    expect(() => parseCommand('for ((i=0; i<3; i++)); do echo x; done')).toThrow(/C-style for/);
  });
});

describe('+= append translation', () => {
  it('concatenates scalars with [string] and branches on fx-arrhas', () => {
    const body = bodyOf('A+=x');
    expect(body).toContain('[string]');
    expect(body).toContain('fx-scalar0');
    expect(body).toContain('fx-arrhas');
    // Array branch still goes through fx-arrput (element 0 concat).
    expect(body).toContain('fx-arrput');
  });

  it('appends array elements through fx-arrput', () => {
    const body = bodyOf('A+=(y z)');
    expect(body).toContain('fx-arrput');
    expect(body).toContain('fx-arrload');
    expect(body).toContain('fx-arrhas');
  });

  it('translates ((i+=1)) with the existing fx-arith engine', () => {
    const body = bodyOf('((i+=1))');
    expect(body).toContain('fx-arith');
    expect(body).toContain('i+=1');
    expect(body).toContain('$script:fx_exit = 0');
    expect(body).toContain('$script:fx_exit = 1');
    // spaced form is the same expression once the outer parens are stripped
    expect(bodyOf('(( i += 1 ))')).toContain('fx-arith');
  });

  it('keeps $((i+=1)) on the arithmetic-expansion path', () => {
    expect(bodyOf('echo $((i+=1))')).toContain('fx-arith');
  });

  it('rejects an assignment prefix before (( )) the way bash does', () => {
    expect(() => bodyOf('A=1 ((A+=2))')).toThrow(/unexpected token/);
  });
});
