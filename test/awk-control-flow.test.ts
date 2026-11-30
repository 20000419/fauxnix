import { describe, expect, it } from 'vitest';
import { parseCommand } from '../src/parser.js';
import { FauxnixParseError } from '../src/ast.js';
import { PURE_TRANSLATION, translateCommandList } from '../src/translator.js';
import '../src/commands/install-all.js';

function bodyOf(command: string): string {
  return translateCommandList(parseCommand(command), PURE_TRANSLATION)[0].body;
}

describe('awk control flow translation', () => {
  it('lowers if/else to a PowerShell if, not a ternary', () => {
    const script = bodyOf(String.raw`awk '{if ($1>1) print "big"; else print "small"}'`);
    expect(script).toContain("if ((fx-cmp (fx-fld 1) ([double]1) 'gt')) {");
    expect(script).toContain("((fx-str ('big')))");
    expect(script).toContain('} else {');
    expect(script).toContain("((fx-str ('small')))");
    expect(script).not.toContain('$(if (');
  });

  it('nests else-if and binds a dangling else to the inner if', () => {
    const nested = bodyOf(
      String.raw`awk '{ if ($1<3) print "low"; else if ($1<7) print "mid"; else print "high" }'`,
    );
    expect(nested).toContain("if ((fx-cmp (fx-fld 1) ([double]3) 'lt')) {");
    expect(nested).toContain("} else {");
    expect(nested).toContain("if ((fx-cmp (fx-fld 1) ([double]7) 'lt')) {");
    const nestedAct = nested.slice(nested.indexOf('$fx_exitq = $false'));
    expect(nestedAct.match(/\} else \{/g)).toHaveLength(2);

    const dangling = bodyOf(
      String.raw`awk 'BEGIN { a=1; b=0; if (a) if (b) print "both"; else print "only-a" }'`,
    );
    const danglingAct = dangling.slice(dangling.indexOf('$fx_exitq = $false'));
    expect(danglingAct.match(/\} else \{/g)).toHaveLength(1);
    expect(danglingAct).toContain("((fx-str ('only-a')))");
    expect(danglingAct.indexOf("((fx-str ('both')))")).toBeLessThan(danglingAct.indexOf('} else {'));
  });

  it('compiles && and || inside if with -and and -or', () => {
    const script = bodyOf(
      String.raw`awk '{ if ($1>1 && $2=="a" || $1==1) print "y"; else print "n" }'`,
    );
    expect(script).toContain(" -and ");
    expect(script).toContain(" -or ");
    expect(script).toContain("(fx-cmp (fx-fld 1) ([double]1) 'gt')");
    expect(script).toContain("(fx-cmp (fx-fld 2) ('a') 'eq')");
    // && binds tighter than ||, so the -and group is inside the -or.
    expect(script).toContain(
      "(((fx-cmp (fx-fld 1) ([double]1) 'gt') -and (fx-cmp (fx-fld 2) ('a') 'eq')) -or (fx-cmp (fx-fld 1) ([double]1) 'eq'))",
    );
  });

  it('keeps a while body, including printf and a later increment', () => {
    const script = bodyOf(
      String.raw`awk 'BEGIN { i=0; while (i<3) { printf "%s,", i; i++ } printf "\n" }'`,
    );
    expect(script).toContain('while (-not $fx_exitq -and (fx-cmp $fxv_i ([double]3) \'lt\')) {');
    expect(script).toContain('function fx-awk-write($s) {');
    expect(script).toContain('fx-awk-write');
    const loop = script.indexOf('while (-not $fx_exitq');
    const inc = script.indexOf('$fxv_i = (fx-num $fxv_i) + [double]1');
    const after = script.indexOf('fx-awk-write', inc);
    expect(loop).toBeGreaterThan(0);
    expect(inc).toBeGreaterThan(loop);
    expect(after).toBeGreaterThan(inc);
  });

  it('lowers C-style for to init, while, and a step that runs after the body', () => {
    const script = bodyOf(String.raw`awk 'BEGIN { for (i=0; i<3; i++) print i }'`);
    const init = script.indexOf('$fxv_i = ([double]0)');
    const loop = script.indexOf("while (-not $fx_exitq -and (fx-cmp $fxv_i ([double]3) 'lt')) {");
    const print = script.indexOf('((fx-str $fxv_i))');
    const step = script.indexOf('$fxv_i = (fx-num $fxv_i) + [double]1');
    expect(init).toBeGreaterThan(0);
    expect(loop).toBeGreaterThan(init);
    expect(print).toBeGreaterThan(loop);
    expect(step).toBeGreaterThan(print);
    expect(script).toContain('if ($fx_exitq) { break }');
    // prefix ++ in the step is the same discarded increment
    const pre = bodyOf(String.raw`awk 'BEGIN { for (i=0; i<3; ++i) print i }'`);
    expect(pre).toContain('$fxv_i = (fx-num $fxv_i) + [double]1');
  });

  it('emits ternary as $(if) because PowerShell 5.1 has no ?: operator', () => {
    const script = bodyOf(String.raw`awk '{ print ($1>1 ? "big" : "small") }'`);
    expect(script).toContain(
      "$(if ((fx-cmp (fx-fld 1) ([double]1) 'gt')) { ('big') } else { ('small') })",
    );
    const nested = bodyOf(
      String.raw`awk 'BEGIN { x=5; print (x<0 ? "neg" : x>3 ? "gt" : "le") }'`,
    );
    expect(nested).toContain("$(if ((fx-cmp $fxv_x ([double]0) 'lt')) { ('neg') } else { $(if (");
    expect(nested).toContain("('gt') } else { ('le') }) }");
  });

  it('sees an assignment from the same action inside a loop and an if', () => {
    const summed = bodyOf(
      String.raw`awk 'BEGIN { n=3; s=0; for (i=1; i<=n; i++) s=s+i; print s }'`,
    );
    expect(summed).toContain('$fxv_n = ([double]3)');
    expect(summed).toContain('$fxv_s = ([double]0)');
    expect(summed).toContain('(fx-cmp $fxv_i $fxv_n \'le\')');
    expect(summed).toContain('$fxv_s = ((fx-num $fxv_s) + (fx-num $fxv_i))');

    const even = bodyOf(String.raw`awk '{ if ($1 % 2 == 0) s += $1 } END { print s+0 }'`);
    expect(even).toContain("$fxv_s = (fx-num $fxv_s) + (fx-num");
    expect(even).toContain('(fx-fld 1)');
  });

  it('keeps integer printf inside a for-loop on fx-awk-ifmt', () => {
    const script = bodyOf(
      String.raw`awk 'BEGIN { for (i=0; i<3; i++) printf "%d", i; print "" }'`,
    );
    expect(script).toContain('function fx-awk-ifmt($v, $conv, $flags, $width, $prec) {');
    expect(script).toContain('fx-awk-write');
    expect(script).toContain('(fx-awk-ifmt $fxv_i \'d\'');
  });

  it('evaluates postfix ++ in a while condition before the body', () => {
    const script = bodyOf(String.raw`awk 'BEGIN { i=0; while (i++ < 3) print i }'`);
    expect(script).toContain(
      'while (-not $fx_exitq -and (fx-cmp $( $fx_awk_inc = (fx-num $fxv_i); $fxv_i = $fx_awk_inc + [double]1; $fx_awk_inc ) ([double]3) \'lt\'))',
    );
  });

  it('still fails loud, with a workaround, for awk features this slice does not implement', () => {
    expect(() => bodyOf(String.raw`awk '{ getline }'`)).toThrow(/getline is not supported yet; read fields/);
    expect(() => bodyOf(String.raw`awk 'function f(x) { return x } BEGIN { print 1 }'`)).toThrow(
      /user functions are not supported yet; inline the body/,
    );
    expect(() => bodyOf(String.raw`awk '{ print f(1) }'`)).toThrow(/user functions are not supported yet/);
    expect(() => bodyOf(String.raw`awk '{ sub(/a/, "b") }'`)).toThrow(/awk sub is not supported yet; rewrite it/);
    expect(() => bodyOf(String.raw`awk '{ print int($1) }'`)).toThrow(/awk int is not supported yet/);
    expect(() => bodyOf(String.raw`awk '{ print split($0, a) }'`)).toThrow(/awk split is not supported yet/);
    expect(() => bodyOf(String.raw`awk 'NR==1, NR==2 { print }'`)).toThrow(
      /range patterns are not supported yet; use a flag/,
    );
    expect(() => bodyOf(String.raw`awk 'BEGIN { for (i in a) print i }'`)).toThrow(
      /for-in is not supported yet; use a C-style for/,
    );
    expect(() => bodyOf(String.raw`awk 'BEGIN { do print 1; while (0) }'`)).toThrow(
      /do-while is not supported yet; use while/,
    );
    expect(() => bodyOf(String.raw`awk '{ break }'`)).toThrow(/break is not supported yet/);
    expect(() => bodyOf(String.raw`awk '{ continue }'`)).toThrow(/continue is not supported yet/);
    expect(() => bodyOf(String.raw`awk '{ next }'`)).toThrow(/next is not supported yet/);
    expect(() => bodyOf(String.raw`awk '{ print length($1) }'`)).not.toThrow();
    expect(bodyOf(String.raw`awk '{ print length($1) }'`)).toContain('.Length');
    expect(() => bodyOf(String.raw`awk '{ if (1) print 1'`)).toThrow(FauxnixParseError);
  });
});
