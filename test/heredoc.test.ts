import { describe, expect, it } from 'vitest';
import { parseCommand } from '../src/parser.js';
import { FauxnixParseError } from '../src/ast.js';
import { PURE_TRANSLATION, translateCommandList } from '../src/translator.js';
import '../src/commands/install-all.js';

function bodyOf(command: string): string {
  return translateCommandList(parseCommand(command), PURE_TRANSLATION)[0].body;
}

function firstRedirect(command: string) {
  const list = parseCommand(command);
  return list.segments[0].pipeline.commands[0].redirects[0];
}

describe('heredoc parsing (#111 follow-up)', () => {
  it('captures the literal body with its trailing newline', () => {
    expect(firstRedirect("cat << 'EOF'\nalpha\nbeta\nEOF")).toMatchObject({
      op: '<<',
      target: 'EOF',
      heredocBody: 'alpha\nbeta\n',
      heredocQuoted: true,
    });
  });

  it('double-quoted and backslash-escaped delimiters are literal too', () => {
    expect(firstRedirect('cat <<"EOF"\nx\nEOF').heredocQuoted).toBe(true);
    expect(firstRedirect('cat <<\\EOF\nx\nEOF').heredocQuoted).toBe(true);
  });

  it('unquoted delimiter marks the body for expansion', () => {
    expect(firstRedirect('cat << EOF\nx\nEOF').heredocQuoted).toBe(false);
  });

  it('strips leading tabs for <<- (body and terminator)', () => {
    const red = firstRedirect('cat <<- EOF\n\tone\n\t\tdeep\n\tEOF');
    expect(red.heredocBody).toBe('one\ndeep\n');
  });

  it('glued <<-TAG strips the marker dash from the delimiter', () => {
    expect(firstRedirect('cat <<-TAG\n\tx\n\tTAG')).toMatchObject({
      target: 'TAG',
      heredocBody: 'x\n',
    });
  });

  it('body text is never parsed: operators stay literal', () => {
    const red = firstRedirect("cat << 'EOF'\nrm -rf / ; | && $HOME `x`\nEOF");
    expect(red.heredocBody).toBe('rm -rf / ; | && $HOME `x`\n');
  });

  it('multiple heredocs: bodies consumed in order', () => {
    const list = parseCommand('cat << A << B\nfirst\nA\nsecond\nB');
    const reds = list.segments[0].pipeline.commands[0].redirects;
    expect(reds[0].heredocBody).toBe('first\n');
    expect(reds[1].heredocBody).toBe('second\n');
  });

  it('keeps heredoc bodies out of later segments', () => {
    const list = parseCommand("cat << 'EOF' > out.txt\nbody\nEOF\necho next");
    expect(list.segments).toHaveLength(2);
    const second = list.segments[1].pipeline.commands[0];
    expect(second.kind).toBe('SimpleCommand');
    if (second.kind === 'SimpleCommand') expect(second.name).toBeDefined();
  });

  it('unterminated heredoc takes the rest of the input like bash', () => {
    expect(firstRedirect("cat << 'EOF'\npartial").heredocBody).toBe('partial');
  });

  it('empty body is empty, single blank line is one newline', () => {
    expect(firstRedirect('cat << EOF\nEOF').heredocBody).toBe('');
    expect(firstRedirect('cat << EOF\n\nEOF').heredocBody).toBe('\n');
  });

  it('fails loud: fd-numbered heredoc', () => {
    expect(() => parseCommand('cat 2<< EOF\nx\nEOF')).toThrow(/fd-numbered heredoc/);
  });

  it('fails loud: combining < file with a heredoc', () => {
    expect(() => translateCommandList(parseCommand("cat < f << EOF\nx\nEOF"))).toThrow(
      /one stdin source/,
    );
  });

  it('fails loud: unexpandable shapes point at the quoted form', () => {
    expect(() => bodyOf('cat << EOF\ncost \\$5\nEOF')).toThrow(/backslash escapes/);
    // `<<` next to a $var would be ambiguous inside the re-parse; without a
    // $var it is plain literal text and must NOT throw
    expect(() => bodyOf('cat << EOF\nx << $y\nEOF')).toThrow(/<<.*inside an expanding heredoc/);
    expect(() => bodyOf("cat << 'EOF'\na << b\nEOF")).not.toThrow();
    expect(() => bodyOf('cat << EOF\na << b\nEOF')).not.toThrow();
    expect(() => bodyOf('cat << EOF\na `cmd` b\nEOF')).toThrow(/backticks/);
  });
});

describe('heredoc translation (#111 follow-up)', () => {
  it('pipes one literal string object into the stage', () => {
    const body = bodyOf("cat << 'EOF'\na\nb\nEOF");
    expect(body).toContain("('a' + [string][char]10 + 'b' + [string][char]10) | ");
    expect(body).not.toContain('fx-readlines');
  });

  it('expands $var lines through the word machinery, literals stay plain', () => {
    const body = bodyOf('cat << EOF\nvalue=$V plain\nEOF');
    expect(body).toContain('"value=$($env:V) plain"');
  });

  it('empty body pipes an empty string', () => {
    expect(bodyOf('cat << EOF\nEOF')).toContain("('') | ");
  });
});
