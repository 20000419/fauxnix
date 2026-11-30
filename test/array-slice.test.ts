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

describe('${name[@]:offset:length} parsing', () => {
  it('parses an @ slice as a Var with index and slice', () => {
    expect(firstArgs('echo ${a[@]:1:2}')[0]).toEqual([
      { kind: 'Var', name: 'a', index: '@', slice: { offset: '1', length: '2' } },
    ]);
    expect(firstArgs('echo "${a[@]:0:1}"')[0]).toEqual([
      {
        kind: 'DoubleQuoted',
        parts: [{ kind: 'Var', name: 'a', index: '@', slice: { offset: '0', length: '1' } }],
      },
    ]);
    expect(firstArgs('echo ${a[*]:1:2}')[0]).toEqual([
      { kind: 'Var', name: 'a', index: '*', slice: { offset: '1', length: '2' } },
    ]);
    expect(firstArgs('echo "${a[*]:0:1}"')[0]).toEqual([
      {
        kind: 'DoubleQuoted',
        parts: [{ kind: 'Var', name: 'a', index: '*', slice: { offset: '0', length: '1' } }],
      },
    ]);
  });

  it('parses omitted length, a spaced negative offset, variables, and interior spaces', () => {
    expect(firstArgs('echo ${a[@]:1}')[0]).toEqual([
      { kind: 'Var', name: 'a', index: '@', slice: { offset: '1' } },
    ]);
    expect(firstArgs('echo ${a[@]: -2:2}')[0]).toEqual([
      { kind: 'Var', name: 'a', index: '@', slice: { offset: '-2', length: '2' } },
    ]);
    expect(firstArgs('echo ${a[@]:$n:$m}')[0]).toEqual([
      { kind: 'Var', name: 'a', index: '@', slice: { offset: '$n', length: '$m' } },
    ]);
    expect(firstArgs('echo ${a[@]: 1 : 2 }')[0]).toEqual([
      { kind: 'Var', name: 'a', index: '@', slice: { offset: '1', length: '2' } },
    ]);
    // trailing colon is length 0, same as the scalar slice parser
    expect(firstArgs('echo ${a[@]:1:}')[0]).toEqual([
      { kind: 'Var', name: 'a', index: '@', slice: { offset: '1', length: '0' } },
    ]);
  });

  it('keeps scalar slices and plain ${a[i]} unchanged', () => {
    expect(firstArgs('echo ${v:1:2} ${v: -1}')[0]).toEqual([
      { kind: 'Var', name: 'v', slice: { offset: '1', length: '2' } },
    ]);
    expect(firstArgs('echo ${v:1:2} ${v: -1}')[1]).toEqual([
      { kind: 'Var', name: 'v', slice: { offset: '-1' } },
    ]);
    expect(firstArgs('echo ${a[1]}')[0]).toEqual([{ kind: 'Var', name: 'a', index: '1' }]);
  });

  it('still rejects element slices, glued :- , and arithmetic offsets', () => {
    expect(() => parseCommand('echo ${a[0]:1:2}')).toThrow(/subarray slice is not supported/);
    // ${a[@]:-2} is the :- operator, not a negative offset (bash needs a space)
    expect(() => parseCommand('echo ${a[@]:-2}')).toThrow(/subarray slice is not supported/);
    expect(() => parseCommand('echo ${a[@]:1+1}')).toThrow(/subarray slice is not supported/);
    expect(() => parseCommand('echo ${a[@]:+zz}')).toThrow(/subarray slice is not supported/);
  });
});

describe('${name[@]:offset:length} translation', () => {
  it('emits fx-arrslice with offset and length', () => {
    expect(bodyOf('echo "${a[@]:1:2}"')).toContain("fx-arrslice 'a' '1' '2'");
    expect(bodyOf('echo ${a[@]:0:1}')).toContain("fx-arrslice 'a' '0' '1'");
    expect(bodyOf('echo "${a[@]: -2:2}"')).toContain("fx-arrslice 'a' '-2' '2'");
    expect(bodyOf('echo "${a[@]:1}"')).toContain("fx-arrslice 'a' '1' $null");
    expect(bodyOf('echo "${a[@]: -2}"')).toContain("fx-arrslice 'a' '-2' $null");
    expect(bodyOf('echo "${a[@]:$n:$m}"')).toContain(
      "fx-arrslice 'a' (fx-scalar0 'n') (fx-scalar0 'm')",
    );
    expect(bodyOf('echo "${a[@]:$n}"')).toContain("fx-arrslice 'a' (fx-scalar0 'n') $null");
    expect(bodyOf('echo "${a[*]:1:2}"')).toContain("fx-arrslice 'a' '1' '2'");
    expect(bodyOf('echo "${a[*]:1:2}"')).toContain('fx-ifs1');
    expect(bodyOf('echo ${a[*]:0:1}')).toContain("fx-arrslice 'a' '0' '1'");
  });

  it('keeps a prefixed @ slice on the splat path', () => {
    const body = bodyOf('echo "P${a[@]:1:2}S"');
    expect(body).toContain("fx-arrslice 'a' '1' '2'");
    expect(body).toContain('$fx_sp[0]');
    expect(body).not.toContain('fx-slice');
  });

  it('joins a slice assigned to a scalar with fx-ifs1', () => {
    const body = bodyOf('b="${a[@]:1:2}"');
    expect(body).toContain("fx-arrslice 'a' '1' '2'");
    expect(body).toContain('fx-ifs1');
    expect(body).not.toContain('fx-arrload');
  });

  it('joins a quoted * slice and splats an unquoted * slice', () => {
    const quoted = bodyOf('echo "${a[*]:1:2}"');
    expect(quoted).toContain("fx-arrslice 'a' '1' '2'");
    expect(quoted).toContain('fx-ifs1');
    // Unquoted * is a splat, like @ — load via fx-arrslice, not the scalar join.
    const unquoted = bodyOf('echo ${a[*]:1:2}');
    expect(unquoted).toContain("fx-arrslice 'a' '1' '2'");
    const assign = bodyOf('b="${a[*]:1:2}"');
    expect(assign).toContain("fx-arrslice 'a' '1' '2'");
    expect(assign).toContain('fx-ifs1');
    expect(assign).not.toContain('fx-arrload');
  });

  it('does not route scalar ${v:offset:length} or ${a[i]} through fx-arrslice', () => {
    const scalar = bodyOf('echo ${v:1:3}');
    expect(scalar).toContain("fx-slice (fx-scalar0 'v') '1' '3'");
    expect(scalar).not.toContain('fx-arrslice');
    const index = bodyOf('echo ${a[1]}');
    expect(index).toContain("fx-subget 'a' '1'");
    expect(index).not.toContain('fx-arrslice');
    expect(bodyOf('echo ${X[@]}')).toContain("fx-arrload 'X'");
    expect(bodyOf('echo ${X[@]}')).not.toContain('fx-arrslice');
  });

  it('emits the helper only when a slice is used, and depends on fx-arrload', () => {
    const sliced = translateCommandList(parseCommand('echo "${a[@]:1:2}"'), PURE_TRANSLATION)[0];
    expect(sliced.script).toContain('function fx-arrslice');
    expect(sliced.script).toContain('function fx-arrload');
    expect(sliced.script).toContain('substring expression < 0');
    const plain = translateCommandList(parseCommand('echo hi'), PURE_TRANSLATION)[0].script;
    expect(plain).not.toContain('function fx-arrslice');
    const scalar = translateCommandList(parseCommand('echo ${v:0:1}'), PURE_TRANSLATION)[0].script;
    expect(scalar).toContain('function fx-slice');
    expect(scalar).not.toContain('function fx-arrslice');
  });
});
