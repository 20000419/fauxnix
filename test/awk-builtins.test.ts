import { describe, expect, it } from 'vitest';
import { parseCommand } from '../src/parser.js';
import { FauxnixParseError } from '../src/ast.js';
import { PURE_TRANSLATION, translateCommandList } from '../src/translator.js';
import '../src/commands/install-all.js';

function bodyOf(command: string): string {
  return translateCommandList(parseCommand(command), PURE_TRANSLATION)[0].body;
}

describe('awk builtin translation', () => {
  it('calls fx-awk-gsub and keeps the numeric result', () => {
    const script = bodyOf(String.raw`awk 'BEGIN { print gsub(/a/, "X", "abaca") }'`);
    expect(script).toContain('function fx-awk-gsub($pat, $repl, $src)');
    expect(script).toContain('fx-awk-gsub ');
    expect(script).toContain('fx-awk-apply');
  });

  it('calls fx-awk-sub for the first match and can retarget $0', () => {
    const script = bodyOf(String.raw`awk '{ sub(/a/, "X"); print }'`);
    expect(script).toContain('function fx-awk-sub($pat, $repl, $src)');
    expect(script).toContain('fx-awk-sub ');
    expect(script).toContain('$fx_line = [string]$fx_awk_r.s');
    expect(script).toContain('$fx_flds');
  });

  it('calls fx-awk-split and reads the array with fx-awk-aget', () => {
    const script = bodyOf(String.raw`awk 'BEGIN { print split("a b", a), a[1] }'`);
    expect(script).toContain('function fx-awk-split($src, $mode, $sep)');
    expect(script).toContain('fx-awk-split ');
    expect(script).toContain('$fxa_a = $fx_awk_sp.a');
    expect(script).toContain('(fx-awk-aget $fxa_a ');
  });

  it('reuses awkFmtToPs for sprintf %d, %s, and %f', () => {
    const dec = bodyOf(String.raw`awk 'BEGIN { print sprintf("%05d", 42) }'`);
    expect(dec).toContain('function fx-awk-ifmt($v, $conv, $flags, $width, $prec)');
    expect(dec).toContain("(fx-awk-ifmt ([double]42) 'd' '0' 5 $null)");
    expect(dec).toContain('-f ');

    const text = bodyOf(String.raw`awk 'BEGIN { print sprintf("%s", "ab") }'`);
    expect(text).toContain("'{0}'");
    expect(text).toContain('-f ');
    expect(text).toContain("(fx-str ('ab'))");

    const frac = bodyOf(String.raw`awk 'BEGIN { print sprintf("%f", 1.5) }'`);
    expect(frac).toContain("'{0:F6}'");
    expect(frac).toContain('(fx-num ([double]1.5))');
  });

  it('calls fx-awk-index and fx-awk-int', () => {
    const index = bodyOf(String.raw`awk 'BEGIN { print index("banana", "an") }'`);
    expect(index).toContain('function fx-awk-index($s, $t)');
    expect(index).toContain('fx-awk-index ');
    const intFn = bodyOf(String.raw`awk 'BEGIN { print int(3.9) }'`);
    expect(intFn).toContain('function fx-awk-int($v)');
    expect(intFn).toContain('fx-awk-int ');
    expect(intFn).not.toContain('$(if (');
  });

  it('keeps the existing length lowering', () => {
    expect(bodyOf(String.raw`awk 'BEGIN { print length("ab") }'`)).toContain('.Length');
    expect(bodyOf(String.raw`awk '{ print length }'`)).toContain('($fx_line).Length');
    const whole = bodyOf(String.raw`awk '{ print length($0) }'`);
    expect(whole).toContain('$fx_line');
    expect(whole).toContain('.Length');
  });

  it('still fails loud for builtins this slice does not implement', () => {
    expect(() => bodyOf(String.raw`awk '{ print sin(1) }'`)).toThrow(/awk sin is not supported yet/);
    expect(() => bodyOf(String.raw`awk '{ print cos(1) }'`)).toThrow(/awk cos is not supported yet/);
    expect(() => bodyOf(String.raw`awk '{ print system("x") }'`)).toThrow(/awk system is not supported yet/);
    expect(() => bodyOf(String.raw`awk '{ print match($0, /a/) }'`)).toThrow(/awk match is not supported yet/);
    expect(() => bodyOf(String.raw`awk 'BEGIN { print and(1, 2) }'`)).toThrow(/awk and is not supported yet/);
    expect(() => bodyOf(String.raw`awk 'BEGIN { print or(1, 2) }'`)).toThrow(/awk or is not supported yet/);
    expect(() => bodyOf(String.raw`awk '{ getline }'`)).toThrow(/getline is not supported yet/);
    expect(() => bodyOf(String.raw`awk 'BEGIN { for (i in a) print i }'`)).toThrow(
      /for-in is not supported yet/,
    );
    expect(() => bodyOf(String.raw`awk 'BEGIN { a[1] = 2 }'`)).toThrow(/array assignment is not supported yet/);
    expect(() => bodyOf(String.raw`awk 'BEGIN { print int }'`)).toThrow(/int is a function and requires/);
    expect(() => bodyOf(String.raw`awk 'BEGIN { split("a", a, " ", seps) }'`)).toThrow(
      /split seps argument is not supported yet/,
    );
    expect(() => bodyOf(String.raw`awk 'BEGIN { print sprintf(fmt) }'`)).toThrow(FauxnixParseError);
  });
});
