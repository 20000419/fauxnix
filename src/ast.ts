/**
 * Fauxnix AST — a pragmatic subset of POSIX/bash command syntax.
 *
 * Supported:
 *   - pipelines:            cmd1 | cmd2 | cmd3
 *   - lists:                cmd1 ; cmd2 && cmd3 || cmd4   (newlines act as ';')
 *   - redirections:         > >> 2> 2>> &> 2>&1 1>&2 <
 *   - quoting:              'literal'  "interp $VAR $(cmd)"
 *   - variables:            $VAR ${VAR} ${VAR[n]} ${name//pat/str} ${name:off:len}
 *                           plus special cases ($HOME $USER $PATH $1 $# $@ $0 ...)
 *   - command substitution: $(...) and `...` (recursively translated)
 *   - arithmetic expansion: $((...)) (existing fx-arith engine)
 *   - env assignment prefix: VAR=value cmd
 *   - control:              if/then/elif/else/fi, for-in, C-style for ((init; cond; step)), while/until, case
 *   - functions:            name() { ...; } and function name { ...; }
 *   - array assignment:     A=(x y z)  (sidecar FAUXNIX_ARRS)
 *   - append assignment:    A+=text (scalar / element 0), A+=(x y), ((arith))
 *
 * Explicitly unsupported (parser throws a helpful FauxnixError):
 *   heredocs, subshells (...), background &,
 *   globs inside quotes, process substitution <(...).
 */

export interface CommandList {
  kind: 'CommandList';
  segments: ListSegment[];
}

/** One pipeline plus the operator that connects it to the *previous* segment. */
export interface ListSegment {
  pipeline: Pipeline;
  /** ';' for the first segment, otherwise the operator seen before this one. */
  op: ';' | '&&' | '||';
  /** `cmd &` — run this standalone pipeline asynchronously in its own process. */
  background?: boolean;
}

export type ShellCommand = SimpleCommand | IfCommand | ForCommand | WhileCommand | CaseCommand | FunctionCommand;

export interface Pipeline {
  kind: 'Pipeline';
  commands: ShellCommand[];
}

export interface IfCommand {
  kind: 'If';
  test: CommandList;
  then: CommandList;
  else?: CommandList;
  redirects: Redirect[];
}

export interface ForCommand {
  kind: 'For';
  /** Loop variable for `for name in words`. Empty when `cstyle` is set. */
  name: string;
  words: Word[];
  body: CommandList;
  redirects: Redirect[];
  /**
   * `for ((init; cond; step))`. Clauses are arithmetic sources (same shape as
   * `$((...))`). A blank clause is omitted: an empty condition is true.
   */
  cstyle?: { init: WordPart[]; cond: WordPart[]; step: WordPart[] };
}

export interface WhileCommand {
  kind: 'While';
  /** true for `until TEST; do BODY; done`. */
  until: boolean;
  test: CommandList;
  body: CommandList;
  redirects: Redirect[];
}

export interface CaseArm {
  patterns: Word[];
  body: CommandList;
  /** `;;` stop, `;&` run the next body with no pattern test, `;;&` keep matching. */
  term: CaseTerminator;
}

export type CaseTerminator = ';;' | ';&' | ';;&';

export interface CaseCommand {
  kind: 'Case';
  word: Word;
  arms: CaseArm[];
  redirects: Redirect[];
}

/** Bash function. Body runs in the current shell; plain assignments stay global. */
export interface FunctionCommand {
  kind: 'Function';
  name: string;
  body: CommandList;
  redirects: Redirect[];
}

export interface SimpleCommand {
  kind: 'SimpleCommand';
  /** `VAR=value` prefixes before the command name. */
  assignments: Assignment[];
  /** Command word; null for an assignment-only segment (`X=1; cmd`). */
  name: Word | null;
  args: Word[];
  redirects: Redirect[];
}

export interface Assignment {
  name: string;
  /** Scalar value; for arrays, first element (or empty Word) so export paths stay valid. */
  value: Word;
  /** Set ⇒ bash array assignment `A=(x y z)` or compound append `A+=(x y)`. */
  values?: Word[];
  /** `NAME+=` append. Absent on ordinary `NAME=` assignment. */
  append?: boolean;
}

export type RedirectOp =
  | '>' | '>>' | '2>' | '2>>' | '&>' | '&>>'
  | '2>&1' | '1>&2' | '<'
  /** Heredoc: target is the delimiter; the body feeds stage zero as stdin. */
  | '<<';

export interface Redirect {
  op: RedirectOp;
  /** Target path (words are already flattened; no vars in v1 targets except $VAR which is kept raw). */
  target: string;
  /** For << only: the raw body (tab-stripped for <<-), ending in a newline when terminated. */
  heredocBody?: string;
  /** For << only: quoted/escaped delimiter — the body must not be expanded. */
  heredocQuoted?: boolean;
}

/** A word is a sequence of parts that concatenate into one argument. */
export type Word = WordPart[];

export type WordPart =
  | { kind: 'Text'; text: string; escaped?: boolean }
  | { kind: 'SingleQuoted'; text: string }
  | { kind: 'DoubleQuoted'; parts: WordPart[] }
  | {
      kind: 'Var';
      name: string;
      index?: string;
      /** `${name:-word}` / `${name:=word}` / `${name:+word}` / `${name:?word}` (and non-colon `=` / `-` / `+` / `?`). */
      param?: { op: ':-' | ':=' | ':+' | ':?' | '-' | '+' | '?' | '='; word: string };
      /** `${#name}` / `${#name[@]}` — string/array length expansion. */
      length?: boolean;
      /** `${name/pat/str}` (first) / `${name//pat/str}` (global). Pattern is a bash glob. */
      replace?: { global: boolean; pat: string; repl: string };
      /** `${name^^}` / `${name,,}` (all) and `${name^}` / `${name,}` (first character). No pattern. */
      casemap?: { all: boolean; upper: boolean };
      /** `${name#pat}` / `##` (prefix) and `${name%pat}` / `%%` (suffix). Same glob subset as replace (`*`, `?`). */
      strip?: { side: 'prefix' | 'suffix'; greedy: boolean; pat: string };
      /** `${name:offset:length}` scalar substring, `${name[i]:offset:length}` element substring, or `${name[@]:offset:length}` subarray slice. */
      slice?: { offset: string; length?: string };
    }
  | { kind: 'CmdSub'; cmd: string }
  | { kind: 'Arith'; parts: WordPart[] };

export function wordToString(w: Word): string {
  return w.map(partToString).join('');
}

/** True when every part is unquoted Text and the concatenation equals `tok`. */
export function isUnquotedLiteral(w: Word, tok: string): boolean {
  return (
    w.length > 0 &&
    w.every((p) => p.kind === 'Text' && !p.escaped) &&
    wordToString(w) === tok
  );
}

/** True when no part is single- or double-quoted. */
export function isFullyUnquoted(w: Word): boolean {
  return w.every((p) => p.kind !== 'SingleQuoted' && p.kind !== 'DoubleQuoted');
}

function partToString(p: WordPart): string {
  switch (p.kind) {
    case 'Text':
      return p.text;
    case 'SingleQuoted':
      return p.text;
    case 'DoubleQuoted':
      return p.parts.map(partToString).join('');
    case 'Var':
      if (p.replace) {
        const sep = p.replace.global ? '//' : '/';
        return `\${${p.name}${sep}${p.replace.pat}/${p.replace.repl}}`;
      }
      if (p.slice) {
        const head = p.index !== undefined ? `${p.name}[${p.index}]` : p.name;
        return p.slice.length !== undefined
          ? `\${${head}:${p.slice.offset}:${p.slice.length}}`
          : `\${${head}:${p.slice.offset}}`;
      }
      if (p.length) {
        return p.index !== undefined
          ? `\${#${p.name}[${p.index}]}`
          : `\${#${p.name}}`;
      }
      if (p.param) {
        return `\${${p.name}${p.param.op}${p.param.word}}`;
      }
      return p.index !== undefined ? `\${${p.name}[${p.index}]}` : `$${p.name}`;
    case 'CmdSub':
      return '$(' + p.cmd + ')';
    case 'Arith':
      return '$((' + p.parts.map(partToString).join('') + '))';
  }
}

/** Best-effort "raw literal" view: is this word free of interpolation? */
export function isLiteralWord(w: Word): boolean {
  return w.every((p) => p.kind === 'Text' || p.kind === 'SingleQuoted');
}

export class FauxnixParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FauxnixParseError';
  }
}
