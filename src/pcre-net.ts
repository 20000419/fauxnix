import { FauxnixParseError, Word, WordPart } from './ast.js';

/**
 * Conservative PCRE → .NET regex translator for `grep -P`.
 *
 * Shorthands follow GNU grep 3.0 / PCRE1 without `(*UCP)`: `\d` `\w` `\s`
 * are ASCII. Constructs whose .NET meaning differs (`\K`, verbs, conditionals,
 * callouts, recursion) throw instead of being passed through.
 */

const ASCII_WORD = '[A-Za-z0-9_]';
const ASCII_SPACE = ' \\t\\r\\n\\f\\x0B';
const WORD_BOUNDARY =
  '(?:(?<=' +
  ASCII_WORD +
  ')(?!' +
  ASCII_WORD +
  ')|(?<!' +
  ASCII_WORD +
  ')(?=' +
  ASCII_WORD +
  '))';
const WORD_NON_BOUNDARY =
  '(?:(?<=' +
  ASCII_WORD +
  ')(?=' +
  ASCII_WORD +
  ')|(?<!' +
  ASCII_WORD +
  ')(?!' +
  ASCII_WORD +
  '))';

/** POSIX / PCRE class bodies (already inside `[]`). */
const POSIX_CLASS: Record<string, string> = {
  alnum: 'A-Za-z0-9',
  alpha: 'A-Za-z',
  ascii: '\\x00-\\x7F',
  blank: ' \\t',
  cntrl: '\\x00-\\x1F\\x7F',
  digit: '0-9',
  graph: '\\x21-\\x7E',
  lower: 'a-z',
  print: '\\x20-\\x7E',
  punct: '!-/:-@[-`{-~',
  space: ASCII_SPACE,
  upper: 'A-Z',
  word: 'A-Za-z0-9_',
  xdigit: '0-9A-Fa-f',
};

export function literalPattern(word: Word): string | null {
  const walk = (part: WordPart): string | null => {
    if (part.kind === 'Text' || part.kind === 'SingleQuoted') return part.text;
    if (part.kind === 'DoubleQuoted') {
      let acc = '';
      for (const inner of part.parts) {
        const text = walk(inner);
        if (text === null) return null;
        acc += text;
      }
      return acc;
    }
    return null;
  };
  let acc = '';
  for (const part of word) {
    const text = walk(part);
    if (text === null) return null;
    acc += text;
  }
  return acc;
}

export function pcreToDotNet(pattern: string): string {
  const parser = new PcreParser(pattern);
  return parser.parse();
}

function reject(feature: string, workaround: string): never {
  throw new FauxnixParseError(
    'fauxnix: grep -P does not support ' + feature + '; ' + workaround,
  );
}

function invalid(detail: string): never {
  throw new FauxnixParseError('fauxnix: grep -P invalid regular expression (' + detail + ')');
}

function hexByte(code: number): string {
  return '\\x' + code.toString(16).padStart(2, '0');
}

function hexEscape(cp: number): string {
  if (cp < 0 || cp > 0x10ffff) invalid('bad code point');
  if (cp <= 0xff) return hexByte(cp);
  if (cp <= 0xffff) return '\\u' + cp.toString(16).padStart(4, '0');
  return String.fromCodePoint(cp);
}

function quoteMeta(text: string, inClass: boolean): string {
  let out = '';
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    if (code < 32) {
      if (ch === '\t') out += '\\t';
      else if (ch === '\n') out += '\\n';
      else if (ch === '\r') out += '\\r';
      else if (ch === '\f') out += '\\f';
      else out += hexByte(code);
      continue;
    }
    if (inClass) {
      if (ch === '\\' || ch === ']' || ch === '[' || ch === '^' || ch === '-') out += '\\' + ch;
      else out += ch;
      continue;
    }
    if (/[\\.^$|()[\]{}*+?# ]/.test(ch)) out += '\\' + ch;
    else out += ch;
  }
  return out;
}

interface Quantifier {
  end: number;
  token: string;
  possessive: boolean;
}

class PcreParser {
  private i = 0;
  private extended = false;
  private capturesBefore = 0;
  private totalCaptures = 0;
  private checkingRefs = false;
  private out = '';
  /** Index in `out` of the current atom, or -1 when a quantifier would be empty. */
  private atomStart = -1;

  constructor(private readonly s: string) {}

  parse(): string {
    this.checkingRefs = false;
    this.parseTop();
    const total = this.capturesBefore;
    this.reset();
    this.totalCaptures = total;
    this.checkingRefs = true;
    this.parseTop();
    return this.out;
  }

  private reset(): void {
    this.i = 0;
    this.extended = false;
    this.capturesBefore = 0;
    this.out = '';
    this.atomStart = -1;
  }

  private parseTop(): void {
    this.parseSequence(false);
    if (this.i < this.s.length) invalid('unbalanced parentheses');
  }

  private parseSequence(inGroup: boolean): void {
    const saved = this.extended;
    try {
      while (this.i < this.s.length) {
        this.skipExtended(true);
        if (this.i >= this.s.length) break;
        const c = this.s[this.i];
        if (c === ')' && inGroup) return;
        if (c === ')') invalid('unbalanced parentheses');
        if (c === '|') {
          this.out += '|';
          this.i++;
          this.atomStart = -1;
          continue;
        }
        this.parseAtom();
        this.parseQuantifier();
      }
    } finally {
      this.extended = saved;
    }
  }

  private parseAtom(): void {
    const c = this.s[this.i];
    if (c === '\\') {
      this.beginAtom();
      this.out += this.parseEscape(false);
      return;
    }
    if (c === '(') {
      if (this.s[this.i + 1] === '*') this.parseVerb();
      this.parseGroup();
      return;
    }
    if (c === '[') {
      this.beginAtom();
      this.parseClass();
      return;
    }
    if (c === '*' || c === '+' || c === '?') invalid('nothing to repeat');
    if (c === '{') {
      if (this.matchQuantifierAt(this.i)) invalid('nothing to repeat');
      this.beginAtom();
      this.out += c;
      this.i++;
      return;
    }
    this.beginAtom();
    this.out += c;
    this.i++;
  }

  private beginAtom(): void {
    this.atomStart = this.out.length;
  }

  /** Emit a group and keep it as one atom so a following quantifier wraps all of it. */
  private openAtomGroup(prefix: string, ext?: boolean): void {
    this.beginAtom();
    const at = this.atomStart;
    this.out += prefix;
    const savedExt = this.extended;
    if (ext !== undefined) this.extended = ext;
    this.parseSequence(true);
    this.extended = savedExt;
    this.endGroup();
    this.atomStart = at;
  }

  private parseQuantifier(): void {
    const quant = this.matchQuantifierAt(this.i);
    if (!quant) return;
    if (this.atomStart < 0) invalid('nothing to repeat');
    if (quant.possessive) {
      const atom = this.out.slice(this.atomStart);
      this.out = this.out.slice(0, this.atomStart) + '(?>' + atom + quant.token + ')';
    } else {
      this.out += quant.token;
    }
    this.i = quant.end;
    this.atomStart = -1;
  }

  private matchQuantifierAt(pos: number): Quantifier | null {
    const j = this.peekPastExtended(pos);
    if (j >= this.s.length) return null;
    const c = this.s[j];
    let end = j;
    let token = '';
    if (c === '*' || c === '+' || c === '?') {
      token = c;
      end = j + 1;
    } else if (c === '{') {
      const m = /^\{(\d+)(?:,(\d*))?\}/.exec(this.s.slice(j));
      if (!m) return null;
      const lower = parseInt(m[1], 10);
      const hasComma = m[0].indexOf(',') >= 0;
      const upper = !hasComma ? lower : m[2] === '' ? null : parseInt(m[2], 10);
      if (lower > 65535 || (upper !== null && upper > 65535)) invalid('quantifier too large');
      if (upper !== null && upper < lower) invalid('quantifier range out of order');
      token = m[0];
      end = j + m[0].length;
    } else {
      return null;
    }
    let possessive = false;
    if (this.s[end] === '+') {
      possessive = true;
      end++;
    } else if (this.s[end] === '?') {
      token += '?';
      end++;
    }
    if (this.s[end] === '+' || this.s[end] === '?') invalid('stacked quantifier');
    return { end, token, possessive };
  }

  private peekPastExtended(pos: number): number {
    if (!this.extended) return pos;
    let j = pos;
    while (j < this.s.length) {
      const c = this.s[j];
      if (c === '#') {
        while (j < this.s.length && this.s[j] !== '\n') j++;
        continue;
      }
      if (c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f' || c === '\v') {
        j++;
        continue;
      }
      break;
    }
    return j;
  }

  private skipExtended(emit: boolean): void {
    if (!this.extended) return;
    while (this.i < this.s.length) {
      const c = this.s[this.i];
      if (c === '#') {
        const start = this.i;
        while (this.i < this.s.length && this.s[this.i] !== '\n') this.i++;
        if (emit) this.out += this.s.slice(start, this.i);
        continue;
      }
      if (c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f' || c === '\v') {
        if (emit) this.out += c;
        this.i++;
        continue;
      }
      break;
    }
  }

  private parseVerb(): never {
    const end = this.s.indexOf(')', this.i);
    if (end < 0) invalid('unterminated control verb');
    const tok = this.s.slice(this.i, end + 1);
    reject(tok + ' (backtracking-control verb)', 'rewrite without ' + tok + ' or use grep -E');
  }

  private parseGroup(): void {
    const start = this.i;
    this.i++;
    if (this.s[this.i] !== '?') {
      this.capturesBefore++;
      this.openAtomGroup('(');
      return;
    }
    this.i++;
    const c = this.s[this.i];
    if (c === undefined) invalid('unterminated group');
    if (c === '{') {
      reject('callouts (?{ })', 'rewrite without (?{ }) or use grep -E');
    }
    if (c === '?' ) {
      reject('callouts (??{ })', 'rewrite without (??{ }) or use grep -E');
    }
    if (c === '(') {
      reject(
        'conditional patterns (?(cond)yes|no)',
        'rewrite without (?(cond) or use grep -E',
      );
    }
    if (c === 'C') {
      const end = this.s.indexOf(')', this.i);
      const tok = end < 0 ? '(?C' : this.s.slice(start, end + 1);
      reject('callouts ' + tok, 'rewrite without ' + tok + ' or use grep -E');
    }
    if (c === '|' ) {
      reject('branch reset (?|...)', 'rewrite without (?| or use grep -E');
    }
    if (c === '#') {
      const end = this.s.indexOf(')', this.i);
      if (end < 0) invalid('unterminated comment');
      this.i = end + 1;
      return;
    }
    if (
      c === 'R' ||
      c === '&' ||
      (c >= '0' && c <= '9') ||
      c === '+' ||
      (c === '-' && this.s[this.i + 1] !== undefined && this.s[this.i + 1] >= '0' && this.s[this.i + 1] <= '9')
    ) {
      const end = this.s.indexOf(')', this.i);
      const tok = end < 0 ? this.s.slice(start) : this.s.slice(start, end + 1);
      reject('recursive patterns ' + tok, 'rewrite without ' + tok + ' or use grep -E');
    }
    if (c === 'P') {
      this.parsePGroup(start);
      return;
    }
    if (c === '<') {
      const n = this.s[this.i + 1];
      if (n === '=' || n === '!') {
        this.i += 2;
        this.openAtomGroup('(?<' + n);
        return;
      }
      this.parseNamedGroup('>');
      return;
    }
    if (c === "'") {
      this.parseNamedGroup("'");
      return;
    }
    if (c === '>') {
      this.i++;
      this.openAtomGroup('(?>');
      return;
    }
    if (c === ':') {
      this.i++;
      this.openAtomGroup('(?:');
      return;
    }
    if (c === '=' || c === '!') {
      const kind = c;
      this.i++;
      this.openAtomGroup('(?' + kind);
      return;
    }
    this.parseOptionGroup();
  }

  private parsePGroup(start: number): void {
    const n = this.s[this.i + 1];
    if (n === '<') {
      this.i++;
      this.parseNamedGroup('>');
      return;
    }
    if (n === '=') {
      this.i += 2;
      const name = this.readName();
      if (this.s[this.i] !== ')') invalid('unterminated (?P=name)');
      this.i++;
      this.beginAtom();
      this.out += '\\k<' + name + '>';
      return;
    }
    if (n === '>') {
      const end = this.s.indexOf(')', this.i);
      const tok = end < 0 ? this.s.slice(start) : this.s.slice(start, end + 1);
      reject('recursive patterns ' + tok, 'rewrite without ' + tok + ' or use grep -E');
    }
    invalid('bad (?P group');
  }

  private parseNamedGroup(close: string): void {
    this.i++;
    const name = this.readName();
    if (this.s[this.i] !== close) invalid('unterminated named group');
    this.i++;
    this.capturesBefore++;
    this.openAtomGroup('(?<' + name + '>');
  }

  private readName(): string {
    const start = this.i;
    if (!/[A-Za-z_]/.test(this.s[this.i] ?? '')) invalid('invalid group name');
    this.i++;
    while (this.i < this.s.length && /[A-Za-z0-9_]/.test(this.s[this.i])) this.i++;
    return this.s.slice(start, this.i);
  }

  private parseOptionGroup(): void {
    const charsStart = this.i;
    let neg = false;
    let ext = this.extended;
    let saw = false;
    while (this.i < this.s.length) {
      const ch = this.s[this.i];
      if (ch === ')' || ch === ':') break;
      if (ch === '-') {
        neg = true;
        saw = true;
        this.i++;
        continue;
      }
      if (ch === 'i' || ch === 'm' || ch === 's') {
        saw = true;
        this.i++;
        continue;
      }
      if (ch === 'x') {
        saw = true;
        ext = !neg;
        this.i++;
        continue;
      }
      if (ch === 'U') {
        reject('inline option U (ungreedy)', 'rewrite without (?U) or use grep -E');
      }
      if (ch === 'J') {
        reject(
          'inline option J (duplicate subpattern names)',
          'rewrite without (?J) or use grep -E',
        );
      }
      if (ch === 'X') {
        reject('inline option X', 'rewrite without (?X) or use grep -E');
      }
      if (ch === 'n') {
        reject('inline option n', 'rewrite without (?n) or use grep -E');
      }
      reject('inline option ' + ch, 'rewrite without (?' + ch + ') or use grep -E');
    }
    if (!saw) invalid('empty option group');
    const chars = this.s.slice(charsStart, this.i);
    if (this.s[this.i] === ')') {
      this.i++;
      this.extended = ext;
      this.out += '(?' + chars + ')';
      this.atomStart = -1;
      return;
    }
    if (this.s[this.i] !== ':') invalid('unterminated option group');
    this.i++;
    this.openAtomGroup('(?' + chars + ':', ext);
  }

  private endGroup(): void {
    if (this.s[this.i] !== ')') invalid('unterminated group');
    this.i++;
    this.out += ')';
  }

  private parseClass(): void {
    this.i++;
    let body = '';
    if (this.s[this.i] === '^') {
      body += '^';
      this.i++;
    }
    let atFirst = true;
    while (this.i < this.s.length) {
      if (this.s[this.i] === ']' && !atFirst) break;
      atFirst = false;
      if (this.s[this.i] === '[' && this.s[this.i + 1] === ':') {
        const m = /^\[:([A-Za-z]+):\]/.exec(this.s.slice(this.i));
        if (m) {
          const rep = POSIX_CLASS[m[1].toLowerCase()];
          if (rep === undefined) {
            reject(
              'POSIX class [:' + m[1] + ':]',
              'use an explicit range or grep -E',
            );
          }
          this.guardShorthandRange(body);
          body += rep;
          this.i += m[0].length;
          this.guardShorthandAfter();
          continue;
        }
      }
      if (this.s[this.i] === '&' && this.s[this.i + 1] === '&') {
        reject(
          'character class intersection (&&)',
          'rewrite the class without && or use grep -E',
        );
      }
      if (this.s[this.i] === '\\') {
        const piece = this.parseEscape(true);
        if (piece.length > 1 && !piece.startsWith('\\')) this.guardShorthandRange(body);
        body += piece;
        if (piece.length > 1 && !piece.startsWith('\\')) this.guardShorthandAfter();
        continue;
      }
      body += this.s[this.i];
      this.i++;
    }
    if (this.s[this.i] !== ']') invalid('unterminated character class');
    this.i++;
    this.out += '[' + body + ']';
  }

  private guardShorthandRange(body: string): void {
    if (body.length > 1 && body.endsWith('-') && !body.endsWith('\\-')) {
      reject(
        'a shorthand or POSIX class as a range endpoint',
        'rewrite the class or use grep -E',
      );
    }
  }

  private guardShorthandAfter(): void {
    if (this.s[this.i] === '-' && this.s[this.i + 1] !== undefined && this.s[this.i + 1] !== ']') {
      reject(
        'a shorthand or POSIX class as a range endpoint',
        'rewrite the class or use grep -E',
      );
    }
  }

  private parseEscape(inClass: boolean): string {
    if (this.s[this.i] !== '\\') invalid('expected escape');
    if (this.i + 1 >= this.s.length) invalid('trailing backslash');
    const n = this.s[this.i + 1];
    if (n >= '0' && n <= '9') return this.parseDigitEscape(inClass);
    this.i += 2;
    if (n === 'Q') return this.parseQuote(inClass);
    if (!inClass && (n === 'd' || n === 'D' || n === 'w' || n === 'W' || n === 's' || n === 'S')) {
      return this.shorthand(n, false);
    }
    if (inClass && (n === 'd' || n === 'w' || n === 's')) return this.shorthand(n, true);
    if (inClass && (n === 'D' || n === 'W' || n === 'S')) {
      reject(
        '\\' + n + ' inside a character class',
        'rewrite it as an explicit class or use grep -E',
      );
    }
    if (n === 'K' && !inClass) {
      reject('\\K (reset match start)', 'rewrite without \\K or use grep -E');
    }
    if (n === 'b') return inClass ? '\\x08' : WORD_BOUNDARY;
    if (n === 'B') {
      if (inClass) return 'B';
      return WORD_NON_BOUNDARY;
    }
    if (n === 'k' && !inClass) return this.parseNamedBackref();
    if (n === 'x') return this.parseHex();
    if (n === 'c') return this.parseControl();
    if (n === 'n' || n === 'r' || n === 't' || n === 'f' || n === 'a' || n === 'e') return '\\' + n;
    if (!inClass && (n === 'A' || n === 'Z' || n === 'z' || n === 'G')) return '\\' + n;
    if (n === 'p' || n === 'P') {
      reject('Unicode property \\' + n, 'use an explicit class or grep -E');
    }
    if (n === 'h' || n === 'H' || n === 'v' || n === 'V') {
      reject(
        'horizontal/vertical whitespace \\' + n,
        'use an explicit class or grep -E',
      );
    }
    if (n === 'R') reject('\\R (newline sequence)', 'rewrite it as an alternation or use grep -E');
    if (n === 'N') reject('\\N', 'rewrite it without \\N or use grep -E');
    if (n === 'X') reject('\\X (grapheme cluster)', 'rewrite it without \\X or use grep -E');
    if (n === 'C') reject('\\C (single byte)', 'rewrite it without \\C or use grep -E');
    if (n === 'u' || n === 'U' || n === 'l' || n === 'L') {
      reject(
        '\\' + n,
        'GNU grep -P rejects this escape; use \\x{HHHH} or grep -E',
      );
    }
    if (n === 'g' || n === 'o') {
      reject('\\' + n, 'rewrite it with \\1 or \\k<name>, or use grep -E');
    }
    if (/[A-Za-z]/.test(n)) {
      if (inClass) return n;
      reject('escape \\' + n, 'rewrite it without \\' + n + ' or use grep -E');
    }
    return '\\' + n;
  }

  private shorthand(n: string, inClass: boolean): string {
    if (n === 'd') return inClass ? '0-9' : '[0-9]';
    if (n === 'D') return '[^0-9]';
    if (n === 'w') return inClass ? 'A-Za-z0-9_' : ASCII_WORD;
    if (n === 'W') return '[^A-Za-z0-9_]';
    if (n === 's') return inClass ? ASCII_SPACE : '[' + ASCII_SPACE + ']';
    return '[^' + ASCII_SPACE + ']';
  }

  private parseDigitEscape(inClass: boolean): string {
    const start = this.i + 1;
    if (inClass && (this.s[start] === '8' || this.s[start] === '9')) {
      this.i = start + 1;
      return this.s[start];
    }
    if (inClass || this.s[start] === '0') {
      const oct = this.readOctal(start, 3);
      this.i = oct.end;
      return hexByte(parseInt(oct.digits, 8));
    }
    const dec = this.readDecimal(start);
    const num = parseInt(dec.digits, 10);
    if (num < 8) {
      if (this.checkingRefs && this.totalCaptures < num) {
        invalid('reference to non-existent subpattern \\' + dec.digits);
      }
      this.i = dec.end;
      return '\\' + dec.digits;
    }
    if (this.capturesBefore >= num) {
      this.i = dec.end;
      return '\\' + dec.digits;
    }
    if (dec.digits[0] === '8' || dec.digits[0] === '9') {
      this.i = dec.end;
      return dec.digits;
    }
    const oct = this.readOctal(start, 3);
    this.i = oct.end;
    return hexByte(parseInt(oct.digits, 8));
  }

  private readDecimal(pos: number): { digits: string; end: number } {
    let j = pos;
    while (j < this.s.length && this.s[j] >= '0' && this.s[j] <= '9') j++;
    return { digits: this.s.slice(pos, j), end: j };
  }

  private readOctal(pos: number, max: number): { digits: string; end: number } {
    let j = pos;
    while (j < this.s.length && j - pos < max && this.s[j] >= '0' && this.s[j] <= '7') j++;
    if (j === pos) invalid('bad octal escape');
    return { digits: this.s.slice(pos, j), end: j };
  }

  private parseNamedBackref(): string {
    const open = this.s[this.i];
    if (open !== '<' && open !== "'" && open !== '{') invalid('bad \\k backreference');
    const close = open === '<' ? '>' : open === '{' ? '}' : "'";
    this.i++;
    const name = this.readName();
    if (this.s[this.i] !== close) invalid('unterminated \\k backreference');
    this.i++;
    return '\\k<' + name + '>';
  }

  private parseHex(): string {
    if (this.s[this.i] === '{') {
      const end = this.s.indexOf('}', this.i);
      if (end < 0) invalid('unterminated \\x{}');
      const hex = this.s.slice(this.i + 1, end);
      if (!/^[0-9A-Fa-f]+$/.test(hex) || hex.length > 6) invalid('bad \\x{} escape');
      this.i = end + 1;
      return hexEscape(parseInt(hex, 16));
    }
    let j = this.i;
    while (j < this.s.length && j - this.i < 2 && /[0-9A-Fa-f]/.test(this.s[j])) j++;
    if (j === this.i) invalid('bad \\x escape');
    const hex = this.s.slice(this.i, j);
    this.i = j;
    return hexByte(parseInt(hex, 16));
  }

  private parseControl(): string {
    const ch = this.s[this.i];
    if (ch === undefined) invalid('truncated \\c');
    this.i++;
    let code = ch.charCodeAt(0);
    if (code >= 97 && code <= 122) code -= 32;
    return hexByte(code ^ 64);
  }

  private parseQuote(inClass: boolean): string {
    let lit = '';
    while (this.i < this.s.length) {
      if (this.s[this.i] === '\\' && this.s[this.i + 1] === 'E') {
        this.i += 2;
        break;
      }
      lit += this.s[this.i];
      this.i++;
    }
    return quoteMeta(lit, inClass);
  }
}
