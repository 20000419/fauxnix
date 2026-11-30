import { describe, expect, it } from 'vitest';
import { parseCommand } from '../src/parser.js';
import { FauxnixParseError, wordToString } from '../src/ast.js';
import { PURE_TRANSLATION, translateCommandList } from '../src/translator.js';
import '../src/commands/install-all.js';

function bodyOf(command: string): string {
  return translateCommandList(parseCommand(command), PURE_TRANSLATION)[0].body;
}

function cstyle(command: string) {
  const cmd = parseCommand(command).segments[0].pipeline.commands[0];
  if (cmd.kind !== 'For' || !cmd.cstyle) throw new Error('expected C-style for: ' + command);
  return cmd;
}

function clause(parts: { kind: string; text?: string }[]): string {
  return parts.map((p) => (p.kind === 'Text' ? p.text ?? '' : wordToString([p as never]))).join('');
}

describe('C-style for parsing', () => {
  it('splits ((init; cond; step)) and keeps for-in on the same AST kind', () => {
    const cmd = cstyle('for ((i=0;i<3;i++)); do echo $i; done');
    expect(cmd.name).toBe('');
    expect(cmd.words).toEqual([]);
    expect(clause(cmd.cstyle!.init)).toBe('i=0');
    expect(clause(cmd.cstyle!.cond)).toBe('i<3');
    expect(clause(cmd.cstyle!.step)).toBe('i++');
    expect(cmd.body.segments).toHaveLength(1);
  });

  it('accepts spaces, a missing semicolon before do, and a glued for((', () => {
    expect(clause(cstyle('for (( i = 0 ; i < 3 ; i++ )); do echo $i; done').cstyle!.init)).toBe(' i = 0 ');
    expect(clause(cstyle('for (( i = 0 ; i < 3 ; i++ )); do echo $i; done').cstyle!.cond)).toBe(' i < 3 ');
    expect(clause(cstyle('for (( i = 0 ; i < 3 ; i++ )); do echo $i; done').cstyle!.step)).toBe(' i++ ');
    expect(cstyle('for ((i=0;i<3;i++)) do echo $i; done').cstyle).toBeDefined();
    expect(cstyle('for((i=0;i<3;i++)); do echo $i; done').cstyle!.step).toBeDefined();
    expect(clause(cstyle('for ((i=3;i>0;i--)); do echo $i; done').cstyle!.step)).toBe('i--');
  });

  it('treats a blank condition as its own clause', () => {
    const cmd = cstyle('for ((;;)); do echo once; break; done');
    expect(clause(cmd.cstyle!.init)).toBe('');
    expect(clause(cmd.cstyle!.cond)).toBe('');
    expect(clause(cmd.cstyle!.step)).toBe('');
    const spaced = cstyle('for (( ; i<3; i++)); do echo $i; done');
    expect(clause(spaced.cstyle!.init).trim()).toBe('');
    expect(clause(spaced.cstyle!.cond).trim()).toBe('i<3');
  });

  it('keeps $var and $(cmd) inside a clause for the arithmetic engine', () => {
    const cmd = cstyle('for ((i=0;i<$n;i++)); do echo $i; done');
    expect(cmd.cstyle!.cond.some((p) => p.kind === 'Var' && p.name === 'n')).toBe(true);
    const sub = cstyle('for ((i=0;i<$(echo 3);i++)); do echo $i; done');
    expect(sub.cstyle!.cond.some((p) => p.kind === 'CmdSub')).toBe(true);
  });

  it('does not steal for-in, ((i+=1)), or a for that is only an argument', () => {
    const list = parseCommand('for x in a b c; do echo $x; done');
    const inn = list.segments[0].pipeline.commands[0];
    expect(inn.kind).toBe('For');
    if (inn.kind === 'For') {
      expect(inn.cstyle).toBeUndefined();
      expect(inn.name).toBe('x');
      expect(inn.words).toHaveLength(3);
    }
    const arith = parseCommand('((i+=1))').segments[0].pipeline.commands[0];
    expect(arith.kind).toBe('SimpleCommand');
    if (arith.kind === 'SimpleCommand') expect(wordToString(arith.name!)).toBe('((i+=1))');
    const spaced = parseCommand('(( i += 1 ))').segments[0].pipeline.commands[0];
    expect(spaced.kind).toBe('SimpleCommand');
    if (spaced.kind === 'SimpleCommand') expect(wordToString(spaced.name!)).toBe('((');
  });

  it('fails loud on a bad clause count or an unclosed header', () => {
    expect(() => parseCommand('for ((i=0;i<3)); do echo x; done')).toThrow(FauxnixParseError);
    expect(() => parseCommand('for ((i=0;i<3)); do echo x; done')).toThrow(/exactly two semicolons/);
    expect(() => parseCommand('for ((i=0;i<3;i++;j++)); do echo x; done')).toThrow(/exactly two semicolons/);
    expect(() => parseCommand('for ((i=0;i<3;i++)); do echo x; done')).not.toThrow();
    expect(() => parseCommand('for ((i=0; i<3; i++) do echo x; done')).toThrow(/unclosed C-style for/);
  });
});

describe('C-style for translation', () => {
  it('desugars init, condition, and step through fx-arith', () => {
    const body = bodyOf('for ((i=0;i<3;i++)); do echo $i; done');
    expect(body).toContain('fx-arith');
    expect(body).toMatch(/for \(/);
    const initAt = body.indexOf("'i=0'");
    const condAt = body.indexOf("'i<3'");
    const stepAt = body.indexOf("'i++'");
    expect(initAt).toBeGreaterThan(-1);
    expect(condAt).toBeGreaterThan(initAt);
    expect(stepAt).toBeGreaterThan(condAt);
    expect(body).toContain('$fx_aerr');
    expect(body).toContain('$fx_cran');
    expect(body).not.toMatch(/\[int\]\$pid/i);
    expect(body).toContain('$script:fx_exit = 0');
  });

  it('emits a negative step and a blank condition as true, not fx-arith of empty', () => {
    expect(bodyOf('for ((i=3;i>0;i--)); do echo $i; done')).toContain("'i--'");
    const bare = bodyOf('for ((;;)); do echo once; break; done');
    expect(bare).toContain('$true');
    expect(bare).not.toContain('fx-arith');
    expect(bare).toContain('break');
  });

  it('keeps break and continue inside the loop body', () => {
    const br = bodyOf('for ((i=0;i<5;i++)); do echo $i; if [ $i -eq 1 ]; then break; fi; done');
    const forAt = br.indexOf('for (');
    const breakAt = br.search(/\n\s*break\b/);
    expect(forAt).toBeGreaterThan(-1);
    expect(breakAt).toBeGreaterThan(forAt);
    const cont = bodyOf('for ((i=0;i<5;i++)); do if [ $((i%2)) -eq 0 ]; then continue; fi; echo $i; done');
    expect(cont.search(/\n\s*continue\b/)).toBeGreaterThan(cont.indexOf('for ('));
    expect(cont).toContain('fx-arith');
  });

  it('nests two c-style fors with distinct error flags', () => {
    const body = bodyOf(
      'for ((i=0;i<2;i++)); do for ((j=0;j<2;j++)); do echo "$i$j"; done; done',
    );
    expect(body).toContain('$fx_aerr');
    expect(body.match(/\$fx_aerr\d+/g)?.length).toBeGreaterThanOrEqual(2);
    const flags = new Set(body.match(/\$fx_aerr\d+/g));
    expect(flags.size).toBeGreaterThanOrEqual(2);
  });

  it('does not regress for-in or the arithmetic command ((i+=1))', () => {
    const inn = bodyOf('for x in a b c; do echo $x; done');
    expect(inn).toContain('foreach ($fx_it in @($fx_for))');
    expect(inn).not.toContain('fx-arith');
    const arith = bodyOf('((i+=1))');
    expect(arith).not.toContain('$fx_aerr');
    expect(arith).not.toContain('fx-arith');
    expect(() => bodyOf('(( i += 1 ))')).not.toThrow();
  });
});
