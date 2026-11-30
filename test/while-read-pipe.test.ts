import { describe, expect, it } from 'vitest';
import { parseCommand } from '../src/parser.js';
import { PURE_TRANSLATION, translateCommandList } from '../src/translator.js';
import '../src/commands/install-all.js';

function bodyOf(command: string): string {
  return translateCommandList(parseCommand(command), PURE_TRANSLATION)[0].body;
}

describe('while read in a pipeline', () => {
  it('parses while as a non-first pipeline stage', () => {
    const list = parseCommand('cat f | while read -r a b; do echo "$a:$b"; done');
    expect(list.segments[0].pipeline.commands).toHaveLength(2);
    expect(list.segments[0].pipeline.commands[1].kind).toBe('While');
  });

  it('translates a line loop that binds read names', () => {
    const body = bodyOf('cat f | while read -r a b; do echo "$a:$b"; done');
    expect(body).toContain('$fxwr_pos');
    expect(body).toContain("$fxwr_names = @('a','b')");
    expect(body).toContain('$fxwr_rr = $true');
    expect(body).toContain('FAUXNIX_SETVARS');
    expect(body).toContain('fx-svenc');
    expect(body).toContain('fx-arrdrop');
    // Body writes terminal line objects, not a raw newline chunk.
    expect(body).toContain("-or $true)");
    expect(body).not.toContain('??');
  });

  it('keeps a non-pipeline while on the ordinary do/while path', () => {
    const body = bodyOf('while false; do echo x; done');
    expect(body).toContain('} while ($true)');
    expect(body).toContain('$script:fx_exit -ne 0');
    expect(body).not.toContain('$fxwr_pos');
    const readLoop = bodyOf('while read x; do echo "$x"; done');
    expect(readLoop).toContain('} while ($true)');
    expect(readLoop).not.toContain('$fxwr_pos');
  });

  it('fails loud when the pipeline while test is not a single read', () => {
    expect(() => bodyOf('echo a | while true; do echo x; done')).toThrow(
      /only supported when its test is a single read/,
    );
    expect(() => bodyOf('echo a | while read x; read y; do echo z; done')).toThrow(
      /single read/,
    );
    expect(() => bodyOf('echo a | while IFS= read x; do echo "$x"; done')).toThrow(/single read/);
  });

  it('fails loud on unsupported read options and non-literal names', () => {
    expect(() => bodyOf('echo a | while read -d x; do echo y; done')).toThrow(/option -d/);
    expect(() => bodyOf('echo a | while read "$n"; do echo y; done')).toThrow(/literal variable names/);
    expect(() => bodyOf('echo a | while read 1x; do echo y; done')).toThrow(/not a valid identifier/);
  });

  it('still rejects until in a pipeline', () => {
    expect(() => parseCommand('echo a | until false; do echo x; done')).toThrow(
      /until in a pipeline is not supported/,
    );
  });
});
