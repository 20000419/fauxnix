import { describe, expect, it } from 'vitest';
import { parseCommand } from '../src/parser.js';
import { FauxnixParseError } from '../src/ast.js';
import { PURE_TRANSLATION, translateCommandList } from '../src/translator.js';
import '../src/commands/install-all.js';

function bodyOf(command: string): string {
  return translateCommandList(parseCommand(command), PURE_TRANSLATION)[0].body;
}

function caseOf(command: string) {
  const c = parseCommand(command).segments[0].pipeline.commands[0];
  if (c.kind !== 'Case') throw new Error('expected case');
  return c;
}

describe('case fallthrough parsing', () => {
  it('records ;; ;& and ;;& and an omitted last terminator', () => {
    const c = caseOf('case x in a) echo A;; b) echo B;& c) echo C;;& d) echo D; esac');
    expect(c.arms.map((a) => a.term)).toEqual([';;', ';&', ';;&', ';;']);
    expect(c.arms.map((a) => a.patterns.length)).toEqual([1, 1, 1, 1]);
  });

  it('accepts an empty ;& arm and a newline before the terminator', () => {
    const c = caseOf('case x in\n  a) ;&\n  b) echo B\n  ;;\nesac');
    expect(c.arms[0].term).toBe(';&');
    expect(c.arms[0].body.segments).toHaveLength(0);
    expect(c.arms[1].term).toBe(';;');
    expect(c.arms[1].body.segments).toHaveLength(1);
  });

  it('keeps ;; cases on the if/elseif path', () => {
    const body = bodyOf('case z in a) echo A;; *) echo D;; esac');
    expect(body).toMatch(/if \(fx-casematch/);
    expect(body).toContain('elseif (fx-casematch');
    expect(body).not.toContain('$fx_cft');
  });

  it('compiles ;& / ;;& as flags, not a loop and not a flat if/elseif chain', () => {
    const body = bodyOf('case $x in a) echo A ;& b) echo B ;;& *) echo Z ;; esac');
    expect(body).toContain('fx-casematch');
    expect(body).not.toContain('$fx_cw =');
    const goAt = body.indexOf('_go) { ');
    const matchAt = body.indexOf('elseif (fx-casematch');
    expect(goAt).toBeGreaterThan(-1);
    expect(matchAt).toBeGreaterThan(goAt);
    expect(body.match(/\$fx_cft\d+_w = /g)).toHaveLength(1);
    expect(body).toContain('_go = $true');
    expect(body).toContain('_on = $false');
  });

  it('gives a nested fallthrough case its own temps', () => {
    const body = bodyOf(
      'case a in a) case b in b) echo I ;& c) echo J ;; esac ;& d) echo K ;; esac',
    );
    const ids = [...body.matchAll(/\$fx_cft(\d+)_w = /g)].map((m) => m[1]);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
  });

  it('fails loud when & is not glued to ; or ;;', () => {
    expect(() => parseCommand('case x in x) echo A ; & b) echo B ;; esac')).toThrow(
      /unexpected token `&'/,
    );
    expect(() => parseCommand('case x in x) echo A ;; & b) echo B ;; esac')).toThrow(
      /unexpected token `&'/,
    );
    expect(() => parseCommand('case x in x) echo A ;;;& b) echo B ;; esac')).toThrow(
      /unexpected token `;&'/,
    );
    expect(() => parseCommand('case a in ;& esac')).toThrow(/unexpected token `;&'/);
    expect(() => parseCommand('case a in ;;& esac')).toThrow(/unexpected token `;;&'/);
    expect(() => parseCommand('case a in a) echo A & ;; esac')).toThrow(/unexpected token `&'/);
  });

  it('still rejects ;; outside case', () => {
    expect(() => parseCommand('echo hi ;;')).toThrow(FauxnixParseError);
    expect(() => parseCommand('echo hi ;;')).toThrow(/`;;'/);
  });
});
