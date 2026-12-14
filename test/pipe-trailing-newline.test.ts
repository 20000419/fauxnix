import { describe, expect, it } from 'vitest';
import { parseCommand } from '../src/parser.js';
import { PURE_TRANSLATION, translateCommandList } from '../src/translator.js';
import '../src/commands/install-all.js';

function bodyOf(command: string): string {
  return translateCommandList(parseCommand(command), PURE_TRANSLATION)[0].body;
}

describe('pipeline trailing newline and native stdin BOM (#271)', () => {
  it('cat keeps one upstream payload, including its trailing newline', () => {
    const body = bodyOf('echo hi | cat | wc -c');
    expect(body).toContain('fx-stdinraw $fx_items');
    expect(body).toContain('fx-write $fx_txt $fx_term');
    expect(body).toContain("fx-write ($fx_s + [string][char]10) $fx_term");
    expect(body).not.toContain('fx-splitlines $fx_it');
  });

  it('line collection remembers a one-item trailing newline for head', () => {
    const body = bodyOf('echo hi | head -n 1');
    expect(body).toContain('$fx_in_nl = $fx_raw1.EndsWith([string][char]10)');
    expect(body).toContain('if ($fx_endnl) { [void]$fx_chunk.Append([string][char]10) }');
    expect(body).toContain('fx-write ($fx_chunk.ToString()) $fx_term');

    // #323: preview only a bounded number of complete file lines, never stdin.
    for (const command of ['head file', 'head -n 128 file']) {
      const preview = bodyOf(command);
      expect(preview, command).toContain('$buf = [byte[]]::new(16384)');
      expect(preview, command).toContain('$file.Read($buf, 0, $buf.Length)');
      expect(preview, command).toContain('finally { $file.Dispose() }');
      expect(preview, command).toContain('return (fx-read $p)');
    }
    for (const command of ['head', 'head -1 -', 'head -c 1 file', 'head -n -1 file',
      'head -n 0 file', 'head -n -0 file', 'head -n 129 file']) {
      expect(bodyOf(command), command).not.toContain('fx-headread');
    }
  });

  it('native stdin is the raw payload encoded without a UTF-8 BOM', () => {
    const plan = translateCommandList(parseCommand('echo x | od -c'), PURE_TRANSLATION)[0];
    expect(plan.body).toContain("($input | fx-native 'od' $fx_na");
    expect(plan.script).toContain('New-Object System.Text.UTF8Encoding $false');
    expect(plan.script).toContain('[Console]::InputEncoding = $enc');
    expect(plan.script).toContain('if ($fx_nitems.Count -eq 1) { $fx_nraw = [string]$fx_nitems[0] }');
    expect(plan.script).toContain('$fx_nbytes = $enc.GetBytes($fx_nraw)');
    expect(plan.script).toContain('$p.StandardInput.BaseStream.Write($fx_nbytes, 0, $fx_nbytes.Length)');
    expect(plan.script).not.toContain('StandardInput.WriteLine');
  });
});
