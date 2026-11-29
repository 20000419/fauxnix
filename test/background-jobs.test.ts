import { describe, expect, it } from 'vitest';
import { parseCommand } from '../src/parser.js';
import { FauxnixParseError } from '../src/ast.js';
import { PURE_TRANSLATION, translateCommandList } from '../src/translator.js';
import '../src/commands/install-all.js';

const bodyOf = (command: string) => translateCommandList(parseCommand(command), PURE_TRANSLATION)[0].body;

describe('background & parsing', () => {
  it('marks the terminated segment background', () => {
    const list = parseCommand('sleep 1 &');
    expect(list.segments[0].background).toBe(true);
    const list2 = parseCommand('sleep 1 & echo next');
    expect(list2.segments[0].background).toBe(true);
    expect(list2.segments[1].background).toBeUndefined();
  });

  it('rejects & terminating an && / || list (bash backgrounds the whole list)', () => {
    expect(() => parseCommand('true && sleep 1 &')).toThrow(/cannot terminate an &&/);
    expect(() => parseCommand('false || sleep 1 &')).toThrow(/cannot terminate an/);
  });

  it('keeps & off other positions', () => {
    // `& cmd` leading form is not a background operator here — it must not parse as one
    expect(() => parseCommand('sleep 1 & & sleep 2')).toThrow();
  });
});

describe('background & translation', () => {
  it('emits a Start-Process launcher with an encoded child script', () => {
    const plan = translateCommandList(parseCommand('sleep 1 &'), PURE_TRANSLATION)[0];
    expect(plan.background).toBe(true);
    expect(plan.body).toContain('Start-Process');
    expect(plan.body).toContain('-EncodedCommand');
    // child exit code lands in a session-state file keyed by its PID
    expect(plan.body).toContain("('bg' + [string]$fx_bgp.Id) + '.code')");
    expect(plan.body).toContain('FAUXNIX_BG_JOBS');
    expect(plan.body).toContain('FAUXNIX_BG_LAST = [string]$fx_bgp.Id');
    // the launcher owns nothing the executor would pre-open
    expect(plan.redirects).toEqual([]);
    expect(plan.outputRedirects).toEqual([]);
  });

  it('string-first concat in the registry (PS int + string throws)', () => {
    expect(bodyOf('sleep 1 &')).toContain("[string]$fx_bgp.Id + '=' +");
  });

  it('fails loud: stdin feeds and output redirects on background commands', () => {
    expect(() => bodyOf('cat << EOF &\nx\nEOF')).toThrow(/no stdin/);
    expect(() => bodyOf('cat < f &')).toThrow(/no stdin/);
    expect(() => bodyOf('sleep 1 > log.txt &')).toThrow(/output redirection with &/);
    expect(() => bodyOf('sleep 1 &> log.txt &')).toThrow(/output redirection with &/);
  });

  it('$! resolves through the session env with an empty default', () => {
    expect(bodyOf('echo $!')).toContain('FAUXNIX_BG_LAST');
    expect(bodyOf('echo ${!}')).toContain('FAUXNIX_BG_LAST');
  });
});

describe('wait builtin', () => {
  it('bare wait: waits all jobs, cleans up, exits 0 (bash)', () => {
    const body = bodyOf('wait');
    expect(body).toContain('FAUXNIX_BG_JOBS');
    expect(body).toContain('Wait-Process');
    expect(body).toContain("$script:fx_exit = 0");
  });

  it('wait N: adopts the child exit code; unknown pid gives 127 with the bash message', () => {
    const body = bodyOf('wait 123');
    expect(body).toContain('no such child');
    expect(body).toContain('$script:fx_exit = 127');
    expect(body).toContain('[int]([IO.File]::ReadAllText($fx_wcode).Trim())');
  });
});
