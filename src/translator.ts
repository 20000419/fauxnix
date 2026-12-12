import {
  Assignment,
  CommandList,
  FauxnixParseError,
  Redirect,
  ShellCommand,
  SimpleCommand,
  IfCommand,
  ForCommand,
  WhileCommand,
  CaseCommand,
  FunctionCommand,
  Word,
  WordPart,
  isUnquotedLiteral,
  wordToString,
} from './ast.js';
import { parseCommand, tokenize } from './parser.js';
import { PipelineCtx, lookup, psStr } from './registry.js';
import { PYTHON3_WINDOWS_HINT, SH_SCRIPT_WINDOWS_HINT } from './errors.js';

export interface TranslationContext {
  /** `pure` renders a script without consulting command operands on disk. */
  mode: 'execute' | 'pure';
  /**
   * Last command of a nested list writes as this pipeline stage.
   * Pipeline `while read` sets `last` so the body emits line objects
   * (terminal echo) instead of newline-bearing chunks.
   */
  stagePosition?: 'first' | 'middle' | 'last';
}

export const EXECUTE_TRANSLATION: TranslationContext = Object.freeze({ mode: 'execute' });
export const PURE_TRANSLATION: TranslationContext = Object.freeze({ mode: 'pure' });

export const PURE_SED_FILE_MESSAGE =
  'fauxnix: translate does not read sed script files; use -e with the script text, or run the command to use -f';

/** Match the sed option rules without opening the referenced script file. */
function sedUsesScriptFile(args: Word[]): boolean {
  const raw = args.map((word) => wordToString(word));
  let onlyOperands = false;
  for (let i = 0; i < raw.length; i++) {
    const arg = raw[i];
    if (!onlyOperands && arg === '--') {
      onlyOperands = true;
      continue;
    }
    if (onlyOperands || !arg.startsWith('-') || arg.length === 1 || arg.startsWith('--')) {
      continue;
    }
    const body = arg.slice(1);
    for (let c = 0; c < body.length; c++) {
      const flag = body[c];
      if (flag === 'f') return c < body.length - 1 || i + 1 < raw.length;
      if (flag === 'e') {
        if (c === body.length - 1) i++;
        break;
      }
      if (flag === 'i') break;
      if (!['n', 'E', 'r', 's', 'u', 'z'].includes(flag)) return false;
    }
  }
  return false;
}

function assertPureWord(word: Word): void {
  const visitPart = (part: WordPart): void => {
    if (part.kind === 'CmdSub') {
      assertPureCommandList(parseCommand(part.cmd));
    } else if (part.kind === 'DoubleQuoted' || part.kind === 'Arith') {
      for (const nested of part.parts) visitPart(nested);
    }
  };
  for (const part of word) visitPart(part);
}

function wrappedSimpleCommand(command: SimpleCommand, name: string): SimpleCommand | null {
  const raw = command.args.map((word) => wordToString(word));
  let commandIndex = -1;
  if (name === 'env') {
    for (let i = 0; i < raw.length; ) {
      const arg = raw[i];
      if (arg === '--') {
        commandIndex = i + 1;
        break;
      }
      if (arg === '-i' || arg === '--ignore-environment') return null;
      if (arg === '-u' || arg === '--unset') {
        i += 2;
        continue;
      }
      if (arg.startsWith('-u=') || arg.startsWith('--unset=')) {
        i++;
        continue;
      }
      if (arg.startsWith('-')) {
        i++;
        continue;
      }
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) {
        i++;
        continue;
      }
      commandIndex = i;
      break;
    }
  } else if (name === 'command') {
    let identify = false;
    let i = 0;
    while (i < raw.length) {
      const arg = raw[i];
      if (arg === '-v' || arg === '-V') {
        identify = true;
        i++;
        continue;
      }
      if (arg === '--') {
        i++;
        break;
      }
      if (arg.startsWith('-')) {
        i++;
        continue;
      }
      break;
    }
    if (identify) return null;
    commandIndex = i;
  } else if (name === 'timeout') {
    let i = 0;
    while (i < raw.length && raw[i].startsWith('-') && raw[i] !== '-' && raw[i] !== '--') i++;
    if (i < raw.length && raw[i] === '--') i++;
    commandIndex = i + 1;
  }
  if (commandIndex < 0 || commandIndex >= command.args.length) return null;
  return {
    kind: 'SimpleCommand',
    assignments: [],
    name: command.args[commandIndex],
    args: command.args.slice(commandIndex + 1),
    redirects: [],
  };
}

function assertPureShellCommand(command: ShellCommand): void {
  if (command.kind === 'SimpleCommand') {
    const name = command.name === null ? null : literalOfWord(command.name);
    if (name === 'sed' && sedUsesScriptFile(command.args)) {
      throw new FauxnixParseError(PURE_SED_FILE_MESSAGE);
    }
    if (command.name) assertPureWord(command.name);
    for (const arg of command.args) assertPureWord(arg);
    for (const assignment of command.assignments) {
      assertPureWord(assignment.value);
      for (const value of assignment.values ?? []) assertPureWord(value);
    }
    if (name === 'env' || name === 'command' || name === 'timeout') {
      const nested = wrappedSimpleCommand(command, name);
      if (nested) assertPureShellCommand(nested);
    }
    return;
  }
  if (command.kind === 'If') {
    assertPureCommandList(command.test);
    assertPureCommandList(command.then);
    if (command.else) assertPureCommandList(command.else);
    return;
  }
  if (command.kind === 'For') {
    if (command.cstyle) {
      assertPureWord(command.cstyle.init);
      assertPureWord(command.cstyle.cond);
      assertPureWord(command.cstyle.step);
    }
    for (const word of command.words) assertPureWord(word);
    assertPureCommandList(command.body);
    return;
  }
  if (command.kind === 'While') {
    assertPureCommandList(command.test);
    assertPureCommandList(command.body);
    return;
  }
  if (command.kind === 'Function') {
    assertPureCommandList(command.body);
    return;
  }
  assertPureWord(command.word);
  for (const arm of command.arms) {
    for (const pattern of arm.patterns) assertPureWord(pattern);
    assertPureCommandList(arm.body);
  }
}

function assertPureCommandList(list: CommandList): void {
  for (const segment of list.segments) {
    for (const command of segment.pipeline.commands) assertPureShellCommand(command);
  }
}

/* ------------------------------------------------------------------ */
/* Variable mapping                                                    */
/* ------------------------------------------------------------------ */

function paramWordExpr(word: string): string {
  if (word.startsWith('$') && /^\$[A-Za-z_][A-Za-z0-9_]*$/.test(word)) {
    return varExpr(word.slice(1));
  }
  return psStr(word);
}

/** `${name:-word}` and friends using case-exact fx-scalar0.
 * `${name:=word}` / `${name=word}` also bind via emitScalarBind, same as NAME=value
 * (local frames are restored on function return, as with a plain assignment).
 */
export function paramExpr(
  name: string,
  op: ':-' | ':=' | ':+' | ':?' | '-' | '+' | '?' | '=',
  word: string,
  get?: string,
  label?: string,
): string {
  const alt = paramWordExpr(word);
  const source = get ?? '(fx-scalar0 ' + psStr(name) + ')';
  const shown = label ?? name;
  const empty = '($null -eq $fx_pv -or [string]$fx_pv -eq \'\')';
  const unset = '($null -eq $fx_pv)';
  if (op === ':-') {
    return '$( $fx_pv = ' + source + '; if (' + empty + ') { ' + alt + ' } else { $fx_pv } )';
  }
  if (op === '-') {
    return '$( $fx_pv = ' + source + '; if (' + unset + ') { ' + alt + ' } else { $fx_pv } )';
  }
  if (op === ':=' || op === '=') {
    const cond = op === ':=' ? empty : unset;
    const bind = emitScalarBind(name, '$fx_nv').join('; ');
    return (
      '$( $fx_pv = ' +
      source +
      '; if (' +
      cond +
      ') { $fx_nv = ' +
      alt +
      '; ' +
      bind +
      '; $fx_nv } else { $fx_pv } )'
    );
  }
  if (op === ':+') {
    return '$( $fx_pv = ' + source + '; if (' + empty + ') { \'\' } else { ' + alt + ' } )';
  }
  if (op === '+') {
    return '$( $fx_pv = ' + source + '; if (' + unset + ') { \'\' } else { ' + alt + ' } )';
  }
  const msg = word === '' ? shown + ': parameter null or not set' : shown + ': ' + word;
  const cond = op === ':?' ? empty : unset;
  return (
    '$( $fx_pv = ' +
    source +
    '; if (' +
    cond +
    ') { [Console]::Error.WriteLine(' +
    psStr('bash: ' + msg) +
    '); $script:fx_exit = 1; \'\' } else { $fx_pv } )'
  );
}

function sliceArgExpr(s: string): string {
  if (s.length > 0 && s[0] === '$') {
    return '(fx-scalar0 ' + psStr(s.slice(1)) + ')';
  }
  return psStr(s);
}

export function varExtraOf(p: WordPart): {
  replace?: { global: boolean; pat: string; repl: string };
  slice?: { offset: string; length?: string };
  strip?: { side: 'prefix' | 'suffix'; greedy: boolean; pat: string };
  casemap?: { all: boolean; upper: boolean };
} | undefined {
  if (p.kind !== 'Var') return undefined;
  if (!p.replace && !p.slice && !p.strip && !p.casemap) return undefined;
  const extra: {
    replace?: { global: boolean; pat: string; repl: string };
    slice?: { offset: string; length?: string };
    strip?: { side: 'prefix' | 'suffix'; greedy: boolean; pat: string };
    casemap?: { all: boolean; upper: boolean };
  } = {};
  if (p.replace) extra.replace = p.replace;
  if (p.slice) extra.slice = p.slice;
  if (p.strip) extra.strip = p.strip;
  if (p.casemap) extra.casemap = p.casemap;
  return extra;
}

/** Map a bash $VAR name to a PowerShell expression (usable inside $(...)). */
export function varExpr(
  name: string,
  index?: string,
  param?: { op: ':-' | ':=' | ':+' | ':?' | '-' | '+' | '?' | '='; word: string },
  length = false,
  extra?: {
    replace?: { global: boolean; pat: string; repl: string };
    slice?: { offset: string; length?: string };
    strip?: { side: 'prefix' | 'suffix'; greedy: boolean; pat: string };
    casemap?: { all: boolean; upper: boolean };
  },
): string {
  if (extra && extra.strip) {
    const st = extra.strip;
    return (
      '(fx-strip (fx-scalar0 ' +
      psStr(name) +
      ') ' +
      psStr(st.pat) +
      ' ' +
      (st.side === 'suffix' ? '$true' : '$false') +
      ' ' +
      (st.greedy ? '$true' : '$false') +
      ')'
    );
  }
  if (extra && extra.casemap) {
    const c = extra.casemap;
    return (
      '(fx-casemap (fx-scalar0 ' +
      psStr(name) +
      ') ' +
      (c.all ? '$true' : '$false') +
      ' ' +
      (c.upper ? '$true' : '$false') +
      ')'
    );
  }
  if (extra && extra.replace) {
    const r = extra.replace;
    const src =
      index !== undefined && index !== '@' && index !== '*'
        ? '(fx-subget ' + psStr(name) + ' ' + psStr(index) + ')'
        : '(fx-scalar0 ' + psStr(name) + ')';
    return (
      '(fx-subst ' +
      src +
      ' ' +
      psStr(r.pat) +
      ' ' +
      psStr(r.repl) +
      ' ' +
      (r.global ? '$true' : '$false') +
      ')'
    );
  }
  if (extra && extra.slice) {
    const off = sliceArgExpr(extra.slice.offset);
    const len = extra.slice.length !== undefined ? sliceArgExpr(extra.slice.length) : '$null';
    // Scalar / quoted-* context: join via fx-ifs1 (bash "${name[*]:…}" and
    // assignments). Argv splats (${name[@]} / unquoted ${name[*]}) go through
    // splatSpec → fx-arrslice instead of this string.
    if (index === '@' || index === '*') {
      return '((@(fx-arrslice ' + psStr(name) + ' ' + off + ' ' + len + ') -join (fx-ifs1)))';
    }
    if (index !== undefined && index !== '*') {
      return '(fx-slice (fx-subget ' + psStr(name) + ' ' + psStr(index) + ') ' + off + ' ' + len + ')';
    }
    return '(fx-slice (fx-scalar0 ' + psStr(name) + ') ' + off + ' ' + len + ')';
  }
  if (param) {
    if (index !== undefined && index !== '@' && index !== '*') {
      // Unset-aware read: the non-colon operators (- + ?) must see an
      // out-of-range element as $null (unset), not ''.
      return paramExpr(
        name,
        param.op,
        param.word,
        '(fx-subgetu ' + psStr(name) + ' ' + psStr(index) + ')',
        name + '[' + index + ']',
      );
    }
    return paramExpr(name, param.op, param.word);
  }
  if (length) {
    if (index === '@' || index === '*') {
      return '@(fx-arrload ' + psStr(name) + ').Count';
    }
    if (index !== undefined) {
      return '([string](fx-subget ' + psStr(name) + ' ' + psStr(index) + ')).Length';
    }
    return (
      '([string]$(if ($null -eq ($fx_pv = fx-scalar0 ' +
      psStr(name) +
      ')) { \'\' } else { $fx_pv })).Length'
    );
  }
  // Indexed reads always go through fx-subget → fx-arrload → fx-scalar0 so
  // ${PWD[0]} keeps the special mapping and ${bash_rematch[0]} stays
  // case-exact (a `$env:name` fallback would alias BASH_REMATCH on Windows).
  if (index !== undefined) {
    return '(fx-subget ' + psStr(name) + ' ' + psStr(index) + ')';
  }
  if (/^[0-9]+$/.test(name)) {
    if (name === '0') {
      return "$(if ($env:FAUXNIX_ARG0) { [string]$env:FAUXNIX_ARG0 } else { 'fauxnix' })";
    }
    return '(fx-posget ' + name + ')';
  }
  switch (name) {
    case 'HOME':
      // Session-scoped like every other variable (#255): assignments write
      // $env:HOME + SETVALS, `env -u`/unset track UNSETVARS — fx-scalar0 is
      // the one resolver that honors all three. `$HOME` (the PowerShell
      // automatic) would always answer with the real profile.
      return "(fx-scalar0 'HOME')";
    case 'PWD':
      return 'fx-posix([string]$PWD.Path)';
    case 'USER':
    case 'LOGNAME':
      return '$env:USERNAME';
    case 'PATH':
      return '$env:PATH';
    case 'SHELL':
      return "'powershell'";
    case 'TERM':
      return "'xterm-256color'";
    case 'OLDPWD':
      return 'fx-posix([string]$env:FAUXNIX_OLDPWD)';
    case '?':
      return '[string]$fx_prev';
    case '$':
      return '[string]$PID';
    case '!':
      // PID of the most recent background launch (`cmd &`); empty when none.
      return '$(if ($env:FAUXNIX_BG_LAST) { [string]$env:FAUXNIX_BG_LAST } else { \'\' })';
    case 'HOSTNAME':
      return '$env:COMPUTERNAME';
    case '#':
      return '@(fx-posload).Count';
    case '@':
    case '*':
      return '((@(fx-posload) -join (fx-ifs1)))';
    default:
      return '$env:' + name;
  }
}

/** `$?` `$$` `$0`–`$n` `$#` `$@` `$*` — not ordinary `$env:` names. */
export function isSpecialShellVar(name: string): boolean {
  return (
    name === '?' ||
    name === '!' ||
    name === '$' ||
    name === '#' ||
    name === '@' ||
    name === '*' ||
    /^[0-9]+$/.test(name)
  );
}

/* ------------------------------------------------------------------ */
/* Word → PowerShell expression                                        */
/* ------------------------------------------------------------------ */

/** Escape text destined for the inside of a PS double-quoted string. */
export function escapeDq(s: string): string {
  return s
    .replace(/`/g, '``')
    .replace(/"/g, '`"')
    .replace(/\$/g, '`$')
    .replace(/\r/g, '`r')
    .replace(/\n/g, '`n');
}

/** Normalize a literal POSIX-ish path to its Windows equivalent. */
export function normalizeLiteralPath(s: string): string {
  if (s === '/dev/null') return 'NUL';
  if (s === '/tmp') return '$env:TEMP';
  if (s.startsWith('/tmp/')) {
    const rest = s.slice(5).split('/').join('\\');
    return '$env:TEMP' + '\\' + rest;
  }
  // Git-Bash drive mounts: /d/foo → d:\foo
  const m = s.match(/^\/([a-zA-Z])\/(.*)$/);
  if (m) {
    const drive = m[1].toUpperCase();
    const tail = m[2].split('/').join('\\');
    return drive + ':\\' + tail;
  }
  const onlyDrive = s.match(/^\/([a-zA-Z])\/?$/);
  if (onlyDrive) return onlyDrive[1].toUpperCase() + ':\\';
  return s;
}

/**
 * Convert a normalized literal path (see normalizeLiteralPath) into a valid
 * PowerShell string *expression*. Paths that normalize to `$env:TEMP...`
 * must NOT go through single-quoting — the variable has to stay expandable.
 */
export function pathExpr(s: string): string {
  const prefix = '$env:TEMP';
  if (s === prefix) return prefix;
  if (s.startsWith(prefix + '\\')) {
    return '(' + prefix + ' + ' + psStr(s.slice(prefix.length)) + ')';
  }
  return psStr(s);
}

/**
 * Convert a Word to a PowerShell string expression.
 * Literal words become single-quoted strings; dynamic ones become
 * double-quoted strings with $(...) interpolation, concatenating command
 * substitutions outside those strings so their scriptblocks parse independently.
 */
export function exprOfWord(w: Word, opts?: { preserveCmdSub?: boolean }): string {
  // tilde expansion (unquoted leading ~)
  const expanded: WordPart[] = [];
  if (w.length > 0 && w[0].kind === 'Text' && !w[0].escaped && w[0].text.startsWith('~')) {
    expanded.push({ kind: 'Var', name: 'HOME' });
    const rest = w[0].text.slice(1);
    if (rest) expanded.push({ kind: 'Text', text: rest });
    expanded.push(...w.slice(1));
  } else {
    expanded.push(...w);
  }

  // single bare variable → bare expression
  if (expanded.length === 1 && expanded[0].kind === 'Var') {
    const v = expanded[0];
    return varExpr(v.name, v.index, v.param, v.length === true, varExtraOf(v));
  }
  // Bare `$(...)` must not sit inside a PS expandable string: the
  // substitution body contains `"` / `$_` that would break interpolation.
  if (expanded.length === 1 && expanded[0].kind === 'CmdSub') {
    return '$(' + translateCmdSub(expanded[0].cmd, opts?.preserveCmdSub === true) + ')';
  }
  if (expanded.length === 1 && expanded[0].kind === 'Arith') {
    return arithExpr(expanded[0].parts);
  }

  const literal = expanded.every((p) => p.kind === 'Text' || p.kind === 'SingleQuoted');
  if (literal) {
    const text = expanded.map((p) => (p as { text: string }).text).join('');
    return pathExpr(normalizeLiteralPath(text));
  }

  return interpolatedWordExpr(expanded, opts?.preserveCmdSub === true);
}

function containsCmdSub(parts: WordPart[]): boolean {
  return parts.some((part) =>
    part.kind === 'CmdSub' ||
    ((part.kind === 'DoubleQuoted' || part.kind === 'Arith') && containsCmdSub(part.parts)),
  );
}

/** Keep generated scriptblocks out of PowerShell's expandable-string lexer. */
function interpolatedWordExpr(parts: WordPart[], preserveCmdSub: boolean): string {
  const expressions: string[] = [];
  let text = '';
  const flushText = () => {
    if (text) expressions.push('"' + text + '"');
    text = '';
  };
  const emitPart = (p: WordPart, quoted: boolean) => {
    switch (p.kind) {
      case 'Text':
      case 'SingleQuoted':
        text += escapeDq(p.text);
        break;
      case 'DoubleQuoted':
        for (const q of p.parts) emitPart(q, true);
        break;
      case 'Var':
        text += '$(' + varExpr(p.name, p.index, p.param, p.length === true, varExtraOf(p)) + ')';
        break;
      case 'CmdSub':
        flushText();
        // fx-csub returns one string. Preserve an empty result and prevent '+'
        // from acquiring array/numeric semantics when this starts a mixed word.
        expressions.push('[string](' + translateCmdSub(p.cmd, quoted || preserveCmdSub) + ')');
        break;
      case 'Arith':
        if (containsCmdSub(p.parts)) {
          flushText();
          expressions.push('[string](' + arithExpr(p.parts) + ')');
        } else {
          text += arithExpr(p.parts);
        }
        break;
    }
  };
  for (const p of parts) emitPart(p, false);
  flushText();
  if (expressions.length === 0) return '""';
  if (expressions.length === 1) return expressions[0];
  return '(' + expressions.join(' + ') + ')';
}

let arithHelperPreamble = '';

/** Registered by sysinfo so wrapScript can emit fx-arith without a circular import. */
export function setArithHelperPreamble(s: string): void {
  arithHelperPreamble = s;
}

function injectArithHelpers(body: string): string {
  if (!arithHelperPreamble) return body;
  if (!/\bfx-arith\b/.test(body)) return body;
  if (/function\s+(script:)?fx-arith\b/.test(body)) return body;
  // script: so a bash function defined in this segment can call the arith
  // helpers from a later segment. A plain function dies with the scriptblock,
  // and fx-arith's callees (fx-acomma, …) have to stick around with it.
  const scoped = arithHelperPreamble.replaceAll('function fx-', 'function script:fx-');
  return scoped + '\n' + body;
}

/**
 * `((expr))` arithmetic command. Value comes from fx-arith (same engine as
 * `$(( ))`). Bash status is 0 when the value is non-zero, 1 when it is 0
 * or the expression is invalid. No stdout.
 */
function emitArithCommand(parts: WordPart[]): string {
  const value = arithExpr(parts);
  return [
    '$fx_av = ' + value,
    "if ([string]$fx_av -eq '') { $script:fx_exit = 1 }",
    'elseif ([long]$fx_av -ne 0) { $script:fx_exit = 0 }',
    'else { $script:fx_exit = 1 }',
  ].join('\n');
}

/** PowerShell expression: evaluate `$((…))` via fx-arith; errors are loud, expansion empty. */
export function arithExpr(parts: WordPart[]): string {
  const src = arithSourceExpr(parts);
  return (
    '$(try { [string](fx-arith (' +
    src +
    ')) } catch { [Console]::Error.WriteLine((\'bash: \' + [string](' +
    src +
    ') + \': integer expression expected\')); $script:fx_exit = 1; \'\' })'
  );
}

function arithSourceExpr(parts: WordPart[]): string {
  if (parts.length === 0) return "''";
  if (parts.every((p) => p.kind === 'Text')) {
    return psStr(parts.map((p) => p.text).join(''));
  }
  return interpolatedWordExpr(parts, true);
}

function arithClauseBlank(parts: WordPart[]): boolean {
  return parts.every((p) => p.kind === 'Text' && p.text.trim() === '');
}

/** Same `bash: …: integer expression expected` diagnostic as arithExpr. */
function arithFailStmt(src: string, errVar: string): string {
  return (
    "[Console]::Error.WriteLine(('bash: ' + [string](" +
    src +
    ") + ': integer expression expected')); " +
    errVar +
    ' = 1; $script:fx_exit = 1'
  );
}

/** Side-effecting init/step. Blank clause is a no-op (not fx-arith '' which is 0). */
function arithEffect(parts: WordPart[], errVar: string): string {
  if (arithClauseBlank(parts)) return '$null';
  const src = arithSourceExpr(parts);
  return (
    '$null = $(try { [void](fx-arith (' +
    src +
    ')) } catch { ' +
    arithFailStmt(src, errVar) +
    ' })'
  );
}

/**
 * Condition expression: non-zero is true, blank is true (bash `for ((;;))`).
 * `errVar` stops the loop after an earlier init/step failure.
 */
function arithCond(parts: WordPart[], errVar: string): string {
  if (arithClauseBlank(parts)) {
    return '$(if (' + errVar + ' -ne 0) { $false } else { $true })';
  }
  const src = arithSourceExpr(parts);
  return (
    '$(if (' + errVar + ' -ne 0) { $false } else { try { ([long](fx-arith (' +
    src +
    '))) -ne 0 } catch { ' +
    arithFailStmt(src, errVar) +
    '; $false } })'
  );
}

/** Literal text of a word when it contains no interpolation, else null. */
export function literalOfWord(w: Word): string | null {
  if (!w.every((p) => p.kind === 'Text' || p.kind === 'SingleQuoted')) return null;
  const text = w.map((p) => (p as { text: string }).text).join('');
  if (w.length > 0 && w[0].kind === 'Text' && !w[0].escaped && w[0].text.startsWith('~')) return null; // needs $HOME
  return text;
}

/**
 * Argument expression for an operand (file path-ish).
 * Literal paths get POSIX-ish normalization (/dev/null, /tmp, /d/...).
 */
export function operandExpr(w: Word): string {
  const lit = literalOfWord(w);
  if (lit !== null) return pathExpr(normalizeLiteralPath(lit));
  return exprOfWord(w);
}

/**
 * Wildcard-escape characters that must reach `Get-Item -Path` literally
 * (PowerShell's escape is a backtick before `*`, `?` or `[`).
 */
function wcEscapeLiteral(s: string): string {
  return s.replace(/[*?[]/g, '`$&');
}

/**
 * Operand expression for handlers whose runtime glob step is `fx-glob`
 * (#255 quote-aware globbing): bash globs a word only where glob characters
 * sat UNQUOTED — quoted parts and backslash-escaped characters are literal
 * even when a variable expands to something containing metas, while unquoted
 * expansions stay glob-active. `fx-glob` unescapes the pattern when no file
 * matches, so unmatched literals keep their shell spelling.
 */
export function globOperandExpr(w: Word): string {
  const lit = literalOfWord(w);
  // Meta-free literal words keep the ordinary operand path (incl. /tmp, /d/
  // normalization). Anything containing glob characters goes through the
  // quoting-aware walk: only UNQUOTED metas stay glob-active.
  if (lit !== null && !/[*?[]/.test(lit)) return pathExpr(normalizeLiteralPath(lit));
  const chunks: string[] = [];
  const mergeable = (s: string | undefined): s is string =>
    typeof s === 'string' && s.startsWith("'") && s.endsWith("'") && s.length >= 2;
  const pushChunk = (s: string) => {
    const prev = chunks.length ? chunks[chunks.length - 1] : undefined;
    if (mergeable(prev) && mergeable(s)) {
      // fold adjacent string literals: ('a' + '*' + 'b') → ('a*b'); psStr has
      // already doubled any embedded quotes, so plain concatenation is safe.
      chunks[chunks.length - 1] = "'" + prev.slice(1, -1) + s.slice(1, -1) + "'";
      return;
    }
    chunks.push(s);
  };
  const walk = (parts: WordPart[], quoted: boolean): void => {
    for (const p of parts) {
      if (p.kind === 'DoubleQuoted') {
        walk(p.parts, true);
        continue;
      }
      if (p.kind === 'Text' || p.kind === 'SingleQuoted') {
        const literal = quoted || p.kind === 'SingleQuoted' || (p.kind === 'Text' && p.escaped === true);
        pushChunk(psStr(literal ? wcEscapeLiteral(p.text) : p.text));
        continue;
      }
      const expr = exprOfWord([p]);
      chunks.push(quoted ? '[WildcardPattern]::Escape([string](' + expr + '))' : '([string](' + expr + '))');
    }
  };
  walk(w, false);
  if (chunks.length === 1) return chunks[0];
  return '(' + chunks.join(' + ') + ')';
}

/** Flatten quotes but remember whether a part sat inside `"..."`. */
function wordPartsForSplat(w: Word): { part: WordPart; quoted: boolean }[] {
  const out: { part: WordPart; quoted: boolean }[] = [];
  const walk = (parts: WordPart[], quoted: boolean) => {
    for (const p of parts) {
      if (p.kind === 'DoubleQuoted') walk(p.parts, true);
      else out.push({ part: p, quoted });
    }
  };
  walk(w, false);
  return out;
}

/**
 * `${name[@]}` / `"pre${name[@]}post"` — one argv per element.
 * `${name[@]:offset:length}` splats the same way, loaded via fx-arrslice.
 * Unquoted `${name[*]}` / `${name[*]:offset:length}` also splat (bash);
 * quoted `"${name[*]}"` / `"${name[*]:offset:length}"` stay one IFS join.
 * `$@` / unquoted `$*` splat like `${arr[@]}`; quoted `"$@"` still splats.
 */
export function splatSpec(w: Word): {
  name: string;
  prefix: string;
  suffix: string;
  slice?: { offset: string; length?: string };
} | null {
  const parts = wordPartsForSplat(w);
  let name: string | null = null;
  let prefix = '';
  let suffix = '';
  let slice: { offset: string; length?: string } | undefined;
  let seen = false;
  for (const { part: p, quoted } of parts) {
    const splat =
      p.kind === 'Var' &&
      !p.length &&
      (p.name === '@' ||
        (p.name === '*' && !quoted) ||
        p.index === '@' ||
        (p.index === '*' && !quoted));
    if (splat) {
      if (seen) return null;
      seen = true;
      name = p.name;
      if (p.kind === 'Var' && p.slice) slice = p.slice;
      continue;
    }
    if (p.kind !== 'Text' && p.kind !== 'SingleQuoted') return null;
    if (seen) suffix += p.text;
    else prefix += p.text;
  }
  if (!name) return null;
  return slice ? { name, prefix, suffix, slice } : { name, prefix, suffix };
}

/** Load the splat source: positionals (`@`/`*`) vs named arrays vs an @ slice. */
function splatLoadCall(name: string, slice?: { offset: string; length?: string }): string {
  if (name === '@' || name === '*') return 'fx-posload';
  if (slice) {
    const off = sliceArgExpr(slice.offset);
    const len = slice.length !== undefined ? sliceArgExpr(slice.length) : '$null';
    return 'fx-arrslice ' + psStr(name) + ' ' + off + ' ' + len;
  }
  return 'fx-arrload ' + psStr(name);
}

/** PS expression of a string[]: `@` words splat, others stay one element. */
export function argListExpr(
  words: Word[],
  fn: (w: Word) => string = exprOfWord,
  context?: 'positionals',
): string {
  if (words.length === 0) return '@()';
  return (
    '(' +
    words
      .map((w) => {
        const s = splatSpec(w);
        // #315: an unquoted expansion can disappear; a quoted empty word
        // must reach fx-posset. Filter each word before concatenating argv.
        if (
          (context === 'positionals' || s?.name === '@' || s?.name === '*') &&
          w.every((p) => p.kind === 'Var' || p.kind === 'CmdSub')
        ) {
          const value = s ? splatLoadCall(s.name, s.slice) : fn(w);
          return '@(' + value + ' | Where-Object { -not [string]::IsNullOrEmpty([string]$_) })';
        }
        if (!s) return '@(' + fn(w) + ')';
        if (!s.prefix && !s.suffix) return '@(' + splatLoadCall(s.name, s.slice) + ')';
        return (
          '@($( $fx_sp = @(' +
          splatLoadCall(s.name, s.slice) +
          '); if ($fx_sp.Count -eq 0) { $fx_sp = @(' +
          psStr(s.prefix + s.suffix) +
          ') } else { $fx_sp[0] = ' +
          psStr(s.prefix) +
          ' + $fx_sp[0]; $fx_sp[$fx_sp.Count-1] = $fx_sp[$fx_sp.Count-1] + ' +
          psStr(s.suffix) +
          ' }; $fx_sp ))'
        );
      })
      .join(' + ') +
    ')'
  );
}

/* ------------------------------------------------------------------ */
/* Command substitution                                                */
/* ------------------------------------------------------------------ */

/**
 * Translate the inside of $(...).
 * `keepNl`: quoted words and assignments keep interior newlines (bash).
 * Unquoted command words join non-empty lines with a space (IFS
 * word-split approximation). Handlers often emit one string object, so
 * a bare `$(…)` interpolation would keep those newlines.
 * Lists (`;` `&&` `||`) reuse translateListInline inside the fx-csub
 * scriptblock so the newline contract is unchanged.
 */
export function translateCmdSub(
  cmdText: string,
  keepNl = false,
  translation: TranslationContext = EXECUTE_TRANSLATION,
): string {
  // A pipeline-stage compound must not force $(...) into terminal writes.
  const innerTranslation: TranslationContext = translation.stagePosition
    ? { mode: translation.mode }
    : translation;
  csubDepth++;
  let inner: string;
  try {
    inner = translateListInline(parseCommand(cmdText), innerTranslation);
  } finally {
    csubDepth--;
  }
  // Isolate the substitution's execution status in its generated block, so
  // pipeline stage-slot rewriting also covers save/restore. The caller sees
  // its last result through a separate accumulator: assignment-only commands
  // commit it, while commands such as echo retain their own execution status.
  // `$script:fx_csub_stop` lets `return` inside a function's $(...) exit the
  // substitution (bash subshell) without leaving the function. Nested
  // substitutions save and restore the flag.
  const collected = '$( $fx_cs_output = fx-csub { ' +
    '$fx_cs_saved = $script:fx_exit; $fx_cs_stop0 = $script:fx_csub_stop; $script:fx_csub_stop = $false; $script:fx_exit = 0; try {\n' + inner +
    '\n} finally { $script:fx_csub_exit = $script:fx_exit; $script:fx_exit = $fx_cs_saved; $script:fx_csub_stop = $fx_cs_stop0 }' +
    ' }; $fx_prev = [string]$script:fx_csub_exit; $fx_cs_output )';
  if (keepNl) return collected;
  return (
    '((' +
    collected +
    " -split [string][char]10 | Where-Object { $_ -ne '' }) -join ' ')"
  );
}

/* ------------------------------------------------------------------ */
/* Simple command translation                                          */
/* ------------------------------------------------------------------ */

let appendSeq = 0;

/** Bind a scalar and drop any array attribute. `valueVar` is already a string. */
function emitScalarBind(name: string, valueVar: string): string[] {
  const nq = name.replace(/'/g, "''");
  return [
    '$env:' + name + ' = ' + valueVar,
    'fx-arrdrop ' + psStr(name),
    "$env:FAUXNIX_SETVARS = ((@($env:FAUXNIX_SETVARS -split ';' | Where-Object { $_ -ne '' -and $_ -cne '" +
      nq +
      "' }) + '" +
      nq +
      "') -join ';')",
    "$env:FAUXNIX_UNSETVARS = (@($env:FAUXNIX_UNSETVARS -split ';' | Where-Object { $_ -ne '' -and $_ -cne '" +
      nq +
      "' }) -join ';')",
    '$fx_sm = @(); foreach ($fx_pair in @($env:FAUXNIX_SETVALS -split [string][char]10)) { $fx_eq = $fx_pair.IndexOf([char]61); if ($fx_eq -lt 1) { continue }; if ($fx_pair.Substring(0, $fx_eq) -cne \'' +
      nq +
      '\') { $fx_sm += $fx_pair } }; $fx_sm += (\'' +
      nq +
      "' + [string][char]61 + " +
      encodeSetValExpr(valueVar) +
      '); $env:FAUXNIX_SETVALS = ($fx_sm -join [string][char]10)',
  ];
}

/**
 * Bash `NAME+=`. Compound (`values`) appends elements via fx-arrput.
 * A bare `NAME+=text` concatenates: onto the scalar, or onto element 0
 * when NAME is already an array (empty element 0 is created). Unset
 * `NAME+=text` creates a scalar; unset `NAME+=(…)` creates an array.
 * Both sides of a concat are `[string]` — PS `[int] + string` throws.
 */
function emitAppend(name: string, suffixExpr: string, compound: boolean): string {
  const id = appendSeq++;
  const v = '$fx_apv' + id;
  const n = psStr(name);
  const old = '$fx_old' + id;
  const el = '$fx_el' + id;
  const exv = '$fx_exv' + id;
  const lines: string[] = [v + ' = ' + suffixExpr];
  if (compound) {
    lines.push(
      'if ($null -eq ' + v + ') { ' + v + ' = @() }',
      'if (fx-arrhas ' + n + ') {',
      '  fx-arrput ' + n + ' (@(fx-arrload ' + n + ') + @(' + v + '))',
      '} else {',
      '  ' + old + ' = fx-scalar0 ' + n,
      '  if ($null -eq ' + old + ') { fx-arrput ' + n + ' (@(' + v + ')) }',
      '  else { fx-arrput ' + n + ' (@([string]' + old + ') + @(' + v + ')) }',
      '}',
    );
  } else {
    lines.push(
      v + ' = [string]' + v,
      'if (fx-arrhas ' + n + ') {',
      '  ' + el + ' = @(fx-arrload ' + n + ')',
      '  if (' + el + '.Count -eq 0) { fx-arrput ' + n + ' (@(' + v + ')) }',
      '  else { ' +
        el +
        '[0] = [string]' +
        el +
        '[0] + [string]' +
        v +
        '; fx-arrput ' +
        n +
        ' (' +
        el +
        ') }',
      '} else {',
      '  ' + old + ' = fx-scalar0 ' + n,
      "  if ($null -eq " + old + ") { " + old + " = '' }",
      '  ' + exv + ' = [string]' + old + ' + [string]' + v,
      ...emitScalarBind(name, exv),
      '}',
    );
  }
  return lines.join('\n');
}

function indentBlock(s: string): string {
  return s
    .split('\n')
    .map((l) => (l ? '  ' + l : l))
    .join('\n');
}

export function translateSimple(
  cmd: SimpleCommand,
  position: PipelineCtx['position'],
  hasStdin: boolean,
  translation: TranslationContext = EXECUTE_TRANSLATION,
  options?: { skipFunctions?: boolean },
): string {
  const nativeTerm =
    "(-not $script:fx_csub -and (($MyInvocation.MyCommand.Name -eq '') -or " +
    (position === 'last' ? '$true' : '$false') +
    '))';
  // assignment-only segment (`X=1; cmd`): bash semantics are "set for the
  // rest of the shell". Reuse the export code path — persist + env shadow —
  // so empty values (`X=`) and `[[ -v X ]]` behave like bash (documented
  // deviation: shell var vs exported var are indistinguishable here).
  if (cmd.name === null) {
    const exportHandler = lookup('export');
    // Reset once for the whole assignment list: a later literal assignment
    // must not erase an earlier substitution's status (x=$(false) y=plain).
    const chunks: string[] = ['$script:fx_csub_exit = 0'];
    for (const a of cmd.assignments) {
      if (a.append) {
        // Left to right, like bash: later `A+=$A` in the same statement
        // sees the value the previous append just wrote.
        const compound = a.values !== undefined;
        const suffix = compound
          ? argListExpr(a.values!, (w) => exprOfWord(w, { preserveCmdSub: true }))
          : exprOfWord(a.value, { preserveCmdSub: true });
        chunks.push(emitAppend(a.name, suffix, compound));
      } else if (a.values) {
        chunks.push(
          'fx-arrput ' +
            psStr(a.name) +
            ' ' +
            argListExpr(a.values, (w) => exprOfWord(w, { preserveCmdSub: true })),
        );
      } else {
        const words = [[{ kind: 'Text' as const, text: a.name + '=' }, ...a.value]];
        if (exportHandler) {
          chunks.push(exportHandler(words, { position, hasStdin, translationMode: translation.mode }));
        }
      }
    }
    // Preserve expansion failures; otherwise the last substitution owns the
    // status of a command with no command word. No substitutions means 0.
    chunks.push('if ($script:fx_exit -eq 0) { $script:fx_exit = $script:fx_csub_exit }');
    return chunks.join('\n');
  }

  const nameLit = literalOfWord(cmd.name);
  const nameSplat = splatSpec(cmd.name);

  let body: string;
  if (cmd.name && isUnquotedLiteral(cmd.name, '((')) {
    const parts: WordPart[] = [];
    for (const w of cmd.args) parts.push(...w);
    body = emitArithCommand(parts);
  } else if (nameSplat) {
    const hasAffix = !!(nameSplat.prefix || nameSplat.suffix);
    const promoted =
      cmd.args.length === 0
        ? ''
        : translateSimple(
            {
              kind: 'SimpleCommand',
              assignments: [],
              name: cmd.args[0],
              args: cmd.args.slice(1),
              redirects: cmd.redirects,
            },
            position,
            hasStdin,
            translation,
          );
    const emptyCmdLines: string[] = [
      '$fx_cw = @(' + splatLoadCall(nameSplat.name, nameSplat.slice) + ')',
    ];
    if (hasAffix) {
      emptyCmdLines.push(
        'if ($fx_cw.Count -eq 0) { $fx_cw = @(' +
          psStr(nameSplat.prefix + nameSplat.suffix) +
          ') } else { $fx_cw[0] = ' +
          psStr(nameSplat.prefix) +
          ' + $fx_cw[0]; $fx_cw[$fx_cw.Count-1] = $fx_cw[$fx_cw.Count-1] + ' +
          psStr(nameSplat.suffix) +
          ' }',
      );
    }
    emptyCmdLines.push(
      'if ($fx_cw.Count -eq 0) {',
      // No words left → bash null command (exit 0). Remaining words are
      // known at compile time, so reuse translateSimple (handlers, not `&`).
      promoted ? indentBlock(promoted) : '  ',
      '} else {',
      '  $fx_na = [object[]](' + argListExpr(cmd.args) + ')',
      '  $fx_cmd = [string]$fx_cw[0]',
      '  if ($fx_cw.Count -gt 1) { $fx_na = [object[]](@($fx_cw[1..($fx_cw.Count - 1)]) + $fx_na) }',
      '  ' +
        (hasStdin
          ? '($input | fx-native $fx_cmd $fx_na ' + nativeTerm + ')'
          : 'fx-native $fx_cmd $fx_na ' + nativeTerm),
      '}',
    );
    body = emptyCmdLines.join('\n');
  } else if (nameLit !== null) {
    if (nameLit === 'local') body = translateLocal(cmd);
    else if (nameLit === 'return') body = translateReturn(cmd);
    else if (nameLit === 'declare' || nameLit === 'typeset') {
      body =
        "[Console]::Error.WriteLine('fauxnix: declare/typeset is not supported (including declare -g and namerefs); use plain assignment, export, or local NAME=value'); $script:fx_exit = 1";
    } else if (nameLit === 'trap') {
      body =
        "[Console]::Error.WriteLine('fauxnix: trap is not supported; branch on the command status with if or || instead'); $script:fx_exit = 1";
    } else {
      const handler = lookup(nameLit);
      if (handler && !(nameLit === '[[' && !isUnquotedLiteral(cmd.name, '[['))) {
        // Builtins stay byte-identical. A bash function does not override
        // them: wrapping every handler with the original argv breaks
        // normalized-option equality (head -qn2 vs head -q -n2).
        body = handler(cmd.args, { position, hasStdin, translationMode: translation.mode });
      } else {
        // passthrough: native command (git, node, npm, python, cargo, ...)
        // via fx-native (Win32 command line + Process). `& name @array` on
        // PS 5.1 drops empty argv entries and eats embedded quotes.
        // Unknown names may be bash functions defined earlier in the session.
        const nameExpr = psStr(nameLit);
        const invoke = 'fx-native ' + nameExpr + ' $fx_na ' + nativeTerm;
        const inner = [
          '$fx_na = [object[]](' + argListExpr(cmd.args) + ')',
          (hasStdin ? '($input | ' + invoke + ')' : invoke),
        ].join('\n');
        // `command NAME` must suppress function lookup (bash / POSIX).
        body = options?.skipFunctions
          ? inner
          : wrapFunctionDispatch(nameLit, cmd.args, inner, hasStdin);
      }
    }
  } else {
    // dynamic command name — evaluate it, then prefer a bash function
    // unless `command` asked us to skip functions.
    const nameExpr = exprOfWord(cmd.name);
    const invoke = 'fx-native $fx_dn $fx_na ' + nativeTerm;
    const nativeDyn = hasStdin ? '($input | ' + invoke + ')' : invoke;
    if (options?.skipFunctions) {
      body = [
        '$fx_na = [object[]](' + argListExpr(cmd.args) + ')',
        '$fx_dn = [string](' + nameExpr + ')',
        nativeDyn,
      ].join('\n');
    } else {
      const fnCall = hasStdin
        ? '$fx_in = @($input); if ($fx_in.Count -gt 0) { [Console]::Error.WriteLine(' +
          psStr(
            'fauxnix: function calls in a pipeline are not supported yet; call the function as its own command instead',
          ) +
          '); $script:fx_exit = 1 } else { fx-fncall $global:fx_fnmap[$fx_dn] $fx_na }'
        : 'fx-fncall $global:fx_fnmap[$fx_dn] $fx_na';
      body = [
        '$fx_na = [object[]](' + argListExpr(cmd.args, exprOfWord, 'positionals') + ')',
        '$fx_dn = [string](' + nameExpr + ')',
        'if ($null -ne $global:fx_fnmap -and $global:fx_fnmap.ContainsKey($fx_dn)) {',
        '  ' + fnCall,
        '} else {',
        '  ' + nativeDyn,
        '}',
      ].join('\n');
    }
  }

  // `VAR=value cmd` is command-scoped. Values are captured in the
  // current environment, then applied, then restored — including when
  // the command throws — so they never leak into later list segments
  // or the persisted MCP session. `VAR=x export VAR` keeps VAR (bash).
  if (cmd.assignments.length > 0) {
    const persistNames = new Set<string>();
    const persistWords: Word[] = [];
    if (nameLit === 'export') {
      for (const w of cmd.args) {
        const lit = literalExportName(w);
        if (lit === '') continue; // flag
        if (lit) persistNames.add(lit);
        else persistWords.push(w);
      }
    }
    body = wrapTempEnv(cmd.assignments, body, { persistNames, persistWords, preserveArgumentStatus: true });
  }
  return body;
}

/** Literal `NAME` / `NAME=...` from an export argument. `''` = flag. */
function literalExportName(w: Word): string | null | '' {
  if (w.length === 0) return null;
  let s = '';
  for (const p of w) {
    if (p.kind !== 'Text' && p.kind !== 'SingleQuoted') return null;
    const eq = p.text.indexOf('=');
    if (eq >= 0) {
      const name = s + p.text.slice(0, eq);
      return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : null;
    }
    s += p.text;
  }
  if (s.startsWith('-')) return '';
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(s) ? s : null;
}

let tempEnvSeq = 0;

/** PS expr: encode a string so SETVALS records can stay newline-delimited. */
export function encodeSetValExpr(srcExpr: string): string {
  return (
    '([string](' +
    srcExpr +
    ')).Replace([string][char]92, ([string][char]92 + [string][char]92)).Replace([string][char]13, ([string][char]92 + [char]114)).Replace([string][char]10, ([string][char]92 + [char]110))'
  );
}

/**
 * Apply env assignments (and optional unsets) only for `body`, then restore.
 * All assignment *values* are evaluated before any name is mutated.
 * `persistWords` are evaluated after the prefix is applied (so
 * `export "$NAME"` sees the current env) and those names are not restored.
 */
export function wrapTempEnv(
  sets: Assignment[],
  body: string,
  extra?: { unsets?: string[]; persistNames?: Set<string>; persistWords?: Word[]; preserveArgumentStatus?: boolean },
): string {
  const unsets = extra?.unsets ?? [];
  const persistNames = extra?.persistNames ?? new Set<string>();
  const persistWords = extra?.persistWords;
  const names: string[] = [];
  const seen = new Set<string>();
  for (const s of sets) {
    if (!seen.has(s.name)) {
      seen.add(s.name);
      names.push(s.name);
    }
  }
  for (const u of unsets) {
    if (!seen.has(u)) {
      seen.add(u);
      names.push(u);
    }
  }
  if (names.length === 0) return body;
  const assigned = new Set(sets.map((s) => s.name));

  const id = tempEnvSeq++;
  const save = '$fx_es' + id;
  const arrSave = '$fx_ar' + id;
  const keep = persistWords && persistWords.length > 0 ? '$fx_ek' + id : '';
  const lines: string[] = [
    ...(extra?.preserveArgumentStatus ? ['$fx_eprev' + id + ' = $fx_prev'] : []),
    save + ' = @{}',
    arrSave + ' = @{}',
    '$fx_sv0' + id + ' = $env:FAUXNIX_SETVARS',
    '$fx_uv0' + id + ' = $env:FAUXNIX_UNSETVARS',
    '$fx_xv0' + id + ' = $env:FAUXNIX_SETVALS',
  ];
  for (const n of names) {
    const p = psStr('Env:\\' + n);
    lines.push(
      save +
        '[' +
        psStr(n) +
        '] = $(if (Test-Path -LiteralPath ' +
        p +
        ') { [string](Get-Item -LiteralPath ' +
        p +
        ').Value } else { $null })',
    );
    lines.push(arrSave + '[' + psStr(n) + '] = (fx-arrpackget ' + psStr(n) + ')');
  }
  const valVars: string[] = [];
  const valIsArr: boolean[] = [];
  for (let i = 0; i < sets.length; i++) {
    const vn = '$fx_ev' + id + '_' + i;
    valVars.push(vn);
    // Append suffixes expand at apply time so `A+=b A+=$A cmd` sees `A`
    // after the first append (bash left-to-right). Ordinary prefixes still
    // expand before any name is mutated.
    if (sets[i].append) {
      valIsArr.push(false);
      continue;
    }
    if (sets[i].values) {
      valIsArr.push(true);
      lines.push(
        vn +
          ' = ' +
          argListExpr(sets[i].values!, (w) => exprOfWord(w, { preserveCmdSub: true })),
      );
    } else {
      valIsArr.push(false);
      lines.push(vn + ' = ' + exprOfWord(sets[i].value, { preserveCmdSub: true }));
    }
  }
  // Prefix substitutions may advance $? for later prefix assignments, but
  // their snapshots must not replace the command arguments' incoming status.
  // `env X=... cmd` passes ordinary argv and must keep those updates instead.
  if (extra?.preserveArgumentStatus) lines.push('$fx_prev = $fx_eprev' + id);
  lines.push('try {');
  for (const u of unsets) {
    const uq = u.replace(/'/g, "''");
    lines.push(
      // .NET removal, not the Env: provider: PS7's provider ShouldProcess
      // has thrown under a NonInteractive resident host even with
      // -Confirm:$false (#297 follow-up). SetEnvironmentVariable(null)
      // removes and is a no-op when already absent.
      '  [Environment]::SetEnvironmentVariable(' + psStr(u) + ", $null, 'Process')",
    );
    lines.push('  fx-arrdrop ' + psStr(u));
    // `env -u NAME` must hide NAME from fx-envget / fx-isset for the
    // wrapped body. Removing Env:\NAME is not enough: an earlier
    // `export NAME=x` still lives in SETVARS/SETVALS, and special
    // names (PATH, HOME, …) have hardcoded fallbacks.
    lines.push(
      "  $env:FAUXNIX_SETVARS = (@($env:FAUXNIX_SETVARS -split ';' | Where-Object { $_ -ne '' -and $_ -cne '" +
        uq +
        "' }) -join ';')",
    );
    lines.push(
      "  $env:FAUXNIX_UNSETVARS = ((@($env:FAUXNIX_UNSETVARS -split ';' | Where-Object { $_ -ne '' -and $_ -cne '" +
        uq +
        "' }) + '" +
        uq +
        "') -join ';')",
    );
    lines.push(
      '  $fx_sm = @(); foreach ($fx_pair in @($env:FAUXNIX_SETVALS -split [string][char]10)) { $fx_eq = $fx_pair.IndexOf([char]61); if ($fx_eq -lt 1) { continue }; if ($fx_pair.Substring(0, $fx_eq) -cne \'' +
        uq +
        '\') { $fx_sm += $fx_pair } }; $env:FAUXNIX_SETVALS = ($fx_sm -join [string][char]10)',
    );
  }
  for (let i = 0; i < sets.length; i++) {
    const n = sets[i].name;
    const nq = n.replace(/'/g, "''");
    if (sets[i].append) {
      const compound = sets[i].values !== undefined;
      const suffix = compound
        ? argListExpr(sets[i].values!, (w) => exprOfWord(w, { preserveCmdSub: true }))
        : exprOfWord(sets[i].value, { preserveCmdSub: true });
      for (const line of emitAppend(n, suffix, compound).split('\n')) {
        lines.push(line ? '  ' + line : line);
      }
      continue;
    }
    if (valIsArr[i]) {
      lines.push('  fx-arrput ' + psStr(n) + ' ' + valVars[i]);
      continue;
    }
    lines.push('  $env:' + n + ' = ' + valVars[i]);
    lines.push('  fx-arrdrop ' + psStr(n));
    lines.push(
      "  $env:FAUXNIX_SETVARS = ((@($env:FAUXNIX_SETVARS -split ';' | Where-Object { $_ -ne '' -and $_ -cne '" +
        nq +
        "' }) + '" +
        nq +
        "') -join ';')",
    );
    lines.push(
      "  $env:FAUXNIX_UNSETVARS = (@($env:FAUXNIX_UNSETVARS -split ';' | Where-Object { $_ -ne '' -and $_ -cne '" +
        nq +
        "' }) -join ';')",
    );
    lines.push(
      '  $fx_sm = @(); foreach ($fx_pair in @($env:FAUXNIX_SETVALS -split [string][char]10)) { $fx_eq = $fx_pair.IndexOf([char]61); if ($fx_eq -lt 1) { continue }; if ($fx_pair.Substring(0, $fx_eq) -cne \'' +
        nq +
        '\') { $fx_sm += $fx_pair } }; $fx_sm += (\'' +
        nq +
        "' + [string][char]61 + " +
        encodeSetValExpr(valVars[i]) +
        '); $env:FAUXNIX_SETVALS = ($fx_sm -join [string][char]10)',
    );
  }
  if (keep) {
    lines.push('  ' + keep + ' = @{}');
    for (const w of persistWords!) {
      const ev = '$fx_en' + id + '_' + lines.length;
      lines.push('  ' + ev + ' = [string](' + exprOfWord(w) + ')');
      lines.push(
        '  if (' +
          ev +
          " -notmatch '^-') { $fx_nm = if (" +
          ev +
          ".Contains([string][char]61)) { " +
          ev +
          '.Substring(0, ' +
          ev +
          ".IndexOf([string][char]61)) } else { " +
          ev +
          " }; if ($fx_nm -match '^[A-Za-z_][A-Za-z0-9_]*$') { " +
          keep +
          '[$fx_nm] = $true } }',
      );
    }
  }
  if (sets.some((s) => s.append) && extra?.preserveArgumentStatus) {
    // Append suffixes run inside the try (they must see earlier prefixes).
    // Put $? back so the command word still observes the incoming status.
    lines.push('  $fx_prev = $fx_eprev' + id);
  }
  for (const l of body.split('\n')) lines.push(l ? '  ' + l : l);
  lines.push('} finally {');
  lines.push('  $env:FAUXNIX_SETVARS = $fx_sv0' + id);
  lines.push('  $env:FAUXNIX_UNSETVARS = $fx_uv0' + id);
  lines.push('  $env:FAUXNIX_SETVALS = $fx_xv0' + id);
  for (const n of names) {
    if (persistNames.has(n)) continue;
    const p = psStr('Env:\\' + n);
    if (keep) {
      lines.push('  $fx_skip = if (' + keep + '[' + psStr(n) + ']) { $true } else { $false }');
      lines.push(
        '  if (-not $fx_skip) { if ($null -eq ' +
          save +
          '[' +
          psStr(n) +
          ']) { [Environment]::SetEnvironmentVariable(' +
          psStr(n) +
          ", $null, 'Process') } else { Set-Item -LiteralPath " +
          p +
          ' -Value ' +
          save +
          '[' +
          psStr(n) +
          '] -Confirm:$false } }',
      );
    } else {
      lines.push(
        '  if ($null -eq ' +
          save +
          '[' +
          psStr(n) +
          ']) { [Environment]::SetEnvironmentVariable(' +
          psStr(n) +
          ", $null, 'Process') } else { Set-Item -LiteralPath " +
          p +
          ' -Value ' +
          save +
          '[' +
          psStr(n) +
          '] -Confirm:$false }',
      );
    }
    const restoreArr = 'fx-arrpackset ' + psStr(n) + ' ' + arrSave + '[' + psStr(n) + ']';
    if (keep) {
      lines.push('  if (-not $fx_skip) { ' + restoreArr + ' }');
    } else {
      lines.push('  ' + restoreArr);
    }
  }
  for (const n of persistNames) {
    const nq = n.replace(/'/g, "''");
    const ep = psStr('Env:\\' + n);
    // Bare `export UNSET` only marks the name for export; it must stay
    // unset (`[[ -v UNSET ]]` is false). Persist a record only when the
    // prefix assigned the name (including empty) or it already exists.
    const cond = assigned.has(n) ? '$true' : '(Test-Path -LiteralPath ' + ep + ')';
    lines.push('  if (' + cond + ') {');
    lines.push(
      "    $env:FAUXNIX_SETVARS = ((@($env:FAUXNIX_SETVARS -split ';' | Where-Object { $_ -ne '' -and $_ -cne '" +
        nq +
        "' }) + '" +
        nq +
        "') -join ';')",
    );
    lines.push(
      "    $env:FAUXNIX_UNSETVARS = (@($env:FAUXNIX_UNSETVARS -split ';' | Where-Object { $_ -ne '' -and $_ -cne '" +
        nq +
        "' }) -join ';')",
    );
    lines.push(
      '    $fx_pv = $(if (Test-Path -LiteralPath ' +
        ep +
        ') { [string](Get-Item -LiteralPath ' +
        ep +
        ").Value } else { '' })",
    );
    lines.push(
      '    $fx_sm = @(); foreach ($fx_pair in @($env:FAUXNIX_SETVALS -split [string][char]10)) { $fx_eq = $fx_pair.IndexOf([char]61); if ($fx_eq -lt 1) { continue }; if ($fx_pair.Substring(0, $fx_eq) -cne \'' +
        nq +
        '\') { $fx_sm += $fx_pair } }; $fx_sm += (\'' +
        nq +
        "' + [string][char]61 + " +
        encodeSetValExpr('$fx_pv') +
        '); $env:FAUXNIX_SETVALS = ($fx_sm -join [string][char]10)',
    );
    lines.push('  }');
  }
  if (keep) {
    const had =
      '@(' +
      [...assigned].map((n) => "'" + n.replace(/'/g, "''") + "'").join(',') +
      ')';
    lines.push('  foreach ($fx_pn in @(' + keep + '.Keys)) {');
    lines.push(
      '    if (-not ((Test-Path -LiteralPath (\'Env:\\\' + $fx_pn)) -or (' +
        had +
        ' -ccontains $fx_pn))) { continue }',
    );
    lines.push(
      "    $env:FAUXNIX_SETVARS = ((@($env:FAUXNIX_SETVARS -split ';' | Where-Object { $_ -ne '' -and $_ -cne $fx_pn }) + $fx_pn) -join ';')",
    );
    lines.push(
      "    $env:FAUXNIX_UNSETVARS = (@($env:FAUXNIX_UNSETVARS -split ';' | Where-Object { $_ -ne '' -and $_ -cne $fx_pn }) -join ';')",
    );
    lines.push(
      "    $fx_pv = $(if (Test-Path -LiteralPath ('Env:\\' + $fx_pn)) { [string](Get-Item -LiteralPath ('Env:\\' + $fx_pn)).Value } else { '' })",
    );
    lines.push(
      '    $fx_sm = @(); foreach ($fx_pair in @($env:FAUXNIX_SETVALS -split [string][char]10)) { $fx_eq = $fx_pair.IndexOf([char]61); if ($fx_eq -lt 1) { continue }; if ($fx_pair.Substring(0, $fx_eq) -cne $fx_pn) { $fx_sm += $fx_pair } }; $fx_sm += ($fx_pn + [string][char]61 + ' +
        encodeSetValExpr('$fx_pv') +
        '); $env:FAUXNIX_SETVALS = ($fx_sm -join [string][char]10)',
    );
    lines.push('  }');
  }
  lines.push('}');
  return lines.join('\n');
}

/** Unique suffix for generated stage functions (nested pipelines included). */
let stageSeq = 0;

/** Unique suffix for generated pipeline wrappers and their local status arrays. */
let pipelineSeq = 0;

/** Per-loop flag names so nested C-style fors do not share an error bit. */
let cforSeq = 0;
/** Unique suffix for case-fallthrough temps (nested cases must not share them). */
let caseFtSeq = 0;

export interface PipelineParts {
  /** Generated function definitions (empty for single commands). */
  defs: string;
  /** The pipeline invocation itself. */
  call: string;
}

/**
 * Pipeline body. A lone command runs as a plain script-block expression;
 * multi-command pipelines become generated functions chained with `|`
 * (PS 5.1 forbids parenthesized expressions as non-first pipeline elements).
 */
function translateListInline(
  list: CommandList,
  translation: TranslationContext = EXECUTE_TRANSLATION,
): string {
  const chunks: string[] = [];
  list.segments.forEach((seg, i) => {
    const { defs, call } = translatePipelineBody(seg.pipeline, translation);
    const body = (defs ? defs + '\n' : '') + call;
    if (i === 0) {
      chunks.push(body);
      return;
    }
    // Bash: every completed command updates $?, and the next element's own
    // &&/|| chain starts fresh (#238). Snapshot the running status into
    // $fx_prev (the $? source inside a segment — this also preserves the
    // pre-compound status a body-entry $? reads), then reset the chain
    // state inside the element's guard so a skipped element cannot clobber
    // it.
    const snapshot = '$fx_prev = [string]$script:fx_exit';
    if (seg.op === '&&') {
      chunks.push(snapshot + '\nif ($script:fx_exit -eq 0) {\n$script:fx_exit = 0\n' + body + '\n}');
    } else if (seg.op === '||') {
      chunks.push(snapshot + '\nif ($script:fx_exit -ne 0) {\n$script:fx_exit = 0\n' + body + '\n}');
    } else {
      chunks.push(snapshot + '\n$script:fx_exit = 0\n' + body);
    }
    // `return` inside $(...) sets this flag; leaving the scriptblock is the
    // bash subshell exit. Omitted outside command substitutions.
    if (csubDepth > 0) chunks.push('if ($script:fx_csub_stop) { return }');
  });
  return chunks.join('\n');
}

function translateIf(cmd: IfCommand, translation: TranslationContext): string {
  // Branch bodies reset fx_exit first: the compound's exit status must come
  // from the taken branch's last command (bash semantics), not leak the test's
  // failure — `if false; then A; else B; fi` exits 0 in bash.
  const lines = [
    translateListInline(cmd.test, translation),
    'if ($script:fx_exit -eq 0) {',
    // Body-entry $? reads the test's status (bash); then reset the chain.
    '  $fx_prev = [string]$script:fx_exit',
    '  $script:fx_exit = 0',
  ];
  for (const l of translateListInline(cmd.then, translation).split('\n')) lines.push(l ? '  ' + l : l);
  lines.push('} else {', '  $fx_prev = [string]$script:fx_exit', '  $script:fx_exit = 0');
  if (cmd.else) {
    for (const l of translateListInline(cmd.else, translation).split('\n')) lines.push(l ? '  ' + l : l);
  }
  lines.push('}');
  return lines.join('\n');
}

function caseUsesFallthrough(cmd: CaseCommand): boolean {
  for (const arm of cmd.arms) {
    if (arm.term === ';&' || arm.term === ';;&') return true;
  }
  return false;
}

function translateCase(cmd: CaseCommand, translation: TranslationContext): string {
  if (caseUsesFallthrough(cmd)) return translateCaseFallthrough(cmd, translation);
  const lines = ['$script:fx_exit = 0', '$fx_cw = ' + exprOfWord(cmd.word)];
  for (let i = 0; i < cmd.arms.length; i++) {
    const arm = cmd.arms[i];
    const pats = arm.patterns.map((w) => exprOfWord(w)).join(',');
    const head = i === 0 ? 'if' : 'elseif';
    lines.push(head + ' (fx-casematch $fx_cw @(' + pats + ')) {');
    const body = translateListInline(arm.body, translation);
    if (body) {
      // Arm entry starts the body's own chain fresh (#238); an empty arm
      // keeps the top-of-case 0, matching bash's empty-body case status.
      lines.push('  $script:fx_exit = 0');
      for (const l of body.split('\n')) lines.push(l ? '  ' + l : l);
    }
    lines.push('}');
  }
  return lines.join('\n');
}

function translateCStyleFor(cmd: ForCommand, translation: TranslationContext): string {
  const cs = cmd.cstyle!;
  const id = cforSeq++;
  const errVar = '$fx_aerr' + id;
  const ranVar = '$fx_cran' + id;
  // PowerShell `for` runs its iterator on `continue` and skips it on `break`,
  // matching bash's third expression. Clauses go through fx-arith, not PS math.
  const lines = [
    errVar + ' = 0',
    ranVar + ' = $false',
    'for (' +
      arithEffect(cs.init, errVar) +
      '; ' +
      arithCond(cs.cond, errVar) +
      '; ' +
      arithEffect(cs.step, errVar) +
      ') {',
    '  $script:fx_exit = 0',
    '  try {',
  ];
  for (const l of withLoopBody(() => translateListInline(cmd.body, translation)).split('\n')) {
    lines.push(l ? '    ' + l : l);
  }
  lines.push(
    '  } finally {',
    '    ' + ranVar + ' = $true',
    '    $fx_prev = [string]$script:fx_exit',
    '  }',
    '}',
    // A loop that never enters leaves status 0 (bash). An arithmetic error
    // already set fx_exit and must not be cleared.
    'if (-not ' + ranVar + ' -and ' + errVar + ' -eq 0) { $script:fx_exit = 0 }',
  );
  return lines.join('\n');
}

/**
 * `;&` / `;;&` cannot be if/elseif: a taken arm may run the next body with
 * no pattern test, or resume testing later patterns against the original
 * word. Flags, not a loop — `break` / `continue` in an arm must still hit
 * the enclosing for/while.
 */
function translateCaseFallthrough(cmd: CaseCommand, translation: TranslationContext): string {
  const id = caseFtSeq++;
  const w = '$fx_cft' + id + '_w';
  const go = '$fx_cft' + id + '_go';
  const on = '$fx_cft' + id + '_on';
  const hit = '$fx_cft' + id + '_hit';
  const lines = [
    '$script:fx_exit = 0',
    w + ' = ' + exprOfWord(cmd.word),
    go + ' = $false',
    on + ' = $true',
  ];
  for (const arm of cmd.arms) {
    const pats = arm.patterns.map((p) => exprOfWord(p)).join(',');
    lines.push('if (' + on + ') {');
    lines.push('  ' + hit + ' = $false');
    // `;&` sets go: the next pattern must not run (bash does not expand it).
    lines.push('  if (' + go + ') { ' + hit + ' = $true }');
    lines.push('  elseif (fx-casematch ' + w + ' @(' + pats + ')) { ' + hit + ' = $true }');
    lines.push('  if (' + hit + ') {');
    // Taken arm, including an empty one, adopts status 0 until its body
    // says otherwise (`true` / `:` emit no statement). An empty arm does
    // not update $? — only a command that actually ran does.
    lines.push('    $script:fx_exit = 0');
    if (arm.body.segments.length > 0) {
      const body = translateListInline(arm.body, translation);
      if (body) {
        for (const l of body.split('\n')) lines.push(l ? '    ' + l : l);
      }
      lines.push('    $fx_prev = [string]$script:fx_exit');
    }
    if (arm.term === ';&') {
      lines.push('    ' + go + ' = $true');
    } else if (arm.term === ';;&') {
      lines.push('    ' + go + ' = $false');
    } else {
      lines.push('    ' + go + ' = $false');
      lines.push('    ' + on + ' = $false');
    }
    lines.push('  } else {');
    lines.push('    ' + go + ' = $false');
    lines.push('  }');
    lines.push('}');
  }
  return lines.join('\n');
}

function translateFor(cmd: ForCommand, translation: TranslationContext): string {
  if (cmd.cstyle) return translateCStyleFor(cmd, translation);
  const n = cmd.name.replace(/'/g, "''");
  const lines = [
    '$fx_for = ' + argListExpr(cmd.words),
    'foreach ($fx_it in @($fx_for)) {',
    "  Set-Item -LiteralPath ('Env:\\' + '" + n + "') -Value ([string]$fx_it) -Confirm:$false",
    "  $env:FAUXNIX_SETVARS = ((@($env:FAUXNIX_SETVARS -split ';' | Where-Object { $_ -ne '' -and $_ -cne '" +
      n +
      "' }) + '" +
      n +
      "') -join ';')",
    "  $env:FAUXNIX_UNSETVARS = (@($env:FAUXNIX_UNSETVARS -split ';' | Where-Object { $_ -ne '' -and $_ -cne '" +
      n +
      "' }) -join ';')",
    '  fx-arrdrop ' + psStr(cmd.name),
    "  $fx_sv = @(); foreach ($fx_pair in @($env:FAUXNIX_SETVALS -split [string][char]10)) { $fx_eq = $fx_pair.IndexOf([char]61); if ($fx_eq -lt 1) { continue }; if ($fx_pair.Substring(0, $fx_eq) -cne '" +
      n +
      "') { $fx_sv += $fx_pair } }",
    "  $fx_sv += ('" +
      n +
      "' + [string][char]61 + (fx-svenc ([string]$fx_it))); $env:FAUXNIX_SETVALS = ($fx_sv -join [string][char]10)",
    // Each iteration starts the body's own chain fresh (#238); the loop's
    // exit status is still the last command of the final iteration.
    '  $script:fx_exit = 0',
  ];
  lines.push('  try {');
  for (const l of withLoopBody(() => translateListInline(cmd.body, translation)).split('\n'))
    lines.push(l ? '    ' + l : l);
  // Continue exits nested command script blocks before reaching the ordinary
  // body epilogue. Finally still snapshots its successful status for the next
  // iteration; the first iteration inherits the caller's snapshot.
  lines.push('  } finally {', '    $fx_prev = [string]$script:fx_exit', '  }');
  lines.push('}');
  return lines.join('\n');
}

function translateWhile(cmd: WhileCommand, translation: TranslationContext): string {
  // Bash: last executed body owns status; a test that ends the loop does not.
  // Never-entered loops (`while false; do …; done`, `until true; do …; done`)
  // exit 0. Save the body status and restore it on the failing test.
  const fail = cmd.until ? '$script:fx_exit -eq 0' : '$script:fx_exit -ne 0';
  const lines = ['$fx_wst = 0', 'do {'];
  // The test list re-runs every iteration: start its chain fresh too, or a
  // failing body status leaks into the next fail-check through handlers that
  // legitimately emit nothing on success (`true`).
  lines.push('  $script:fx_exit = 0');
  for (const l of withLoopBody(() => translateListInline(cmd.test, translation)).split('\n'))
    lines.push(l ? '  ' + l : l);
  lines.push('  if (' + fail + ') { $script:fx_exit = $fx_wst; break }');
  // Body-entry $? reads the test's status (bash: the passing while test / the
  // failing until test), then each iteration's chain starts fresh.
  lines.push('  $fx_prev = [string]$script:fx_exit');
  lines.push('  $script:fx_exit = 0');
  lines.push('  try {');
  for (const l of withLoopBody(() => translateListInline(cmd.body, translation)).split('\n'))
    lines.push(l ? '    ' + l : l);
  // Continue skips the ordinary body epilogue, including from nested if/case
  // blocks. Finally records the completed body's status on every exit path,
  // so the terminating test and the next condition's $? both see it.
  lines.push(
    '  } finally {',
    '    $fx_wst = $script:fx_exit',
    '    $fx_prev = [string]$script:fx_exit',
    '  }',
  );
  lines.push('} while ($true)');
  return lines.join('\n');
}

const WHILE_READ_PIPE_MSG =
  'fauxnix: while in a pipeline is only supported when its test is a single read (cat f | while read -r x; do echo "$x"; done). Run other while loops as their own list segment instead of piping into them.';

const READ_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * `cmd | while read` — the test must be one literal `read` / `read -r`.
 * Assignments (`IFS= read`) and other options fail loud; they are not the
 * line loop this stage knows how to feed.
 */
function pipelineReadSpec(cmd: WhileCommand): { names: string[]; raw: boolean } | null {
  if (cmd.until || cmd.test.segments.length !== 1) return null;
  const seg = cmd.test.segments[0];
  if (seg.pipeline.commands.length !== 1) return null;
  const c = seg.pipeline.commands[0];
  if (c.kind !== 'SimpleCommand' || c.name === null) return null;
  if (literalOfWord(c.name) !== 'read') return null;
  if (c.assignments.length > 0 || c.redirects.length > 0) return null;
  const names: string[] = [];
  let raw = false;
  for (const w of c.args) {
    const lit = literalOfWord(w);
    if (lit === null) {
      throw new FauxnixParseError(
        'fauxnix: while read in a pipeline needs literal variable names. Use read -r NAME, or run the loop as its own list segment instead of piping into it.',
      );
    }
    if (lit === '-r') {
      raw = true;
      continue;
    }
    if (lit.startsWith('-')) {
      throw new FauxnixParseError(
        'fauxnix: while read: option ' +
          lit +
          ' is not supported in a pipeline. Use read or read -r (cat f | while read -r a b; do ...; done).',
      );
    }
    if (!READ_NAME_RE.test(lit)) {
      throw new FauxnixParseError("fauxnix: while read: `" + lit + "': not a valid identifier");
    }
    names.push(lit);
  }
  if (names.length === 0) names.push('REPLY');
  return { names, raw };
}

/**
 * Pipeline `while read` over upstream text.
 * Line objects (no embedded newline — cat, echo) are treated as already
 * terminated, so a file's last line still runs the body. One raw chunk
 * (printf) keeps bash EOF rules: a final record with no newline is assigned
 * and then fails `read`, and the body does not run. Backslash escapes follow
 * bash unless `-r` was given. Field splitting is default IFS (space/tab).
 * The body always emits terminal line objects so a later stage sees one
 * object per line, matching cat.
 */
function translateWhileReadPipe(cmd: WhileCommand, translation: TranslationContext): string {
  const spec = pipelineReadSpec(cmd);
  if (!spec) throw new FauxnixParseError(WHILE_READ_PIPE_MSG);
  const bodyTranslation: TranslationContext = { mode: translation.mode, stagePosition: 'last' };
  const body = withLoopBody(() => translateListInline(cmd.body, bodyTranslation));
  const lines = [
    '$fxwr_st = 0',
    '$fxwr_rr = ' + (spec.raw ? '$true' : '$false'),
    '$fxwr_names = @(' + spec.names.map((n) => psStr(n)).join(',') + ')',
    // Escaped IFS whitespace must stay literal through field splitting.
    '$fxwr_sp = [char]0xE000',
    '$fxwr_tb = [char]0xE001',
    '$fxwr_buf = New-Object System.Text.StringBuilder',
    '$fxwr_items = @($input | ForEach-Object { [string]$_ })',
    'foreach ($fxwr_it in $fxwr_items) {',
    '  if ($fxwr_it.IndexOf([string][char]10) -ge 0) { [void]$fxwr_buf.Append($fxwr_it) }',
    '  else { [void]$fxwr_buf.Append($fxwr_it); [void]$fxwr_buf.Append([string][char]10) }',
    '}',
    '$fxwr_raw = $fxwr_buf.ToString()',
    '$fxwr_pos = 0',
    'while ($true) {',
    '  if ($fxwr_pos -ge $fxwr_raw.Length) { break }',
    '  $fxwr_sb = New-Object System.Text.StringBuilder',
    '  $fxwr_nl = $false',
    '  while ($fxwr_pos -lt $fxwr_raw.Length) {',
    '    $fxwr_ch = $fxwr_raw[$fxwr_pos]',
    '    $fxwr_pos = $fxwr_pos + 1',
    '    if ((-not $fxwr_rr) -and ($fxwr_ch -eq [char]92)) {',
    '      if ($fxwr_pos -ge $fxwr_raw.Length) { [void]$fxwr_sb.Append([char]92); break }',
    '      $fxwr_nx = $fxwr_raw[$fxwr_pos]',
    '      $fxwr_pos = $fxwr_pos + 1',
    '      if ($fxwr_nx -eq [char]10) { continue }',
    '      if ($fxwr_nx -eq [char]32) { [void]$fxwr_sb.Append($fxwr_sp); continue }',
    '      if ($fxwr_nx -eq [char]9) { [void]$fxwr_sb.Append($fxwr_tb); continue }',
    '      [void]$fxwr_sb.Append($fxwr_nx)',
    '      continue',
    '    }',
    '    if ($fxwr_ch -eq [char]10) { $fxwr_nl = $true; break }',
    '    [void]$fxwr_sb.Append($fxwr_ch)',
    '  }',
    '  $fxwr_line = $fxwr_sb.ToString()',
    '  $fxwr_ls = 0',
    '  $fxwr_le = $fxwr_line.Length',
    '  while ($fxwr_ls -lt $fxwr_le) {',
    '    $fxwr_c = $fxwr_line[$fxwr_ls]',
    '    if ($fxwr_c -ne [char]32 -and $fxwr_c -ne [char]9) { break }',
    '    $fxwr_ls = $fxwr_ls + 1',
    '  }',
    '  while ($fxwr_le -gt $fxwr_ls) {',
    '    $fxwr_c = $fxwr_line[$fxwr_le - 1]',
    '    if ($fxwr_c -ne [char]32 -and $fxwr_c -ne [char]9) { break }',
    '    $fxwr_le = $fxwr_le - 1',
    '  }',
    "  $fxwr_trim = ''",
    '  if ($fxwr_le -gt $fxwr_ls) { $fxwr_trim = $fxwr_line.Substring($fxwr_ls, ($fxwr_le - $fxwr_ls)) }',
    '  $fxwr_fields = New-Object System.Collections.Generic.List[string]',
    '  $fxwr_ti = 0',
    '  $fxwr_tn = $fxwr_trim.Length',
    '  $fxwr_need = $fxwr_names.Count - 1',
    '  while (($fxwr_fields.Count -lt $fxwr_need) -and ($fxwr_ti -lt $fxwr_tn)) {',
    '    $fxwr_tj = $fxwr_ti',
    '    while ($fxwr_tj -lt $fxwr_tn) {',
    '      $fxwr_c = $fxwr_trim[$fxwr_tj]',
    '      if ($fxwr_c -eq [char]32 -or $fxwr_c -eq [char]9) { break }',
    '      $fxwr_tj = $fxwr_tj + 1',
    '    }',
    '    [void]$fxwr_fields.Add($fxwr_trim.Substring($fxwr_ti, ($fxwr_tj - $fxwr_ti)))',
    '    $fxwr_ti = $fxwr_tj',
    '    while ($fxwr_ti -lt $fxwr_tn) {',
    '      $fxwr_c = $fxwr_trim[$fxwr_ti]',
    '      if ($fxwr_c -ne [char]32 -and $fxwr_c -ne [char]9) { break }',
    '      $fxwr_ti = $fxwr_ti + 1',
    '    }',
    '  }',
    "  while ($fxwr_fields.Count -lt $fxwr_need) { [void]$fxwr_fields.Add('') }",
    "  $fxwr_rest = ''",
    '  if ($fxwr_ti -lt $fxwr_tn) { $fxwr_rest = $fxwr_trim.Substring($fxwr_ti) }',
    '  [void]$fxwr_fields.Add($fxwr_rest)',
    '  $fxwr_vals = @($fxwr_fields)',
    '  $fxwr_vi = 0',
    '  while ($fxwr_vi -lt $fxwr_vals.Count) {',
    "    $fxwr_vals[$fxwr_vi] = ([string]$fxwr_vals[$fxwr_vi]).Replace([string]$fxwr_sp, ' ').Replace([string]$fxwr_tb, [string][char]9)",
    '    $fxwr_vi = $fxwr_vi + 1',
    '  }',
    '  $fxwr_ri = 0',
    '  foreach ($fxwr_n in $fxwr_names) {',
    "    $fxwr_v = ''",
    '    if ($fxwr_ri -lt $fxwr_vals.Count) { $fxwr_v = [string]$fxwr_vals[$fxwr_ri] }',
    '    $fxwr_ri = $fxwr_ri + 1',
    "    Set-Item -LiteralPath ('Env:\\' + $fxwr_n) -Value $fxwr_v -Confirm:$false",
    "    $env:FAUXNIX_SETVARS = ((@($env:FAUXNIX_SETVARS -split ';' | Where-Object { $_ -ne '' -and $_ -cne $fxwr_n }) + $fxwr_n) -join ';')",
    "    $env:FAUXNIX_UNSETVARS = (@($env:FAUXNIX_UNSETVARS -split ';' | Where-Object { $_ -ne '' -and $_ -cne $fxwr_n }) -join ';')",
    '    fx-arrdrop $fxwr_n',
    '    $fxwr_sv = @(); foreach ($fxwr_pair in @($env:FAUXNIX_SETVALS -split [string][char]10)) { $fxwr_eq = $fxwr_pair.IndexOf([char]61); if ($fxwr_eq -lt 1) { continue }; if ($fxwr_pair.Substring(0, $fxwr_eq) -cne $fxwr_n) { $fxwr_sv += $fxwr_pair } }',
    '    $fxwr_sv += ($fxwr_n + [string][char]61 + (fx-svenc $fxwr_v)); $env:FAUXNIX_SETVALS = ($fxwr_sv -join [string][char]10)',
    '  }',
    // EOF on a partial record: bash assigns it, returns non-zero, and the
    // while test fails. The loop status stays the previous body.
    '  if (-not $fxwr_nl) { $script:fx_exit = $fxwr_st; break }',
    '  $script:fx_exit = 0',
    '  $fx_prev = [string]$script:fx_exit',
    '  $script:fx_exit = 0',
    '  try {',
  ];
  for (const l of body.split('\n')) lines.push(l ? '    ' + l : l);
  lines.push(
    '  } finally {',
    '    $fxwr_st = $script:fx_exit',
    '    $fx_prev = [string]$script:fx_exit',
    '  }',
    '}',
  );
  return lines.join('\n');
}

function stdinTarget(c: ShellCommand): string | null {
  let t: string | null = null;
  for (const r of c.redirects) {
    if (r.op === '<') t = r.target;
  }
  return t;
}

function stdinReadExpr(target: string): string {
  const n = normalizeLiteralPath(target);
  if (n === 'NUL') return '@()';
  return '@(fx-readlines ' + pathExpr(n) + ')';
}

/** `>` `>>` `&>` `&>>` — Node last-stage apply cannot honor these on earlier stages. */
function isStdoutFileRedirect(op: Redirect['op']): boolean {
  return op === '>' || op === '>>' || op === '&>' || op === '&>>';
}

const NONLAST_STDOUT_REDIRECT_MSG =
  'fauxnix: stdout redirect on a non-last pipeline stage is not supported yet; write the file in a previous list segment (cmd >f; cat f) or wait for per-stage fds (#157)';
const NONLAST_STDERR_FILE_REDIRECT_MSG =
  'fauxnix: stderr redirect ({op}) on a non-last pipeline stage is not supported yet; spool the stage first (cmd >out {op}err; cat out | next) or wait for per-stage fds (#157)';

function nonLastFdRedirectMessage(op: Redirect['op']): string | null {
  if (isStdoutFileRedirect(op)) return NONLAST_STDOUT_REDIRECT_MSG;
  if (op === '2>' || op === '2>>') {
    return NONLAST_STDERR_FILE_REDIRECT_MSG.replaceAll('{op}', op);
  }
  if (op === '2>&1') {
    return 'fauxnix: 2>&1 on a non-last pipeline stage is not supported yet; spool the merged output first (cmd >out 2>&1; cat out | next) or wait for per-stage fds (#157)';
  }
  if (op === '1>&2') {
    return 'fauxnix: 1>&2 on a non-last pipeline stage is not supported yet; run the stage separately (cmd 1>&2; next </dev/null) or wait for per-stage fds (#157)';
  }
  return null;
}

function rejectNonLastFdRedirects(commands: ShellCommand[]): void {
  if (commands.length < 2) return;
  for (let i = 0; i < commands.length - 1; i++) {
    for (const redirect of commands[i].redirects) {
      const message = nonLastFdRedirectMessage(redirect.op);
      if (message) throw new FauxnixParseError(message);
    }
  }
}

/** Loop-control translation depth: >0 while translating for/while bodies. */
let loopDepth = 0;
/** >0 while translating a bash function body. */
let fnDepth = 0;
/** >0 while translating a multi-command pipeline (each stage is its own subshell in bash). */
let pipelineDepth = 0;
/** >0 while translating a $(...) body. */
let csubDepth = 0;

/** Case-sensitive PowerShell function name for a bash function. */
function bashFnPsName(name: string): string {
  const b64 = Buffer.from(name, 'utf8')
    .toString('base64')
    .replace(/=+$/g, '')
    .replace(/\+/g, 'p')
    .replace(/\//g, 's');
  return 'fx-fn-' + b64;
}

/**
 * Call a bash function when one is registered; otherwise run `inner` unchanged
 * (no extra indent — snapshot tests match handler text).
 * A function in a pipeline fails loud: bash would give it the stage's stdin,
 * and dropping that stdin would be a silent behavior change.
 */
function wrapFunctionDispatch(nameLit: string, args: Word[], inner: string, hasStdin: boolean): string {
  const psName = bashFnPsName(nameLit);
  const argv = argListExpr(args, exprOfWord, 'positionals');
  const call = 'fx-fncall ' + psStr(psName) + ' ([object[]](' + argv + '))';
  const guard =
    'if ($null -ne $global:fx_fnmap -and $global:fx_fnmap.ContainsKey(' + psStr(nameLit) + ')) {\n';
  const fnBranch = hasStdin
    ? '$fx_in = @($input)\n' +
      'if ($fx_in.Count -gt 0) { [Console]::Error.WriteLine(' +
      psStr(
        'fauxnix: function calls in a pipeline are not supported yet; call the function as its own command instead',
      ) +
      '); $script:fx_exit = 1 } else { ' +
      call +
      ' }\n'
    : call + '\n';
  return guard + fnBranch + '} else {\n' + inner + '\n}';
}

function splitLocalAssign(w: Word): { name: string; value: Word | null } | null {
  let name = '';
  for (let i = 0; i < w.length; i++) {
    const p = w[i];
    if ((p.kind !== 'Text' && p.kind !== 'SingleQuoted') || (p.kind === 'Text' && p.escaped)) return null;
    const eq = p.text.indexOf('=');
    if (eq < 0) {
      name += p.text;
      continue;
    }
    name += p.text.slice(0, eq);
    const value: Word = [];
    const tail = p.text.slice(eq + 1);
    if (tail) value.push({ kind: p.kind, text: tail });
    value.push(...w.slice(i + 1));
    return { name, value };
  }
  return { name, value: null };
}

function translateLocal(cmd: SimpleCommand): string {
  if (pipelineDepth > 0) {
    throw new FauxnixParseError(
      'fauxnix: local in a pipeline is not supported (bash runs the stage in a subshell); move local before the pipe',
    );
  }
  if (csubDepth > 0) {
    throw new FauxnixParseError(
      'fauxnix: local inside $(...) is not supported (bash runs it in a subshell); declare local outside the substitution',
    );
  }
  if (cmd.args.length === 0) {
    return [
      'if ($null -eq $global:fx_lframes -or $global:fx_lframes.Count -lt 1) {',
      "  [Console]::Error.WriteLine('bash: local: can only be used in a function')",
      '  $script:fx_exit = 1',
      '} else { $script:fx_exit = 0 }',
    ].join('\n');
  }
  for (const w of cmd.args) {
    const lit = literalOfWord(w);
    if (lit !== null && (lit.startsWith('-') || lit === '--')) {
      return (
        "[Console]::Error.WriteLine('fauxnix: local options and namerefs (local -n/-a/-i/-x) are not supported; use plain local NAME[=value]. declare -g is not supported.'); $script:fx_exit = 1"
      );
    }
  }
  const lines = ['$script:fx_exit = 0', '$fx_lbad = $false'];
  for (const w of cmd.args) {
    const sp = splitLocalAssign(w);
    if (!sp || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(sp.name)) {
      const shown = literalOfWord(w) ?? wordToString(w);
      lines.push(
        '[Console]::Error.WriteLine(' + psStr("bash: local: `" + shown + "': not a valid identifier") + ')',
      );
      lines.push('$fx_lbad = $true');
      continue;
    }
    if (sp.value === null) {
      lines.push('fx-local ' + psStr(sp.name) + " $false ''");
    } else {
      const val = sp.value.length === 0 ? "''" : exprOfWord(sp.value, { preserveCmdSub: true });
      lines.push('fx-local ' + psStr(sp.name) + ' $true (' + val + ')');
    }
    lines.push('if ($script:fx_exit -ne 0) { $fx_lbad = $true }');
  }
  lines.push('if ($fx_lbad) { $script:fx_exit = 1 }');
  return lines.join('\n');
}

function returnLeave(inPipe: boolean, inCsub: boolean): string {
  if (inPipe) return 'return';
  if (inCsub) return '$script:fx_csub_stop = $true';
  return "throw 'FAUXNIX_RETURN'";
}

/** Status assignment for `return` / `return N` while a function is active. */
function returnStatusStmt(arg: Word | undefined, inPipe: boolean): string {
  if (!arg) {
    if (inPipe) return '$script:fx_exit = 0';
    return 'try { $script:fx_exit = [int]$fx_prev } catch { $script:fx_exit = 0 }';
  }
  const lit = literalOfWord(arg);
  if (lit !== null && /^-?\d+$/.test(lit)) {
    let n = parseInt(lit, 10) % 256;
    if (n < 0) n += 256;
    return '$script:fx_exit = ' + String(n);
  }
  if (lit !== null) {
    return (
      '[Console]::Error.WriteLine(' +
      psStr('bash: return: ' + lit + ': numeric argument required') +
      '); $script:fx_exit = 2'
    );
  }
  return [
    '$fx_ret = ' + exprOfWord(arg),
    "if ($fx_ret -notmatch '^-?[0-9]+$') { [Console]::Error.WriteLine('bash: return: ' + [string]$fx_ret + ': numeric argument required'); $script:fx_exit = 2 }",
    'else { $fx_rn = [int]$fx_ret % 256; if ($fx_rn -lt 0) { $fx_rn += 256 }; $script:fx_exit = $fx_rn }',
  ].join('\n');
}

function translateReturn(cmd: SimpleCommand): string {
  const inFn = fnDepth > 0;
  const inCsub = csubDepth > 0 && pipelineDepth === 0;
  const inPipeAny = pipelineDepth > 0;
  if (!inFn) {
    return (
      '[Console]::Error.WriteLine(' +
      psStr("bash: return: can only `return' from a function or sourced script") +
      '); $script:fx_exit = 2'
    );
  }
  // A pipeline stage is its own subshell, even inside $(...). Prefer that
  // over exiting the whole substitution or the function.
  if (cmd.args.length > 1) {
    return (
      "[Console]::Error.WriteLine('bash: return: too many arguments'); $script:fx_exit = 1\n" +
      returnLeave(inPipeAny, !inPipeAny && inCsub)
    );
  }
  const status = returnStatusStmt(cmd.args[0], inPipeAny);
  if (inPipeAny) return status + '\nreturn';
  if (inCsub) return status + '\n$script:fx_csub_stop = $true';
  return status + "\nthrow 'FAUXNIX_RETURN'";
}

function translateFunction(cmd: FunctionCommand, translation: TranslationContext): string {
  const psName = bashFnPsName(cmd.name);
  const key = psStr(cmd.name);
  fnDepth++;
  let body: string;
  try {
    body = translateListInline(cmd.body, translation);
  } finally {
    fnDepth--;
  }
  const indented = body
    .split('\n')
    .map((l) => (l ? '  ' + l : l))
    .join('\n');
  return [
    'if ($null -eq $global:fx_fnmap) {',
    '  $global:fx_fnmap = [System.Collections.Generic.Dictionary[string,string]]::new([System.StringComparer]::Ordinal)',
    '}',
    '$global:fx_fnmap[' + key + "] = '" + psName + "'",
    'function global:' + psName + ' {',
    indented,
    '}',
    '$script:fx_exit = 0',
  ].join('\n');
}

function withLoopBody<T>(emit: () => T): T {
  loopDepth++;
  try {
    return emit();
  } finally {
    loopDepth--;
  }
}

function isLoopControl(c: SimpleCommand): boolean {
  if (c.assignments.length > 0 || c.redirects.length > 0 || c.name === null) return false;
  const n = wordToString(c.name);
  return n === 'break' || n === 'continue';
}

/**
 * `break` / `continue` map to PowerShell loop flow with bash's status-0
 * semantics (`false; break` leaves the loop at 0). Bare and `break 1` are
 * supported; deeper N, pipelines, and top-level use fail loud — bash's own
 * top-level message is a non-fatal diagnostic, but silently aborting the
 * whole PowerShell script would be worse.
 */
function translateLoopControl(c: SimpleCommand, inPipeline: boolean): string {
  const name = wordToString(c.name!);
  const argText = c.args.length === 0 ? '' : wordToString(c.args[0]!);
  if (c.args.length > 1 || (c.args.length === 1 && argText !== '1')) {
    throw new FauxnixParseError(
      `fauxnix: ${name} ${argText}: breaking more than one loop level is not supported yet`,
    );
  }
  if (inPipeline) {
    throw new FauxnixParseError(`fauxnix: ${name} in a pipeline is not supported yet`);
  }
  if (loopDepth === 0) {
    return (
      "[Console]::Error.WriteLine('bash: " +
      name +
      ": only meaningful in a for, while, or until loop'); $script:fx_exit = 0"
    );
  }
  return '$script:fx_exit = 0\n' + name;
}

export function translatePipelineBody(p: {
  commands: ShellCommand[];
}, translation: TranslationContext = EXECUTE_TRANSLATION): PipelineParts {
  if (translation.mode === 'pure') {
    for (const command of p.commands) assertPureShellCommand(command);
  }
  // Last-stage output fds are applied by Node. On an earlier stage they would
  // be prepared but not owned by that stage, so output would still reach the
  // wrong destination. Fail loud until routed in-stage fds land (#157).
  rejectNonLastFdRedirects(p.commands);
  // Every pipeline stage needs its own status slot. Handlers deliberately use
  // `$script:fx_exit` because their helper functions run in child scopes; in a
  // pipeline that shared flag lets an earlier failure leak into a successful
  // last stage. Reserve the wrapper id before translating bodies so nested
  // command substitutions cannot reuse it.
  const pipelineId = p.commands.length > 1 ? pipelineSeq++ : -1;
  const bodies: string[] = [];
  const piped = p.commands.length > 1;
  if (piped) pipelineDepth++;
  try {
  for (let i = 0; i < p.commands.length; i++) {
    const c = p.commands[i];
    const hasStdin = i > 0 || c.redirects.some((r) => r.op === '<' || r.op === '<<');
    let position: PipelineCtx['position'] =
      i === 0 ? 'first' : i === p.commands.length - 1 ? 'last' : 'middle';
    if (translation.stagePosition && i === p.commands.length - 1) {
      position = translation.stagePosition;
    }
    if (c.kind === 'If') bodies.push(translateIf(c, translation));
    else if (c.kind === 'For') bodies.push(translateFor(c, translation));
    else if (c.kind === 'While') {
      if (i > 0) bodies.push(translateWhileReadPipe(c, translation));
      else bodies.push(translateWhile(c, translation));
    }
    else if (c.kind === 'Case') bodies.push(translateCase(c, translation));
    else if (c.kind === 'Function') bodies.push(translateFunction(c, translation));
    else if (isLoopControl(c)) bodies.push(translateLoopControl(c, p.commands.length > 1));
    else bodies.push(translateSimple(c, position, hasStdin, translation));
  }
  } finally {
    if (piped) pipelineDepth--;
  }

  if (bodies.length === 1) {
    return { defs: '', call: '(& {\n' + bodies[0] + '\n})' };
  }

  const names: string[] = [];
  const defs: string[] = [];
  const statusVar = '$fx_pipe_status' + pipelineId;
  for (let i = 0; i < bodies.length; i++) {
    const name = '__fx_s' + stageSeq++;
    names.push(name);
    const isolatedBody = bodies[i].split('$script:fx_exit').join(statusVar + '[' + i + ']');
    const indented = isolatedBody
      .split('\n')
      .map((l) => (l ? '  ' + l : l))
      .join('\n');
    defs.push('function ' + name + ' {\n' + indented + '\n}');
  }
  const pipelineName = '__fx_p' + pipelineId;
  const statuses = bodies.map(() => '0').join(', ');
  const stageStdin = p.commands.map((c) => stdinTarget(c));
  const middleStdin = stageStdin.some((t, i) => i > 0 && t !== null);
  let pipelineInner: string;
  if (middleStdin) {
    // A non-first `< file` replaces the pipe as that stage's stdin. Run
    // earlier stages anyway (they may have side effects) but do not feed
    // their stream into the redirected stage.
    const seq: string[] = ['    $fx_cur = @($input)'];
    for (let i = 0; i < names.length; i++) {
      if (stageStdin[i] && i > 0) seq.push('    $fx_cur = ' + stdinReadExpr(stageStdin[i]!));
      if (i === names.length - 1) seq.push('    $fx_cur | ' + names[i]);
      else seq.push('    $fx_cur = @($fx_cur | ' + names[i] + ')');
    }
    pipelineInner = seq.join('\n');
  } else {
    pipelineInner =
      '    $input | ' + names.join(' | ');
  }
  defs.push(
    [
      'function ' + pipelineName + ' {',
      '  ' + statusVar + ' = @(' + statuses + ')',
      '  try {',
      // The wrapper forwards redirect input to stage zero. With no input,
      // PowerShell still invokes a regular function once, which preserves the
      // existing no-stdin pipeline behavior on Windows PowerShell 5.1.
      pipelineInner,
      '  } finally {',
      // Bash defaults to pipefail off: only the last stage controls the list
      // status used by a following && / || segment.
      '    $script:fx_exit = [int]' + statusVar + '[' + (bodies.length - 1) + ']',
      '  }',
      '}',
    ].join('\n'),
  );
  return { defs: defs.join('\n'), call: pipelineName };
}

/* ------------------------------------------------------------------ */
/* Full translation with executor wrapper                              */
/* ------------------------------------------------------------------ */

export interface SegmentPlan {
  op: ';' | '&&' | '||';
  /** Spawn-mode wrapScript (`translate` output for a one-shot PowerShell process). */
  script: string;
  /** Pipeline body before wrapScript — executor host mode re-wraps this. */
  body: string;
  /** Every stage's redirects, in source order — executor prep (open/fail). */
  redirects: Redirect[];
  /** Last-stage redirects — captured stdout/stderr apply / >/dev/null. */
  outputRedirects: Redirect[];
  /** First-stage `<` only — FAUXNIX_STDIN_FILE feed. */
  stdinRedirects: Redirect[];
  /** `cmd &` — body is a launcher; the pipeline runs in its own process. */
  background?: boolean;
}

/**
 * One unquoted heredoc body line as a PS string expression. The line is
 * re-parsed as the interior of a double-quoted word (sentinel-shielding any
 * embedded `"`), which is exactly bash's heredoc expansion context: $var,
 * ${...}, $(cmd) expand; whitespace and quotes are literal; no word
 * splitting. Shapes we cannot reproduce exactly fail loud instead.
 */
function heredocLineExpr(line: string): string {
  // Backticks always mean command substitution in an unquoted heredoc body,
  // with or without $ — reject before the literal fast path can swallow them.
  if (line.includes('`')) {
    throw new FauxnixParseError(
      'fauxnix: backticks in an expanding heredoc body are not supported; quote the delimiter (<<\'EOF\') for literal text',
    );
  }
  if (!line.includes('$')) return psStr(line);
  if (line.includes('<<')) {
    throw new FauxnixParseError(
      "fauxnix: '<<' inside an expanding heredoc body is not supported; quote the delimiter (<<'EOF') so the body stays literal",
    );
  }
  if (/\\[$`\\]/.test(line)) {
    throw new FauxnixParseError(
      'fauxnix: backslash escapes in an expanding heredoc body are not supported; quote the delimiter (<<\'EOF\') for literal text',
    );
  }
  const SENT = '\x01';
  const shielded = line.replace(/"/g, SENT);
  const toks = tokenize('"' + shielded + '"');
  const word = toks.find((t) => t.type === 'WORD' && t.parts && t.parts.length);
  // tokenize('"..."') yields ONE DoubleQuoted part whose .parts are the
  // interior — that interior is the heredoc line's expansion context.
  const raw = word && word.parts ? word.parts : [];
  const parts = raw.flatMap((p) => (p.kind === 'DoubleQuoted' ? p.parts : [p]));
  const restored = parts.map((p) =>
    p.kind === 'Text' ? { ...p, text: p.text.split(SENT).join('"') } : p,
  );
  return exprOfWord(restored);
}

/**
 * Last-stage redirects of a background command, as PS redirection operators
 * appended to the child script's pipeline call (`> 'log' 2>&1`). PS supports
 * the same operator spellings we need.
 */

/** The whole heredoc body as one PS string expression (newlines joined in). */
function heredocBodyExpr(red: Redirect): string {
  const raw = red.heredocBody ?? '';
  if (raw === '') return "''";
  const trailingNl = raw.endsWith('\n');
  const lines = (trailingNl ? raw.slice(0, -1) : raw).split('\n');
  const exprs = lines.map((l) => (red.heredocQuoted ? psStr(l) : heredocLineExpr(l)));
  const NL = ' + [string][char]10 + ';
  return exprs.join(NL) + (trailingNl ? ' + [string][char]10' : '');
}

export function translateCommandList(
  list: CommandList,
  translation: TranslationContext = EXECUTE_TRANSLATION,
): SegmentPlan[] {
  const plans: SegmentPlan[] = [];
  for (const seg of list.segments) {
    const cmds = seg.pipeline.commands;
    const redirects: Redirect[] = [];
    for (const c of cmds) redirects.push(...c.redirects);
    const outputRedirects = cmds.length ? cmds[cmds.length - 1].redirects.slice() : [];
    const stdinRedirects = cmds.length
      ? cmds[0].redirects.filter((r) => r.op === '<')
      : [];
    const heredocRedirects = cmds.length
      ? cmds[0].redirects.filter((r) => r.op === '<<')
      : [];
    if (heredocRedirects.length && stdinRedirects.length) {
      throw new FauxnixParseError(
        'fauxnix: combining < file with a heredoc is not supported; use one stdin source',
      );
    }
    const { defs, call } = translatePipelineBody(seg.pipeline, translation);
    if (seg.background && cmds.some((c) => c.kind === 'Function')) {
      throw new FauxnixParseError(
        'fauxnix: defining a function in the background is not supported; define it in the foreground',
      );
    }
    if (seg.background && (heredocRedirects.length || stdinRedirects.length)) {
      throw new FauxnixParseError(
        'fauxnix: a background command (cmd &) has no stdin; drop the heredoc/< feed or run in the foreground',
      );
    }
    if (seg.background && outputRedirects.some((r) => r.op !== '2>&1' && r.op !== '1>&2')) {
      throw new FauxnixParseError(
        'fauxnix: output redirection with & is not supported yet (PS 5.1 encodings would diverge from bash-written files); use a foreground run or wait for redirect encoding parity',
      );
    }
    let body = defs ? defs + '\n' + call : call;
    // First-stage `< file` feeds stage zero via FAUXNIX_STDIN_FILE.
    // Later-stage `<` is owned inside the pipeline body, not this wrapper.
    if (stdinRedirects.length) {
      // `& { ... }` (no parens) so the scriptblock can be a non-first
      // pipeline element receiving the fed lines.
      const pipeCall = call.startsWith('(& {') ? call.slice(1, -1) : call;
      body =
        (defs ? defs + '\n' : '') +
        'if ($env:FAUXNIX_STDIN_FILE) { fx-readlines $env:FAUXNIX_STDIN_FILE | ' +
        pipeCall +
        ' } else { ' +
        call +
        ' }';
    }
    // Heredoc: the body is piped into stage zero as one string object, so
    // byte-exact consumers (cat/md5sum) see the raw text while line-based
    // consumers reconstruct lines from it — identical to the `<` feed.
    if (heredocRedirects.length) {
      const heredoc = heredocRedirects[heredocRedirects.length - 1]!;
      const pipeCall = call.startsWith('(& {') ? call.slice(1, -1) : call;
      body = (defs ? defs + '\n' : '') + '(' + heredocBodyExpr(heredoc) + ') | ' + pipeCall;
    }
    // `cmd &` — the whole pipeline runs asynchronously in its own PowerShell
    // process. The launcher registers the PID in the session env so `$!` and
    // `wait` work across segments; the child writes its exit code to a
    // session-state file (a separate process cannot read another's exit
    // code), and unredirected output is captured to session temp, never shown.
    if (seg.background) {
      const childScript = [
        // minimal preamble the pipeline body expects from the wrapper:
        // without $script:fx_exit pre-initialized, guards like
        // `if ($script:fx_exit -eq 0) { Start-Sleep ... }` silently skip
        '$script:fx_exit = 0',
        '$fx_prev = 0',
        defs ?? '',
        call,
        // derive our own code file from $PID — the launcher derives the same
        // path from the process object it started
        '$fx_bgcode = Join-Path (Split-Path -Parent $env:FAUXNIX_CWD_FILE) ((\'bg\' + $PID) + \'.code\')',
        'try { [IO.File]::WriteAllText($fx_bgcode, [string]$script:fx_exit) } catch {}',
        'exit $script:fx_exit',
      ]
        .filter((s) => s !== '')
        .join('\n');
      const encoded = Buffer.from(childScript, 'utf16le').toString('base64');
      body = [
        '$fx_bgdir = Split-Path -Parent $env:FAUXNIX_CWD_FILE',
        '$fx_bgps = (Get-Process -Id $PID).Path',
        '$fx_bgp = $null',
        // No -RedirectStandard*: redirected children die with the parent
        // console on PS 5.1. -WindowStyle Hidden gives the child its own
        // hidden console — unredirected output goes there and is discarded
        // (documented deviation: redirect explicitly inside the command),
        // and the host's stdout protocol stays untouched.
        'try { $fx_bgp = Start-Process -FilePath $fx_bgps -ArgumentList @(\'-NoProfile\',\'-NonInteractive\',\'-ExecutionPolicy\',\'Bypass\',\'-EncodedCommand\',\'' + encoded + '\') -PassThru -WindowStyle Hidden } catch { [Console]::Error.WriteLine(\'fauxnix: background launch failed: \' + $_.Exception.Message) }',
        'if ($null -eq $fx_bgp) { $script:fx_exit = 1 }',
        'else {',
        '  $fx_bgcode = Join-Path $fx_bgdir ((\'bg\' + [string]$fx_bgp.Id) + \'.code\')',
        // [string] first: PS `int + string` tries numeric addition and throws
        '  $env:FAUXNIX_BG_JOBS = ((@($env:FAUXNIX_BG_JOBS -split \';\' | Where-Object { $_ -ne \'\' }) + ([string]$fx_bgp.Id + \'=\' + $fx_bgcode)) -join \';\')',
        '  $env:FAUXNIX_BG_LAST = [string]$fx_bgp.Id',
        '  $script:fx_exit = 0',
        '}',
      ].join('\n');
      plans.push({
        op: seg.op,
        script: wrapScript(body),
        body,
        // the child owns its redirects; the launcher prints nothing
        redirects: [],
        outputRedirects: [],
        stdinRedirects: [],
        background: true,
      });
      continue;
    }
    plans.push({
      op: seg.op,
      script: wrapScript(body),
      body,
      redirects,
      outputRedirects,
      stdinRedirects,
    });
  }
  return plans;
}

const WRAP_HELPER_ORDER = [
  'fx-readlines',
  'fx-csub',
  'fx-svenc',
  'fx-svdec',
  'fx-posload',
  'fx-posset',
  'fx-posget',
  'fx-posshift',
  'fx-arrload',
  'fx-scalar0',
  'fx-ifs1',
  'fx-arrdrop',
  'fx-arrhas',
  'fx-arrpackget',
  'fx-arrpackset',
  'fx-arrput',
  'fx-arrclr',
  'fx-subget',
  'fx-subgetu',
  'fx-arrslice',
  'fx-casematch',
  'fx-subst',
  'fx-strip',
  'fx-casemap',
  'fx-slice',
  'fx-winargv',
  'fx-cmdargv',
  'fx-native',
  'fx-posix',
  'fx-varsnap',
  'fx-varset',
  'fx-varunset',
  'fx-varrestore',
  'fx-pospush',
  'fx-pospop',
  'fx-local',
  'fx-fncall',
] as const;

type WrapHelper = (typeof WRAP_HELPER_ORDER)[number];

const WRAP_HELPER_DEPS: Record<WrapHelper, WrapHelper[]> = {
  'fx-readlines': [],
  'fx-csub': [],
  'fx-svenc': [],
  'fx-svdec': [],
  'fx-posload': ['fx-svdec'],
  'fx-posset': ['fx-svenc'],
  'fx-posget': ['fx-posload'],
  'fx-posshift': ['fx-posload', 'fx-posset'],
  'fx-arrload': ['fx-scalar0', 'fx-svdec'],
  'fx-scalar0': ['fx-svdec'],
  'fx-ifs1': ['fx-scalar0'],
  'fx-arrdrop': [],
  'fx-arrhas': [],
  'fx-arrpackget': [],
  'fx-arrpackset': ['fx-arrdrop'],
  'fx-arrput': ['fx-arrdrop', 'fx-svenc'],
  'fx-arrclr': ['fx-arrdrop'],
  'fx-subget': ['fx-arrload', 'fx-ifs1'],
  'fx-subgetu': ['fx-arrload'],
  'fx-arrslice': ['fx-arrload'],
  'fx-casematch': [],
  'fx-subst': [],
  'fx-strip': [],
  'fx-casemap': [],
  'fx-slice': [],
  'fx-winargv': [],
  'fx-cmdargv': ['fx-winargv'],
  'fx-native': ['fx-cmdargv'],
  'fx-posix': [],
  'fx-varsnap': ['fx-arrpackget'],
  'fx-varset': ['fx-arrdrop', 'fx-svenc'],
  'fx-varunset': ['fx-arrdrop'],
  'fx-varrestore': ['fx-arrpackset'],
  'fx-pospush': ['fx-svenc', 'fx-posset'],
  'fx-pospop': ['fx-svdec'],
  'fx-local': ['fx-varsnap', 'fx-varset', 'fx-varunset'],
  'fx-fncall': ['fx-pospush', 'fx-pospop', 'fx-varrestore'],
};

/** Helpers the body calls that wrapScript still has to emit (not already defined there). */
function wrapHelpersNeeded(body: string): Set<WrapHelper> {
  const defined = new Set<string>();
  const defRe = /function\s+(fx-[A-Za-z0-9]+)/g;
  let m: RegExpExecArray | null;
  while ((m = defRe.exec(body))) defined.add(m[1]);
  const seeds: WrapHelper[] = [];
  const callRe = /\b(fx-[A-Za-z0-9]+)\b/g;
  while ((m = callRe.exec(body))) {
    const n = m[1];
    if (!defined.has(n) && n in WRAP_HELPER_DEPS) seeds.push(n as WrapHelper);
  }
  const needed = new Set<WrapHelper>();
  const stack = seeds.slice();
  while (stack.length) {
    const n = stack.pop()!;
    if (needed.has(n) || defined.has(n)) continue;
    needed.add(n);
    for (const d of WRAP_HELPER_DEPS[n]) stack.push(d);
  }
  return needed;
}

export type WrapMode = 'spawn' | 'host';

export interface WrapScriptOptions {
  /** spawn (default): one-shot process, `exit` at the end. host: no `exit`, no helper re-emit. */
  mode?: WrapMode;
}

function wrapEncodingPreamble(): string[] {
  return [
    '$ErrorActionPreference = "Continue"',
    "$ProgressPreference = 'SilentlyContinue'",
    // single console-encoding knob in PS 5.1: ansi mode decodes GBK-native
    // admin tools correctly, utf8 mode decodes UTF-8-native dev tools
    // (see encoding.ts — file reads sniff per file and are always right)
    "if ($env:FAUXNIX_NATIVE_ENCODING -eq 'ansi') {",
    "  try { [Console]::OutputEncoding = [System.Text.Encoding]::GetEncoding(936) } catch {}",
    '} else {',
    '  try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}',
    '  try { chcp 65001 > $null } catch {}',
    '}',
    '$OutputEncoding = [System.Text.Encoding]::UTF8',
  ];
}

function wrapCwdPreamble(): string[] {
  return [
    '$script:fx_exit = 0',
    '$fx_prev = 0',
    'if ($env:FAUXNIX_PREV_EXIT) { try { $fx_prev = [int]$env:FAUXNIX_PREV_EXIT } catch { $fx_prev = 0 } }',
    'if ($env:FAUXNIX_CWD -and (Get-Location).ProviderPath -cne $env:FAUXNIX_CWD) { try { Set-Location -LiteralPath $env:FAUXNIX_CWD } catch {} }',
    // capture AFTER the session cwd is applied — OLDPWD must refer to the
    // shell's previous directory, not the host process' startup directory
    '$fx_oldcwd = (Get-Location).ProviderPath',
    // .NET APIs (ReadAllBytes & friends) resolve relative paths against the
    // process working directory, NOT the PS location — keep them in sync.
    'try { if ([Environment]::CurrentDirectory -cne $fx_oldcwd) { [Environment]::CurrentDirectory = $fx_oldcwd } } catch {}',
  ];
}

function wrapBodyAndPersist(body: string, exitProcess: boolean): string[] {
  const lines = [
    'try {',
    ...body.split('\n').map((l) => '  ' + l),
    '} catch [System.Management.Automation.CommandNotFoundException] {',
    "  [Console]::Error.WriteLine('bash: ' + $_.Exception.TargetName + ': command not found')",
    '  $script:fx_exit = 127',
    '} catch {',
    '  [Console]::Error.WriteLine(($_.Exception.Message).Split("`n")[0])',
    '  $script:fx_exit = 1',
    '}',
    '# persist session cwd and environment for the next segment',
    ...(exitProcess ? [
      'try { [IO.File]::WriteAllText($env:FAUXNIX_CWD_FILE, (Get-Location).Path) } catch {}',
    ] : [
      'try { [FauxnixSessionState]::SaveCwd($env:FAUXNIX_CWD_FILE, (Get-Location).Path) } catch {}',
    ]),
    'if ((Get-Location).Path -ne $fx_oldcwd) { $env:FAUXNIX_OLDPWD = $fx_oldcwd }',
    'try {',
    ...(exitProcess ? [
      '  $envObj = @{}',
      '  Get-ChildItem Env: | ForEach-Object { $envObj[$_.Name] = $_.Value }',
      '  [IO.File]::WriteAllText($env:FAUXNIX_ENV_FILE, (ConvertTo-Json $envObj -Compress))',
    ] : [
      '  [FauxnixSessionState]::SaveEnvironment($env:FAUXNIX_ENV_FILE)',
    ]),
    '} catch {}',
  ];
  if (exitProcess) lines.push('exit $script:fx_exit');
  return lines;
}

/**
 * Wrap a pipeline body with the Fauxnix executor contract:
 * UTF-8 everywhere, bash-style exit codes, cwd/env persistence channels.
 * Spawn mode emits only the fx- helpers the body actually calls. Host mode
 * assumes the resident process already loaded the catalog and must not `exit`.
 */
export function wrapScript(body: string, opts: WrapScriptOptions = {}): string {
  const mode = opts.mode ?? 'spawn';
  body = injectArithHelpers(body);
  const needed = mode === 'host' ? new Set<WrapHelper>() : wrapHelpersNeeded(body);
  const lines =
    mode === 'host'
      ? wrapCwdPreamble()
      : [...wrapEncodingPreamble(), ...wrapCwdPreamble()];
  const helpers: Record<WrapHelper, string[]> = {
    'fx-readlines': [
      'function fx-readlines($p) {',
      '  $b = [IO.File]::ReadAllBytes($p)',
      '  $t = $null',
      '  try { $t = (New-Object System.Text.UTF8Encoding($false, $true)).GetString($b) } catch {}',
      "  if ($null -eq $t) { try { $t = [System.Text.Encoding]::GetEncoding(936).GetString($b) } catch { $t = [System.Text.Encoding]::ASCII.GetString($b) } }",
      '  $t = $t -replace "`r`n", "`n"',
      '  $t = $t -replace "`r", "`n"',
      '  $parts = @($t.Split("`n"))',
      "  if ($parts.Count -eq 1 -and $parts[0] -eq '') { return @() }",
      "  if ($parts[$parts.Count - 1] -eq '') { $parts = $parts[0..($parts.Count - 2)] }",
      '  return $parts',
      '}',
    ],
    'fx-csub': [
      'function fx-csub([scriptblock]$b) {',
      '  $fx_prevcs = $script:fx_csub',
      '  $script:fx_csub = $true',
      '  try { $fx_o = @(& $b | ForEach-Object { [string]$_ }) }',
      '  finally { $script:fx_csub = $fx_prevcs }',
      // Line items (no trailing NL) get a NL between them. Chunks that
      // already end in NL concatenate, so $(echo a; echo b) is a\nb.
      "  $fx_s = ''",
      '  foreach ($fx_x in $fx_o) {',
      '    $fx_t = [string]$fx_x',
      '    if ($fx_s.Length -gt 0 -and $fx_s[$fx_s.Length - 1] -ne [char]10) {',
      '      $fx_s += [string][char]10',
      '    }',
      '    $fx_s += $fx_t',
      '  }',
      '  while ($fx_s.Length -gt 0 -and $fx_s[$fx_s.Length - 1] -eq [char]10) {',
      '    $fx_s = $fx_s.Substring(0, $fx_s.Length - 1)',
      '  }',
      '  return $fx_s',
      '}',
    ],
    'fx-svenc': [
      'function fx-svenc($s) {',
      '  return ([string]$s).Replace([string][char]92, ([string][char]92 + [string][char]92)).Replace([string][char]13, ([string][char]92 + [char]114)).Replace([string][char]10, ([string][char]92 + [char]110))',
      '}',
    ],
    'fx-svdec': [
      'function fx-svdec($s, $positional = $false) {',
      '  $s = [string]$s',
      '  $sb = New-Object System.Text.StringBuilder',
      '  $i = 0',
      '  while ($i -lt $s.Length) {',
      '    $c = $s[$i]',
      '    if ($c -eq [char]92 -and ($i + 1) -lt $s.Length) {',
      '      $n2 = $s[$i + 1]',
      '      if ($n2 -eq [char]110) { [void]$sb.Append([char]10); $i += 2; continue }',
      '      if ($n2 -eq [char]114) { [void]$sb.Append([char]13); $i += 2; continue }',
      '      if ($positional -and $n2 -eq [char]115) { [void]$sb.Append([char]30); $i += 2; continue }',
      '      if ($n2 -eq [char]92) { [void]$sb.Append([char]92); $i += 2; continue }',
      '    }',
      '    [void]$sb.Append($c)',
      '    $i++',
      '  }',
      '  return [string]$sb',
      '}',
    ],
    'fx-posload': [
      'function fx-posload {',
      '  if ([string]::IsNullOrEmpty($env:FAUXNIX_POS)) { return @() }',
      '  foreach ($el in $env:FAUXNIX_POS.Split([char]30)) {',
      '    if ($el.IndexOf([char]92) -lt 0) { $el }',
      "    elseif ($el.Equals('\\e')) { '' }",
      '    else { fx-svdec $el $true }',
      '  }',
      '}',
    ],
    'fx-posset': [
      'function fx-posset($vals) {',
      '  if ($null -eq $vals) { $vals = @() }',
      '  $vals = @($vals)',
      '  if ($vals.Count -eq 0) { $env:FAUXNIX_POS = \'\'; return }',
      // #315: fx-svenc doubles literal backslashes before we reserve \e and \s.
      '  $encs = foreach ($v in $vals) {',
      "    if ([string]::IsNullOrEmpty([string]$v)) { '\\e' }",
      "    else { (fx-svenc $v).Replace([string][char]30, '\\s') }",
      '  }',
      '  $env:FAUXNIX_POS = ($encs -join [string][char]30)',
      '}',
    ],
    'fx-posget': [
      'function fx-posget($i) {',
      '  $arr = @(fx-posload)',
      '  $n = 0',
      '  if (-not [int]::TryParse([string]$i, [ref]$n)) { return \'\' }',
      '  if ($n -lt 1 -or $n -gt $arr.Count) { return \'\' }',
      '  return [string]$arr[$n - 1]',
      '}',
    ],
    'fx-posshift': [
      'function fx-posshift($n) {',
      '  $arr = @(fx-posload)',
      '  $i = 1',
      '  if ($null -ne $n -and [string]$n -ne \'\') {',
      '    $parsed = 0',
      '    if (-not [int]::TryParse([string]$n, [ref]$parsed)) {',
      '      [Console]::Error.WriteLine(\'bash: shift: \' + [string]$n + \': numeric argument required\')',
      '      $script:fx_exit = 1',
      '      return',
      '    }',
      '    $i = $parsed',
      '  }',
      '  if ($i -lt 0 -or $i -gt $arr.Count) { $script:fx_exit = 1; return }',
      '  if ($i -eq 0) { return }',
      '  if ($i -eq $arr.Count) { fx-posset @(); return }',
      '  $new = @($arr[$i..($arr.Count - 1)])',
      '  fx-posset $new',
      '}',
    ],
    'fx-arrload': [
      'function fx-arrload($n) {',
      '  $n = [string]$n',
      '  foreach ($fx_pair in @($env:FAUXNIX_ARRS -split [string][char]10)) {',
      '    $fx_eq = $fx_pair.IndexOf([char]61)',
      '    if ($fx_eq -lt 1) { continue }',
      '    if ($fx_pair.Substring(0, $fx_eq) -cne $n) { continue }',
      '    $pay = $fx_pair.Substring($fx_eq + 1)',
      '    if ($pay.Length -eq 1 -and $pay[0] -eq [char]1) { return @() }',
      '    $out = @()',
      '    foreach ($el in @($pay -split [string][char]30)) { $out += ,(fx-svdec $el) }',
      '    return $out',
      '  }',
      '  $s0 = fx-scalar0 $n',
      '  if ($null -eq $s0) { return @() }',
      '  return @([string]$s0)',
      '}',
    ],
    'fx-scalar0': [
      'function fx-scalar0($n) {',
      '  $n = [string]$n',
      "  if (@($env:FAUXNIX_UNSETVARS -split ';' | Where-Object { $_ -ceq $n }).Count -gt 0) { return $null }",
      '  foreach ($fx_pair in @($env:FAUXNIX_SETVALS -split [string][char]10)) {',
      '    $fx_eq = $fx_pair.IndexOf([char]61)',
      '    if ($fx_eq -lt 1) { continue }',
      '    if ($fx_pair.Substring(0, $fx_eq) -ceq $n) { return (fx-svdec $fx_pair.Substring($fx_eq + 1)) }',
      '  }',
      // Inherited HOME (Git Bash hosts) first; bare-Windows fallback is the
      // profile, like a bash login shell seeding HOME from passwd (#255).
      "  if ($n -ceq 'HOME') { return $(if ($env:HOME) { [string]$env:HOME } else { [string]$HOME }) }",
      "  if ($n -ceq 'PWD') { return fx-posix([string]$PWD.Path) }",
      "  if ($n -ceq 'USER' -or $n -ceq 'LOGNAME') { return [string]$env:USERNAME }",
      "  if ($n -ceq 'PATH') { return [string]$env:PATH }",
      "  if ($n -ceq 'SHELL') { return 'powershell' }",
      "  if ($n -ceq 'TERM') { return 'xterm-256color' }",
      "  if ($n -ceq 'OLDPWD') { return $(if ($env:FAUXNIX_OLDPWD) { fx-posix([string]$env:FAUXNIX_OLDPWD) } else { $null }) }",
      "  if ($n -ceq 'HOSTNAME') { return [string]$env:COMPUTERNAME }",
      // .NET read, not the Env: provider: on PS7 the provider view lags
      // behind [Environment]::SetEnvironmentVariable removals (#297 fix),
      // resurrecting unset names as set-but-empty. Enumerate keys with a
      // case-sensitive compare: bash names are case-sensitive and the .NET
      // getter itself is not.
      '  $fx_net = [Environment]::GetEnvironmentVariables()',
      '  foreach ($fx_k in @($fx_net.Keys)) { if ([string]$fx_k -ceq $n) { return [string]$fx_net[$fx_k] } }',
      '  return $null',
      '}',
    ],
    'fx-ifs1': [
      'function fx-ifs1 {',
      "  $s = fx-scalar0 'IFS'",
      "  if ($null -eq $s) { return ' ' }",
      "  if ([string]$s -eq '') { return '' }",
      '  return [string]$s[0]',
      '}',
    ],
    'fx-arrdrop': [
      'function fx-arrdrop($n) {',
      '  $n = [string]$n',
      '  $fx_sm = @()',
      '  foreach ($fx_pair in @($env:FAUXNIX_ARRS -split [string][char]10)) {',
      '    $fx_eq = $fx_pair.IndexOf([char]61)',
      '    if ($fx_eq -lt 1) { continue }',
      '    if ($fx_pair.Substring(0, $fx_eq) -cne $n) { $fx_sm += $fx_pair }',
      '  }',
      '  $env:FAUXNIX_ARRS = ($fx_sm -join [string][char]10)',
      '}',
    ],
    'fx-arrhas': [
      'function fx-arrhas($n) {',
      '  $n = [string]$n',
      '  foreach ($fx_pair in @($env:FAUXNIX_ARRS -split [string][char]10)) {',
      '    $fx_eq = $fx_pair.IndexOf([char]61)',
      '    if ($fx_eq -lt 1) { continue }',
      '    if ($fx_pair.Substring(0, $fx_eq) -ceq $n) { return $true }',
      '  }',
      '  return $false',
      '}',
    ],
    'fx-arrpackget': [
      'function fx-arrpackget($n) {',
      '  $n = [string]$n',
      '  foreach ($fx_pair in @($env:FAUXNIX_ARRS -split [string][char]10)) {',
      '    $fx_eq = $fx_pair.IndexOf([char]61)',
      '    if ($fx_eq -lt 1) { continue }',
      '    if ($fx_pair.Substring(0, $fx_eq) -ceq $n) { return $fx_pair.Substring($fx_eq + 1) }',
      '  }',
      '  return $null',
      '}',
    ],
    'fx-arrpackset': [
      'function fx-arrpackset($n, $pay) {',
      '  fx-arrdrop $n',
      '  if ($null -eq $pay) { return }',
      "  $env:FAUXNIX_ARRS = ((@($env:FAUXNIX_ARRS -split [string][char]10 | Where-Object { $_ -ne '' }) + ([string]$n + [string][char]61 + [string]$pay)) -join [string][char]10)",
      '}',
    ],
    'fx-arrput': [
      'function fx-arrput($n, $vals) {',
      '  $n = [string]$n',
      '  if ($null -eq $vals) { $vals = @() } else { $vals = @($vals) }',
      '  fx-arrdrop $n',
      '  if ($vals.Count -eq 0) {',
      // SOH payload: empty array, distinct from scalar '' and from A=('')
      "    $env:FAUXNIX_ARRS = ((@($env:FAUXNIX_ARRS -split [string][char]10 | Where-Object { $_ -ne '' }) + ($n + [string][char]61 + [string][char]1)) -join [string][char]10)",
      '  } else {',
      '    $encs = @(); foreach ($v in $vals) { $encs += (fx-svenc $v) }',
      "    $env:FAUXNIX_ARRS = ((@($env:FAUXNIX_ARRS -split [string][char]10 | Where-Object { $_ -ne '' }) + ($n + [string][char]61 + ($encs -join [string][char]30))) -join [string][char]10)",
      '  }',
      "  $fx_0 = $(if ($vals.Count -gt 0) { [string]$vals[0] } else { '' })",
      '  Set-Item -LiteralPath (\'Env:\\\' + $n) -Value $fx_0 -Confirm:$false',
      "  $env:FAUXNIX_SETVARS = ((@($env:FAUXNIX_SETVARS -split ';' | Where-Object { $_ -ne '' -and $_ -cne $n }) + $n) -join ';')",
      "  $env:FAUXNIX_UNSETVARS = (@($env:FAUXNIX_UNSETVARS -split ';' | Where-Object { $_ -ne '' -and $_ -cne $n }) -join ';')",
      '  $fx_sv = @(); foreach ($fx_pair in @($env:FAUXNIX_SETVALS -split [string][char]10)) { $fx_eq = $fx_pair.IndexOf([char]61); if ($fx_eq -lt 1) { continue }; if ($fx_pair.Substring(0, $fx_eq) -cne $n) { $fx_sv += $fx_pair } }',
      "  $fx_sv += ($n + [string][char]61 + (fx-svenc $fx_0)); $env:FAUXNIX_SETVALS = ($fx_sv -join [string][char]10)",
      '}',
    ],
    'fx-arrclr': [
      'function fx-arrclr($n) {',
      '  $n = [string]$n',
      '  fx-arrdrop $n',
      "  [Environment]::SetEnvironmentVariable($n, $null, 'Process')",
      "  $env:FAUXNIX_SETVARS = (@($env:FAUXNIX_SETVARS -split ';' | Where-Object { $_ -ne '' -and $_ -cne $n }) -join ';')",
      "  $env:FAUXNIX_UNSETVARS = ((@($env:FAUXNIX_UNSETVARS -split ';' | Where-Object { $_ -ne '' -and $_ -cne $n }) + $n) -join ';')",
      '  $fx_sv = @(); foreach ($fx_pair in @($env:FAUXNIX_SETVALS -split [string][char]10)) { $fx_eq = $fx_pair.IndexOf([char]61); if ($fx_eq -lt 1) { continue }; if ($fx_pair.Substring(0, $fx_eq) -cne $n) { $fx_sv += $fx_pair } }; $env:FAUXNIX_SETVALS = ($fx_sv -join [string][char]10)',
      '}',
    ],
    'fx-subget': [
      'function fx-subget($n, $ix) {',
      '  $arr = @(fx-arrload $n)',
      '  $ix = [string]$ix',
      // argv-level `@` is expanded by argListExpr; this is the scalar/quoted-* join.
      "  if ($ix -eq '*') { return ($arr -join (fx-ifs1)) }",
      "  if ($ix -eq '@') { return ($arr -join (fx-ifs1)) }",
      '  $i = 0',
      '  if (-not [int]::TryParse($ix, [ref]$i)) { return \'\' }',
      "  if ($i -lt 0 -or $i -ge $arr.Count) { return '' }",
      '  return [string]$arr[$i]',
      '}',
    ],
    'fx-subgetu': [
      // Unset-aware element read for the parameter operators: out of range
      // is $null (unset), not ''. Arrays are packed densely, so an out-of-
      // range index is the only unset signal (#303 review follow-up).
      'function fx-subgetu($n, $ix) {',
      '  $arr = @(fx-arrload $n)',
      '  $ix = [string]$ix',
      '  $i = 0',
      '  if (-not [int]::TryParse($ix, [ref]$i)) { return $null }',
      '  if ($i -lt 0 -or $i -ge $arr.Count) { return $null }',
      '  return [string]$arr[$i]',
      '}',
    ],
    'fx-casematch': [
      'function fx-casematch($w, $pats) {',
      '  $w = [string]$w',
      '  foreach ($p in @($pats)) {',
      '    $pat = [string]$p',
      '    try {',
      '      $wp = [WildcardPattern]::new($pat, [System.Management.Automation.WildcardOptions]::None)',
      '      if ($wp.IsMatch($w)) { return $true }',
      '    } catch {}',
      '  }',
      '  return $false',
      '}',
    ],
    'fx-posix': [
      'function fx-posix($p) {',
      '  $p = ([string]$p).Replace(\'\\\', \'/\')',
      "  if ($p -match '^[A-Za-z]:') { return '/' + $p.Substring(0, 1).ToLower() + $p.Substring(2) }",
      '  return $p',
      '}',
    ],
    'fx-subst': [
      'function fx-subst($s, $pat, $repl, $all) {',
      '  if ($null -eq $s) { return \'\' }',
      '  $s = [string]$s',
      '  $pat = [string]$pat',
      '  $repl = [string]$repl',
      '  if ($pat -eq \'\') { return $s }',
      '  $glob = $false',
      '  foreach ($fx_c in $pat.ToCharArray()) {',
      '    if ($fx_c -eq [char]42 -or $fx_c -eq [char]63) { $glob = $true; break }',
      '  }',
      '  if (-not $glob) {',
      '    if ($all) { return $s.Replace($pat, $repl) }',
      '    $i = $s.IndexOf($pat)',
      '    if ($i -lt 0) { return $s }',
      '    return $s.Substring(0, $i) + $repl + $s.Substring($i + $pat.Length)',
      '  }',
      '  $sb = New-Object System.Text.StringBuilder',
      '  foreach ($fx_c in $pat.ToCharArray()) {',
      '    if ($fx_c -eq [char]42) { [void]$sb.Append(\'.*\'); continue }',
      '    if ($fx_c -eq [char]63) { [void]$sb.Append(\'.\'); continue }',
      '    [void]$sb.Append([regex]::Escape([string]$fx_c))',
      '  }',
      '  $rx = New-Object System.Text.RegularExpressions.Regex($sb.ToString(), [System.Text.RegularExpressions.RegexOptions]::Singleline)',
      '  $fx_rep = $repl.Replace([string][char]36, ([string][char]36 + [string][char]36))',
      '  if ($all) { return $rx.Replace($s, $fx_rep) }',
      '  return $rx.Replace($s, $fx_rep, 1)',
      '}',
    ],
    'fx-strip': [
      // Same glob subset as fx-subst: * and ? only. [abc] is literal, not a class.
      'function fx-strip($s, $pat, $suffix, $greedy) {',
      '  if ($null -eq $s) { return \'\' }',
      '  $s = [string]$s',
      '  $pat = [string]$pat',
      '  if ($pat -eq \'\') { return $s }',
      '  $glob = $false',
      '  foreach ($fx_c in $pat.ToCharArray()) {',
      '    if ($fx_c -eq [char]42 -or $fx_c -eq [char]63) { $glob = $true; break }',
      '  }',
      '  if (-not $glob) {',
      '    if ($suffix) {',
      '      if ($s.Length -ge $pat.Length -and $s.EndsWith($pat)) { return $s.Substring(0, $s.Length - $pat.Length) }',
      '      return $s',
      '    }',
      '    if ($s.StartsWith($pat)) { return $s.Substring($pat.Length) }',
      '    return $s',
      '  }',
      '  $star = $(if ($greedy) { \'.*\' } else { \'.*?\' })',
      '  $sb = New-Object System.Text.StringBuilder',
      '  foreach ($fx_c in $pat.ToCharArray()) {',
      '    if ($fx_c -eq [char]42) { [void]$sb.Append($star); continue }',
      '    if ($fx_c -eq [char]63) { [void]$sb.Append(\'.\'); continue }',
      '    [void]$sb.Append([regex]::Escape([string]$fx_c))',
      '  }',
      '  $src = $sb.ToString()',
      // Prefix matching: Regex.Match is leftmost-first, so lazy `*` already
      // yields the shortest prefix and greedy the longest. Suffix+greedy is
      // also leftmost-first over `$`-anchored candidates (leftmost start =
      // longest suffix). But suffix+SHORTEST needs the RIGHTMOST start, and
      // .NET has no rightmost-first Match — RightToLeft changes quantifier
      // direction too. Enumerate candidate suffixes short-first instead.
      '  if ($suffix -and -not $greedy) {',
      '    $fullPat = \'^(\' + $src + \')$\'',
      '    $full = New-Object System.Text.RegularExpressions.Regex($fullPat, [System.Text.RegularExpressions.RegexOptions]::Singleline)',
      '    for ($fx_k = 0; $fx_k -le $s.Length; $fx_k++) {',
      '      if ($full.IsMatch($s.Substring($s.Length - $fx_k))) { return $s.Substring(0, $s.Length - $fx_k) }',
      '    }',
      '    return $s',
      '  }',
      '  $anchored = $(if ($suffix) { \'(\' + $src + \')$\' } else { \'^(\' + $src + \')\' })',
      '  $rx = New-Object System.Text.RegularExpressions.Regex($anchored, [System.Text.RegularExpressions.RegexOptions]::Singleline)',
      '  $m = $rx.Match($s)',
      '  if (-not $m.Success) { return $s }',
      '  if ($suffix) { return $s.Substring(0, $m.Index) }',
      '  return $s.Substring($m.Index + $m.Length)',
      '}',
    ],
    'fx-casemap': [
      'function fx-casemap($s, $all, $upper) {',
      '  if ($null -eq $s) { return \'\' }',
      '  $s = [string]$s',
      '  if ($s.Length -eq 0) { return $s }',
      '  if ($all) {',
      '    if ($upper) { return $s.ToUpperInvariant() }',
      '    return $s.ToLowerInvariant()',
      '  }',
      '  $h = $s.Substring(0, 1)',
      '  $t = $(if ($s.Length -gt 1) { $s.Substring(1) } else { \'\' })',
      '  if ($upper) { return $h.ToUpperInvariant() + $t }',
      '  return $h.ToLowerInvariant() + $t',      '}',
    ],
    'fx-arrslice': [
      'function fx-arrslice($n, $off, $len) {',
      // Negative offset counts back from the length. Landing before 0, or at/past
      // the end, is empty — bash does not clamp. A negative length errors only
      // when the offset is actually in range (otherwise the slice is empty).
      '  $arr = @(fx-arrload $n)',
      '  $c = [long]$arr.Count',
      '  $o = [long]0',
      '  if (-not [long]::TryParse([string]$off, [ref]$o)) { $o = [long]0 }',
      '  if ($o -lt 0) { $o = $c + $o }',
      '  if ($o -lt 0 -or $o -ge $c) { return @() }',
      '  $take = $c - $o',
      '  if ($null -ne $len) {',
      '    $ls = [string]$len',
      '    $l = [long]0',
      '    if ($ls -eq \'\' -or -not [long]::TryParse($ls, [ref]$l)) { return @() }',
      '    if ($l -lt 0) {',
      '      [Console]::Error.WriteLine(\'bash: \' + [string]$ls + \': substring expression < 0\')',
      '      $script:fx_exit = 1',
      '      return @()',
      '    }',
      '    if ($l -eq 0) { return @() }',
      '    if ($l -lt $take) { $take = $l }',
      '  }',
      '  $out = @()',
      '  $i = $o',
      '  $end = $o + $take',
      '  while ($i -lt $end) {',
      '    $out += ,([string]$arr[[int]$i])',
      '    $i++',
      '  }',
      '  return $out',
      '}',
    ],
    'fx-slice': [
      'function fx-slice($s, $off, $len) {',
      '  if ($null -eq $s) { return \'\' }',
      '  $s = [string]$s',
      '  $n = $s.Length',
      '  $o = 0',
      '  if (-not [int]::TryParse([string]$off, [ref]$o)) { return \'\' }',
      '  if ($o -lt 0) { $o = $n + $o }',
      '  if ($o -lt 0 -or $o -ge $n) { return \'\' }',
      '  if ($null -eq $len -or [string]$len -eq \'\') { return $s.Substring($o) }',
      '  $l = 0',
      '  if (-not [int]::TryParse([string]$len, [ref]$l)) { return \'\' }',
      '  if ($l -lt 0) {',
      '    $fx_end = $n + $l',
      '    if ($fx_end -lt $o) { return \'\' }',
      '    $l = $fx_end - $o',
      '  }',
      '  if ($l -le 0) { return \'\' }',
      '  if (($o + $l) -gt $n) { $l = $n - $o }',
      '  return $s.Substring($o, $l)',
      '}',
    ],
    'fx-winargv': [
      'function fx-winargv($argv, $cmdmeta) {',
      // Empty [object[]] unwraps to $null on PS 5.1; @($null) is one empty arg.
      // $cmdmeta: also quote & | () <> ^ so cmd.exe /c does not split the tail.
      '  if ($null -eq $argv) { $argv = @() }',
      '  $parts = New-Object System.Collections.Generic.List[string]',
      '  foreach ($a in @($argv)) {',
      '    $s = [string]$a',
      '    if ($s.Length -eq 0) { $parts.Add(\'""\'); continue }',
      '    $need = $false',
      '    foreach ($ch in $s.ToCharArray()) {',
      "      if ($ch -eq ' ' -or $ch -eq ([char]9) -or $ch -eq [char]34) { $need = $true; break }",
      "      if ($cmdmeta -and ($ch -eq '&' -or $ch -eq '|' -or $ch -eq '(' -or $ch -eq ')' -or $ch -eq '<' -or $ch -eq '>' -or $ch -eq '^')) { $need = $true; break }",
      '    }',
      '    if (-not $need) { $parts.Add($s); continue }',
      '    $sb = New-Object System.Text.StringBuilder',
      '    [void]$sb.Append([char]34)',
      '    $bs = 0',
      '    foreach ($ch in $s.ToCharArray()) {',
      '      if ($ch -eq [char]92) { $bs++ }',
      '      elseif ($ch -eq [char]34) {',
      '        [void]$sb.Append(([string][char]92) * (2 * $bs + 1))',
      '        [void]$sb.Append([char]34)',
      '        $bs = 0',
      '      } else {',
      '        if ($bs -gt 0) { [void]$sb.Append(([string][char]92) * $bs); $bs = 0 }',
      '        [void]$sb.Append($ch)',
      '      }',
      '    }',
      '    if ($bs -gt 0) { [void]$sb.Append(([string][char]92) * (2 * $bs)) }',
      '    [void]$sb.Append([char]34)',
      '    $parts.Add($sb.ToString())',
      '  }',
      "  return (($parts.ToArray()) -join ' ')",
      '}',
    ],
    'fx-cmdargv': [
      'function fx-cmdargv($argv) {',
      // cmd.exe performs percent expansion even inside quotes, and embedded
      // quotes can reopen its metacharacter grammar. CR/LF/NUL cannot be
      // represented as one batch argument. Reject those values instead of
      // silently handing a different argv to the shim.
      '  if ($null -eq $argv) { $argv = @() }',
      '  foreach ($a in @($argv)) {',
      '    $s = [string]$a',
      "    if ($s.IndexOf('%') -ge 0) { throw \"fauxnix: cannot pass '%' to a .cmd/.bat file without changing the argument; invoke the underlying executable directly\" }",
      '    if ($s.IndexOf([char]34) -ge 0) { throw \'fauxnix: cannot pass a double quote to a .cmd/.bat file without changing the argument; invoke the underlying executable directly\' }',
      '    if ($s.IndexOf([char]13) -ge 0 -or $s.IndexOf([char]10) -ge 0) { throw \'fauxnix: cannot pass a line break to a .cmd/.bat file as one argument; invoke the underlying executable directly\' }',
      '    if ($s.IndexOf([char]0) -ge 0) { throw \'fauxnix: cannot pass NUL to a .cmd/.bat file as one argument; invoke the underlying executable directly\' }',
      '  }',
      '  return (fx-winargv $argv $true)',
      '}',
    ],
    'fx-native': [
      "if (-not ('FauxnixTextPump' -as [type])) {",
      "  Add-Type -TypeDefinition @'",
      'using System;',
      'using System.IO;',
      'using System.Text;',
      'using System.Threading.Tasks;',
      'public static class FauxnixTextPump {',
      '  public static async Task CopyAsync(TextReader reader, TextWriter writer) {',
      '    var buffer = new char[4096];',
      '    int read;',
      '    while ((read = await reader.ReadAsync(buffer, 0, buffer.Length).ConfigureAwait(false)) > 0) {',
      '      await writer.WriteAsync(buffer, 0, read).ConfigureAwait(false);',
      '    }',
      '    await writer.FlushAsync().ConfigureAwait(false);',
      '  }',
      '  public static async Task CopyFileAsync(TextReader reader, string path) {',
      '    using (var writer = new StreamWriter(path, false, new UTF8Encoding(false))) {',
      '      await CopyAsync(reader, writer).ConfigureAwait(false);',
      '    }',
      '  }',
      '}',
      "'@",
      '}',
      'function fx-native($name, $argv, $term) {',
      '  if ($null -eq $argv) { $argv = @() } else { $argv = [object[]]@($argv) }',
      '  $app = Get-Command -Name $name -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1',
      '  if ($null -eq $app) {',
      // Dynamic/splat names can resolve to PS echo/cat aliases, not an .exe.
      // Application-first keeps node/git on the Win32 argv path; the call
      // operator is only for names that are not executables.
      '    $cmd = Get-Command -Name $name -ErrorAction SilentlyContinue | Select-Object -First 1',
      '    if ($null -eq $cmd) {',
      "      $fx_nf = 'bash: ' + $name + ': command not found'",
      "      $fx_n = [string]$name",
      // Hint only — never alias python3→python (wrong interpreter).
      "      if ($fx_n -eq 'python3' -or $fx_n -eq 'python3.exe') { $fx_nf += '" +
        PYTHON3_WINDOWS_HINT +
        "' }",
      "      elseif ($fx_n -like '*.sh') { $fx_nf += '" + SH_SCRIPT_WINDOWS_HINT + "' }",
      '      [Console]::Error.WriteLine($fx_nf)',
      '      $script:fx_exit = 127',
      '      return',
      '    }',
      '    $ins = @($input)',
      '    $global:LASTEXITCODE = 0',
      '    if ($ins.Count -gt 0) { $ins | & $name @argv } else { & $name @argv }',
      '    if ($LASTEXITCODE -gt 0) { $script:fx_exit = $LASTEXITCODE }',
      '    return',
      '  }',
      '  $psi = New-Object System.Diagnostics.ProcessStartInfo',
      '  $ext = [IO.Path]::GetExtension([string]$app.Source)',
      // CreateProcess cannot launch .cmd/.bat with UseShellExecute=false (npm.cmd).
      // /s strips one outer quote pair from the /c tail. Build only the
      // subset of batch argv that cmd.exe can pass through unchanged.
      "  if ($ext -eq '.cmd' -or $ext -eq '.bat') {",
      '    $comspec = Get-Command -Name cmd -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1',
      '    if ($null -eq $comspec) {',
      "      [Console]::Error.WriteLine('bash: cmd.exe: command not found')",
      '      $script:fx_exit = 127',
      '      return',
      '    }',
      '    $psi.FileName = $comspec.Source',
      '    try {',
      '      $fx_app = fx-cmdargv $app.Source',
      '      $fx_rest = fx-cmdargv $argv',
      '    } catch {',
      // Let the common wrapper report the validation error and stop the
      // current pipeline. Returning here would let xargs mask the failure.
      '      throw $_.Exception',
      '    }',
      "    if ($fx_rest.Length -gt 0) { $fx_tail = $fx_app + ' ' + $fx_rest } else { $fx_tail = $fx_app }",
      '    $psi.Arguments = \'/d /s /v:off /c "\' + $fx_tail + \'"\'',
      '  } else {',
      '    $psi.FileName = $app.Source',
      '    $psi.Arguments = fx-winargv $argv',
      '  }',
      '  $psi.UseShellExecute = $false',
      '  $psi.RedirectStandardInput = $true',
      '  $psi.RedirectStandardOutput = $true',
      '  $psi.RedirectStandardError = $true',
      '  $psi.CreateNoWindow = $true',
      '  $psi.WorkingDirectory = [Environment]::CurrentDirectory',
      // Drain both child pipes concurrently into disk-backed spools before
      // replaying them. This prevents either 64KB OS pipe from blocking the
      // child and avoids retaining the complete output in a .NET string.
      "  if ($env:FAUXNIX_NATIVE_ENCODING -eq 'ansi') { $enc = [System.Text.Encoding]::GetEncoding(936) } else { $enc = New-Object System.Text.UTF8Encoding $false }",
      '  $psi.StandardOutputEncoding = $enc',
      '  $psi.StandardErrorEncoding = $enc',
      '  $p = New-Object System.Diagnostics.Process',
      '  $p.StartInfo = $psi',
      '  $fx_no = $null',
      '  $fx_spoolUtf8 = New-Object System.Text.UTF8Encoding $false',
      '  try {',
      '    if (-not $term) {',
      "      if ($env:FAUXNIX_NATIVE_SPOOL_DIR) { [void][IO.Directory]::CreateDirectory($env:FAUXNIX_NATIVE_SPOOL_DIR); $fx_no = Join-Path $env:FAUXNIX_NATIVE_SPOOL_DIR (([guid]::NewGuid().ToString('N')) + '.out') }",
      '      else { $fx_no = [IO.Path]::GetTempFileName() }',
      '    }',
      // chcp 65001 makes Console.InputEncoding a UTF-8 encoder whose preamble
      // is EF BB BF. Process.Start copies that encoding onto the stdin
      // StreamWriter, which emits the BOM as the writer is created. Swap in
      // the no-preamble encoder ($enc) for the start call only.
      '    $fx_prevInEnc = [Console]::InputEncoding',
      '    try { [Console]::InputEncoding = $enc } catch {}',
      '    try { [void]$p.Start() } finally { try { [Console]::InputEncoding = $fx_prevInEnc } catch {} }',
      '    if ($term) { $outTask = [FauxnixTextPump]::CopyAsync($p.StandardOutput, [Console]::Out) }',
      '    else { $outTask = [FauxnixTextPump]::CopyFileAsync($p.StandardOutput, $fx_no) }',
      '    $errTask = [FauxnixTextPump]::CopyAsync($p.StandardError, [Console]::Error)',
      // Write the reconstructed bytes ourselves. StreamWriter.WriteLine would
      // append a CRLF even when the one upstream item already ends in LF.
      '    $fx_nitems = @($input | ForEach-Object { [string]$_ })',
      "    $fx_nraw = ''",
      '    if ($fx_nitems.Count -eq 1) { $fx_nraw = [string]$fx_nitems[0] }',
      '    elseif ($fx_nitems.Count -gt 1) { $fx_nraw = (($fx_nitems -join [string][char]10) + [string][char]10) }',
      '    $fx_nbytes = $enc.GetBytes($fx_nraw)',
      '    if ($fx_nbytes.Length -gt 0) { $p.StandardInput.BaseStream.Write($fx_nbytes, 0, $fx_nbytes.Length) }',
      '    $p.StandardInput.Close()',
      '    [void][System.Threading.Tasks.Task]::WaitAll(@($outTask, $errTask))',
      '    [void]$p.WaitForExit()',
      '    if (-not $term) {',
      '      $fx_or = New-Object System.IO.StreamReader($fx_no, $fx_spoolUtf8)',
      '      try { while (($fx_line = $fx_or.ReadLine()) -ne $null) { $fx_line } }',
      '      finally { $fx_or.Dispose() }',
      '    }',
      '    $code = [int]$p.ExitCode',
      '    if ($code -gt 0) { $script:fx_exit = $code } elseif ($code -lt 0) { $script:fx_exit = 1 }',
      '  } finally {',
      '    try { $p.Close() } catch {}',
      '    if ($null -ne $fx_no) { Remove-Item -LiteralPath $fx_no -Force -ErrorAction SilentlyContinue }',
      '  }',
      '}',
    ],
    'fx-varsnap': [
      'function fx-varsnap($n) {',
      '  $n = [string]$n',
      '  $has = $false',
      "  $val = ''",
      "  if (Test-Path -LiteralPath ('Env:\\' + $n)) {",
      '    $has = $true',
      "    $val = [string](Get-Item -LiteralPath ('Env:\\' + $n)).Value",
      '  }',
      '  $exp = $false',
      "  if (@($env:FAUXNIX_SETVARS -split ';' | Where-Object { $_ -ceq $n }).Count -gt 0) { $exp = $true }",
      '  $uns = $false',
      "  if (@($env:FAUXNIX_UNSETVARS -split ';' | Where-Object { $_ -ceq $n }).Count -gt 0) { $uns = $true }",
      '  $pack = fx-arrpackget $n',
      '  $hasSv = $false',
      "  $sv = ''",
      '  foreach ($fx_pair in @($env:FAUXNIX_SETVALS -split [string][char]10)) {',
      '    $fx_eq = $fx_pair.IndexOf([char]61)',
      '    if ($fx_eq -lt 1) { continue }',
      '    if ($fx_pair.Substring(0, $fx_eq) -ceq $n) { $hasSv = $true; $sv = $fx_pair.Substring($fx_eq + 1); break }',
      '  }',
      '  $rec = @{ n = $n; has = $has; val = $val; exp = $exp; uns = $uns; pack = $pack; hasSv = $hasSv; sv = $sv }',
      '  return , $rec',
      '}',
    ],
    'fx-varset': [
      'function fx-varset($n, $v) {',
      '  $n = [string]$n',
      '  $v = [string]$v',
      // PowerShell 7's Env: provider implements ShouldProcess. Under
      // -NonInteractive a confirm prompt becomes a terminating
      // "Read and Prompt functionality is not available." (#297)
      "  Set-Item -LiteralPath ('Env:\\' + $n) -Value $v -Confirm:$false",
      '  fx-arrdrop $n',
      "  $env:FAUXNIX_SETVARS = ((@($env:FAUXNIX_SETVARS -split ';' | Where-Object { $_ -ne '' -and $_ -cne $n }) + $n) -join ';')",
      "  $env:FAUXNIX_UNSETVARS = (@($env:FAUXNIX_UNSETVARS -split ';' | Where-Object { $_ -ne '' -and $_ -cne $n }) -join ';')",
      '  $fx_sv = @()',
      '  foreach ($fx_pair in @($env:FAUXNIX_SETVALS -split [string][char]10)) {',
      '    $fx_eq = $fx_pair.IndexOf([char]61)',
      '    if ($fx_eq -lt 1) { continue }',
      '    if ($fx_pair.Substring(0, $fx_eq) -cne $n) { $fx_sv += $fx_pair }',
      '  }',
      "  $fx_sv += ($n + [string][char]61 + (fx-svenc $v))",
      '  $env:FAUXNIX_SETVALS = ($fx_sv -join [string][char]10)',
      '}',
    ],
    'fx-varunset': [
      'function fx-varunset($n) {',
      '  $n = [string]$n',
      "  [Environment]::SetEnvironmentVariable($n, $null, 'Process')",
      "  $env:FAUXNIX_SETVARS = (@($env:FAUXNIX_SETVARS -split ';' | Where-Object { $_ -ne '' -and $_ -cne $n }) -join ';')",
      "  $env:FAUXNIX_UNSETVARS = ((@($env:FAUXNIX_UNSETVARS -split ';' | Where-Object { $_ -ne '' -and $_ -cne $n }) + $n) -join ';')",
      '  fx-arrdrop $n',
      '  $fx_sv = @()',
      '  foreach ($fx_pair in @($env:FAUXNIX_SETVALS -split [string][char]10)) {',
      '    $fx_eq = $fx_pair.IndexOf([char]61)',
      '    if ($fx_eq -lt 1) { continue }',
      '    if ($fx_pair.Substring(0, $fx_eq) -cne $n) { $fx_sv += $fx_pair }',
      '  }',
      '  $env:FAUXNIX_SETVALS = ($fx_sv -join [string][char]10)',
      '}',
    ],
    'fx-varrestore': [
      'function fx-varrestore($rec) {',
      "  $n = [string]$rec['n']",
      "  $p = 'Env:\\' + $n",
      // Provider removal has thrown PSInvalidOperationException (NonInteractive
      // prompt) on PS7 resident hosts even with -Confirm:$false (#297); the
      // .NET process-scope API removes without touching ShouldProcess.
      "  if ($rec['has']) { Set-Item -LiteralPath $p -Value ([string]$rec['val']) -Confirm:$false }",
      "  else { [Environment]::SetEnvironmentVariable($n, $null, 'Process') }",
      "  if ($rec['exp']) {",
      "    $env:FAUXNIX_SETVARS = ((@($env:FAUXNIX_SETVARS -split ';' | Where-Object { $_ -ne '' -and $_ -cne $n }) + $n) -join ';')",
      '  } else {',
      "    $env:FAUXNIX_SETVARS = (@($env:FAUXNIX_SETVARS -split ';' | Where-Object { $_ -ne '' -and $_ -cne $n }) -join ';')",
      '  }',
      // A name that was unset before the local must read unset after the
      // restore: mark it so fx-scalar0's first check short-circuits and the
      // PS7 Env: provider's stale view of the .NET removal cannot
      // resurrect it as set-but-empty (#297 follow-up).
      "  if ($rec['uns'] -or (-not $rec['has'])) {",
      "    $env:FAUXNIX_UNSETVARS = ((@($env:FAUXNIX_UNSETVARS -split ';' | Where-Object { $_ -ne '' -and $_ -cne $n }) + $n) -join ';')",
      '  } else {',
      "    $env:FAUXNIX_UNSETVARS = (@($env:FAUXNIX_UNSETVARS -split ';' | Where-Object { $_ -ne '' -and $_ -cne $n }) -join ';')",
      '  }',
      '  $fx_sv = @()',
      '  foreach ($fx_pair in @($env:FAUXNIX_SETVALS -split [string][char]10)) {',
      '    $fx_eq = $fx_pair.IndexOf([char]61)',
      '    if ($fx_eq -lt 1) { continue }',
      '    if ($fx_pair.Substring(0, $fx_eq) -cne $n) { $fx_sv += $fx_pair }',
      '  }',
      "  if ($rec['hasSv']) { $fx_sv += ($n + [string][char]61 + [string]$rec['sv']) }",
      '  $env:FAUXNIX_SETVALS = ($fx_sv -join [string][char]10)',
      "  fx-arrpackset $n $rec['pack']",
      '}',
    ],
    'fx-pospush': [
      'function fx-pospush($vals) {',
      "  $saved = ''",
      '  if ($null -ne $env:FAUXNIX_POS) { $saved = [string]$env:FAUXNIX_POS }',
      '  $enc = fx-svenc $saved',
      "  if ($null -eq $env:FAUXNIX_POS_STACK -or [string]$env:FAUXNIX_POS_STACK -eq '') {",
      '    $env:FAUXNIX_POS_STACK = $enc',
      '  } else {',
      '    $env:FAUXNIX_POS_STACK = $enc + [string][char]10 + [string]$env:FAUXNIX_POS_STACK',
      '  }',
      '  if ($null -eq $vals) { $vals = @() } else { $vals = @($vals) }',
      '  fx-posset $vals',
      '}',
    ],
    'fx-pospop': [
      'function fx-pospop {',
      "  $stack = ''",
      '  if ($null -ne $env:FAUXNIX_POS_STACK) { $stack = [string]$env:FAUXNIX_POS_STACK }',
      '  $nl = $stack.IndexOf([char]10)',
      '  $top = $stack',
      "  $rest = ''",
      '  if ($nl -ge 0) {',
      '    $top = $stack.Substring(0, $nl)',
      '    $rest = $stack.Substring($nl + 1)',
      '  }',
      "  if ($rest -eq '') {",
      "    [Environment]::SetEnvironmentVariable('FAUXNIX_POS_STACK', $null, 'Process')",
      '  } else {',
      '    $env:FAUXNIX_POS_STACK = $rest',
      '  }',
      '  $env:FAUXNIX_POS = fx-svdec $top',
      '}',
    ],
    'fx-local': [
      'function fx-local($name, $hasValue, $value) {',
      '  $name = [string]$name',
      '  if ($null -eq $global:fx_lframes -or $global:fx_lframes.Count -lt 1) {',
      "    [Console]::Error.WriteLine('bash: local: can only be used in a function')",
      '    $script:fx_exit = 1',
      '    return',
      '  }',
      "  if ($name -notmatch '^[A-Za-z_][A-Za-z0-9_]*$') {",
      "    [Console]::Error.WriteLine(('bash: local: ' + [char]96 + $name + [char]39 + ': not a valid identifier'))",
      '    $script:fx_exit = 1',
      '    return',
      '  }',
      '  $fx_fr = $global:fx_lframes[$global:fx_lframes.Count - 1]',
      '  $fx_found = $false',
      '  foreach ($fx_rec in $fx_fr) {',
      "    if ([string]$fx_rec['n'] -ceq $name) { $fx_found = $true; break }",
      '  }',
      '  if (-not $fx_found) {',
      '    $fx_snap = fx-varsnap $name',
      '    [void]$fx_fr.Add($fx_snap)',
      '    if (-not $hasValue) { fx-varunset $name; $script:fx_exit = 0; return }',
      '  }',
      '  if ($hasValue) { fx-varset $name ([string]$value) }',
      '  $script:fx_exit = 0',
      '}',
    ],
    'fx-fncall': [
      'function fx-fncall($fn, $argv) {',
      '  if ($null -eq $argv) { $argv = @() } else { $argv = @($argv) }',
      '  fx-pospush $argv',
      '  if ($null -eq $global:fx_lframes) {',
      '    $global:fx_lframes = New-Object System.Collections.Generic.List[object]',
      '  }',
      '  $fx_frame = New-Object System.Collections.Generic.List[object]',
      '  [void]$global:fx_lframes.Add($fx_frame)',
      '  try {',
      '    try { & $fn }',
      '    catch {',
      '      $fx_m = [string]$_.Exception.Message',
      "      if ($fx_m -ne 'FAUXNIX_RETURN') { throw }",
      '    }',
      '  } finally {',
      '    if ($null -ne $global:fx_lframes -and $global:fx_lframes.Count -gt 0) {',
      '      $fx_i = $global:fx_lframes.Count - 1',
      '      $fx_fr = $global:fx_lframes[$fx_i]',
      '      for ($fx_j = $fx_fr.Count - 1; $fx_j -ge 0; $fx_j--) { fx-varrestore $fx_fr[$fx_j] }',
      '      $global:fx_lframes.RemoveAt($fx_i)',
      '    }',
      '    fx-pospop',
      '  }',
      '}',
    ],
  };
  cachedWrapHelpers = helpers;
  for (const name of WRAP_HELPER_ORDER) {
    if (needed.has(name)) lines.push(...helpers[name]);
  }
  lines.push(...wrapBodyAndPersist(body, mode === 'spawn'));
  return lines.join('\n');
}

let cachedWrapHelpers: Record<WrapHelper, string[]> | null = null;

function wrapHelperCatalog(): Record<WrapHelper, string[]> {
  if (!cachedWrapHelpers) wrapScript('');
  return cachedWrapHelpers!;
}

/**
 * Resident-host bootstrap: encoding + full fx-* catalog + JSON-line RPC loop.
 * Loaded once via the selected PowerShell's `-File`. Must never `exit` a successful frame.
 */
export function hostBootstrapScript(): string {
  const helpers = wrapHelperCatalog();
  const helperLines: string[] = [];
  for (const name of WRAP_HELPER_ORDER) helperLines.push(...helpers[name]);
  return [
    ...wrapEncodingPreamble(),
    '$script:fx_exit = 0',
    ...helperLines,
    HOST_RPC_LOOP,
  ].join('\n');
}

/** Raw UTF-8 JSON lines on stdin/stdout; command streams captured per frame. */
const HOST_RPC_LOOP = `
if (-not ('FauxnixBoundedStream' -as [type])) {
  Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Collections;
using System.Text;
public static class FauxnixSessionState {
  private static string previousCwdPath;
  private static string previousCwd;
  private static string previousEnvironmentPath;
  private static string previousEnvironment;
  public static void SaveCwd(string path, string cwd) {
    if (path == previousCwdPath && cwd == previousCwd && File.Exists(path)) return;
    File.WriteAllText(path, cwd, new UTF8Encoding(false));
    previousCwdPath = path;
    previousCwd = cwd;
  }
  private static void AppendJsonString(StringBuilder json, string value) {
    json.Append((char)34);
    foreach (char c in value) {
      if (c == (char)34 || c == (char)92) {
        json.Append((char)92).Append(c);
      } else if (c < 32 || Char.IsSurrogate(c)) {
        json.Append((char)92).Append('u').Append(((int)c).ToString("x4"));
      } else {
        json.Append(c);
      }
    }
    json.Append((char)34);
  }
  public static void SaveEnvironment(string path) {
    // Keep a complete snapshot: merging with the parent's environment on a
    // later restart would resurrect values removed by unset.
    IDictionary environment = Environment.GetEnvironmentVariables();
    var json = new StringBuilder(4096);
    json.Append('{');
    bool first = true;
    var keys = new string[environment.Count];
    environment.Keys.CopyTo(keys, 0);
    Array.Sort(keys, StringComparer.Ordinal);
    foreach (string key in keys) {
      // These values are request transport metadata and are always supplied
      // afresh by Node; changing them does not change persistent shell state.
      if (String.Equals(key, "FAUXNIX_NATIVE_SPOOL_DIR", StringComparison.OrdinalIgnoreCase) ||
          String.Equals(key, "FAUXNIX_PREV_EXIT", StringComparison.OrdinalIgnoreCase) ||
          String.Equals(key, "FAUXNIX_STDIN_FILE", StringComparison.OrdinalIgnoreCase) ||
          String.Equals(key, "FAUXNIX_CWD", StringComparison.OrdinalIgnoreCase)) continue;
      if (!first) json.Append(',');
      first = false;
      AppendJsonString(json, key);
      json.Append(':');
      AppendJsonString(json, (string)environment[key]);
    }
    json.Append('}');
    string current = json.ToString();
    if (path == previousEnvironmentPath && current == previousEnvironment && File.Exists(path)) return;
    File.WriteAllText(path, current, new UTF8Encoding(false));
    previousEnvironmentPath = path;
    previousEnvironment = current;
  }
}
public sealed class FauxnixBoundedStream : Stream {
  private readonly MemoryStream inner;
  private readonly long limit;
  private readonly long storageLimit;
  private long totalWritten;
  public bool Truncated { get; private set; }
  public FauxnixBoundedStream(long limit) {
    this.limit = Math.Max(0, limit);
    this.storageLimit = this.limit + 3;
    this.inner = new MemoryStream((int)Math.Min(this.storageLimit, 65536));
  }
  public byte[] ToArray() { return inner.ToArray(); }
  public override bool CanRead { get { return false; } }
  public override bool CanSeek { get { return false; } }
  public override bool CanWrite { get { return true; } }
  public override long Length { get { return inner.Length; } }
  public override long Position { get { return inner.Position; } set { throw new NotSupportedException(); } }
  public override void Flush() { }
  public override int Read(byte[] buffer, int offset, int count) { throw new NotSupportedException(); }
  public override long Seek(long offset, SeekOrigin origin) { throw new NotSupportedException(); }
  public override void SetLength(long value) { throw new NotSupportedException(); }
  public override void Write(byte[] buffer, int offset, int count) {
    long remaining = Math.Max(0, storageLimit - inner.Length);
    int keep = (int)Math.Min((long)count, remaining);
    if (keep > 0) inner.Write(buffer, offset, keep);
    totalWritten += count;
    if (totalWritten > limit) Truncated = true;
  }
  public override void WriteByte(byte value) {
    if (inner.Length < storageLimit) inner.WriteByte(value);
    totalWritten++;
    if (totalWritten > limit) Truncated = true;
  }
}
'@
}
$fx_utf8 = New-Object System.Text.UTF8Encoding $false
$fx_in = [Console]::OpenStandardInput()
$fx_out = [Console]::OpenStandardOutput()
$fx_reader = New-Object System.IO.StreamReader($fx_in, $fx_utf8, $true, 8192, $true)
$fx_proto = New-Object System.IO.StreamWriter($fx_out, $fx_utf8, 8192, $true)
$fx_proto.NewLine = [string][char]10
$fx_proto.AutoFlush = $true
$fx_proto.WriteLine('{"v":2,"type":"ready","capabilities":{"cancel":false,"maxChunkBytes":65536,"stderrMarker":true}}')
function fx-b64([byte[]]$bytes, $off, $len) {
  if ($len -le 0) { return '' }
  $slice = New-Object byte[] $len
  [Array]::Copy($bytes, $off, $slice, 0, $len)
  return [Convert]::ToBase64String($slice)
}
function fx-emit-chunks($type, $id, [byte[]]$bytes, $limit, [ref]$seq) {
  $n = 0
  if ($null -ne $bytes) { $n = $bytes.Length }
  $use = $n
  $trunc = $false
  # limit -1 = uncapped; zero is a real empty caller budget
  if ($limit -ge 0 -and $use -gt $limit) {
    $use = $limit
    $trunc = $true
    # back the cut off to a valid UTF-8 boundary — a split codepoint makes
    # Node's decoder reject the whole buffer and fall back to GBK mojibake
    $i = $use - 1
    $back = 0
    while ($back -lt 3 -and $i -ge 0 -and (($bytes[$i] -band 0xC0) -eq 0x80)) { $i = $i - 1; $back = $back + 1 }
    if ($i -ge 0) {
      $lead = $bytes[$i]
      $seqlen = 1
      if (($lead -band 0xE0) -eq 0xC0) { $seqlen = 2 } elseif (($lead -band 0xF0) -eq 0xE0) { $seqlen = 3 } elseif (($lead -band 0xF8) -eq 0xF0) { $seqlen = 4 }
      if (($i + $seqlen) -gt $use) { $use = $i }
    }
  }
  $off = 0
  while ($off -lt $use) {
    $len = $use - $off
    if ($len -gt 65536) { $len = 65536 }
    $b64 = fx-b64 $bytes $off $len
    $fx_proto.WriteLine('{"v":2,"type":"' + $type + '","id":"' + $id + '","seq":' + $seq.Value + ',"dataB64":"' + $b64 + '"}')
    $seq.Value = $seq.Value + 1
    $off += $len
  }
  return $trunc
}
function fx-new-capture($mode, $limit, $spoolPath) {
  if ([string]$mode -eq 'discard') { return [System.IO.Stream]::Null }
  if ([string]$mode -eq 'spool') {
    return (New-Object System.IO.FileStream([string]$spoolPath, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write, [System.IO.FileShare]::Read))
  }
  return (New-Object FauxnixBoundedStream ([Math]::Max(0, [long]$limit)))
}
function fx-capture-bytes($stream) {
  if ($stream -is [FauxnixBoundedStream]) { return $stream.ToArray() }
  if ($stream -is [System.IO.MemoryStream]) { return $stream.ToArray() }
  return (New-Object byte[] 0)
}
# Captured at startup, from the script's own location (never from the
# user-mutable environment).
$fx_sd = $null
if ($PSCommandPath) {
  $fx_sd = [IO.Path]::GetDirectoryName($PSCommandPath)
  if ([IO.Path]::GetFileName($fx_sd) -cnotmatch '^fauxnix-[0-9]+-[0-9a-f]{24}$') { $fx_sd = $null }
}
Set-Variable -Name fx_hostStateDir -Value $fx_sd -Option Constant
while ($true) {
  $fx_line = $fx_reader.ReadLine()
  if ($null -eq $fx_line) { break }
  if ($fx_line -eq '') { continue }
  $fx_id = ''
  $fx_req = $null
  $fx_msOut = $null
  $fx_msErr = $null
  $fx_outW = $null
  $fx_errW = $null
  $fx_oldOut = [Console]::Out
  $fx_oldErr = [Console]::Error
  try {
    $fx_req = $fx_line | ConvertFrom-Json
    $fx_id = [string]$fx_req.id
    if ($fx_req.env) {
      foreach ($fx_p in $fx_req.env.PSObject.Properties) {
        $fx_en = [string]$fx_p.Name
        $fx_ev = [string]$fx_p.Value
        if ($fx_ev -eq '') {
          [Environment]::SetEnvironmentVariable($fx_en, $null, 'Process')
        } else {
          Set-Item -LiteralPath ('Env:\\' + $fx_en) -Value $fx_ev -Confirm:$false
        }
      }
    }
    $fx_script = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([string]$fx_req.scriptB64))
    $fx_outLimit = 8388608
    $fx_errLimit = 1048576
    if ($null -ne $fx_req.PSObject.Properties['stdoutLimit']) { $fx_outLimit = [int]$fx_req.stdoutLimit }
    if ($null -ne $fx_req.PSObject.Properties['stderrLimit']) { $fx_errLimit = [int]$fx_req.stderrLimit }
    $fx_outMode = 'capture'
    $fx_errMode = 'capture'
    $fx_outSpool = ''
    $fx_errSpool = ''
    if ($null -ne $fx_req.PSObject.Properties['stdoutMode']) { $fx_outMode = [string]$fx_req.stdoutMode }
    if ($null -ne $fx_req.PSObject.Properties['stderrMode']) { $fx_errMode = [string]$fx_req.stderrMode }
    if ($null -ne $fx_req.PSObject.Properties['stdoutSpoolPath']) { $fx_outSpool = [string]$fx_req.stdoutSpoolPath }
    if ($null -ne $fx_req.PSObject.Properties['stderrSpoolPath']) { $fx_errSpool = [string]$fx_req.stderrSpoolPath }
    $fx_msOut = fx-new-capture $fx_outMode $fx_outLimit $fx_outSpool
    $fx_msErr = fx-new-capture $fx_errMode $fx_errLimit $fx_errSpool
    $fx_outW = New-Object System.IO.StreamWriter($fx_msOut, $fx_utf8, 1024, $true)
    $fx_errW = New-Object System.IO.StreamWriter($fx_msErr, $fx_utf8, 1024, $true)
    $fx_outW.NewLine = [string][char]10
    $fx_errW.NewLine = [string][char]10
    $fx_outW.AutoFlush = $true
    $fx_errW.AutoFlush = $true
    [Console]::SetOut($fx_outW)
    [Console]::SetError($fx_errW)
    $script:fx_exit = 0
    $fx_sb = [scriptblock]::Create($fx_script)
    & $fx_sb | ForEach-Object { [Console]::Out.WriteLine([string]$_) }
  } catch [System.Management.Automation.CommandNotFoundException] {
    [Console]::Error.WriteLine('bash: ' + $_.Exception.TargetName + ': command not found')
    $script:fx_exit = 127
  } catch {
    [Console]::Error.WriteLine(($_.Exception.Message).Split([string][char]10)[0])
    $script:fx_exit = 1
  } finally {
    try { if ($null -ne $fx_outW) { $fx_outW.Flush() } } catch {}
    try { if ($null -ne $fx_errW) { $fx_errW.Flush() } } catch {}
    try { [Console]::SetOut($fx_oldOut) } catch {}
    try { [Console]::SetError($fx_oldErr) } catch {}
  }
  $fx_code = 0
  try { $fx_code = [int]$script:fx_exit } catch { $fx_code = 1 }
  $fx_v2 = $false
  if ($null -ne $fx_req -and $null -ne $fx_req.PSObject.Properties['v']) {
    if ([int]$fx_req.v -eq 2) { $fx_v2 = $true }
  }
  $fx_outBytes = New-Object byte[] 0
  $fx_errBytes = New-Object byte[] 0
  if ($null -ne $fx_msOut) { $fx_outBytes = fx-capture-bytes $fx_msOut }
  if ($null -ne $fx_msErr) { $fx_errBytes = fx-capture-bytes $fx_msErr }
  try { if ($null -ne $fx_outW) { $fx_outW.Dispose() } } catch {}
  try { if ($null -ne $fx_errW) { $fx_errW.Dispose() } } catch {}
  try { if ($null -ne $fx_msOut -and $fx_msOut -ne [System.IO.Stream]::Null) { $fx_msOut.Dispose() } } catch {}
  try { if ($null -ne $fx_msErr -and $fx_msErr -ne [System.IO.Stream]::Null) { $fx_msErr.Dispose() } } catch {}
  if ($fx_v2) {
    $fx_outSeq = 0
    $fx_errSeq = 0
    $fx_outTrunc = $false
    $fx_errTrunc = $false
    if ($fx_msOut -is [FauxnixBoundedStream] -and $fx_msOut.Truncated) { $fx_outTrunc = $true }
    if ($fx_msErr -is [FauxnixBoundedStream] -and $fx_msErr.Truncated) { $fx_errTrunc = $true }
    $fx_outEmitLimit = $(if ($fx_outMode -eq 'capture') { $fx_outLimit } else { -1 })
    $fx_errEmitLimit = $(if ($fx_errMode -eq 'capture') { $fx_errLimit } else { -1 })
    if (fx-emit-chunks 'stdout' $fx_id $fx_outBytes $fx_outEmitLimit ([ref]$fx_outSeq)) { $fx_outTrunc = $true }
    if (fx-emit-chunks 'stderr' $fx_id $fx_errBytes $fx_errEmitLimit ([ref]$fx_errSeq)) { $fx_errTrunc = $true }
    $fx_nativeErr = [Console]::OpenStandardError()
    $fx_mark = $fx_utf8.GetBytes(('FAUXNIX_ERR_END:' + $fx_id + [char]10))
    $fx_nativeErr.Write($fx_mark, 0, $fx_mark.Length)
    $fx_nativeErr.Flush()
    $fx_trunc = $fx_outTrunc -or $fx_errTrunc
    $fx_end = '{"v":2,"type":"end","id":"' + $fx_id + '","exitCode":' + $fx_code + ',"timedOut":false,"cancelled":false,"truncated":' + ([string]$fx_trunc).ToLowerInvariant() + ',"stdoutTruncated":' + ([string]$fx_outTrunc).ToLowerInvariant() + ',"stderrTruncated":' + ([string]$fx_errTrunc).ToLowerInvariant() + '}'
    $fx_proto.WriteLine($fx_end)
  } else {
    $fx_outB64 = ''
    $fx_errB64 = ''
    if ($fx_outBytes.Length -gt 0) { $fx_outB64 = [Convert]::ToBase64String($fx_outBytes) }
    if ($fx_errBytes.Length -gt 0) { $fx_errB64 = [Convert]::ToBase64String($fx_errBytes) }
    $fx_res = @{ id = $fx_id; stdoutB64 = $fx_outB64; stderrB64 = $fx_errB64; exitCode = $fx_code }
    try {
      $fx_json = $fx_res | ConvertTo-Json -Compress
    } catch {
      $fx_msg = 'fauxnix: host result exceeded ConvertTo-Json MaxJsonLength (~2MB)'
      $fx_res = @{ id = $fx_id; stdoutB64 = ''; stderrB64 = [Convert]::ToBase64String($fx_utf8.GetBytes($fx_msg)); exitCode = 1 }
      $fx_json = $fx_res | ConvertTo-Json -Compress
    }
    $fx_proto.WriteLine($fx_json)
  }
}
# stdin EOF: the owner is gone or disposed us. Remove our private state
# directory (#256) - only if it is a genuine per-session directory.
if ($fx_hostStateDir) { Remove-Item -LiteralPath $fx_hostStateDir -Recurse -Force -ErrorAction SilentlyContinue }
`.trim();
