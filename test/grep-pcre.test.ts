import { describe, expect, it } from 'vitest';
import { FauxnixParseError } from '../src/ast.js';
import { pcreToDotNet } from '../src/pcre-net.js';
import { parseCommand } from '../src/parser.js';
import { translateCommandList } from '../src/translator.js';
import '../src/commands/install-all.js';

const body = (command: string) => translateCommandList(parseCommand(command))[0].body;

describe('PCRE to .NET translator', () => {
  it('rewrites ASCII shorthands and PCRE-only group syntax', () => {
    expect(pcreToDotNet(String.raw`(?<n>\d+)`)).toBe(String.raw`(?<n>[0-9]+)`);
    expect(pcreToDotNet(String.raw`(?P<n>\w)`)).toBe('(?<n>[A-Za-z0-9_])');
    expect(pcreToDotNet(String.raw`(?<d>\d)\k<d>`)).toBe(String.raw`(?<d>[0-9])\k<d>`);
    expect(pcreToDotNet(String.raw`\k{n}`)).toBe(String.raw`\k<n>`);
    expect(pcreToDotNet('(?P=n)')).toBe(String.raw`\k<n>`);
    expect(pcreToDotNet(String.raw`\s`)).toBe(String.raw`[ \t\r\n\f\x0B]`);
    expect(pcreToDotNet(String.raw`\S`)).toBe(String.raw`[^ \t\r\n\f\x0B]`);
    expect(pcreToDotNet(String.raw`\W`)).toBe('[^A-Za-z0-9_]');
    expect(pcreToDotNet('[[:digit:]]+')).toBe('[0-9]+');
    expect(pcreToDotNet(String.raw`\Qa.b\E`)).toBe(String.raw`a\.b`);
    expect(pcreToDotNet('a++')).toBe('(?>a+)');
    expect(pcreToDotNet('(?:ab)++')).toBe(String.raw`(?>(?:ab)+)`);
  });

  it('keeps lookaround .NET already shares with PCRE', () => {
    expect(pcreToDotNet('(?<=foo)bar')).toBe('(?<=foo)bar');
    expect(pcreToDotNet('(?<=a|ab)b')).toBe('(?<=a|ab)b');
    expect(pcreToDotNet('foo(?!bar)')).toBe('foo(?!bar)');
    expect(pcreToDotNet('(?<=a+)b')).toBe('(?<=a+)b');
    expect(pcreToDotNet(String.raw`\b\w+\b`)).toContain('(?<![A-Za-z0-9_])');
    expect(pcreToDotNet(String.raw`\b\w+\b`)).toContain('[A-Za-z0-9_]+');
  });

  it('names unsupported features and suggests a workaround', () => {
    expect(() => pcreToDotNet(String.raw`foo\Kbar`)).toThrow(FauxnixParseError);
    expect(() => pcreToDotNet(String.raw`foo\Kbar`)).toThrow(/\\K/);
    expect(() => pcreToDotNet(String.raw`foo\Kbar`)).toThrow(/rewrite without \\K/);
    expect(() => pcreToDotNet('(*SKIP)foo')).toThrow(/\(\*SKIP\)/);
    expect(() => pcreToDotNet('(*FAIL)|a')).toThrow(/\(\*FAIL\)/);
    expect(() => pcreToDotNet('a(*PRUNE)b')).toThrow(/backtracking-control verb/);
    expect(() => pcreToDotNet('(?(1)a|b)')).toThrow(/conditional patterns/);
    expect(() => pcreToDotNet('(a)?(?(1)b|c)')).toThrow(/\(cond\)/);
    expect(() => pcreToDotNet('(?{1})a')).toThrow(/callouts \(\?\{ \}\)/);
    expect(() => pcreToDotNet('(??{1})')).toThrow(/callouts/);
    expect(() => pcreToDotNet('(?C)a')).toThrow(/callouts \(\?C\)/);
    expect(() => pcreToDotNet('(?R)')).toThrow(/recursive patterns \(\?R\)/);
    expect(() => pcreToDotNet('a(?1)?b')).toThrow(/recursive patterns \(\?1\)/);
    expect(() => pcreToDotNet('(?P>name)')).toThrow(/recursive patterns \(\?P>name\)/);
    expect(() => pcreToDotNet('(?U)a+')).toThrow(/inline option U/);
    expect(() => pcreToDotNet('(?|a|b)')).toThrow(/branch reset/);
  });
});

describe('grep -P translation', () => {
  it('embeds the .NET pattern for -P and --perl-regexp', () => {
    const script = body(String.raw`grep -P '\d+'`);
    expect(script).toContain("'[0-9]+'");
    expect(script).not.toContain('not supported by fauxnix');
    expect(body(String.raw`grep --perl-regexp '\w+'`)).toContain('[A-Za-z0-9_]+');
    expect(body(String.raw`grep -P "\s"`)).toContain(String.raw`[ \t\r\n\f\x0B]`);
  });

  it('uses ASCII word edges for -w and skips zero-length -o hits', () => {
    expect(body(String.raw`grep -P -w cat`)).toContain('(?<![A-Za-z0-9_])');
    expect(body('grep -w cat')).toContain('(?<!\\w)');
    expect(body('grep -w cat')).not.toContain('(?<![A-Za-z0-9_])');
    expect(body(String.raw`grep -P -o '\d'`)).toContain('$fx_m.Length -gt 0');
    expect(body(String.raw`grep -E -o '\d'`)).not.toContain('$fx_m.Length -gt 0');
  });

  it('rejects a dynamic pattern and conflicting matchers before PowerShell', () => {
    expect(() => body('grep -P "$PAT"')).toThrow(FauxnixParseError);
    expect(() => body('grep -P "$PAT"')).toThrow(/literal/);
    expect(() => body(String.raw`grep -P '\K'`)).toThrow(/\\K/);
    const conflict = body('grep -P -E a');
    expect(conflict).toContain('conflicting matchers specified');
    expect(conflict).toContain('$script:fx_exit = 2');
    expect(body('grep -P -F a')).toContain('conflicting matchers specified');
    const multi = body('grep -P -e a -e b');
    expect(multi).toContain('the -P option only supports a single pattern');
    expect(multi).toContain('$script:fx_exit = 2');
  });
});
