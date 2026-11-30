import { describe, expect, it } from 'vitest';
import { parseCommand } from '../src/parser.js';
import { PURE_TRANSLATION, translateCommandList } from '../src/translator.js';
import '../src/commands/install-all.js';

function bodyOf(command: string): string {
  return translateCommandList(parseCommand(command), PURE_TRANSLATION)[0].body;
}

describe('operand globs for du/find/touch/chmod/chown', () => {
  it.each(['du -sh *.sh', 'find *.sh', 'touch *.sh', 'chmod +x *.sh', 'chown user *.sh'])(
    '%s expands an unquoted operand through fx-glob',
    (command) => {
      const body = bodyOf(command);
      expect(body, command).toContain('function fx-glob');
      expect(body, command).toContain('fx-glob ');
      expect(body, command).toContain("'*.sh'");
      expect(body, command).not.toContain("'`*.sh'");
    },
  );

  it.each(["du -sh 'a*'", "find 'a*'", "touch 'a*'", "chmod 644 'a*'", "chown user 'a*'"])(
    '%s keeps a quoted glob literal',
    (command) => {
      const body = bodyOf(command);
      expect(body, command).toContain('function fx-glob');
      expect(body, command).toContain("'a`*'");
      expect(body, command).not.toContain("'a*'");
    },
  );

  it('globs chmod and chown file operands, not the mode or owner', () => {
    const chmod = bodyOf('chmod +x *.sh');
    expect(chmod).toContain("'*.sh'");
    expect(chmod).not.toContain("'+x'");
    const chown = bodyOf('chown user *.txt');
    expect(chown).toContain("'user'");
    expect(chown).toContain("'*.txt'");
    expect(chown).not.toContain("'user*.txt'");
  });

  it('globs find paths and leaves -name patterns to -clike', () => {
    const body = bodyOf("find 'a*' -name '*.log'");
    expect(body).toContain("'a`*'");
    expect(body).toContain("-clike '*.log'");
    expect(body).not.toContain("'`*.log'");
  });

  it('chown fails loud on a missing operand the way Git Bash does', () => {
    expect(bodyOf('chown')).toContain("WriteLine('chown: missing operand')");
    expect(bodyOf('chown')).toContain("Try 'chown --help' for more information.");
    expect(bodyOf('chown nobody')).toContain('missing operand after');
    expect(bodyOf('chown nobody')).not.toContain('fx-glob ');
  });
});

describe('ln literal paths', () => {
  it('creates hard and symbolic links without New-Item -Path', () => {
    const hard = bodyOf('ln a b');
    expect(hard).toContain('::HardLink');
    expect(hard).toContain('[IO.Path]::GetFullPath');
    expect(hard).not.toContain('New-Item');
    expect(hard).not.toContain('-Path ');
    const sym = bodyOf('ln -s a b');
    expect(sym).toContain('::SymbolicLink');
    expect(sym).toContain('[IO.Path]::GetFullPath');
    expect(sym).not.toContain('New-Item');
  });
});
