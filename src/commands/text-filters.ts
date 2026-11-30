import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FauxnixParseError, Word, wordToString } from '../ast.js';
import { CommandSpec, Handler, parseWords, psStr } from '../registry.js';
import { PS_WRITE_FN, fxTermLine } from './text-output.js';
import { literalPattern, pcreToDotNet } from '../pcre-net.js';
import {
  argListExpr,
  exprOfWord,
  globOperandExpr,
  literalOfWord,
  operandExpr,
  PURE_SED_FILE_MESSAGE,
} from '../translator.js';

/* ------------------------------------------------------------------ */
/* Shared PS snippets (same shape as files.ts)                         */
/* ------------------------------------------------------------------ */

const PS_GLOB_FN = [
  'function fx-glob($p) {',
  // No * or ? means there is nothing for Get-Item to expand. Still unescape
  // so a quoted bracket ('a[1]') is the literal name, not a backtick escape.
  "  if ($p -notlike '*[*?]*') { return @(fx-wclit $p) }",
  '  $m = @(Get-Item -Path $p -ErrorAction SilentlyContinue)',
  '  if ($m.Count -eq 0) { return @(fx-wclit $p) }',
  '  return @($m | ForEach-Object { $_.FullName })',
  '}',
  // Unescape wildcard-escaped literals (#255): quoted glob characters that
  // matched nothing keep their shell spelling as the literal operand.
  "function fx-wclit($p) { return ($p -replace '`(?=[*?[])', '') }",
].join('\n');

const PS_READTEXT_FN = [
  'function fx-read($p) {',
  '  $b = [IO.File]::ReadAllBytes($p)',
  '  try { return (New-Object System.Text.UTF8Encoding($false, $true)).GetString($b) }',
  '  catch { try { return [System.Text.Encoding]::GetEncoding(936).GetString($b) } catch { return [System.Text.Encoding]::ASCII.GetString($b) } }',
  '}',
].join('\n');

/** Split text into lines, GNU-style (trailing newline makes no extra line). */
const PS_SPLITLINES_FN = [
  'function fx-splitlines($t) {',
  '  $t = $t.Replace([string][char]13 + [string][char]10, [string][char]10).Replace([string][char]13, [string][char]10)',
  "  if ($t -eq '') { return @() }",
  '  if ($t.EndsWith([string][char]10)) { $t = $t.Substring(0, $t.Length - 1) }',
  '  return @($t.Split([char]10))',
  '}',
].join('\n');

/** stdin → flat line array (multi-line items from printf-style stages split). */
const STDIN_LINES = [
  '$fx_in = New-Object System.Collections.Generic.List[string]',
  'foreach ($fx_it in @($input | ForEach-Object { [string]$_ })) { $fx_in.AddRange([string[]]@(fx-splitlines $fx_it)) }',
  '$fx_in = @($fx_in)',
].join('\n');

/** Operand Words → PS array expression of string exprs. */
function psArray(words: Word[], fn: (w: Word) => string = operandExpr): string {
  return argListExpr(words, fn);
}

/** PS boolean literal. */
function pb(v: boolean): string {
  return v ? '$true' : '$false';
}

/**
 * Like psStr but flattens embedded control characters (\n \t \r) into
 * [char]N concatenations — a raw newline inside a PS string literal would be
 * re-indented (and corrupted) by the executor's wrapper.
 */
function psStrFlat(s: string): string {
  const parts: string[] = [];
  let lit = '';
  for (const ch of s) {
    if (ch === '\n' || ch === '\t' || ch === '\r') {
      if (lit !== '') {
        parts.push(psStr(lit));
        lit = '';
      }
      parts.push('[string][char]' + (ch === '\n' ? 10 : ch === '\t' ? 9 : 13));
    } else {
      lit += ch;
    }
  }
  if (lit !== '') parts.push(psStr(lit));
  if (parts.length === 0) return "''";
  return '(' + parts.join(' + ') + ')';
}

/**
 * A text argument (pattern, delimiter, script piece). Unlike operandExpr
 * this NEVER applies path normalization — 'a/b' must stay 'a/b'.
 */
function textExpr(w: Word): string {
  const lit = literalOfWord(w);
  if (lit !== null) return psStr(lit);
  return exprOfWord(w);
}

/** Build the "collect file operands through fx-glob" PS prologue. */
function psCollectSources(
  filesExpr: string,
  cmdErr: (v: string) => string,
  leafOnly: boolean,
): string[] {
  const test = leafOnly
    ? '-not (Test-Path -LiteralPath $fx_g -PathType Leaf)'
    : '-not (Test-Path -LiteralPath $fx_g)';
  return [
    '$fx_srcs = @()',
    '$fx_err = $false',
    'foreach ($fx_o in ' + filesExpr + ') {',
    '  foreach ($fx_g in (fx-glob $fx_o)) {',
    '    if (' + test + ') { ' + cmdErr('$fx_g') + '; $fx_err = $true; continue }',
    '    $fx_srcs += $fx_g',
    '  }',
    '}',
  ];
}

/** Resolve a POSIX-ish literal path for node:fs (sed -f). */
function nodePathOf(p: string): string {
  if (p === '/tmp') return os.tmpdir();
  if (p.startsWith('/tmp/')) return path.join(os.tmpdir(), p.slice(5));
  const m = p.match(/^\/([a-zA-Z])\/(.*)$/);
  if (m) return m[1].toUpperCase() + ':\\' + m[2].split('/').join('\\');
  return p;
}

/* ------------------------------------------------------------------ */
/* BRE / ERE → .NET regex translation                                  */
/* ------------------------------------------------------------------ */

const POSIX_CLASSES: Record<string, string> = {
  alpha: 'A-Za-z',
  digit: '0-9',
  lower: 'a-z',
  upper: 'A-Z',
  alnum: 'A-Za-z0-9',
  space: '\\s',
  blank: ' \\t',
  xdigit: '0-9A-Fa-f',
  punct: '!-/:-@[-`{-~',
  cntrl: '\\x00-\\x1F',
  print: ' -~',
  graph: '!-~',
};

/** Replace [:class:] inside a pattern (only meaningful inside brackets). */
function posixClassFix(re: string): string {
  return re.replace(/\[:([a-z]+):\]/g, (m, name: string) => {
    const rep = POSIX_CLASSES[name];
    if (rep === undefined) return m;
    return rep;
  });
}

/** POSIX BRE → .NET regex (best-effort). */
function breToDotNet(re: string): string {
  let out = '';
  let i = 0;
  while (i < re.length) {
    const c = re[i];
    if (c === '\\') {
      const n = re[i + 1];
      if (n === undefined) {
        out += '\\\\';
        i++;
      } else if ('(){}|+?'.includes(n)) {
        out += n;
        i += 2;
      } else {
        out += '\\' + n;
        i += 2;
      }
      continue;
    }
    if (c === '[') {
      let j = i + 1;
      let cls = '[';
      if (re[j] === '^') {
        cls += '^';
        j++;
      }
      if (re[j] === ']') {
        cls += ']';
        j++;
      }
      while (j < re.length && re[j] !== ']') {
        cls += re[j];
        j++;
      }
      if (j < re.length) {
        cls += ']';
        j++;
      }
      out += posixClassFix(cls);
      i = j;
      continue;
    }
    if ('()|+?'.includes(c)) {
      out += '\\' + c;
      i++;
      continue;
    }
    if (c === '{' || c === '}') {
      out += '\\' + c;
      i++;
      continue;
    }
    if (c === '*' && i === 0) {
      out += '\\*';
      i++;
      continue;
    }
    if (c === '^') {
      out += i === 0 ? '^' : '\\^';
      i++;
      continue;
    }
    if (c === '$' && i !== re.length - 1) {
      out += '\\$';
      i++;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

/** POSIX ERE → .NET regex (close to identity; fix character classes). */
function ereToDotNet(re: string): string {
  return posixClassFix(re);
}

/* ------------------------------------------------------------------ */
/* grep                                                                */
/* ------------------------------------------------------------------ */

const grep: Handler = (args) => {
  const filterOptionNames = ['--include', '--exclude', '--exclude-dir'];
  const { flags, longs, operandWords, values, valueEntries, missingValue } = parseWords(
    args,
    ['A', 'B', 'C', 'm', 'e'],
    [...filterOptionNames, '--max-count', '--regexp'],
  );
  // Reuse the argv walk so another option's value is never mistaken for
  // a filter or repeated pattern, even when that value starts with a dash.
  const filterOptions = valueEntries.filter((o) => filterOptionNames.includes(o.name));
  const fileFilterOptions = filterOptions.filter((o) => o.name !== '--exclude-dir');
  const excludeDirGlobs = filterOptions
    .filter((o) => o.name === '--exclude-dir')
    .map((o) => o.value.replace(/[\\/]+$/, ''));
  const missingFilterOption = missingValue.find((o) =>
    [...filterOptionNames, '-m', '--max-count', '-e', '--regexp'].includes(o),
  );
  if (missingFilterOption) {
    return (
      '[Console]::Error.WriteLine(' +
      psStr("grep: option '" + missingFilterOption + "' requires an argument") +
      '); $script:fx_exit = 2'
    );
  }
  const maxCountRaw = values.get('-m') ?? values.get('--max-count');
  let maxCount: number | null = null;
  if (maxCountRaw !== undefined) {
    if (!/^\d+$/.test(maxCountRaw)) {
      return (
        '[Console]::Error.WriteLine(' +
        psStr("grep: invalid max count '" + maxCountRaw + "'") +
        '); $script:fx_exit = 2'
      );
    }
    maxCount = parseInt(maxCountRaw, 10);
  }
  const ci = flags.has('i');
  const inv = flags.has('v');
  const num = flags.has('n');
  const cntMode = flags.has('c');
  const listMode = flags.has('l');
  const rec = flags.has('r') || flags.has('R');
  const ere = flags.has('E');
  const fixed = flags.has('F');
  const perl = flags.has('P') || longs.has('--perl-regexp');
  const word = flags.has('w');
  const quiet = flags.has('q');
  const onlyMatch = flags.has('o');
  const suppressFname = flags.has('h');
  const forceFname = flags.has('H');

  const toInt = (s: string | undefined): number => {
    const n = s === undefined ? NaN : parseInt(s, 10);
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  const ctxA = Math.max(toInt(values.get('-A')), toInt(values.get('-C')));
  const ctxB = Math.max(toInt(values.get('-B')), toInt(values.get('-C')));

  const regexpPats = valueEntries
    .filter((o) => o.name === '-e' || o.name === '--regexp')
    .map((o) => o.value);
  if (regexpPats.length === 0 && operandWords.length === 0) {
    return (
      "[Console]::Error.WriteLine('usage: grep [OPTION]... PATTERN [FILE]...'); $script:fx_exit = 2"
    );
  }
  const fileWords = regexpPats.length > 0 ? operandWords : operandWords.slice(1);
  if (perl && (ere || fixed)) {
    return "[Console]::Error.WriteLine('grep: conflicting matchers specified'); $script:fx_exit = 2";
  }
  if (perl && regexpPats.length > 1) {
    return "[Console]::Error.WriteLine('grep: the -P option only supports a single pattern'); $script:fx_exit = 2";
  }
  const multiFixed = fixed && regexpPats.length > 1;
  let patExpr = "''";
  if (perl) {
    const patternWord = regexpPats.length === 1 ? null : operandWords[0];
    const source = regexpPats.length === 1 ? regexpPats[0] : patternWord ? literalPattern(patternWord) : null;
    if (source === null) {
      throw new FauxnixParseError(
        'fauxnix: grep -P pattern must be a literal so unsupported PCRE can be rejected; use grep -E for a dynamic pattern',
      );
    }
    patExpr = psStr(pcreToDotNet(source));
  } else if (!multiFixed) {
    if (regexpPats.length > 1) {
      patExpr = psStr(
        regexpPats.map((p) => '(?:' + (ere ? ereToDotNet(p) : breToDotNet(p)) + ')').join('|'),
      );
    } else {
      const patternWord: Word =
        regexpPats.length === 1 ? [{ kind: 'Text', text: regexpPats[0] }] : operandWords[0];
      const patLit = literalOfWord(patternWord);
      if (fixed || patLit === null) {
        patExpr = textExpr(patternWord);
      } else {
        patExpr = psStr(ere ? ereToDotNet(patLit) : breToDotNet(patLit));
      }
    }
  }

  const lines: string[] = [PS_READTEXT_FN, PS_SPLITLINES_FN];

  // --- pattern objects -------------------------------------------------
  if (fixed) {
    if (multiFixed) {
      lines.push(
        '$fx_needles = @(' +
          regexpPats.map((p) => textExpr([{ kind: 'Text', text: p }])).join(', ') +
          ')',
      );
      if (ci) lines.push('$fx_needles_ll = @($fx_needles | ForEach-Object { $_.ToLower() })');
    } else {
      lines.push('$fx_needle = ' + patExpr);
      if (ci) lines.push('$fx_needle_ll = $fx_needle.ToLower()');
    }
  } else {
    lines.push('$fx_pat = ' + patExpr);
    if (word) {
      lines.push(
        perl
          ? "$fx_pat = '(?<![A-Za-z0-9_])(?:' + $fx_pat + ')(?![A-Za-z0-9_])'"
          : "$fx_pat = '(?<!\\w)(?:' + $fx_pat + ')(?!\\w)'",
      );
    }
    lines.push(
      ci
        ? '$fx_re = New-Object System.Text.RegularExpressions.Regex($fx_pat, [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)'
        : '$fx_re = New-Object System.Text.RegularExpressions.Regex($fx_pat)',
    );
  }

  // --- fx-gmatch: line test (-v applied once to the combined OR) --------
  lines.push('function fx-gmatch($l) {');
  if (fixed) {
    if (word) {
      if (ci) lines.push('  $lx = $l.ToLower()');
      const hay = ci ? '$lx' : '$l';
      if (multiFixed) {
        const arr = ci ? '$fx_needles_ll' : '$fx_needles';
        lines.push('  foreach ($fx_needle in ' + arr + ') {');
        lines.push('    $p = ' + hay + '.IndexOf($fx_needle)');
        lines.push('    while ($p -ge 0) {');
        lines.push('      $ok = $true');
        lines.push(
          "      if ($p -gt 0) { $c = " + hay + "[$p - 1]; $ok = -not ([char]::IsLetterOrDigit($c) -or $c -eq '_') }",
        );
        lines.push(
          '      if ($ok) { $e = $p + $fx_needle.Length; if ($e -lt ' + hay + '.Length) { $c = ' + hay + "[$e]; $ok = -not ([char]::IsLetterOrDigit($c) -or $c -eq '_') } }",
        );
        lines.push('      if ($ok) { return ' + pb(!inv) + ' }');
        lines.push('      $p = ' + hay + '.IndexOf($fx_needle, $p + 1)');
        lines.push('    }');
        lines.push('  }');
        lines.push('  return ' + pb(inv));
      } else {
        const needle = ci ? '$fx_needle_ll' : '$fx_needle';
        lines.push('  $p = ' + hay + '.IndexOf(' + needle + ')');
        lines.push('  while ($p -ge 0) {');
        lines.push('    $ok = $true');
        lines.push(
          "    if ($p -gt 0) { $c = " + hay + "[$p - 1]; $ok = -not ([char]::IsLetterOrDigit($c) -or $c -eq '_') }",
        );
        lines.push(
          '    if ($ok) { $e = $p + ' + needle + '.Length; if ($e -lt ' + hay + '.Length) { $c = ' + hay + "[$e]; $ok = -not ([char]::IsLetterOrDigit($c) -or $c -eq '_') } }",
        );
        lines.push('    if ($ok) { return ' + pb(!inv) + ' }');
        lines.push('    $p = ' + hay + '.IndexOf(' + needle + ', $p + 1)');
        lines.push('  }');
        lines.push('  return ' + pb(inv));
      }
    } else if (multiFixed) {
      const hay = ci ? '$l.ToLower()' : '$l';
      const arr = ci ? '$fx_needles_ll' : '$fx_needles';
      lines.push('  foreach ($fx_needle in ' + arr + ') {');
      lines.push('    if (' + hay + '.Contains($fx_needle)) { return ' + pb(!inv) + ' }');
      lines.push('  }');
      lines.push('  return ' + pb(inv));
    } else {
      const hay = ci ? '$l.ToLower()' : '$l';
      const needle = ci ? '$fx_needle_ll' : '$fx_needle';
      const hit = hay + '.Contains(' + needle + ')';
      lines.push('  return ' + (inv ? '-not (' + hit + ')' : hit));
    }
  } else {
    const hit = '$fx_re.IsMatch($l)';
    lines.push('  return ' + (inv ? '-not (' + hit + ')' : hit));
  }
  lines.push('}');

  // --- source collection -------------------------------------------------
  if (fileWords.length > 0) {
    lines.push(PS_GLOB_FN);
    lines.push(
      '$fx_fsel = @(' +
        fileFilterOptions
          .map(
            (o) =>
              '[pscustomobject]@{ Keep = ' +
              pb(o.name === '--include') +
              '; Glob = ' +
              psStr(o.value) +
              ' }',
          )
          .join(', ') +
        ')',
      '$fx_excd = @(' + excludeDirGlobs.map((g) => psStr(g)).join(', ') + ')',
      '$fx_srcs = @()',
      '$fx_err = $false',
      '$fx_recd = $false',
    );
    lines.push('function fx-globmatch($fx_name, $fx_glob, $fx_suffix) {');
    lines.push("  $fx_n = ([string]$fx_name).Replace('\\', '/')");
    lines.push("  $fx_p = ([string]$fx_glob).Replace('\\', '/')");
    lines.push('  if ($fx_n -like $fx_p) { return $true }');
    lines.push('  if ($fx_suffix) {');
    lines.push("    $fx_slash = $fx_n.IndexOf('/')");
    lines.push('    while ($fx_slash -ge 0 -and $fx_slash + 1 -lt $fx_n.Length) {');
    lines.push('      $fx_n = $fx_n.Substring($fx_slash + 1)');
    lines.push('      if ($fx_n -like $fx_p) { return $true }');
    lines.push("      $fx_slash = $fx_n.IndexOf('/')");
    lines.push('    }');
    lines.push('  }');
    lines.push('  return $false');
    lines.push('}');
    lines.push('function fx-anyglob($fx_name, $fx_globs, $fx_suffix) {');
    lines.push(
      '  foreach ($fx_glob in $fx_globs) { if (fx-globmatch $fx_name $fx_glob $fx_suffix) { return $true } }',
    );
    lines.push('  return $false');
    lines.push('}');
    lines.push('function fx-filewanted($fx_path, $fx_suffix) {');
    lines.push('  if ($fx_fsel.Count -eq 0) { return $true }');
    lines.push(
      '  $fx_name = if ($fx_suffix) { [string]$fx_path } else { [IO.Path]::GetFileName([string]$fx_path) }',
    );
    lines.push('  $fx_keep = -not [bool]$fx_fsel[0].Keep');
    lines.push(
      '  foreach ($fx_rule in $fx_fsel) { if (fx-globmatch $fx_name $fx_rule.Glob $fx_suffix) { $fx_keep = [bool]$fx_rule.Keep } }',
    );
    lines.push('  return $fx_keep');
    lines.push('}');
    if (rec) {
      lines.push('function fx-walkfiles($fx_root) {');
      lines.push('  $fx_dirs = New-Object System.Collections.Stack');
      lines.push('  $fx_dirs.Push([string]$fx_root)');
      lines.push('  while ($fx_dirs.Count -gt 0) {');
      lines.push('    $fx_cur = [string]$fx_dirs.Pop()');
      lines.push(
        '    foreach ($fx_item in @(Get-ChildItem -LiteralPath $fx_cur -Force -ErrorAction SilentlyContinue)) {',
      );
      lines.push('      if ($fx_item.PSIsContainer) {');
      lines.push(
        '        if (($fx_item.Attributes -band [IO.FileAttributes]::ReparsePoint) -eq 0 -and -not (fx-anyglob $fx_item.Name $fx_excd $false)) { $fx_dirs.Push($fx_item.FullName) }',
      );
      lines.push(
        '      } elseif (fx-filewanted $fx_item.FullName $false) { $fx_item.FullName }',
      );
      lines.push('    }');
      lines.push('  }');
      lines.push('}');
    }
    lines.push('foreach ($fx_o in ' + psArray(fileWords, globOperandExpr) + ') {');
    lines.push('  foreach ($fx_g in (fx-glob $fx_o)) {');
    lines.push(
      "    if (-not (Test-Path -LiteralPath $fx_g)) { [Console]::Error.WriteLine('grep: ' + $fx_g + ': No such file or directory'); $fx_err = $true; continue }",
    );
    lines.push('    if (Test-Path -LiteralPath $fx_g -PathType Container) {');
    if (rec) {
      lines.push('      $fx_dir = Get-Item -LiteralPath $fx_g');
      lines.push('      if (fx-anyglob $fx_g $fx_excd $true) { continue }');
      lines.push('      $fx_recd = $true');
      lines.push('      $fx_srcs += @(fx-walkfiles $fx_dir.FullName)');
    } else {
      lines.push(
        "      [Console]::Error.WriteLine('grep: ' + $fx_g + ': Is a directory'); $fx_err = $true",
      );
    }
    lines.push('    } elseif (fx-filewanted $fx_g $true) { $fx_srcs += $fx_g }');
    lines.push('  }');
    lines.push('}');
    lines.push('$fx_pre = $false');
    lines.push(
      'if (-not ' +
        pb(suppressFname) +
        ') { if (' +
        pb(forceFname) +
        ' -or $fx_srcs.Count -gt 1 -or $fx_recd) { $fx_pre = $true } }',
    );
  }

  // --- line emit helper (normal / context modes) -------------------------
  lines.push('function fx-emitline($i, $s) {');
  if (num) lines.push("  $s = ([string]($i + 1)) + ':' + $s");
  lines.push("  if ($fx_pre) { $s = $fx_disp + ':' + $s }");
  lines.push('  $s');
  lines.push('}');

  // --- per-source scan body ----------------------------------------------
  const scan: string[] = [];
  if (maxCount !== null) scan.push('$fx_mleft = ' + maxCount);
  if (cntMode) {
    scan.push('$fx_c = 0');
    scan.push('for ($fx_i = 0; $fx_i -lt $fx_ls.Count; $fx_i++) {');
    if (maxCount !== null) scan.push('  if ($fx_mleft -le 0) { break }');
    scan.push(
      '  if (fx-gmatch $fx_ls[$fx_i]) { $fx_c++' +
        (maxCount !== null ? '; $fx_mleft--; if ($fx_mleft -le 0) { break }' : '') +
        ' }',
    );
    scan.push('}');
    scan.push('if ($fx_c -gt 0) { $fx_any = $true }');
    scan.push(
      'if ($fx_pre) { $fx_disp + \':\' + [string]$fx_c } else { [string]$fx_c }',
    );
  } else if (listMode) {
    scan.push('$fx_hit1 = $false');
    scan.push('for ($fx_i = 0; $fx_i -lt $fx_ls.Count; $fx_i++) {');
    if (maxCount !== null) scan.push('  if ($fx_mleft -le 0) { break }');
    scan.push('  if (fx-gmatch $fx_ls[$fx_i]) { $fx_hit1 = $true; break }');
    scan.push('}');
    scan.push('if ($fx_hit1) { $fx_any = $true; $fx_disp }');
  } else if (quiet) {
    scan.push('for ($fx_i = 0; $fx_i -lt $fx_ls.Count; $fx_i++) {');
    if (maxCount !== null) scan.push('  if ($fx_mleft -le 0) { break }');
    scan.push('  if (fx-gmatch $fx_ls[$fx_i]) { $fx_any = $true; break }');
    scan.push('}');
  } else {
    scan.push('$fx_hits = @()');
    scan.push('for ($fx_i = 0; $fx_i -lt $fx_ls.Count; $fx_i++) {');
    if (maxCount !== null) scan.push('  if ($fx_mleft -le 0) { break }');
    scan.push('  $fx_l = $fx_ls[$fx_i]');
    scan.push('  if (fx-gmatch $fx_l) {');
    scan.push('    $fx_any = $true');
    if (maxCount !== null) scan.push('    $fx_mleft--');
    if (onlyMatch && !inv) {
      if (fixed) {
        // GNU -o: emit leftmost-longest matches in input order, not per-needle.
        if (ci) scan.push('    $lx = $fx_l.ToLower()');
        const hay = ci ? '$lx' : '$fx_l';
        const needleArr = multiFixed
          ? ci
            ? '$fx_needles_ll'
            : '$fx_needles'
          : '@(' + (ci ? '$fx_needle_ll' : '$fx_needle') + ')';
        scan.push('    $fx_cands = New-Object System.Collections.Generic.List[object]');
        scan.push('    foreach ($fx_needle in ' + needleArr + ') {');
        scan.push('      if ($fx_needle.Length -lt 1) { continue }');
        scan.push('      $p = ' + hay + '.IndexOf($fx_needle)');
        scan.push('      while ($p -ge 0) {');
        if (word) {
          scan.push('        $ok = $true');
          scan.push(
            "        if ($p -gt 0) { $c = " +
              hay +
              "[$p - 1]; $ok = -not ([char]::IsLetterOrDigit($c) -or $c -eq '_') }",
          );
          scan.push(
            '        if ($ok) { $e = $p + $fx_needle.Length; if ($e -lt ' +
              hay +
              '.Length) { $c = ' +
              hay +
              "[$e]; $ok = -not ([char]::IsLetterOrDigit($c) -or $c -eq '_') } }",
          );
          scan.push(
            '        if ($ok) { [void]$fx_cands.Add([pscustomobject]@{ Start = $p; Len = $fx_needle.Length }) }',
          );
        } else {
          scan.push(
            '        [void]$fx_cands.Add([pscustomobject]@{ Start = $p; Len = $fx_needle.Length })',
          );
        }
        scan.push('        $p = ' + hay + '.IndexOf($fx_needle, $p + 1)');
        scan.push('      }');
        scan.push('    }');
        scan.push('    $fx_end = 0');
        scan.push(
          '    foreach ($fx_c in @($fx_cands | Sort-Object Start, @{ Expression = { $_.Len }; Descending = $true })) {',
        );
        scan.push('      if ($fx_c.Start -ge $fx_end) {');
        scan.push('        fx-emitline $fx_i (' + hay + '.Substring($fx_c.Start, $fx_c.Len))');
        scan.push('        $fx_end = $fx_c.Start + $fx_c.Len');
        scan.push('      }');
        scan.push('    }');
      } else {
        scan.push(
          perl
            ? '    foreach ($fx_m in $fx_re.Matches($fx_l)) { if ($fx_m.Length -gt 0) { fx-emitline $fx_i $fx_m.Value } }'
            : '    foreach ($fx_m in $fx_re.Matches($fx_l)) { fx-emitline $fx_i $fx_m.Value }',
        );
      }
    } else if (!onlyMatch) {
      scan.push('    $fx_hits += $fx_i');
    }
    if (maxCount !== null) scan.push('    if ($fx_mleft -le 0) { break }');
    scan.push('  }');
    scan.push('}');
    if (!onlyMatch) {
      if (ctxA > 0 || ctxB > 0) {
        scan.push('$fx_show = @()');
        scan.push('foreach ($fx_h in $fx_hits) {');
        scan.push('  $lo = $fx_h - ' + ctxB + '; if ($lo -lt 0) { $lo = 0 }');
        scan.push(
          '  $hi = $fx_h + ' + ctxA + '; if ($hi -gt $fx_ls.Count - 1) { $hi = $fx_ls.Count - 1 }',
        );
        scan.push('  $fx_show += ,@($lo, $hi)');
        scan.push('}');
        scan.push('$g0 = -1; $g1 = -1');
        scan.push('foreach ($w in $fx_show) {');
        scan.push('  if ($g0 -lt 0) { $g0 = $w[0]; $g1 = $w[1] }');
        scan.push('  elseif ($w[0] -le $g1 + 1) { if ($w[1] -gt $g1) { $g1 = $w[1] } }');
        scan.push('  else {');
        scan.push(
          '    for ($fx_j = $g0; $fx_j -le $g1; $fx_j++) { fx-emitline $fx_j $fx_ls[$fx_j] }',
        );
        scan.push("    '--'");
        scan.push('    $g0 = $w[0]; $g1 = $w[1]');
        scan.push('  }');
        scan.push('}');
        scan.push(
          'if ($g0 -ge 0) { for ($fx_j = $g0; $fx_j -le $g1; $fx_j++) { fx-emitline $fx_j $fx_ls[$fx_j] } }',
        );
      } else {
        scan.push('foreach ($fx_h in $fx_hits) { fx-emitline $fx_h $fx_ls[$fx_h] }');
      }
    }
  }

  lines.push('$fx_any = $false');
  if (fileWords.length > 0) {
    lines.push('foreach ($fx_f in $fx_srcs) {');
    lines.push('  $fx_ls = @(fx-splitlines (fx-read $fx_f))');
    lines.push('  $fx_disp = $fx_f');
    for (const l of scan) lines.push('  ' + l);
    lines.push('}');
  } else {
    lines.push('$fx_pre = $false');
    lines.push("$fx_disp = '(standard input)'");
    lines.push(STDIN_LINES);
    lines.push('$fx_ls = $fx_in');
    for (const l of scan) lines.push(l);
  }

  lines.push('if ($fx_any) { $script:fx_exit = 0 } else { $script:fx_exit = 1 }');
  if (!quiet) lines.push('if ($fx_err) { $script:fx_exit = 2 }');
  return lines.join('\n');
};

/* ------------------------------------------------------------------ */
/* sed — parsed at translate time, executed as a PS state machine       */
/* ------------------------------------------------------------------ */

type SedAddr =
  | { k: 'line'; n: number }
  | { k: 'last' }
  | { k: 're'; re: string; ci: boolean }
  | { k: 'step'; first: number; step: number };

interface SedCmdBase {
  a1?: SedAddr;
  a2?: SedAddr;
}
interface SedS extends SedCmdBase {
  k: 's';
  re: string;
  repl: string; // .NET substitution syntax
  g: boolean;
  ci: boolean;
  p: boolean;
  nth: number;
}
interface SedY extends SedCmdBase {
  k: 'y';
  set1: string[];
  set2: string[];
}
interface SedQ extends SedCmdBase {
  k: 'q' | 'd' | 'p';
  qn?: number;
}
type SedCmd = SedS | SedY | SedQ;

/** sed s-command RHS → .NET Regex substitution string. */
function sedReplToNet(repl: string, delim: string): string {
  let out = '';
  let i = 0;
  while (i < repl.length) {
    const c = repl[i];
    if (c === '\\' && i + 1 < repl.length) {
      const n = repl[i + 1];
      if (n === delim) out += delim;
      else if (n === '\\') out += '\\';
      else if (n === 'n') out += '\n';
      else if (n === 't') out += '\t';
      else if (n === '&') out += '&';
      else if (n === '0') out += '$&';
      else if (/[1-9]/.test(n)) {
        // \10 is group 1 and a literal 0. $10 would be group 10.
        const next = repl[i + 2];
        if (next !== undefined && /[0-9]/.test(next)) out += '${' + n + '}';
        else out += '$' + n;
      } else out += '\\' + n;
      i += 2;
      continue;
    }
    if (c === '&') {
      out += '$&';
      i++;
      continue;
    }
    if (c === '$') {
      out += '$$';
      i++;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

interface SedScan {
  s: string;
  i: number;
}

function parseSedAddr(p: SedScan, isEre: boolean): SedAddr | undefined {
  const s = p.s;
  let i = p.i;
  while (i < s.length && s[i] === ' ') i++;
  p.i = i;
  if (i >= s.length) return undefined;
  const c = s[i];
  if (c === '$' && s[i + 1] !== '!') {
    p.i = i + 1;
    return { k: 'last' };
  }
  if (c === '/' || (c === '\\' && s[i + 1] !== undefined && !/[a-zA-Z0-9]/.test(s[i + 1]))) {
    const esc = c === '\\';
    const delim = esc ? s[i + 1] : '/';
    let j = esc ? i + 2 : i + 1;
    let re = '';
    while (j < s.length && s[j] !== delim) {
      if (s[j] === '\\' && j + 1 < s.length) {
        if (s[j + 1] === delim) re += delim;
        else re += s[j] + s[j + 1];
        j += 2;
        continue;
      }
      re += s[j];
      j++;
    }
    if (j >= s.length) {
      throw new FauxnixParseError('fauxnix: sed unterminated regular expression');
    }
    j++;
    let ci = false;
    while (j < s.length && (s[j] === 'I' || s[j] === 'M')) {
      if (s[j] === 'I') ci = true;
      j++;
    }
    p.i = j;
    return { k: 're', re: isEre ? ereToDotNet(re) : breToDotNet(re), ci };
  }
  const dm = s.slice(i).match(/^(\d+)/);
  if (dm) {
    let n = parseInt(dm[1], 10);
    i += dm[1].length;
    if (s[i] === '~') {
      const sm = s.slice(i + 1).match(/^(\d+)/);
      if (!sm || parseInt(sm[1], 10) <= 0) {
        throw new FauxnixParseError('fauxnix: sed invalid step address');
      }
      const step = parseInt(sm[1], 10);
      if (n === 0) n = step;
      p.i = i + 1 + sm[1].length;
      return { k: 'step', first: n, step };
    }
    p.i = i;
    return { k: 'line', n };
  }
  return undefined;
}

const SED_UNSUPPORTED: Record<string, string> = {
  '{': 'sed { } blocks',
  '}': 'sed { } blocks',
  ':': 'sed labels',
  b: 'sed branches (b)',
  t: 'sed branches (t)',
  T: 'sed branches (T)',
  h: 'sed hold space (h)',
  H: 'sed hold space (H)',
  g: 'sed hold space (g)',
  G: 'sed hold space (G)',
  x: 'sed hold space (x)',
  n: 'sed multi-line (n)',
  N: 'sed multi-line (N)',
  P: 'sed multi-line (P)',
  D: 'sed multi-line (D)',
  w: 'sed write-to-file (w)',
  W: 'sed write-to-file (W)',
  r: 'sed read-file (r)',
  R: 'sed read-file (R)',
  a: 'sed append (a\\)',
  i: 'sed insert (i\\)',
  c: 'sed change (c\\)',
  e: 'sed execute (e)',
  F: 'sed filename (F)',
  z: 'sed zap (z)',
  l: 'sed list (l)',
  v: 'sed version (v)',
  L: 'sed line length (L)',
  Q: 'sed quit-two (Q)',
};

function parseSedScript(src: string, isEre: boolean): SedCmd[] {
  const out: SedCmd[] = [];
  const p: SedScan = { s: src, i: 0 };
  const s = src;
  while (p.i < s.length) {
    let i = p.i;
    while (i < s.length && ' \t\r\n;'.includes(s[i])) i++;
    if (i >= s.length) break;
    if (s[i] === '#') {
      while (i < s.length && s[i] !== '\n') i++;
      p.i = i;
      continue;
    }
    p.i = i;
    const a1 = parseSedAddr(p, isEre);
    i = p.i;
    while (i < s.length && s[i] === ' ') i++;
    let a2: SedAddr | undefined;
    if (s[i] === ',') {
      p.i = i + 1;
      a2 = parseSedAddr(p, isEre);
      if (a2 === undefined) {
        throw new FauxnixParseError('fauxnix: sed expected address after ,');
      }
      i = p.i;
      while (i < s.length && s[i] === ' ') i++;
    }
    p.i = i;
    if (p.i >= s.length) throw new FauxnixParseError('fauxnix: sed missing command');
    if (s[p.i] === '!') {
      throw new FauxnixParseError('fauxnix: sed address negation is not supported yet');
    }
    const c = s[p.i];
    if (c === 's') {
      const d = s[p.i + 1];
      if (d === undefined || /[a-zA-Z0-9\\]/.test(d)) {
        throw new FauxnixParseError('fauxnix: sed invalid s command delimiter');
      }
      const readDelim = (): string => {
        let j = p.i;
        let body = '';
        while (j < s.length && s[j] !== d) {
          if (s[j] === '\\' && j + 1 < s.length) {
            if (s[j + 1] === d) body += d;
            else body += s[j] + s[j + 1];
            j += 2;
            continue;
          }
          body += s[j];
          j++;
        }
        if (j >= s.length) throw new FauxnixParseError('fauxnix: sed unterminated s command');
        p.i = j + 1;
        return body;
      };
      p.i = p.i + 2; // past 's' + delimiter
      const re = readDelim();
      const raw = readDelim();
      let g = false;
      let ci = false;
      let pr = false;
      let nth = 1;
      while (p.i < s.length && /[0-9gipImM]/.test(s[p.i])) {
        const f = s[p.i];
        if (f === 'g') g = true;
        else if (f === 'i' || f === 'I') ci = true;
        else if (f === 'p') pr = true;
        else if (/[0-9]/.test(f)) {
          const dm = s.slice(p.i).match(/^(\d+)/)!;
          nth = parseInt(dm[1], 10);
          if (nth === 0) {
            throw new FauxnixParseError('fauxnix: sed s command number flag must be > 0');
          }
          p.i += dm[1].length - 1;
        }
        p.i++;
      }
      out.push({
        k: 's',
        a1,
        a2,
        re: isEre ? ereToDotNet(re) : breToDotNet(re),
        repl: sedReplToNet(raw, d),
        g,
        ci,
        p: pr,
        nth,
      });
      continue;
    }
    if (c === 'y') {
      const d = s[p.i + 1];
      if (d === undefined || /[a-zA-Z0-9\\]/.test(d)) {
        throw new FauxnixParseError('fauxnix: sed invalid y command delimiter');
      }
      p.i = p.i + 2; // past 'y' + delimiter
      const readSet = (): string[] => {
        const set: string[] = [];
        while (p.i < s.length && s[p.i] !== d) {
          if (s[p.i] === '\\' && p.i + 1 < s.length) {
            const n = s[p.i + 1];
            if (n === d) set.push(d);
            else if (n === 'n') set.push('\n');
            else if (n === 't') set.push('\t');
            else if (n === '\\') set.push('\\');
            else set.push(n);
            p.i += 2;
            continue;
          }
          set.push(s[p.i]);
          p.i++;
        }
        if (p.i >= s.length) {
          throw new FauxnixParseError('fauxnix: sed unterminated y command');
        }
        p.i++; // past delimiter
        return set;
      };
      const set1 = readSet();
      const set2 = readSet();
      if (set1.length !== set2.length) {
        throw new FauxnixParseError("fauxnix: sed strings for 'y' command are different lengths");
      }
      out.push({ k: 'y', a1, a2, set1, set2 });
      continue;
    }
    if (c === 'd' || c === 'p' || c === 'q') {
      let j = p.i + 1;
      let qn: number | undefined;
      if (c === 'q') {
        while (j < s.length && s[j] === ' ') j++;
        const dm = s.slice(j).match(/^(\d+)/);
        if (dm) {
          qn = parseInt(dm[1], 10);
          j += dm[1].length;
        }
      }
      p.i = j;
      out.push({ k: c, a1, a2, qn });
      continue;
    }
    const name = SED_UNSUPPORTED[c];
    if (name) throw new FauxnixParseError('fauxnix: ' + name + ' is not supported yet');
    throw new FauxnixParseError("fauxnix: sed command '" + c + "' is not supported yet");
  }
  return out;
}

const sed: Handler = (args, ctx) => {
  // custom argv parse: -i takes an ATTACHED suffix; -e/-f take attached or next
  const raw = args.map((w) => wordToString(w));
  let noPrint = false;
  let isEre = false;
  let suffix: string | null = null; // null = not in-place, '' = in-place no backup
  const scripts: string[] = [];
  const operandWords: Word[] = [];
  let i = 0;
  let onlyOps = false;
  while (i < raw.length) {
    const a = raw[i];
    if (!onlyOps && a === '--') {
      onlyOps = true;
    } else if (!onlyOps && a.startsWith('--')) {
      if (a === '--in-place' || a.startsWith('--in-place=')) {
        suffix = a === '--in-place' ? '' : a.slice('--in-place='.length);
      } else if (a === '--regexp-extended') isEre = true;
      else if (a === '--quiet' || a === '--silent') noPrint = true;
    } else if (!onlyOps && a.startsWith('-') && a.length > 1) {
      const body = a.slice(1);
      for (let c = 0; c < body.length; c++) {
        const ch = body[c];
        if (ch === 'n') noPrint = true;
        else if (ch === 'E' || ch === 'r') isEre = true;
        else if (ch === 's' || ch === 'u' || ch === 'z') {
          /* accepted, no-op for us */
        } else if (ch === 'e' || ch === 'f') {
          const rest = body.slice(c + 1);
          let val: string;
          if (rest) {
            val = rest;
          } else if (i + 1 < raw.length) {
            val = raw[i + 1];
            i++;
          } else {
            throw new FauxnixParseError('fauxnix: sed -' + ch + ' requires an argument');
          }
          if (ch === 'f') {
            if (ctx.translationMode === 'pure') {
              throw new FauxnixParseError(PURE_SED_FILE_MESSAGE);
            }
            try {
              val = readFileSync(nodePathOf(val), 'utf8');
            } catch {
              throw new FauxnixParseError("fauxnix: sed can't read script file " + val);
            }
          }
          scripts.push(val);
          break;
        } else if (ch === 'i') {
          suffix = body.slice(c + 1);
          break;
        } else {
          throw new FauxnixParseError('fauxnix: sed -' + ch + ' is not supported yet');
        }
      }
    } else {
      operandWords.push(args[i]);
    }
    i++;
  }

  if (scripts.length === 0 && operandWords.length === 0) {
    return "[Console]::Error.WriteLine('sed: no script was given'); $script:fx_exit = 1";
  }
  let scriptSrc: string;
  if (scripts.length === 0) {
    scriptSrc = wordToString(operandWords[0]);
    operandWords.shift();
  } else {
    scriptSrc = scripts.join('\n');
  }
  const cmds = parseSedScript(scriptSrc, isEre);
  const inPlace = suffix !== null;

  if (inPlace && operandWords.length === 0) {
    return "[Console]::Error.WriteLine('sed: -i may not be used with stdin'); $script:fx_exit = 1";
  }

  const lines: string[] = [PS_READTEXT_FN, PS_SPLITLINES_FN];
  if (operandWords.length > 0) lines.push(PS_GLOB_FN);

  // hoisted regex objects / y-arrays / range flags
  const hoisted: string[] = [];
  const rangeFlags: string[] = [];
  cmds.forEach((cmd, idx) => {
    if (cmd.k === 's') {
      hoisted.push(
        cmd.ci
          ? '$fx_r' + idx + ' = New-Object System.Text.RegularExpressions.Regex(' + psStr(cmd.re) + ', [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)'
          : '$fx_r' + idx + ' = New-Object System.Text.RegularExpressions.Regex(' + psStr(cmd.re) + ')',
      );
    } else if (cmd.k === 'y') {
      hoisted.push(
        '$fx_y' + idx + 'a = [char[]](' + cmd.set1.map((ch) => ch.charCodeAt(0)).join(', ') + ')',
      );
      hoisted.push(
        '$fx_y' + idx + 'b = [char[]](' + cmd.set2.map((ch) => ch.charCodeAt(0)).join(', ') + ')',
      );
    }
    if (cmd.a1 && cmd.a2) rangeFlags.push('$fx_rg' + idx + ' = $false');
  });

  // regex objects for regex addresses (deduped)
  const addrVar = new Map<string, string>();
  for (const cmd of cmds) {
    for (const a of [cmd.a1, cmd.a2]) {
      if (a && a.k === 're') {
        const key = a.re + '``' + String(a.ci);
        if (!addrVar.has(key)) {
          const name = '$fx_ar' + addrVar.size;
          addrVar.set(key, name);
          hoisted.push(
            a.ci
              ? name + ' = New-Object System.Text.RegularExpressions.Regex(' + psStr(a.re) + ', [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)'
              : name + ' = New-Object System.Text.RegularExpressions.Regex(' + psStr(a.re) + ')',
          );
        }
      }
    }
  }

  const addrTest = (a: SedAddr): string => {
    switch (a.k) {
      case 'line':
        return '($fx_lno -eq ' + a.n + ')';
      case 'last':
        return '($fx_lno -eq $fx_n)';
      case 're':
        return '(' + addrVar.get(a.re + '``' + String(a.ci)) + '.IsMatch($fx_ps))';
      case 'step': {
        const first = a.first === 0 ? a.step : a.first;
        return (
          '($fx_lno -ge ' + first + ' -and (($fx_lno - ' + first + ') % ' + a.step + ') -eq 0)'
        );
      }
    }
  };

  const cmdBlocks: string[] = [];
  cmds.forEach((cmd, idx) => {
    const block: string[] = [];
    if (cmd.a2 && cmd.a1) {
      const bothNum = cmd.a1.k === 'line' && cmd.a2.k === 'line' && cmd.a2.n <= cmd.a1.n;
      if (bothNum) {
        block.push('$fx_sel = ' + addrTest(cmd.a1));
      } else {
        block.push('if ($fx_rg' + idx + ') {');
        block.push('  $fx_sel = $true');
        block.push('  if (' + addrTest(cmd.a2) + ') { $fx_rg' + idx + ' = $false }');
        block.push('} elseif (' + addrTest(cmd.a1) + ') {');
        block.push('  $fx_sel = $true');
        block.push('  $fx_rg' + idx + ' = $true');
        block.push('} else {');
        block.push('  $fx_sel = $false');
        block.push('}');
      }
    } else if (cmd.a1) {
      block.push('$fx_sel = ' + addrTest(cmd.a1));
    } else {
      block.push('$fx_sel = $true');
    }
    block.push('if ($fx_sel) {');
    if (cmd.k === 's') {
      block.push('  $fx_ms = $fx_r' + idx + '.Matches($fx_ps)');
      block.push('  if ($fx_ms.Count -ge 1) {');
      block.push('    $fx_sb = New-Object System.Text.StringBuilder');
      block.push('    $fx_lastp = 0');
      block.push('    $fx_kk = 0');
      block.push('    $fx_did = $false');
      block.push('    foreach ($fx_m in $fx_ms) {');
      block.push('      $fx_kk++');
      if (cmd.nth > 1) block.push('      if ($fx_kk -lt ' + cmd.nth + ') { continue }');
      block.push(
        '      [void]$fx_sb.Append($fx_ps.Substring($fx_lastp, $fx_m.Index - $fx_lastp))',
      );
      block.push('      [void]$fx_sb.Append($fx_m.Result(' + psStrFlat(cmd.repl) + '))');
      block.push('      $fx_lastp = $fx_m.Index + $fx_m.Length');
      block.push('      $fx_did = $true');
      if (!cmd.g) block.push('      break');
      block.push('    }');
      block.push('    [void]$fx_sb.Append($fx_ps.Substring($fx_lastp))');
      block.push('    $fx_ps = $fx_sb.ToString()');
      if (cmd.p) block.push('    if ($fx_did) { $fx_out.Add($fx_ps) }');
      block.push('  }');
    } else if (cmd.k === 'y') {
      block.push('  $fx_sb = New-Object System.Text.StringBuilder');
      block.push('  foreach ($fx_ch in $fx_ps.ToCharArray()) {');
      block.push('    $fx_ix = [array]::IndexOf($fx_y' + idx + 'a, $fx_ch)');
      block.push(
        '    if ($fx_ix -ge 0) { [void]$fx_sb.Append($fx_y' + idx + 'b[$fx_ix]) } else { [void]$fx_sb.Append($fx_ch) }',
      );
      block.push('  }');
      block.push('  $fx_ps = $fx_sb.ToString()');
    } else if (cmd.k === 'd') {
      block.push('  $fx_del = $true');
    } else if (cmd.k === 'p') {
      block.push('  $fx_out.Add($fx_ps)');
    } else {
      block.push('  $fx_stop = $true');
      if (cmd.qn !== undefined) block.push('  $fx_qn = ' + cmd.qn);
    }
    block.push('}');
    cmdBlocks.push(block.join('\n'));
  });

  const loopBody: string[] = [];
  loopBody.push('$fx_lno = $fx_i + 1');
  loopBody.push('$fx_ps = $fx_lines[$fx_i]');
  loopBody.push('$fx_del = $false');
  cmdBlocks.forEach((blk, idx) => {
    const guarded = blk
      .split('\n')
      .map((l) => (l === '' ? l : '  ' + l))
      .join('\n');
    if (idx === 0) {
      loopBody.push(blk);
    } else {
      loopBody.push('if (-not $fx_del -and -not $fx_stop) {');
      loopBody.push(guarded);
      loopBody.push('}');
    }
  });
  loopBody.push('if (-not ' + pb(noPrint) + ' -and -not $fx_del) { $fx_out.Add($fx_ps) }');

  const scanFile: string[] = [];
  scanFile.push('$fx_lines = @(fx-splitlines (fx-read $fx_f))');
  scanFile.push('$fx_n = $fx_lines.Count');
  scanFile.push('$fx_out = New-Object System.Collections.Generic.List[string]');
  scanFile.push('$fx_stop = $false');
  for (const f of rangeFlags) scanFile.push(f);
  scanFile.push('for ($fx_i = 0; $fx_i -lt $fx_n -and -not $fx_stop; $fx_i++) {');
  for (const l of loopBody) scanFile.push('  ' + l);
  scanFile.push('}');
  if (inPlace) {
    scanFile.push(
      "if ($fx_out.Count -gt 0) { $fx_text = ($fx_out -join [string][char]10) + [string][char]10 } else { $fx_text = '' }",
    );
    if (suffix !== '') {
      const sfx = suffix as string;
      scanFile.push(
        'try { Copy-Item -LiteralPath $fx_f -Destination ($fx_f + ' + psStr(sfx) + ') -Force } catch {}',
      );
    }
    scanFile.push(
      '[IO.File]::WriteAllText($fx_f, $fx_text, (New-Object System.Text.UTF8Encoding($false)))',
    );
  } else {
    scanFile.push('foreach ($fx_l in $fx_out) { $fx_l }');
  }

  lines.push(...hoisted);
  lines.push('$fx_qn = 0');

  if (operandWords.length > 0) {
    lines.push(
      ...psCollectSources(
        psArray(operandWords, globOperandExpr),
        (v) =>
          "[Console]::Error.WriteLine('sed: can''t read ' + " + v + " + ': No such file or directory')",
        true,
      ),
    );
    lines.push('foreach ($fx_f in $fx_srcs) {');
    for (const l of scanFile) lines.push('  ' + l);
    lines.push('}');
  } else {
    lines.push('$fx_err = $false');
    lines.push(STDIN_LINES);
    lines.push('$fx_lines = $fx_in');
    lines.push('$fx_n = $fx_lines.Count');
    lines.push('$fx_out = New-Object System.Collections.Generic.List[string]');
    lines.push('$fx_stop = $false');
    for (const f of rangeFlags) lines.push(f);
    lines.push('for ($fx_i = 0; $fx_i -lt $fx_n -and -not $fx_stop; $fx_i++) {');
    for (const l of loopBody) lines.push('  ' + l);
    lines.push('}');
    lines.push('foreach ($fx_l in $fx_out) { $fx_l }');
  }

  lines.push('$script:fx_exit = $fx_qn');
  lines.push('if ($fx_err) { $script:fx_exit = 2 }');
  return lines.join('\n');
};

/* ------------------------------------------------------------------ */
/* awk — mini-interpreter parsed at translate time                     */
/* ------------------------------------------------------------------ */

type AExpr =
  | { k: 'num'; v: number }
  | { k: 'str'; v: string }
  | { k: 'var'; name: string }
  | { k: 'field'; idx: number }
  | { k: 'fieldnf' }
  | { k: 'nr' }
  | { k: 'nf' }
  | { k: 'matchre'; re: string; neg: boolean; lhs: AExpr | null }
  | { k: 'bin'; op: string; l: AExpr; r: AExpr }
  | { k: 'un'; op: string; e: AExpr }
  | { k: 'call'; fn: string; args: AExpr[] }
  | { k: 'aget'; name: string; idx: AExpr }
  | { k: 'tern'; c: AExpr; t: AExpr; f: AExpr }
  | { k: 'preinc'; name: string; delta: number }
  | { k: 'postinc'; name: string; delta: number };

type AStmt =
  | { k: 'print'; args: AExpr[] }
  | { k: 'printf'; fmt: string; args: AExpr[] }
  | { k: 'assign'; name: string; op: string; e: AExpr }
  | { k: 'fieldassign'; index: number; e: AExpr }
  | { k: 'exit'; code: AExpr | null }
  | { k: 'if'; cond: AExpr; then: AStmt[]; else: AStmt[] | null }
  | { k: 'while'; cond: AExpr; body: AStmt[] }
  | { k: 'cfor'; init: AStmt | null; cond: AExpr | null; step: AStmt | null; body: AStmt[] }
  | { k: 'block'; body: AStmt[] }
  | { k: 'side'; e: AExpr };

interface AwkItem {
  pat: AExpr | null;
  act: AStmt[] | null; // null = default { print }
}

interface AwkProgram {
  begin: AStmt[];
  items: AwkItem[];
  end: AStmt[];
  vars: Set<string>;
  arrays: Set<string>;
  regexes: string[];
}

const AWK_UNSUPPORTED_FNS = [
  'sin', 'cos', 'atan2', 'sqrt', 'exp', 'log', 'rand', 'srand',
  'system', 'match',
  'and', 'or', 'xor', 'compl', 'lshift', 'rshift', 'fflush', 'getline',
];

/** Builtins that are calls only — a bare name is a syntax error in gawk, not a variable. */
const AWK_CALL_FNS = new Set(['sub', 'gsub', 'split', 'sprintf', 'index', 'int']);

function awkUnsupportedFn(name: string): string {
  return (
    'fauxnix: awk ' +
    name +
    ' is not supported yet; rewrite it with print, printf, substr, tolower, toupper, length, sub, gsub, split, sprintf, index, or int instead'
  );
}

function awkSomeStmt(stmts: AStmt[], pred: (st: AStmt) => boolean): boolean {
  for (const st of stmts) {
    if (pred(st)) return true;
    if (st.k === 'if') {
      if (awkSomeStmt(st.then, pred) || (st.else !== null && awkSomeStmt(st.else, pred))) return true;
    } else if (st.k === 'while' || st.k === 'cfor' || st.k === 'block') {
      if (awkSomeStmt(st.body, pred)) return true;
    }
  }
  return false;
}

function awkStmtCanExit(st: AStmt): boolean {
  return awkSomeStmt([st], (s) => s.k === 'exit');
}

function awkWalkExpr(e: AExpr, fn: (e: AExpr) => void): void {
  fn(e);
  switch (e.k) {
    case 'bin':
      awkWalkExpr(e.l, fn);
      awkWalkExpr(e.r, fn);
      break;
    case 'un':
      awkWalkExpr(e.e, fn);
      break;
    case 'call':
      for (const a of e.args) awkWalkExpr(a, fn);
      break;
    case 'tern':
      awkWalkExpr(e.c, fn);
      awkWalkExpr(e.t, fn);
      awkWalkExpr(e.f, fn);
      break;
    case 'aget':
      awkWalkExpr(e.idx, fn);
      break;
    default:
      break;
  }
}

function awkWalkStmt(st: AStmt, fn: (e: AExpr) => void): void {
  switch (st.k) {
    case 'print':
      for (const a of st.args) awkWalkExpr(a, fn);
      break;
    case 'printf':
      for (const a of st.args) awkWalkExpr(a, fn);
      break;
    case 'assign':
      awkWalkExpr(st.e, fn);
      break;
    case 'fieldassign':
      awkWalkExpr(st.e, fn);
      break;
    case 'exit':
      if (st.code) awkWalkExpr(st.code, fn);
      break;
    case 'if':
      awkWalkExpr(st.cond, fn);
      for (const s of st.then) awkWalkStmt(s, fn);
      if (st.else) for (const s of st.else) awkWalkStmt(s, fn);
      break;
    case 'while':
      awkWalkExpr(st.cond, fn);
      for (const s of st.body) awkWalkStmt(s, fn);
      break;
    case 'cfor':
      if (st.init) awkWalkStmt(st.init, fn);
      if (st.cond) awkWalkExpr(st.cond, fn);
      if (st.step) awkWalkStmt(st.step, fn);
      for (const s of st.body) awkWalkStmt(s, fn);
      break;
    case 'block':
      for (const s of st.body) awkWalkStmt(s, fn);
      break;
    case 'side':
      awkWalkExpr(st.e, fn);
      break;
    default:
      break;
  }
}

function awkWalkProgram(prog: AwkProgram, fn: (e: AExpr) => void): void {
  const stmts = [
    ...prog.begin,
    ...prog.items.flatMap((item) => item.act ?? []),
    ...prog.end,
  ];
  for (const st of stmts) awkWalkStmt(st, fn);
  for (const item of prog.items) {
    if (item.pat) awkWalkExpr(item.pat, fn);
  }
}

class AwkParser {
  private s: string;
  private i: number;
  private vars: Set<string>;
  private arrays: Set<string>;
  private regexes: Set<string>;

  constructor(s: string) {
    this.s = s;
    this.i = 0;
    this.vars = new Set();
    this.arrays = new Set();
    this.regexes = new Set();
  }

  private noteScalar(name: string): void {
    if (this.arrays.has(name)) {
      throw new FauxnixParseError(
        "fauxnix: awk '" + name + "' is used as both a scalar and an array",
      );
    }
    this.vars.add(name);
  }

  private noteArray(name: string): void {
    if (this.vars.has(name)) {
      throw new FauxnixParseError(
        "fauxnix: awk '" + name + "' is used as both a scalar and an array",
      );
    }
    this.arrays.add(name);
  }

  private ws(): void {
    while (this.i < this.s.length && ' \t\r\n'.includes(this.s[this.i])) this.i++;
  }

  private wsSemi(): void {
    while (this.i < this.s.length && ' \t\r\n;'.includes(this.s[this.i])) this.i++;
  }

  private atWord(w: string): boolean {
    if (!this.s.startsWith(w, this.i)) return false;
    const after = this.i + w.length;
    if (after < this.s.length && /[A-Za-z0-9_]/.test(this.s[after])) return false;
    return true;
  }

  parse(): AwkProgram {
    const begin: AStmt[] = [];
    const end: AStmt[] = [];
    const items: AwkItem[] = [];
    this.wsSemi();
    while (this.i < this.s.length) {
      if (this.atWord('function')) {
        throw new FauxnixParseError(
          'fauxnix: awk user functions are not supported yet; inline the body instead',
        );
      }
      if (this.atWord('BEGIN')) {
        this.i += 5;
        begin.push(...this.parseAction());
      } else if (this.atWord('END')) {
        this.i += 3;
        end.push(...this.parseAction());
      } else if (this.s[this.i] === '{') {
        items.push({ pat: null, act: this.parseAction() });
      } else {
        const pat = this.parseExpr();
        this.ws();
        if (this.s[this.i] === ',') {
          throw new FauxnixParseError(
            'fauxnix: awk range patterns are not supported yet; use a flag variable (seen && cond) instead',
          );
        }
        if (this.s[this.i] === '{') {
          items.push({ pat, act: this.parseAction() });
        } else {
          items.push({ pat, act: null });
        }
      }
      this.wsSemi();
    }
    return { begin, items, end, vars: this.vars, arrays: this.arrays, regexes: [...this.regexes] };
  }

  private parseAction(): AStmt[] {
    this.ws();
    if (this.s[this.i] !== '{') {
      throw new FauxnixParseError('fauxnix: awk expected { to start an action');
    }
    this.i++;
    const stmts: AStmt[] = [];
    this.wsSemi();
    while (this.i < this.s.length && this.s[this.i] !== '}') {
      stmts.push(this.parseStmt());
      this.wsSemi();
    }
    if (this.s[this.i] !== '}') {
      throw new FauxnixParseError('fauxnix: awk unterminated action block');
    }
    this.i++;
    return stmts;
  }

  private expect(ch: string, what: string): void {
    this.ws();
    if (this.s[this.i] !== ch) {
      throw new FauxnixParseError('fauxnix: awk expected ' + ch + ' ' + what);
    }
    this.i++;
  }

  /** Spaces and tabs only — a newline can end a statement, so postfix ++ must not cross it. */
  private skipHSpace(): void {
    while (this.i < this.s.length && (this.s[this.i] === ' ' || this.s[this.i] === '\t')) this.i++;
  }

  private parseIncName(): string {
    this.ws();
    const m = this.s.slice(this.i).match(/^[A-Za-z_][A-Za-z0-9_]*/);
    if (!m) {
      throw new FauxnixParseError(
        'fauxnix: awk ++/-- requires a variable; use name = name + 1 instead',
      );
    }
    const name = m[0];
    if (name === 'NR' || name === 'NF') {
      throw new FauxnixParseError(
        'fauxnix: awk ++/-- on ' + name + ' is not supported yet; use ' + name + ' = ' + name + ' + 1 instead',
      );
    }
    this.i += name.length;
    this.noteScalar(name);
    return name;
  }

  private parseControlledBody(): AStmt[] {
    this.ws();
    if (this.s[this.i] === '{') return this.parseAction();
    if (this.s[this.i] === ';') {
      this.i++;
      return [];
    }
    return [this.parseStmt()];
  }

  /** Semicolons and newlines may sit between the then-statement and else, as in gawk. */
  private lookElse(): boolean {
    const save = this.i;
    while (this.i < this.s.length && ' \t\r\n;'.includes(this.s[this.i])) this.i++;
    if (this.atWord('else')) {
      this.i += 4;
      return true;
    }
    this.i = save;
    return false;
  }

  private parseIf(): AStmt {
    this.expect('(', 'after if');
    const cond = this.parseExpr();
    this.expect(')', 'after if condition');
    const then = this.parseControlledBody();
    const els = this.lookElse() ? this.parseControlledBody() : null;
    return { k: 'if', cond, then, else: els };
  }

  private parseWhile(): AStmt {
    this.expect('(', 'after while');
    const cond = this.parseExpr();
    this.expect(')', 'after while condition');
    return { k: 'while', cond, body: this.parseControlledBody() };
  }

  private parseForSide(): AStmt {
    this.ws();
    if (this.s.startsWith('++', this.i) || this.s.startsWith('--', this.i)) {
      const delta = this.s[this.i] === '+' ? 1 : -1;
      this.i += 2;
      const name = this.parseIncName();
      return { k: 'side', e: { k: 'preinc', name, delta } };
    }
    if (!/[A-Za-z_]/.test(this.s[this.i] ?? '')) {
      throw new FauxnixParseError(
        'fauxnix: awk for-loop clause must be an assignment or ++/--; other clauses are not supported yet',
      );
    }
    const name = this.parseIncName();
    this.ws();
    if (this.s.startsWith('++', this.i) || this.s.startsWith('--', this.i)) {
      const delta = this.s[this.i] === '+' ? 1 : -1;
      this.i += 2;
      return { k: 'side', e: { k: 'postinc', name, delta } };
    }
    const opMatch = this.s.slice(this.i).match(/^(==|\+=|-=|\*=|\/=|%=|=)/);
    if (!opMatch || opMatch[1] === '==') {
      throw new FauxnixParseError(
        'fauxnix: awk for-loop clause must be an assignment or ++/--; other clauses are not supported yet',
      );
    }
    this.i += opMatch[1].length;
    const e = this.parseExpr();
    this.noteScalar(name);
    return { k: 'assign', name, op: opMatch[1], e };
  }

  /** Optional side effect, then the terminating `;` or `)`. */
  private parseForClause(term: string): AStmt | null {
    this.ws();
    if (this.s[this.i] === term) {
      this.i++;
      return null;
    }
    const stmt = this.parseForSide();
    this.ws();
    if (this.s[this.i] !== term) {
      throw new FauxnixParseError(
        "fauxnix: awk for-loop expected '" + term + "' after a clause; only assignment and ++/-- are supported",
      );
    }
    this.i++;
    return stmt;
  }

  private parseFor(): AStmt {
    this.expect('(', 'after for');
    this.ws();
    if (/[A-Za-z_]/.test(this.s[this.i] ?? '')) {
      const m = this.s.slice(this.i).match(/^[A-Za-z_][A-Za-z0-9_]*/)!;
      let j = this.i + m[0].length;
      while (j < this.s.length && ' \t\r\n'.includes(this.s[j])) j++;
      if (this.s.startsWith('in', j) && (j + 2 >= this.s.length || !/[A-Za-z0-9_]/.test(this.s[j + 2]))) {
        throw new FauxnixParseError(
          'fauxnix: awk for-in is not supported yet; use a C-style for (i=0; i<n; i++) instead',
        );
      }
    }
    const init = this.parseForClause(';');
    this.ws();
    let cond: AExpr | null = null;
    if (this.s[this.i] === ';') {
      this.i++;
    } else {
      cond = this.parseExpr();
      this.expect(';', 'after the for condition');
    }
    const step = this.parseForClause(')');
    return { k: 'cfor', init, cond, step, body: this.parseControlledBody() };
  }

  private parseStmt(): AStmt {
    this.ws();
    const c = this.s[this.i];
    if (c === undefined) throw new FauxnixParseError('fauxnix: awk unexpected end of program');
    if (c === '{') {
      return { k: 'block', body: this.parseAction() };
    }
    if (this.atWord('if')) {
      this.i += 2;
      return this.parseIf();
    }
    if (this.atWord('while')) {
      this.i += 5;
      return this.parseWhile();
    }
    if (this.atWord('for')) {
      this.i += 3;
      return this.parseFor();
    }
    if (this.atWord('else')) {
      throw new FauxnixParseError('fauxnix: awk else without a matching if');
    }
    if (this.s.startsWith('++', this.i) || this.s.startsWith('--', this.i)) {
      const delta = this.s[this.i] === '+' ? 1 : -1;
      this.i += 2;
      const name = this.parseIncName();
      return { k: 'side', e: { k: 'preinc', name, delta } };
    }
    if (c === '$') {
      const assignment = this.s.slice(this.i).match(/^\$([1-9]\d*)\s*=(?!=)/);
      if (!assignment || Number(assignment[1]) > 65535) {
        throw new FauxnixParseError('fauxnix: awk field assignment requires $1..$65535 = expression; use print to construct other records');
      }
      this.i += assignment[0].length;
      return { k: 'fieldassign', index: Number(assignment[1]), e: this.parseExpr() };
    }
    if (this.atWord('print')) {
      this.i += 5;
      this.ws();
      const args: AExpr[] = [];
      if (
        this.i < this.s.length &&
        this.s[this.i] !== '}' &&
        this.s[this.i] !== ';' &&
        this.s[this.i] !== '\n' &&
        this.s[this.i] !== '>'
      ) {
        args.push(this.parseExpr());
        this.ws();
        while (this.s[this.i] === ',') {
          this.i++;
          args.push(this.parseExpr());
          this.ws();
        }
      }
      if (this.s[this.i] === '>' || this.s[this.i] === '|') {
        throw new FauxnixParseError('fauxnix: awk print redirection is not supported yet');
      }
      return { k: 'print', args };
    }
    if (this.atWord('printf')) {
      this.i += 6;
      const fmt = this.parseExpr();
      if (fmt.k !== 'str') {
        throw new FauxnixParseError('fauxnix: awk printf format must be a string literal');
      }
      this.ws();
      const args: AExpr[] = [];
      while (this.s[this.i] === ',') {
        this.i++;
        args.push(this.parseExpr());
        this.ws();
      }
      if (this.s[this.i] === '>' || this.s[this.i] === '|') {
        throw new FauxnixParseError('fauxnix: awk printf redirection is not supported yet');
      }
      return { k: 'printf', fmt: fmt.v, args };
    }
    if (this.atWord('exit')) {
      this.i += 4;
      this.ws();
      let code: AExpr | null = null;
      if (this.i < this.s.length && !'};'.includes(this.s[this.i])) {
        code = this.parseExpr();
      }
      return { k: 'exit', code };
    }
    const rejected: Record<string, string> = {
      do: 'fauxnix: awk do-while is not supported yet; use while instead',
      next: 'fauxnix: awk next is not supported yet; guard the rest of the action with if instead',
      getline: 'fauxnix: awk getline is not supported yet; read fields from the current record instead',
      delete: 'fauxnix: awk delete is not supported yet; split() can fill an array but elements cannot be deleted',
      break: 'fauxnix: awk break is not supported yet; invert the loop condition or exit instead',
      continue: 'fauxnix: awk continue is not supported yet; wrap the rest of the body in if instead',
      function: 'fauxnix: awk user functions are not supported yet; inline the body instead',
      return: 'fauxnix: awk return is not supported yet; inline the body instead',
    };
    for (const kw of Object.keys(rejected)) {
      if (this.atWord(kw)) throw new FauxnixParseError(rejected[kw]);
    }
    if (/[A-Za-z_]/.test(c)) {
      const m = this.s.slice(this.i).match(/^[A-Za-z_][A-Za-z0-9_]*/)!;
      const name = m[0];
      this.i += m[0].length;
      this.ws();
      const rest = this.s.slice(this.i);
      if (rest.startsWith('[')) {
        throw new FauxnixParseError(
          'fauxnix: awk array assignment is not supported yet; split() can fill an array and a[i] can be read',
        );
      }
      if (AWK_CALL_FNS.has(name)) {
        if (this.s[this.i] === '(') {
          return { k: 'side', e: this.parseBuiltin(name) };
        }
        throw new FauxnixParseError('fauxnix: awk ' + name + ' is a function and requires (...)');
      }
      if (AWK_UNSUPPORTED_FNS.includes(name)) {
        throw new FauxnixParseError(awkUnsupportedFn(name));
      }
      if (this.s.startsWith('++', this.i) || this.s.startsWith('--', this.i)) {
        const delta = this.s[this.i] === '+' ? 1 : -1;
        this.i += 2;
        this.noteScalar(name);
        return { k: 'side', e: { k: 'postinc', name, delta } };
      }
      if (rest.startsWith('(')) {
        throw new FauxnixParseError(
          'fauxnix: awk user functions are not supported yet; inline the body instead',
        );
      }
      const opMatch = rest.match(/^(==|\+=|-=|\*=|\/=|%=|=)/);
      if (!opMatch || opMatch[1] === '==') {
        throw new FauxnixParseError(
          'fauxnix: awk bare expression statements are not supported yet',
        );
      }
      const op = opMatch[1];
      this.i += op.length;
      const e = this.parseExpr();
      this.noteScalar(name);
      return { k: 'assign', name, op, e };
    }
    throw new FauxnixParseError("fauxnix: awk unexpected character '" + c + "' in program");
  }

  private parseArgList(name: string): AExpr[] {
    this.i++;
    const args: AExpr[] = [];
    this.ws();
    if (this.s[this.i] !== ')') {
      for (;;) {
        args.push(this.parseExpr());
        this.ws();
        if (this.s[this.i] !== ',') break;
        this.i++;
      }
    }
    if (this.s[this.i] !== ')') {
      throw new FauxnixParseError('fauxnix: awk missing ) after ' + name + '(...)');
    }
    this.i++;
    return args;
  }

  private subTargetOk(t: AExpr): boolean {
    if (t.k === 'var' || t.k === 'field' || t.k === 'fieldnf' || t.k === 'aget') return true;
    if (t.k === 'str' || t.k === 'num') return true;
    return false;
  }

  private parseBuiltin(name: string): AExpr {
    if (name === 'split') return this.parseSplit();
    const args = this.parseArgList(name);
    if (name === 'sub' || name === 'gsub') {
      if (args.length < 2 || args.length > 3) {
        throw new FauxnixParseError(
          'fauxnix: awk ' + name + ' requires a regex, a replacement, and an optional target',
        );
      }
      const pat = args[0];
      if (pat.k === 'matchre' && (pat.lhs !== null || pat.neg)) {
        throw new FauxnixParseError('fauxnix: awk ' + name + ' pattern must be a regex or a string');
      }
      if (args.length === 3 && !this.subTargetOk(args[2])) {
        throw new FauxnixParseError(
          'fauxnix: awk ' +
            name +
            ' target must be a variable, a field, an array element, or a literal',
        );
      }
    } else if (name === 'index') {
      if (args.length !== 2) {
        throw new FauxnixParseError('fauxnix: awk index requires a string and a substring');
      }
    } else if (name === 'int') {
      if (args.length !== 1) {
        throw new FauxnixParseError('fauxnix: awk int requires one number');
      }
    } else if (name === 'sprintf') {
      if (args.length < 1 || args[0].k !== 'str') {
        throw new FauxnixParseError('fauxnix: awk sprintf format must be a string literal');
      }
    }
    return { k: 'call', fn: name, args };
  }

  /** split(string, array [, sep]). The array argument is a name, not a scalar. */
  private parseSplit(): AExpr {
    this.i++;
    this.ws();
    if (this.s[this.i] === ')') {
      throw new FauxnixParseError('fauxnix: awk split requires a string and an array name');
    }
    const src = this.parseExpr();
    this.ws();
    if (this.s[this.i] !== ',') {
      throw new FauxnixParseError('fauxnix: awk split requires a string and an array name');
    }
    this.i++;
    const before = new Set(this.vars);
    const arr = this.parseExpr();
    if (arr.k !== 'var') {
      throw new FauxnixParseError(
        'fauxnix: awk split array argument must be a name' +
          (arr.k === 'aget' ? ', not an element' : ''),
      );
    }
    if (before.has(arr.name)) {
      throw new FauxnixParseError(
        "fauxnix: awk '" + arr.name + "' is used as both a scalar and an array",
      );
    }
    this.vars.delete(arr.name);
    this.noteArray(arr.name);
    const args: AExpr[] = [src, arr];
    this.ws();
    if (this.s[this.i] === ',') {
      this.i++;
      const sep = this.parseExpr();
      if (sep.k === 'matchre' && (sep.lhs !== null || sep.neg)) {
        throw new FauxnixParseError('fauxnix: awk split separator must be a regex or a string');
      }
      args.push(sep);
      this.ws();
      if (this.s[this.i] === ',') {
        throw new FauxnixParseError('fauxnix: awk split seps argument is not supported yet');
      }
    }
    if (this.s[this.i] !== ')') {
      throw new FauxnixParseError('fauxnix: awk missing ) after split(...)');
    }
    this.i++;
    return { k: 'call', fn: 'split', args };
  }

  parseExpr(): AExpr {
    return this.parseOr();
  }

  private parseOr(): AExpr {
    let l = this.parseAnd();
    this.ws();
    while (this.s.startsWith('||', this.i)) {
      this.i += 2;
      const r = this.parseAnd();
      l = { k: 'bin', op: '||', l, r };
      this.ws();
    }
    // ?: is right-associative and looser than ||, matching gawk.
    if (this.s[this.i] === '?') {
      this.i++;
      const t = this.parseExpr();
      this.ws();
      if (this.s[this.i] !== ':') {
        throw new FauxnixParseError("fauxnix: awk ternary is missing ':'");
      }
      this.i++;
      const f = this.parseExpr();
      return { k: 'tern', c: l, t, f };
    }
    return l;
  }

  private parseAnd(): AExpr {
    let l = this.parseCmp();
    this.ws();
    while (this.s.startsWith('&&', this.i)) {
      this.i += 2;
      const r = this.parseCmp();
      l = { k: 'bin', op: '&&', l, r };
      this.ws();
    }
    return l;
  }

  private parseCmp(): AExpr {
    const l = this.parseConcat();
    this.ws();
    const two = this.s.slice(this.i, this.i + 2);
    if (['<=', '>=', '==', '!='].includes(two)) {
      this.i += 2;
      const r = this.parseConcat();
      return { k: 'bin', op: two, l, r };
    }
    const c = this.s[this.i];
    if (c === '<' || c === '>') {
      this.i++;
      const r = this.parseConcat();
      return { k: 'bin', op: c, l, r };
    }
    if (two === '!~' || c === '~') {
      const neg = two === '!~';
      this.i += neg ? 2 : 1;
      const rhs = this.parseConcat();
      if (rhs.k !== 'matchre' || rhs.lhs !== null) {
        throw new FauxnixParseError('fauxnix: awk dynamic regex is not supported yet');
      }
      return { k: 'matchre', re: rhs.re, neg, lhs: l };
    }
    return l;
  }

  private parseConcat(): AExpr {
    let l = this.parseAdd();
    for (;;) {
      this.ws();
      if (this.atWord('in')) {
        throw new FauxnixParseError(
          'fauxnix: awk `in` is not supported yet; read a[i] after split() instead',
        );
      }
      const c = this.s[this.i];
      if (
        c !== undefined &&
        (c === '"' || c === '(' || c === '$' || /[0-9]/.test(c) || /[A-Za-z_]/.test(c))
      ) {
        const r = this.parseAdd();
        l = { k: 'bin', op: 'concat', l, r };
      } else {
        return l;
      }
    }
  }

  private parseAdd(): AExpr {
    let l = this.parseMul();
    for (;;) {
      this.ws();
      const c = this.s[this.i];
      if (c === '+' || c === '-') {
        this.i++;
        const r = this.parseMul();
        l = { k: 'bin', op: c, l, r };
      } else {
        return l;
      }
    }
  }

  private parseMul(): AExpr {
    let l = this.parseUnary();
    for (;;) {
      this.ws();
      const c = this.s[this.i];
      if (c === '*' || c === '/' || c === '%') {
        this.i++;
        const r = this.parseUnary();
        l = { k: 'bin', op: c, l, r };
      } else {
        return l;
      }
    }
  }

  private parseUnary(): AExpr {
    this.ws();
    if (this.s.startsWith('++', this.i) || this.s.startsWith('--', this.i)) {
      const delta = this.s[this.i] === '+' ? 1 : -1;
      this.i += 2;
      const name = this.parseIncName();
      return { k: 'preinc', name, delta };
    }
    const c = this.s[this.i];
    if (c === '!' && this.s[this.i + 1] !== '=') {
      this.i++;
      return { k: 'un', op: '!', e: this.parseUnary() };
    }
    if (c === '-') {
      this.i++;
      return { k: 'un', op: '-', e: this.parseUnary() };
    }
    if (c === '+') {
      this.i++;
      return { k: 'un', op: '+', e: this.parseUnary() };
    }
    return this.parsePostfix();
  }

  private parsePostfix(): AExpr {
    const e = this.parsePrimary();
    const save = this.i;
    this.skipHSpace();
    if (this.s.startsWith('++', this.i) || this.s.startsWith('--', this.i)) {
      if (e.k !== 'var') {
        throw new FauxnixParseError(
          'fauxnix: awk ++/-- on non-variables is not supported yet; use name = name + 1 instead',
        );
      }
      const delta = this.s[this.i] === '+' ? 1 : -1;
      this.i += 2;
      return { k: 'postinc', name: e.name, delta };
    }
    this.i = save;
    return e;
  }

  private parsePrimary(): AExpr {
    this.ws();
    const c = this.s[this.i];
    if (c === undefined) {
      throw new FauxnixParseError('fauxnix: awk unexpected end of expression');
    }
    if (c === '(') {
      this.i++;
      const e = this.parseExpr();
      this.ws();
      if (this.s[this.i] !== ')') {
        throw new FauxnixParseError('fauxnix: awk missing ) in expression');
      }
      this.i++;
      return e;
    }
    if (c === '$') {
      this.i++;
      const n = this.s[this.i];
      if (/[0-9]/.test(n)) {
        const m = this.s.slice(this.i).match(/^\d+/)!;
        this.i += m[0].length;
        return { k: 'field', idx: parseInt(m[0], 10) };
      }
      if (this.s.startsWith('NF', this.i)) {
        this.i += 2;
        return { k: 'fieldnf' };
      }
      throw new FauxnixParseError('fauxnix: awk $(...) fields are not supported yet');
    }
    if (c === '"') {
      let out = '';
      this.i++;
      while (this.i < this.s.length && this.s[this.i] !== '"') {
        if (this.s[this.i] === '\\' && this.i + 1 < this.s.length) {
          const n = this.s[this.i + 1];
          if (n === 'n') out += '\n';
          else if (n === 't') out += '\t';
          else if (n === '\\') out += '\\';
          else if (n === '"') out += '"';
          else out += n;
          this.i += 2;
          continue;
        }
        out += this.s[this.i];
        this.i++;
      }
      if (this.i >= this.s.length) {
        throw new FauxnixParseError('fauxnix: awk unterminated string literal');
      }
      this.i++;
      return { k: 'str', v: out };
    }
    if (c === '/') {
      let re = '';
      this.i++;
      while (this.i < this.s.length && this.s[this.i] !== '/') {
        if (this.s[this.i] === '\\' && this.i + 1 < this.s.length) {
          if (this.s[this.i + 1] === '/') re += '/';
          else re += this.s[this.i] + this.s[this.i + 1];
          this.i += 2;
          continue;
        }
        re += this.s[this.i];
        this.i++;
      }
      if (this.i >= this.s.length) {
        throw new FauxnixParseError('fauxnix: awk unterminated regex literal');
      }
      this.i++;
      this.regexes.add(re);
      return { k: 'matchre', re, neg: false, lhs: null };
    }
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(this.s[this.i + 1] ?? ''))) {
      const m = this.s.slice(this.i).match(/^(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?/)!;
      this.i += m[0].length;
      return { k: 'num', v: parseFloat(m[0]) };
    }
    if (/[A-Za-z_]/.test(c)) {
      const m = this.s.slice(this.i).match(/^[A-Za-z_][A-Za-z0-9_]*/)!;
      const name = m[0];
      this.i += m[0].length;
      if (name === 'NR') return { k: 'nr' };
      if (name === 'NF') return { k: 'nf' };
      if (name === 'length') {
        this.ws();
        if (this.s[this.i] === '(') {
          this.i++;
          this.ws();
          if (this.s[this.i] === ')') {
            this.i++;
            return { k: 'call', fn: 'length', args: [] };
          }
          const a = this.parseExpr();
          this.ws();
          if (this.s[this.i] !== ')') {
            throw new FauxnixParseError('fauxnix: awk missing ) after length(...)');
          }
          this.i++;
          return { k: 'call', fn: 'length', args: [a] };
        }
        return { k: 'call', fn: 'length', args: [] };
      }
      if (name === 'substr' || name === 'tolower' || name === 'toupper') {
        this.ws();
        if (this.s[this.i] !== '(') {
          throw new FauxnixParseError('fauxnix: awk ' + name + ' requires (...)');
        }
        this.i++;
        const args: AExpr[] = [];
        this.ws();
        if (this.s[this.i] !== ')') {
          args.push(this.parseExpr());
          this.ws();
          while (this.s[this.i] === ',') {
            this.i++;
            args.push(this.parseExpr());
            this.ws();
          }
        }
        if (this.s[this.i] !== ')') {
          throw new FauxnixParseError('fauxnix: awk missing ) after ' + name + '(...)');
        }
        this.i++;
        const want = name === 'substr' ? 3 : 1;
        if (args.length > want) {
          throw new FauxnixParseError('fauxnix: awk too many arguments to ' + name);
        }
        return { k: 'call', fn: name, args };
      }
      if (AWK_CALL_FNS.has(name)) {
        const save = this.i;
        this.ws();
        if (this.s[this.i] === '(') return this.parseBuiltin(name);
        this.i = save;
        throw new FauxnixParseError('fauxnix: awk ' + name + ' is a function and requires (...)');
      }
      if (AWK_UNSUPPORTED_FNS.includes(name)) {
        throw new FauxnixParseError(awkUnsupportedFn(name));
      }
      // `f(1)` is a call; `f (1)` (space) is concatenation, same as gawk.
      if (this.s[this.i] === '(') {
        throw new FauxnixParseError(
          'fauxnix: awk user functions are not supported yet; inline the body instead',
        );
      }
      this.ws();
      if (this.s[this.i] === '[') {
        this.i++;
        const idx = this.parseExpr();
        this.ws();
        if (this.s[this.i] === ',') {
          throw new FauxnixParseError('fauxnix: awk multidimensional arrays are not supported yet');
        }
        this.expect(']', 'after the array index');
        this.noteArray(name);
        return { k: 'aget', name, idx };
      }
      // A bare array name is only legal as split()'s destination. Scalar use
      // is rejected when the expression is generated.
      if (this.arrays.has(name)) return { k: 'var', name };
      this.noteScalar(name);
      return { k: 'var', name };
    }
    throw new FauxnixParseError("fauxnix: awk unexpected character '" + c + "' in expression");
  }
}

interface GExpr {
  ps: string;
  bool: boolean;
}

interface AwkFmtKind {
  conv: string;
  align: string;
  spec: string;
  flags: string;
  width?: string;
  prec?: string;
}

/** d/i/o/x/X. Width counts the sign, so %05d of -42 is -0042, not .NET D5's -00042. */
const PS_AWK_IFMT_FN = [
  'function fx-awk-ifmt($v, $conv, $flags, $width, $prec) {',
  '  $n = [long][math]::Truncate((fx-num $v))',
  "  $prefix = ''",
  "  $digits = ''",
  "  if ($conv -ceq 'd') {",
  '    if ($n -lt 0) {',
  "      $prefix = '-'",
  "      if ($n -eq [long]::MinValue) { $digits = '9223372036854775808' }",
  '      else { $digits = [string]([math]::Abs([long]$n)) }',
  '    } else {',
  "      if ($flags.Contains('+')) { $prefix = '+' }",
  "      elseif ($flags.Contains(' ')) { $prefix = ' ' }",
  '      $digits = [string]$n',
  '    }',
  "  } elseif ($conv -ceq 'o') {",
  '    $digits = [Convert]::ToString([long]$n, 8)',
  "  } elseif ($conv -ceq 'X') {",
  '    $digits = [Convert]::ToString([long]$n, 16).ToUpperInvariant()',
  '  } else {',
  '    $digits = [Convert]::ToString([long]$n, 16)',
  '  }',
  '  if ($null -ne $prec) {',
  '    $p = [int]$prec',
  "    if ($p -eq 0 -and $digits -eq '0') { $digits = '' }",
  '    elseif ($digits.Length -lt $p) { $digits = $digits.PadLeft($p, [char]48) }',
  '  }',
  '  $body = $prefix + $digits',
  '  if ($null -eq $width) { return $body }',
  '  $w = [int]$width',
  '  if ($body.Length -ge $w) { return $body }',
  "  if ($flags.Contains('-')) { return $body.PadRight($w) }",
  "  if ($flags.Contains('0') -and $null -eq $prec) {",
  '    $digits = $digits.PadLeft($w - $prefix.Length, [char]48)',
  '    return $prefix + $digits',
  '  }',
  '  return $body.PadLeft($w)',
  '}',
].join('\n');

const AWK_INT_CONVS = new Set(['d', 'o', 'x', 'X']);

function awkFmtToPs(fmt: string): { ps: string; kinds: AwkFmtKind[] } {
  const chunks: string[] = [];
  const kinds: AwkFmtKind[] = [];
  let lit = '';
  const flushLit = () => {
    if (lit !== '') {
      const flat = psStrFlat(lit.replace(/\{/g, '{{').replace(/\}/g, '}}'));
      chunks.push(flat === "''" ? flat : flat);
      lit = '';
    }
  };
  let i = 0;
  while (i < fmt.length) {
    const c = fmt[i];
    if (c === '%') {
      // %[-+0 ][width][.prec]conv — s/c/f stay on -f; d/i/o/x/X go through fx-awk-ifmt
      const m = fmt.slice(i).match(/^%([-+0 ]*)(\d+)?(?:\.(\d+))?([sdfcioxX])/);
      if (m) {
        const flags = m[1];
        const width = m[2];
        const prec = m[3];
        let conv = m[4];
        if (conv === 'i') conv = 'd';
        flushLit();
        const idx = kinds.length;
        let spec = '';
        let align = '';
        // Integer conversions are fully formatted by fx-awk-ifmt, then spliced in.
        if (conv === 'f') {
          spec = 'F' + (prec === undefined ? '6' : prec);
        }
        if (!AWK_INT_CONVS.has(conv) && width !== undefined) {
          align = ',' + (flags.includes('-') ? '-' : '') + width;
        }
        chunks.push("'{" + idx + align + (spec === '' ? '' : ':' + spec) + "}'");
        kinds.push({ conv, align, spec, flags, width, prec });
        i += m[0].length;
        continue;
      }
      const n = fmt[i + 1];
      if (n === '%') {
        lit += '%';
        i += 2;
        continue;
      }
      if (n === undefined) break;
      throw new FauxnixParseError('fauxnix: awk printf %' + n + ' is not supported yet');
    }
    if (c === '\\' && i + 1 < fmt.length) {
      const n = fmt[i + 1];
      const code = n === 'n' ? 10 : n === 't' ? 9 : n === '\\' ? 92 : n === 'r' ? 13 : null;
      if (code === null) {
        lit += n;
      } else {
        flushLit();
        chunks.push('[string][char]' + code);
      }
      i += 2;
      continue;
    }
    if (c === '\n' || c === '\t' || c === '\r') {
      flushLit();
      chunks.push('[string][char]' + (c === '\n' ? 10 : c === '\t' ? 9 : 13));
      i++;
      continue;
    }
    lit += c;
    i++;
  }
  flushLit();
  const ps = chunks.length === 0 ? "''" : '(' + chunks.join(' + ') + ')';
  return { ps, kinds };
}

function awkUsesIntPrintf(prog: AwkProgram): boolean {
  const stmts = [
    ...prog.begin,
    ...prog.items.flatMap((item) => item.act ?? []),
    ...prog.end,
  ];
  if (
    awkSomeStmt(
      stmts,
      (st) => st.k === 'printf' && awkFmtToPs(st.fmt).kinds.some((k) => AWK_INT_CONVS.has(k.conv)),
    )
  ) {
    return true;
  }
  let found = false;
  awkWalkProgram(prog, (e) => {
    if (e.k === 'call' && e.fn === 'sprintf' && e.args[0]?.k === 'str') {
      if (awkFmtToPs(e.args[0].v).kinds.some((k) => AWK_INT_CONVS.has(k.conv))) found = true;
    }
  });
  return found;
}

/** gawk sub/gsub replacement (`&`, `\&`, `\\&`, `\\\\`) plus the match loop. */
const PS_AWK_SUB_FNS = [
  'function fx-awk-repl($r, $mv) {',
  '  $bs = [char]92',
  '  $amp = [char]38',
  '  $sb = New-Object System.Text.StringBuilder',
  '  $i = 0',
  '  $len = ([string]$r).Length',
  '  $matched = [string]$mv',
  '  $r = [string]$r',
  '  while ($i -lt $len) {',
  '    $c = $r[$i]',
  '    if ($c -eq $bs -and ($i + 3) -lt $len -and $r[$i + 1] -eq $bs -and $r[$i + 2] -eq $bs -and ($r[$i + 3] -eq $bs -or $r[$i + 3] -eq $amp)) {',
  '      [void]$sb.Append($bs)',
  '      [void]$sb.Append($r[$i + 3])',
  '      $i += 4',
  '      continue',
  '    }',
  '    if ($c -eq $bs -and ($i + 2) -lt $len -and $r[$i + 1] -eq $bs -and $r[$i + 2] -eq $amp) {',
  '      [void]$sb.Append($bs)',
  '      [void]$sb.Append($matched)',
  '      $i += 3',
  '      continue',
  '    }',
  '    if ($c -eq $bs -and ($i + 1) -lt $len -and $r[$i + 1] -eq $amp) {',
  '      [void]$sb.Append($amp)',
  '      $i += 2',
  '      continue',
  '    }',
  '    if ($c -eq $amp) {',
  '      [void]$sb.Append($matched)',
  '      $i += 1',
  '      continue',
  '    }',
  '    [void]$sb.Append($c)',
  '    $i += 1',
  '  }',
  '  return $sb.ToString()',
  '}',
  'function fx-awk-apply($pat, $repl, $src, $all) {',
  '  $str = [string](fx-str $src)',
  '  $r = [string]$repl',
  '  $rx = $pat',
  '  if ($rx -isnot [regex]) { $rx = New-Object System.Text.RegularExpressions.Regex ([string]$pat) }',
  '  $sb = New-Object System.Text.StringBuilder',
  '  $eos = $false',
  '  $nonzero = $false',
  '  $count = 0',
  '  while ($true) {',
  '    $m = $rx.Match($str)',
  '    if (-not $m.Success) { break }',
  '    $wasEmpty = ($str.Length -eq 0)',
  '    if ($m.Length -gt 0) {',
  '      $nonzero = $true',
  '      if ($m.Index -gt 0) { [void]$sb.Append($str.Substring(0, $m.Index)) }',
  '      [void]$sb.Append((fx-awk-repl $r $m.Value))',
  '      $str = $str.Substring($m.Index + $m.Length)',
  '      $count += 1',
  '      if (-not $all) { break }',
  '    } elseif ($nonzero) {',
  '      if ($str.Length -gt 0) {',
  '        [void]$sb.Append($str.Substring(0, 1))',
  '        $str = $str.Substring(1)',
  '      }',
  '      $nonzero = $false',
  '    } else {',
  '      if ($m.Index -eq 0) {',
  '        [void]$sb.Append((fx-awk-repl $r $m.Value))',
  '        $count += 1',
  '        if (-not $all) { break }',
  '        if ($str.Length -gt 0) {',
  '          [void]$sb.Append($str.Substring(0, 1))',
  '          $str = $str.Substring(1)',
  '        }',
  '      } else {',
  '        [void]$sb.Append($str)',
  '        [void]$sb.Append((fx-awk-repl $r $m.Value))',
  '        $count += 1',
  '        $str = \'\'',
  "        break",
  '      }',
  '    }',
  '    if ($str.Length -eq 0) {',
  '      if ($wasEmpty) { break }',
  '      if ($eos) { break }',
  '      $eos = $true',
  '    }',
  '  }',
  '  if ($str.Length -gt 0) { [void]$sb.Append($str) }',
  '  return [pscustomobject]@{ n = [double]$count; s = $sb.ToString() }',
  '}',
  'function fx-awk-sub($pat, $repl, $src) { return (fx-awk-apply $pat $repl $src $false) }',
  'function fx-awk-gsub($pat, $repl, $src) { return (fx-awk-apply $pat $repl $src $true) }',
].join('\n');

const PS_AWK_SPLIT_FNS = [
  'function fx-awk-split($src, $mode, $sep) {',
  '  $s = [string](fx-str $src)',
  "  $d = New-Object 'System.Collections.Generic.Dictionary[string,string]'",
  '  $parts = New-Object System.Collections.Generic.List[string]',
  '  if ($s.Length -eq 0) { return [pscustomobject]@{ n = [double]0; a = $d } }',
  "  if ($mode -eq 'ws') {",
  '    $trim = $s.Trim([char]32, [char]9, [char]10)',
  '    if ($trim.Length -gt 0) {',
  "      foreach ($p in @([regex]::Split($trim, '[ \\t\\n]+'))) { [void]$parts.Add([string]$p) }",
  '    }',
  "  } elseif ($mode -eq 'chars') {",
  '    foreach ($ch in $s.ToCharArray()) { [void]$parts.Add([string]$ch) }',
  "  } elseif ($mode -eq 'char') {",
  '    foreach ($p in @($s.Split([char]([int]$sep)))) { [void]$parts.Add([string]$p) }',
  "  } elseif ($mode -eq 'fsre') {",
  '    foreach ($p in @($s -split [string]$sep)) { [void]$parts.Add([string]$p) }',
  '  } else {',
  '    $rx = $sep',
  '    if ($rx -isnot [regex]) { $rx = New-Object System.Text.RegularExpressions.Regex ([string]$sep) }',
  '    $i = 0',
  '    while ($true) {',
  '      if ($i -gt $s.Length) { break }',
  '      $m = $rx.Match($s, $i)',
  '      if (-not $m.Success -or $m.Length -eq 0 -or $m.Index -lt $i) {',
  '        [void]$parts.Add($s.Substring($i))',
  '        break',
  '      }',
  '      [void]$parts.Add($s.Substring($i, $m.Index - $i))',
  '      $i = $m.Index + $m.Length',
  '    }',
  '  }',
  '  $k = 0',
  '  foreach ($p in $parts) {',
  '    $k += 1',
  "    $d[[string]$k] = [string]$p",
  '  }',
  '  return [pscustomobject]@{ n = [double]$k; a = $d }',
  '}',
  'function fx-awk-split-expr($src, $sep) {',
  '  $p = [string](fx-str $sep)',
  "  if ($p.Length -eq 0) { return (fx-awk-split $src 'chars' 0) }",
  "  if ($p -eq ' ') { return (fx-awk-split $src 'ws' 0) }",
  "  if ($p.Length -eq 1) { return (fx-awk-split $src 'char' ([int][char]$p[0])) }",
  "  return (fx-awk-split $src 're' $p)",
  '}',
].join('\n');

const PS_AWK_INDEX_FN = [
  'function fx-awk-index($s, $t) {',
  '  $a = [string](fx-str $s)',
  '  $b = [string](fx-str $t)',
  '  if ($b.Length -eq 0) { return [double]1 }',
  '  $i = $a.IndexOf($b)',
  '  if ($i -lt 0) { return [double]0 }',
  '  return [double]($i + 1)',
  '}',
].join('\n');

const PS_AWK_INT_FN = [
  'function fx-awk-int($v) {',
  '  $n = [double]0',
  '  if ($v -is [double] -or $v -is [int] -or $v -is [long] -or $v -is [decimal]) {',
  '    $n = [double]$v',
  '  } else {',
  '    $s = [string]$v',
  "    if ($s -match '^\\s*([+-]?(\\d+\\.?\\d*|\\.\\d+)([eE][+-]?\\d+)?)') { $n = [double]$Matches[1] }",
  '  }',
  '  return [double][math]::Truncate($n)',
  '}',
].join('\n');

const PS_AWK_AGET_FN = [
  'function fx-awk-aget($a, $i) {',
  "  if ($null -eq $a) { return '' }",
  '  $k = fx-str $i',
  '  if ($a.ContainsKey($k)) { return [string]$a[$k] }',
  "  return ''",
  '}',
].join('\n');

const awk: Handler = (args, ctx) => {
  const { values, operandWords } = parseWords(args, ['F', 'v']);

  // -v may repeat; collect all of them
  const vvars: Array<[string, string]> = [];
  const addVVar = (nv: string): void => {
    const eq = nv.indexOf('=');
    if (eq < 1) {
      throw new FauxnixParseError("fauxnix: awk invalid -v assignment '" + nv + "'");
    }
    const name = nv.slice(0, eq);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      throw new FauxnixParseError("fauxnix: awk invalid variable name '" + name + "'");
    }
    vvars.push([name, nv.slice(eq + 1)]);
  };
  let onlyOperands = false;
  for (let i = 0; i < args.length; i++) {
    const t = wordToString(args[i]);
    if (t === '--') {
      onlyOperands = true;
      continue;
    }
    if (onlyOperands) continue;
    if (t === '-F') {
      if (i + 1 < args.length) i++;
      continue;
    }
    if (t.startsWith('-F') && t.length > 2) continue;
    if (t === '-v') {
      if (i + 1 >= args.length) {
        throw new FauxnixParseError('fauxnix: awk -v requires an argument');
      }
      addVVar(wordToString(args[i + 1]));
      i++;
    } else if (t.startsWith('-v') && t.length > 2) {
      addVVar(t.slice(2));
    }
  }

  if (operandWords.length === 0) {
    return (
      "[Console]::Error.WriteLine('usage: awk [POSIX or GNU style options] -f progfile [--] file ...'); $script:fx_exit = 2"
    );
  }
  const progWord = operandWords[0];
  const progLit = literalOfWord(progWord);
  if (progLit === null) {
    throw new FauxnixParseError('fauxnix: awk program must be a literal string');
  }
  const fileWords = operandWords.slice(1);
  const prog = new AwkParser(progLit).parse();
  // A printf program produces one text stream, not one line per statement.
  // Pipeline/substitution consumers require one object to avoid synthetic
  // separators. Direct terminal/file-spool output can stream each fragment.
  const exactOutput = awkSomeStmt(
    [...prog.begin, ...prog.items.flatMap((item) => item.act ?? []), ...prog.end],
    (statement) => statement.k === 'printf',
  );

  // FS mode
  const fsRaw = values.get('-F') ?? ' ';
  let fsMode: 'ws' | 'char' | 'regex' = 'ws';
  let fsChar = 32;
  let fsRe = '';
  {
    let fs = fsRaw;
    if (fs === '\\t') fs = '\t';
    else if (fs === '\\n') fs = '\n';
    if (fs === ' ') fsMode = 'ws';
    else if (fs.length === 1) {
      fsMode = 'char';
      fsChar = fs.charCodeAt(0);
    } else {
      fsMode = 'regex';
      fsRe = fs;
    }
  }

  const regexVar = new Map<string, string>();
  const hoistedRegex: string[] = [];
  prog.regexes.forEach((re) => {
    const name = '$fx_ar' + regexVar.size;
    regexVar.set(re, name);
    hoistedRegex.push(
      name + ' = New-Object System.Text.RegularExpressions.Regex(' + psStr(ereToDotNet(re)) + ')',
    );
  });

  const awkGen: { fn: (e: AExpr) => GExpr } = {
    fn: () => {
      throw new FauxnixParseError('fauxnix: awk generator used before it was ready');
    },
  };

  function resplitInline(): string {
    if (fsMode === 'ws') {
      return "if ($fx_line -eq '') { $fx_flds = @(); $fx_nf = 0 } else { $fx_t = $fx_line.Trim(' ', [char]9); if ($fx_t -eq '') { $fx_flds = @(); $fx_nf = 0 } else { $fx_flds = @($fx_t -split '[ \\t]+'); $fx_nf = $fx_flds.Count } }";
    }
    if (fsMode === 'char') {
      return "if ($fx_line -eq '') { $fx_flds = @(); $fx_nf = 0 } else { $fx_flds = @($fx_line.Split([char]" + fsChar + ')); $fx_nf = $fx_flds.Count }';
    }
    return "if ($fx_line -eq '') { $fx_flds = @(); $fx_nf = 0 } else { $fx_flds = @($fx_line -split " + psStr(fsRe) + '); $fx_nf = $fx_flds.Count }';
  }

  function patternPs(pat: AExpr): string {
    if (pat.k === 'matchre' && pat.lhs === null && !pat.neg) return regexVar.get(pat.re)!;
    if (pat.k === 'str') return psStr(ereToDotNet(pat.v));
    return '(fx-str ' + awkGen.fn(pat).ps + ')';
  }

  function fmtPieces(fmt: string, args: AExpr[]): { ps: string; argList: string } {
    const f = awkFmtToPs(fmt);
    const argExprs = f.kinds.map((kind, idx) => {
      const arg = args[idx];
      const raw = awkGen.fn(arg ?? { k: 'num', v: 0 }).ps;
      if (AWK_INT_CONVS.has(kind.conv)) {
        const w = kind.width === undefined ? '$null' : kind.width;
        const p = kind.prec === undefined ? '$null' : kind.prec;
        return '(fx-awk-ifmt ' + raw + ' ' + psStr(kind.conv) + ' ' + psStr(kind.flags) + ' ' + w + ' ' + p + ')';
      }
      if (kind.conv === 'f') return '(fx-num ' + raw + ')';
      if (kind.conv === 'c') {
        if (arg !== undefined && arg.k === 'num') return '[string][char]' + Math.trunc(arg.v);
        return '(fx-firstchar ' + raw + ')';
      }
      return '(fx-str ' + raw + ')';
    });
    return { ps: f.ps, argList: argExprs.length ? ' ' + argExprs.join(', ') : ' @()' };
  }

  function subExpr(fn: string, args: AExpr[]): string {
    const callName = fn === 'gsub' ? 'fx-awk-gsub' : 'fx-awk-sub';
    const pat = patternPs(args[0]);
    const repl = '(fx-str ' + awkGen.fn(args[1]).ps + ')';
    const invoke = (src: string) => callName + ' ' + pat + ' ' + repl + ' ' + src;
    const target = args[2];
    if (target === undefined || (target.k === 'field' && target.idx === 0)) {
      return '$( $fx_awk_r = ' + invoke('$fx_line') + '; $fx_line = [string]$fx_awk_r.s; ' + resplitInline() + '; $fx_awk_r.n )';
    }
    if (target.k === 'str' || target.k === 'num') {
      return '(' + invoke(awkGen.fn(target).ps) + ').n';
    }
    if (target.k === 'var') {
      if (prog.arrays.has(target.name)) {
        throw new FauxnixParseError(
          "fauxnix: awk " + fn + " target '" + target.name + "' is an array; use " + target.name + '[i]',
        );
      }
      return '$( $fx_awk_r = ' + invoke('(fx-str $fxv_' + target.name + ')') + '; $fxv_' + target.name + ' = [string]$fx_awk_r.s; $fx_awk_r.n )';
    }
    if (target.k === 'field') {
      const n = target.idx;
      return (
        '$( $fx_awk_r = ' + invoke('(fx-fld ' + n + ')') +
        '; $fx_fieldValue = [string]$fx_awk_r.s; if ($fx_flds.Count -lt ' + n +
        ") { $fx_flds += @('') * (" + n + ' - $fx_flds.Count) }; $fx_flds[' + (n - 1) +
        '] = $fx_fieldValue; $fx_nf = $fx_flds.Count; $fx_line = ($fx_flds -join (fx-str $fxv_OFS)); $fx_awk_r.n )'
      );
    }
    if (target.k === 'fieldnf') {
      return (
        '$( $fx_awk_src = $(if ($fx_nf -ge 1) { fx-fld $fx_nf } else { $fx_line }); $fx_awk_r = ' +
        invoke('$fx_awk_src') +
        '; if ($fx_nf -lt 1) { $fx_line = [string]$fx_awk_r.s; ' + resplitInline() +
        ' } else { $fx_fieldValue = [string]$fx_awk_r.s; $fx_flds[$fx_nf - 1] = $fx_fieldValue; $fx_line = ($fx_flds -join (fx-str $fxv_OFS)) }; $fx_awk_r.n )'
      );
    }
    if (target.k === 'aget') {
      const key = '(fx-str ' + awkGen.fn(target.idx).ps + ')';
      return (
        '$( if ($null -eq $fxa_' + target.name + ") { $fxa_" + target.name +
        " = New-Object 'System.Collections.Generic.Dictionary[string,string]' }; $fx_awk_k = " +
        key + '; $fx_awk_r = ' + invoke('(fx-awk-aget $fxa_' + target.name + ' $fx_awk_k)') +
        '; $fxa_' + target.name + '[$fx_awk_k] = [string]$fx_awk_r.s; $fx_awk_r.n )'
      );
    }
    throw new FauxnixParseError(
      'fauxnix: awk ' + fn + ' target must be a variable, a field, an array element, or a literal',
    );
  }

  function splitSepCall(src: string, sep: AExpr): string {
    if (sep.k === 'str') {
      if (sep.v.length === 0) return "fx-awk-split " + src + " 'chars' 0";
      if (sep.v === ' ') return "fx-awk-split " + src + " 'ws' 0";
      if (sep.v.length === 1) return 'fx-awk-split ' + src + " 'char' " + sep.v.charCodeAt(0);
      return 'fx-awk-split ' + src + " 're' " + psStr(ereToDotNet(sep.v));
    }
    if (sep.k === 'matchre' && sep.lhs === null && !sep.neg) {
      if (sep.re.length === 0) return "fx-awk-split " + src + " 'chars' 0";
      if (sep.re.length === 1) return 'fx-awk-split ' + src + " 'char' " + sep.re.charCodeAt(0);
      return 'fx-awk-split ' + src + " 're' " + regexVar.get(sep.re);
    }
    return 'fx-awk-split-expr ' + src + ' (fx-str ' + awkGen.fn(sep).ps + ')';
  }

  function splitExpr(args: AExpr[]): string {
    const src = '(fx-str ' + awkGen.fn(args[0]).ps + ')';
    if (args[1].k !== 'var') {
      throw new FauxnixParseError('fauxnix: awk split array argument must be a name');
    }
    const name = args[1].name;
    const call = args.length < 3
      ? fsMode === 'ws'
        ? "fx-awk-split " + src + " 'ws' 0"
        : fsMode === 'char'
          ? 'fx-awk-split ' + src + " 'char' " + fsChar
          : 'fx-awk-split ' + src + " 'fsre' " + psStr(fsRe)
      : splitSepCall(src, args[2]);
    return '$( $fx_awk_sp = ' + call + '; $fxa_' + name + ' = $fx_awk_sp.a; $fx_awk_sp.n )';
  }

  const gen = (e: AExpr): GExpr => {
    switch (e.k) {
      case 'num':
        return { ps: '([double]' + e.v + ')', bool: false };
      case 'str':
        return { ps: psStrFlat(e.v), bool: false };
      case 'var':
        if (prog.arrays.has(e.name)) {
          throw new FauxnixParseError(
            "fauxnix: awk '" + e.name + "' is an array and cannot be used as a scalar",
          );
        }
        return { ps: '$fxv_' + e.name, bool: false };
      case 'aget':
        return {
          ps: '(fx-awk-aget $fxa_' + e.name + ' ' + gen(e.idx).ps + ')',
          bool: false,
        };
      case 'nr':
        return { ps: '$fx_nr', bool: false };
      case 'nf':
        return { ps: '$fx_nf', bool: false };
      case 'field':
        return e.idx === 0
          ? { ps: '$fx_line', bool: false }
          : { ps: '(fx-fld ' + e.idx + ')', bool: false };
      case 'fieldnf':
        return { ps: '(fx-fld $fx_nf)', bool: false };
      case 'matchre': {
        const v = regexVar.get(e.re)!;
        const target = e.lhs === null ? '$fx_line' : '(fx-str ' + gen(e.lhs).ps + ')';
        const test = v + '.IsMatch(' + target + ')';
        return { ps: e.neg ? '(-not (' + test + '))' : '(' + test + ')', bool: true };
      }
      case 'un': {
        const g = gen(e.e);
        if (e.op === '!') {
          return g.bool
            ? { ps: '(-not ' + g.ps + ')', bool: true }
            : { ps: '(-not (fx-true ' + g.ps + '))', bool: true };
        }
        if (e.op === '-') return { ps: '(-(fx-num ' + g.ps + '))', bool: false };
        return { ps: '(fx-num ' + g.ps + ')', bool: false };
      }
      case 'call': {
        if (e.fn === 'length') {
          const t = e.args.length === 0 ? '$fx_line' : '(fx-str ' + gen(e.args[0]).ps + ')';
          return { ps: '(' + t + ').Length', bool: false };
        }
        if (e.fn === 'tolower' || e.fn === 'toupper') {
          const t = '(fx-str ' + gen(e.args[0]).ps + ')';
          const m = e.fn === 'tolower' ? 'ToLower' : 'ToUpper';
          return { ps: '(' + t + ').' + m + '()', bool: false };
        }
        if (e.fn === 'int') {
          return { ps: '(fx-awk-int ' + gen(e.args[0]).ps + ')', bool: false };
        }
        if (e.fn === 'index') {
          return {
            ps: '(fx-awk-index ' + gen(e.args[0]).ps + ' ' + gen(e.args[1]).ps + ')',
            bool: false,
          };
        }
        if (e.fn === 'sprintf') {
          const built = fmtPieces((e.args[0] as { k: 'str'; v: string }).v, e.args.slice(1));
          return { ps: '(' + built.ps + ' -f' + built.argList + ')', bool: false };
        }
        if (e.fn === 'sub' || e.fn === 'gsub') {
          return { ps: subExpr(e.fn, e.args), bool: false };
        }
        if (e.fn === 'split') {
          return { ps: splitExpr(e.args), bool: false };
        }
        const s = '(fx-str ' + gen(e.args[0]).ps + ')';
        const a = e.args.length > 1 ? '(fx-num ' + gen(e.args[1]).ps + ')' : '([double]1)';
        const b =
          e.args.length > 2 ? '(fx-num ' + gen(e.args[2]).ps + ')' : '([double]9999999)';
        return { ps: '(fx-substr ' + s + ' ' + a + ' ' + b + ')', bool: false };
      }
      case 'bin': {
        if (e.op === 'concat') {
          return {
            ps: '((fx-str ' + gen(e.l).ps + ') + (fx-str ' + gen(e.r).ps + '))',
            bool: false,
          };
        }
        if (['<', '<=', '>', '>=', '==', '!='].includes(e.op)) {
          const map: Record<string, string> = {
            '<': 'lt',
            '<=': 'le',
            '>': 'gt',
            '>=': 'ge',
            '==': 'eq',
            '!=': 'ne',
          };
          return {
            ps: '(fx-cmp ' + gen(e.l).ps + ' ' + gen(e.r).ps + " '" + map[e.op] + "')",
            bool: true,
          };
        }
        if (e.op === '&&' || e.op === '||') {
          const gl = gen(e.l);
          const gr = gen(e.r);
          const lt = gl.bool ? gl.ps : '(fx-true ' + gl.ps + ')';
          const rt = gr.bool ? gr.ps : '(fx-true ' + gr.ps + ')';
          return {
            ps: '(' + lt + ' ' + (e.op === '&&' ? '-and' : '-or') + ' ' + rt + ')',
            bool: true,
          };
        }
        return {
          ps: '((fx-num ' + gen(e.l).ps + ') ' + e.op + ' (fx-num ' + gen(e.r).ps + '))',
          bool: false,
        };
      }
      case 'preinc':
        return {
          ps: '$( $fxv_' + e.name + ' = ' + incArith(e.name, e.delta) + '; $fxv_' + e.name + ' )',
          bool: false,
        };
      case 'postinc':
        return {
          ps:
            '$( $fx_awk_inc = (fx-num $fxv_' + e.name + '); $fxv_' + e.name + ' = $fx_awk_inc ' +
            (e.delta < 0 ? '- ' : '+ ') + '[double]1; $fx_awk_inc )',
          bool: false,
        };
      case 'tern':
        // PS 5.1 has no ternary. $(if) evaluates only the taken branch.
        return {
          ps: '$(if (' + truth(e.c) + ') { ' + gen(e.t).ps + ' } else { ' + gen(e.f).ps + ' })',
          bool: false,
        };
    }
  };
  awkGen.fn = gen;

  const incArith = (name: string, delta: number): string =>
    '(fx-num $fxv_' + name + ') ' + (delta < 0 ? '- ' : '+ ') + '[double]1';

  const truth = (e: AExpr): string => {
    const g = gen(e);
    return g.bool ? g.ps : '(fx-true ' + g.ps + ')';
  };

  const genStmts = (stmts: AStmt[], inLoop: boolean): string[] => {
    const out: string[] = [];
    for (let si = 0; si < stmts.length; si++) {
      const st = stmts[si];
      if (st.k === 'print') {
        const text = st.args.length === 0
          ? '$fx_line'
          : '(' + st.args.map((a) => '(fx-str ' + gen(a).ps + ')').join(' + (fx-str $fxv_OFS) + ') + ')';
        out.push(exactOutput
          ? 'fx-awk-write (' + text + ' + [string][char]10)'
          : text);
      } else if (st.k === 'printf') {
        const f = fmtPieces(st.fmt, st.args);
        out.push('fx-awk-write (' + f.ps + ' -f' + f.argList + ')');
      } else if (st.k === 'fieldassign') {
        out.push('$fx_fieldValue = (fx-str ' + gen(st.e).ps + ')');
        out.push('if ($fx_flds.Count -lt ' + st.index + ") { $fx_flds += @('') * (" + st.index + ' - $fx_flds.Count) }');
        out.push('$fx_flds[' + (st.index - 1) + '] = $fx_fieldValue');
        out.push('$fx_nf = $fx_flds.Count');
        out.push('$fx_line = ($fx_flds -join (fx-str $fxv_OFS))');
      } else if (st.k === 'assign') {
        const rhs = gen(st.e).ps;
        if (st.op === '=') {
          out.push('$fxv_' + st.name + ' = ' + rhs);
        } else {
          const arith = st.op.slice(0, 1);
          out.push(
            '$fxv_' + st.name + ' = (fx-num $fxv_' + st.name + ') ' + arith + ' (fx-num ' + rhs + ')',
          );
        }
      } else if (st.k === 'side') {
        if (st.e.k === 'preinc' || st.e.k === 'postinc') {
          out.push('$fxv_' + st.e.name + ' = ' + incArith(st.e.name, st.e.delta));
        } else {
          out.push('[void](' + gen(st.e).ps + ')');
        }
      } else if (st.k === 'block') {
        out.push(...genStmts(st.body, inLoop));
      } else if (st.k === 'if') {
        out.push('if (' + truth(st.cond) + ') {');
        for (const l of genStmts(st.then, inLoop)) out.push(l ? '  ' + l : l);
        if (st.else && st.else.length > 0) {
          out.push('} else {');
          for (const l of genStmts(st.else, inLoop)) out.push(l ? '  ' + l : l);
        }
        out.push('}');
      } else if (st.k === 'while') {
        out.push('while (-not $fx_exitq -and ' + truth(st.cond) + ') {');
        for (const l of genStmts(st.body, true)) out.push(l ? '  ' + l : l);
        out.push('}');
      } else if (st.k === 'cfor') {
        // PS `for (init; cond; step)` splits on `;`, so a step that itself
        // contains `;` cannot live in the header. Lower to while and skip
        // the step after exit (awk does not run it).
        if (st.init) out.push(...genStmts([st.init], false));
        const cond = st.cond ? '(-not $fx_exitq -and ' + truth(st.cond) + ')' : '(-not $fx_exitq)';
        out.push('while ' + cond + ' {');
        for (const l of genStmts(st.body, true)) out.push(l ? '  ' + l : l);
        if (st.step) {
          out.push('  if ($fx_exitq) { break }');
          for (const l of genStmts([st.step], false)) out.push(l ? '  ' + l : l);
        }
        out.push('}');
      } else {
        const code = st.code ? '([int](fx-num ' + gen(st.code).ps + '))' : '0';
        out.push('$script:fx_exit = ' + code);
        out.push('$fx_exitq = $true');
        if (inLoop) out.push('break');
      }
      if (st.k === 'exit' || !awkStmtCanExit(st)) continue;
      if (inLoop) {
        out.push('if ($fx_exitq) { break }');
      } else {
        const rest = stmts.slice(si + 1);
        if (rest.length === 0) continue;
        out.push('if (-not $fx_exitq) {');
        for (const l of genStmts(rest, false)) out.push(l ? '  ' + l : l);
        out.push('}');
        break;
      }
    }
    return out;
  };

  const lines: string[] = [PS_READTEXT_FN, PS_SPLITLINES_FN];
  if (exactOutput) {
    lines.push(
      PS_WRITE_FN,
      fxTermLine(ctx.position),
      '$fx_awk_buffered = $script:fx_csub -or -not $fx_term',
      'if ($fx_awk_buffered) { $fx_awk_out = New-Object System.Text.StringBuilder }',
      'function fx-awk-write($s) {',
      '  if ($fx_awk_buffered) { [void]$fx_awk_out.Append([string]$s) }',
      // Console writes are immediate; emitted line objects may be collected
      // later by the host. Use one write path for every direct fragment so
      // printf tails cannot overtake newline-terminated printf/print output.
      '  else { [Console]::Out.Write([string]$s) }',
      '}',
    );
  }
  if (fileWords.length > 0) lines.push(PS_GLOB_FN);

  lines.push(
    'function fx-num($v) {',
    '  if ($v -is [double]) { return $v }',
    '  if ($v -is [int] -or $v -is [long]) { return [double]$v }',
    '  if ($null -eq $v) { return [double]0 }',
    '  $s = [string]$v',
    "  if ($s -match '^[+-]?(\\d+\\.?\\d*|\\.\\d+)([eE][+-]?\\d+)?$') { return [double]$s }",
    '  return [double]0',
    '}',
    'function fx-fnum($v) {',
    '  if ($v -eq [math]::Floor($v) -and [math]::Abs($v) -lt 1e15) { return ([string][long]$v) }',
    "  return ('{0:G6}' -f $v)",
    '}',
    'function fx-str($v) {',
    '  if ($v -is [double]) { return (fx-fnum $v) }',
    "  if ($null -eq $v) { return '' }",
    '  return [string]$v',
    '}',
    'function fx-true($v) {',
    '  if ($v -is [double] -or $v -is [int]) { return ($v -ne 0) }',
    '  if ($null -eq $v) { return $false }',
    '  $s = [string]$v',
    "  if ($s -eq '' -or $s -eq '0') { return $false }",
    '  return $true',
    '}',
    'function fx-cmp($a, $b, $op) {',
    '  $ad = $null',
    '  $bd = $null',
    '  if ($a -is [double] -or $a -is [int]) { $ad = [double]$a }',
    "  elseif ($a -match '^[+-]?(\\d+\\.?\\d*|\\.\\d+)([eE][+-]?\\d+)?$') { $ad = [double]$a }",
    '  if ($b -is [double] -or $b -is [int]) { $bd = [double]$b }',
    "  elseif ($b -match '^[+-]?(\\d+\\.?\\d*|\\.\\d+)([eE][+-]?\\d+)?$') { $bd = [double]$b }",
    '  $r = 0',
    '  if ($null -ne $ad -and $null -ne $bd) {',
    '    if ($ad -lt $bd) { $r = -1 } elseif ($ad -gt $bd) { $r = 1 }',
    '  } else {',
    '    $r = [string]::CompareOrdinal((fx-str $a), (fx-str $b))',
    '  }',
    "  if ($op -eq 'lt') { return ($r -lt 0) }",
    "  if ($op -eq 'le') { return ($r -le 0) }",
    "  if ($op -eq 'gt') { return ($r -gt 0) }",
    "  if ($op -eq 'ge') { return ($r -ge 0) }",
    "  if ($op -eq 'eq') { return ($r -eq 0) }",
    '  return ($r -ne 0)',
    '}',
    'function fx-fld($n) {',
    '  if ($n -ge 1 -and $n -le $fx_flds.Count) { return [string]$fx_flds[$n - 1] }',
    "  return ''",
    '}',
    'function fx-substr($s, $a, $b) {',
    '  $t = [string]$s',
    '  $st = [int]$a - 1',
    '  if ($st -lt 0) { $b = $b + $st; $st = 0 }',
    "  if ($b -lt 1 -or $st -ge $t.Length) { return '' }",
    '  $len = [math]::Min([int]$b, $t.Length - $st)',
    '  return $t.Substring($st, $len)',
    '}',
    'function fx-firstchar($v) {',
    '  $t = [string]$v',
    '  if ($t.Length -ge 1) { return ([string]$t[0]) }',
    "  return ''",
    '}',
  );

  if (awkUsesIntPrintf(prog)) lines.push(PS_AWK_IFMT_FN);

  let needSub = false;
  let needGsub = false;
  let needSplit = false;
  let needIndex = false;
  let needInt = false;
  let needAget = prog.arrays.size > 0;
  awkWalkProgram(prog, (e) => {
    if (e.k === 'aget') needAget = true;
    if (e.k !== 'call') return;
    if (e.fn === 'sub') needSub = true;
    else if (e.fn === 'gsub') needGsub = true;
    else if (e.fn === 'split') needSplit = true;
    else if (e.fn === 'index') needIndex = true;
    else if (e.fn === 'int') needInt = true;
  });
  if (needSub || needGsub) lines.push(PS_AWK_SUB_FNS);
  if (needSplit) lines.push(PS_AWK_SPLIT_FNS);
  if (needIndex) lines.push(PS_AWK_INDEX_FN);
  if (needInt) lines.push(PS_AWK_INT_FN);
  if (needAget) lines.push(PS_AWK_AGET_FN);

  lines.push(...hoistedRegex);

  for (const v of prog.vars) lines.push('$fxv_' + v + ' = $null');
  for (const a of prog.arrays) lines.push('$fxa_' + a + ' = $null');
  lines.push("$fxv_OFS = ' '", "$fx_line = ''", '$fx_flds = @()', '$fx_nf = 0');
  for (const [n, v] of vvars) {
    lines.push(
      '$fxv_' + n + ' = ' + (/^-?(\d+\.?\d*|\.\d+)$/.test(v) ? '[double]' + v : psStr(v)),
    );
  }

  lines.push('$fx_exitq = $false');
  if (prog.begin.length > 0) lines.push(...genStmts(prog.begin, false));

  lines.push('$fx_nr = 0');
  if (fileWords.length > 0) {
    lines.push(
      ...psCollectSources(
        psArray(fileWords, globOperandExpr),
        (v) =>
          "[Console]::Error.WriteLine('awk: fatal: cannot open file ' + [string][char]96 + " +
          v +
          " + [string][char]39 + ' for reading (No such file or directory)')",
        true,
      ),
    );
    lines.push('$fx_lines = @()');
    lines.push('foreach ($fx_f in $fx_srcs) { $fx_lines += fx-splitlines (fx-read $fx_f) }');
  } else {
    lines.push('$fx_err = $false');
    lines.push(STDIN_LINES);
    lines.push('$fx_lines = $fx_in');
  }

  const mainLoop: string[] = [];
  if (fsMode === 'ws') {
    mainLoop.push("if ($fx_line -eq '') { $fx_flds = @(); $fx_nf = 0 }");
    mainLoop.push('else {');
    mainLoop.push("  $fx_t = $fx_line.Trim(' ', [char]9)");
    mainLoop.push("  if ($fx_t -eq '') { $fx_flds = @(); $fx_nf = 0 }");
    mainLoop.push("  else { $fx_flds = @($fx_t -split '[ \\t]+'); $fx_nf = $fx_flds.Count }");
    mainLoop.push('}');
  } else if (fsMode === 'char') {
    mainLoop.push("if ($fx_line -eq '') { $fx_flds = @(); $fx_nf = 0 }");
    mainLoop.push(
      'else { $fx_flds = @($fx_line.Split([char]' + fsChar + ')); $fx_nf = $fx_flds.Count }',
    );
  } else {
    mainLoop.push("if ($fx_line -eq '') { $fx_flds = @(); $fx_nf = 0 }");
    mainLoop.push(
      'else { $fx_flds = @($fx_line -split ' + psStr(fsRe) + '); $fx_nf = $fx_flds.Count }',
    );
  }
  for (const item of prog.items) {
    const stmts = genStmts(item.act ?? [{ k: 'print', args: [] }], true);
    if (item.pat === null) {
      for (const st of stmts) mainLoop.push(st);
    } else {
      mainLoop.push('if (' + truth(item.pat) + ') {');
      for (const st of stmts) mainLoop.push('  ' + st);
      mainLoop.push('}');
    }
  }

  lines.push('if (-not $fx_exitq) {');
  lines.push('foreach ($fx_line in $fx_lines) {');
  lines.push('  $fx_nr++');
  for (const l of mainLoop) lines.push('  ' + l);
  lines.push('}');
  lines.push('}');

  if (prog.end.length > 0) lines.push(...genStmts(prog.end, false));
  if (exactOutput) lines.push('if ($fx_awk_buffered) { fx-write ($fx_awk_out.ToString()) $fx_term }');

  lines.push('if ($fx_err) { $script:fx_exit = 2 }');
  return lines.join('\n');
};

/* ------------------------------------------------------------------ */
/* sort                                                                */
/* ------------------------------------------------------------------ */

interface SortKeySpec {
  from: number;
  to: number;
  n: boolean;
  r: boolean;
  b: boolean;
  f: boolean;
}

function parseSortKeySpec(spec: string, g: { n: boolean; b: boolean; f: boolean }): SortKeySpec {
  const parts = spec.split(',');
  if (parts.length > 2) {
    throw new FauxnixParseError('fauxnix: sort -k ' + spec + ' is not supported yet');
  }
  const parsePart = (p: string): { f: number; mods: string } => {
    const m = p.match(/^(\d+)(?:\.(\d+))?([nrbf]*)$/);
    if (!m) throw new FauxnixParseError('fauxnix: sort -k ' + spec + ' is not supported yet');
    if (m[2] !== undefined) {
      throw new FauxnixParseError('fauxnix: sort -k character positions are not supported yet');
    }
    return { f: parseInt(m[1], 10), mods: m[3] };
  };
  const a = parsePart(parts[0]);
  const bb = parts.length === 2 ? parsePart(parts[1]) : { f: 2147483647, mods: '' };
  if (parts.length === 2 && bb.f < a.f) {
    throw new FauxnixParseError('fauxnix: sort -k ' + spec + ' is not supported yet');
  }
  return {
    from: a.f,
    to: bb.f,
    n: a.mods.includes('n') || bb.mods.includes('n') || g.n,
    r: a.mods.includes('r') || bb.mods.includes('r'),
    b: a.mods.includes('b') || bb.mods.includes('b') || g.b,
    f: a.mods.includes('f') || bb.mods.includes('f') || g.f,
  };
}

const sort: Handler = (args) => {
  const { flags, longs, values, valueEntries, operandWords } = parseWords(args, ['t', 'k'], []);
  const globalR = flags.has('r') || longs.has('--reverse');
  const globalN = flags.has('n') || longs.has('--numeric-sort');
  const uniqMode = flags.has('u') || longs.has('--unique');
  const globalF = flags.has('f') || longs.has('--ignore-case');
  const globalB = flags.has('b') || longs.has('--ignore-leading-blanks');

  let sepChar = -1; // -1 = whitespace mode
  const t = values.get('-t');
  if (t !== undefined) {
    let tv = t;
    if (tv === '\\t') tv = '\t';
    if (tv.length !== 1) {
      throw new FauxnixParseError('fauxnix: sort multi-character tab is not supported yet');
    }
    sepChar = tv.charCodeAt(0);
  }

  const specs: SortKeySpec[] = [];
  for (const option of valueEntries) {
    if (option.name === '-k') {
      specs.push(parseSortKeySpec(option.value, { n: globalN, b: globalB, f: globalF }));
    }
  }

  const lines: string[] = [PS_READTEXT_FN, PS_SPLITLINES_FN, PS_GLOB_FN];
  lines.push(
    ...psCollectSources(
      psArray(operandWords, globOperandExpr),
      (v) =>
        "[Console]::Error.WriteLine('sort: cannot read: ' + " + v + " + ': No such file or directory')",
      false,
    ),
  );
  if (operandWords.length > 0) {
    lines.push('$fx_lines = @()');
    lines.push('foreach ($fx_f in $fx_srcs) { $fx_lines += fx-splitlines (fx-read $fx_f) }');
  } else {
    lines.push(STDIN_LINES);
    lines.push('$fx_lines = $fx_in');
  }

  const fastPath = specs.length === 0 && !globalN && !globalB;
  if (fastPath) {
    const comparer = globalF ? 'OrdinalIgnoreCase' : 'Ordinal';
    if (globalF && uniqMode) {
      // Native Array.Sort is unstable. Select the first input representative
      // before sorting, as GNU -u disables the case-sensitive last resort.
      lines.push(
        '$fx_seen = New-Object System.Collections.Generic.HashSet[string] ([System.StringComparer]::OrdinalIgnoreCase)',
        '$fx_res = New-Object System.Collections.Generic.List[string]',
        'foreach ($fx_l in $fx_lines) { if ($fx_seen.Add([string]$fx_l)) { $fx_res.Add([string]$fx_l) } }',
        '$fx_arr = $fx_res.ToArray()',
      );
    } else {
      lines.push('$fx_arr = [string[]]$fx_lines');
    }
    lines.push('[array]::Sort($fx_arr, [System.StringComparer]::' + comparer + ')');
    if (globalF && !uniqMode) {
      // Retain native sorting, then order each equal-fold run by the original
      // line. GNU's last-resort comparison ignores -f but still honors -r.
      lines.push(
        '$fx_start = 0',
        'while ($fx_start -lt $fx_arr.Count) {',
        '  $fx_end = $fx_start + 1',
        '  while ($fx_end -lt $fx_arr.Count -and [System.StringComparer]::OrdinalIgnoreCase.Equals($fx_arr[$fx_start], $fx_arr[$fx_end])) { $fx_end++ }',
        '  if (($fx_end - $fx_start) -gt 1) { [array]::Sort($fx_arr, $fx_start, ($fx_end - $fx_start), [System.StringComparer]::Ordinal) }',
        '  $fx_start = $fx_end',
        '}',
      );
    }
    if (globalR) lines.push('[array]::Reverse($fx_arr)');
    if (uniqMode && !globalF) {
      lines.push('$fx_res = New-Object System.Collections.Generic.List[string]');
      lines.push('if ($fx_arr.Count -gt 0) { $fx_res.Add($fx_arr[0]) }');
      lines.push('for ($fx_i = 1; $fx_i -lt $fx_arr.Count; $fx_i++) {');
      lines.push(
        '  if (-not [System.StringComparer]::' +
          comparer +
          '.Equals($fx_arr[$fx_i - 1], $fx_arr[$fx_i])) { $fx_res.Add($fx_arr[$fx_i]) }',
      );
      lines.push('}');
      lines.push('$fx_arr = $fx_res.ToArray()');
    }
    lines.push('foreach ($fx_l in $fx_arr) { $fx_l }');
  } else {
    const sepSplit =
      sepChar >= 0
        ? '$fs = $line.Split([char]' + sepChar + ')'
        : "$t = $line.Trim(' ', [char]9); if ($t -eq '') { $fs = @() } else { $fs = @($t -split '[ \\t]+') }";
    const joiner = sepChar >= 0 ? '[string][char]' + sepChar : "' '";
    lines.push(
      'function fx-keyof($line, $from, $to) {',
      '  ' + sepSplit,
      "  if ($fs.Count -lt $from) { return '' }",
      '  $e2 = $to; if ($e2 -gt $fs.Count) { $e2 = $fs.Count }',
      '  return ($fs[($from - 1)..($e2 - 1)] -join ' + joiner + ')',
      '}',
      'function fx-numkey($s) {',
      "  if ($s -match '^[ \\t]*[-+]?(\\d+\\.?\\d*|\\.\\d+)([eE][-+]?\\d+)?') { return [double]($Matches[0].Trim()) }",
      '  return [double]0',
      '}',
    );

    const cmpBody = (lastResort: boolean): string[] => {
      const body: string[] = [];
      const allSpecs: SortKeySpec[] =
        specs.length > 0
          ? specs
          : [{ from: 1, to: 2147483647, n: globalN, r: false, b: globalB, f: globalF }];
      for (const spec of allSpecs) {
        const flip = spec.r !== globalR; // XOR
        let ka = '(fx-keyof $x ' + spec.from + ' ' + spec.to + ')';
        let kb = '(fx-keyof $y ' + spec.from + ' ' + spec.to + ')';
        if (spec.b) {
          const trimChars = sepChar >= 0 ? '[char]' + sepChar : "' ', [char]9";
          ka = '(' + ka + ').TrimStart(' + trimChars + ')';
          kb = '(' + kb + ').TrimStart(' + trimChars + ')';
        }
        if (spec.n) {
          ka = '(fx-numkey ' + ka + ')';
          kb = '(fx-numkey ' + kb + ')';
          body.push('  $ka = ' + ka);
          body.push('  $kb = ' + kb);
          if (flip) {
            body.push('  if ($ka -lt $kb) { return 1 }');
            body.push('  if ($ka -gt $kb) { return -1 }');
          } else {
            body.push('  if ($ka -lt $kb) { return -1 }');
            body.push('  if ($ka -gt $kb) { return 1 }');
          }
        } else {
          if (spec.f) {
            ka = '(' + ka + ').ToLower()';
            kb = '(' + kb + ').ToLower()';
          }
          body.push('  $ka = ' + ka);
          body.push('  $kb = ' + kb);
          body.push('  $r = [string]::CompareOrdinal($ka, $kb)');
          if (flip) body.push('  if ($r -ne 0) { return (-$r) }');
          else body.push('  if ($r -ne 0) { return $r }');
        }
      }
      body.push(
        lastResort
          ? globalR
            ? '  return (-[string]::CompareOrdinal($x, $y))'
            : '  return [string]::CompareOrdinal($x, $y)'
          : '  return 0',
      );
      return body;
    };

    lines.push('function fx-cmp2($x, $y) {', ...cmpBody(true), '}');
    if (uniqMode) {
      lines.push('function fx-ucmp($x, $y) {', ...cmpBody(false), '}');
      lines.push(
        'function fx-msortu($a) {',
        '  if ($a.Count -le 1) { return @($a) }',
        '  $mid = [int]($a.Count / 2)',
        '  $l = @(fx-msortu @($a[0..($mid - 1)]))',
        '  $r = @(fx-msortu @($a[$mid..($a.Count - 1)]))',
        '  $o = New-Object System.Collections.Generic.List[string]',
        '  $i = 0; $j = 0',
        '  while ($i -lt $l.Count -and $j -lt $r.Count) {',
        '    if ((fx-ucmp $l[$i] $r[$j]) -le 0) { [void]$o.Add($l[$i]); $i++ } else { [void]$o.Add($r[$j]); $j++ }',
        '  }',
        '  while ($i -lt $l.Count) { [void]$o.Add($l[$i]); $i++ }',
        '  while ($j -lt $r.Count) { [void]$o.Add($r[$j]); $j++ }',
        '  return $o.ToArray()',
        '}',
      );
    }

    lines.push(
      'function fx-msort($a) {',
      '  if ($a.Count -le 1) { return @($a) }',
      '  $mid = [int]($a.Count / 2)',
      '  $l = @(fx-msort @($a[0..($mid - 1)]))',
      '  $r = @(fx-msort @($a[$mid..($a.Count - 1)]))',
      '  $o = New-Object System.Collections.Generic.List[string]',
      '  $i = 0; $j = 0',
      '  while ($i -lt $l.Count -and $j -lt $r.Count) {',
      '    if ((fx-cmp2 $l[$i] $r[$j]) -le 0) { [void]$o.Add($l[$i]); $i++ } else { [void]$o.Add($r[$j]); $j++ }',
      '  }',
      '  while ($i -lt $l.Count) { [void]$o.Add($l[$i]); $i++ }',
      '  while ($j -lt $r.Count) { [void]$o.Add($r[$j]); $j++ }',
      '  return $o.ToArray()',
      '}',
      '$fx_arr = @(fx-msort @($fx_lines))',
    );
    if (uniqMode) {
      // GNU: -u disables the last-resort comparison — sort by keys only, stable
      lines.push('$fx_arr2 = @()');
      lines.push('foreach ($fx_l in $fx_lines) { $fx_arr2 += [string]$fx_l }');
      lines.push('$fx_arr = @(fx-msortu @($fx_arr2))');
      lines.push('$fx_res = New-Object System.Collections.Generic.List[string]');
      lines.push('if ($fx_arr.Count -gt 0) { $fx_res.Add($fx_arr[0]) }');
      lines.push('for ($fx_i = 1; $fx_i -lt $fx_arr.Count; $fx_i++) {');
      lines.push(
        '  if ((fx-ucmp $fx_arr[$fx_i - 1] $fx_arr[$fx_i]) -ne 0) { $fx_res.Add($fx_arr[$fx_i]) }',
      );
      lines.push('}');
      lines.push('$fx_arr = $fx_res.ToArray()');
    }
    lines.push('foreach ($fx_l in $fx_arr) { $fx_l }');
  }

  lines.push('$script:fx_exit = 0');
  lines.push('if ($fx_err) { $script:fx_exit = 2 }');
  return lines.join('\n');
};

/* ------------------------------------------------------------------ */
/* uniq                                                                */
/* ------------------------------------------------------------------ */

const uniq: Handler = (args) => {
  const { flags, operandWords } = parseWords(args);
  const count = flags.has('c');
  const dupOnly = flags.has('d');
  const uniqOnly = flags.has('u');
  const ignoreCase = flags.has('i');
  const inFile = operandWords.length > 0 ? operandWords[0] : null;
  const outFile = operandWords.length > 1 ? operandWords[1] : null;

  const lines: string[] = [PS_READTEXT_FN, PS_SPLITLINES_FN];
  if (inFile !== null) {
    lines.push(PS_GLOB_FN);
    lines.push(
      ...psCollectSources(
        '@(' + globOperandExpr(inFile) + ')',
        (v) => "[Console]::Error.WriteLine('uniq: ' + " + v + " + ': No such file or directory')",
        false,
      ),
    );
    lines.push('if ($fx_srcs.Count -gt 0) { $fx_lines = @(fx-splitlines (fx-read $fx_srcs[0])) }');
    lines.push('else { $fx_lines = @() }');
  } else {
    lines.push('$fx_err = $false');
    lines.push(STDIN_LINES);
    lines.push('$fx_lines = $fx_in');
  }

  lines.push('function fx-ueq($a, $b) {');
  if (ignoreCase) {
    lines.push('  return (([string]$a).ToLower() -ceq ([string]$b).ToLower())');
  } else {
    lines.push('  return (([string]$a) -ceq ([string]$b))');
  }
  lines.push('}');
  lines.push('function fx-uemit($l, $c) {');
  // Selection and formatting are independent: -cd/-cu retain counts,
  // while -du selects no groups regardless of option order.
  const emit = count ? "$fx_res.Add(('{0,7} {1}' -f $c, $l))" : '$fx_res.Add($l)';
  if (dupOnly && uniqOnly) {
    lines.push('  return');
  } else if (dupOnly) {
    lines.push('  if ($c -gt 1) { ' + emit + ' }');
  } else if (uniqOnly) {
    lines.push('  if ($c -eq 1) { ' + emit + ' }');
  } else {
    lines.push('  ' + emit);
  }
  lines.push('}');
  lines.push('$fx_res = New-Object System.Collections.Generic.List[string]');
  lines.push('$fx_prev = $null');
  lines.push('$fx_cnt = 0');
  lines.push('foreach ($fx_l in $fx_lines) {');
  lines.push('  if ($null -eq $fx_prev) { $fx_prev = [string]$fx_l; $fx_cnt = 1; continue }');
  lines.push('  if (fx-ueq $fx_prev $fx_l) { $fx_cnt++ }');
  lines.push('  else { fx-uemit $fx_prev $fx_cnt; $fx_prev = [string]$fx_l; $fx_cnt = 1 }');
  lines.push('}');
  lines.push('if ($null -ne $fx_prev) { fx-uemit $fx_prev $fx_cnt }');
  if (outFile !== null) {
    lines.push(
      '[IO.File]::WriteAllText(' +
        operandExpr(outFile) +
        ", ($fx_res -join [string][char]10) + [string][char]10, (New-Object System.Text.UTF8Encoding($false)))",
    );
  } else {
    lines.push('foreach ($fx_l in $fx_res) { $fx_l }');
  }
  lines.push('$script:fx_exit = 0');
  lines.push('if ($fx_err) { $script:fx_exit = 1 }');
  return lines.join('\n');
};

/* ------------------------------------------------------------------ */
/* cut                                                                 */
/* ------------------------------------------------------------------ */

interface CutRange {
  from: number;
  to: number; // 2147483647 = open-ended
}

function parseCutList(list: string): CutRange[] {
  const ranges: CutRange[] = [];
  for (const part of list.split(',')) {
    const m = part.match(/^(\d+)(-(\d*)?)?$/);
    if (!m) throw new FauxnixParseError('fauxnix: cut invalid list "' + list + '"');
    const from = parseInt(m[1], 10);
    if (m[2] === undefined) ranges.push({ from, to: from });
    else if (m[2] === '-') ranges.push({ from, to: 2147483647 });
    else {
      const to = parseInt(m[3], 10);
      if (to < from) {
        throw new FauxnixParseError('fauxnix: cut invalid range in list "' + list + '"');
      }
      ranges.push({ from, to });
    }
  }
  return ranges;
}

const cut: Handler = (args) => {
  const { flags, longs, values, operandWords } = parseWords(args, ['d', 'f', 'c', 'b'], []);
  const complement = longs.has('--complement');
  // -f/-c/-b are value-taking; parseWords records them in `values`, not `flags`.
  const charsMode = values.has('-c') || values.has('-b');
  const fieldsMode = values.has('-f');
  const suppress = flags.has('s');

  if (charsMode && fieldsMode) {
    throw new FauxnixParseError('fauxnix: cut only one type of list may be specified');
  }
  if (!charsMode && !fieldsMode) {
    throw new FauxnixParseError(
      'fauxnix: cut you must specify a list of bytes, characters, or fields',
    );
  }
  const list = values.get('-c') ?? values.get('-b') ?? values.get('-f');
  if (list === undefined) throw new FauxnixParseError('fauxnix: cut requires a list');
  const ranges = parseCutList(list);

  let delimCode = 9; // tab
  const d = values.get('-d');
  if (d !== undefined) {
    let dv = d;
    if (dv === '\\t') dv = '\t';
    else if (dv === '\\n') dv = '\n';
    if (dv.length !== 1) {
      throw new FauxnixParseError('fauxnix: cut the delimiter must be a single character');
    }
    delimCode = dv.charCodeAt(0);
  }

  const inTest = ranges
    .map((r) => '($p -ge ' + r.from + ' -and $p -le ' + r.to + ')')
    .join(' -or ');
  const testExpr = complement ? '(-not (' + inTest + '))' : '(' + inTest + ')';

  const lines: string[] = [PS_READTEXT_FN, PS_SPLITLINES_FN, PS_GLOB_FN];
  lines.push(
    ...psCollectSources(
      psArray(operandWords, globOperandExpr),
      (v) => "[Console]::Error.WriteLine('cut: ' + " + v + " + ': No such file or directory')",
      false,
    ),
  );
  if (operandWords.length > 0) {
    lines.push('$fx_lines = @()');
    lines.push('foreach ($fx_f in $fx_srcs) { $fx_lines += fx-splitlines (fx-read $fx_f) }');
  } else {
    lines.push(STDIN_LINES);
    lines.push('$fx_lines = $fx_in');
  }

  if (charsMode) {
    lines.push('foreach ($fx_l in $fx_lines) {');
    lines.push('  $fx_cs = $fx_l.ToCharArray()');
    lines.push('  $fx_sb = New-Object System.Text.StringBuilder');
    lines.push('  for ($fx_k = 0; $fx_k -lt $fx_cs.Count; $fx_k++) {');
    lines.push('    $p = $fx_k + 1');
    lines.push('    if ' + testExpr + ' { [void]$fx_sb.Append($fx_cs[$fx_k]) }');
    lines.push('  }');
    lines.push('  $fx_sb.ToString()');
    lines.push('}');
  } else {
    lines.push('foreach ($fx_l in $fx_lines) {');
    lines.push('  if (-not $fx_l.Contains([string][char]' + delimCode + ')) {');
    if (!suppress) lines.push('    $fx_l');
    lines.push('  } else {');
    lines.push('    $fx_fs = $fx_l.Split([char]' + delimCode + ')');
    lines.push('    $fx_sel = @()');
    lines.push('    for ($p = 1; $p -le $fx_fs.Count; $p++) {');
    lines.push('      if ' + testExpr + ' { $fx_sel += $fx_fs[$p - 1] }');
    lines.push('    }');
    lines.push('    ($fx_sel -join [string][char]' + delimCode + ')');
    lines.push('  }');
    lines.push('}');
  }

  lines.push('$script:fx_exit = 0');
  lines.push('if ($fx_err) { $script:fx_exit = 1 }');
  return lines.join('\n');
};

/* ------------------------------------------------------------------ */
/* tr                                                                  */
/* ------------------------------------------------------------------ */

function trClassCodes(name: string): number[] {
  const seq = (a: number, b: number): number[] => {
    const out: number[] = [];
    for (let c = a; c <= b; c++) out.push(c);
    return out;
  };
  switch (name) {
    case 'upper':
      return seq(65, 90);
    case 'lower':
      return seq(97, 122);
    case 'digit':
      return seq(48, 57);
    case 'alpha':
      return [...seq(65, 90), ...seq(97, 122)];
    case 'alnum':
      return [...seq(48, 57), ...seq(65, 90), ...seq(97, 122)];
    case 'space':
      return [32, 9, 10, 13, 12, 11];
    case 'blank':
      return [32, 9];
    case 'punct':
      return [...seq(33, 47), ...seq(58, 64), ...seq(91, 96), ...seq(123, 126)];
    case 'xdigit':
      return [...seq(48, 57), ...seq(65, 70), ...seq(97, 102)];
    case 'cntrl':
      return [...seq(0, 31), 127];
    case 'print':
      return seq(32, 126);
    case 'graph':
      return seq(33, 126);
    default:
      throw new FauxnixParseError("fauxnix: tr invalid character class '[:" + name + ":]'");
  }
}

function expandTrSet(set: string): number[] {
  const codes: number[] = [];
  let i = 0;
  while (i < set.length) {
    if (set.startsWith('[:', i)) {
      const end = set.indexOf(':]', i + 2);
      if (end < 0) throw new FauxnixParseError('fauxnix: tr unterminated character class');
      codes.push(...trClassCodes(set.slice(i + 2, end)));
      i = end + 2;
      continue;
    }
    if (set[i] === '\\' && i + 1 < set.length) {
      const c = set[i + 1];
      const m: Record<string, number> = {
        n: 10, t: 9, r: 13, f: 12, v: 11, '\\': 92, a: 7, b: 8,
      };
      codes.push(m[c] ?? c.charCodeAt(0));
      i += 2;
      continue;
    }
    if (i + 2 < set.length && set[i + 1] === '-') {
      const a = set.charCodeAt(i);
      const b = set.charCodeAt(i + 2);
      if (b < a) {
        throw new FauxnixParseError(
          "fauxnix: tr range-endpoints of '" + set.slice(i, i + 3) + "' are in reverse collating sequence order",
        );
      }
      for (let c = a; c <= b; c++) codes.push(c);
      i += 3;
      continue;
    }
    codes.push(set.charCodeAt(i));
    i++;
  }
  return codes;
}

const tr: Handler = (args) => {
  const { flags, operandWords } = parseWords(args);
  const del = flags.has('d');
  const squeeze = flags.has('s');
  if (operandWords.length === 0) {
    throw new FauxnixParseError('fauxnix: tr missing operand');
  }
  const set1 = expandTrSet(wordToString(operandWords[0]));
  let set2: number[] = [];
  if (operandWords.length > 1) {
    set2 = expandTrSet(wordToString(operandWords[1]));
  } else if (!del && !squeeze) {
    throw new FauxnixParseError(
      "fauxnix: tr missing operand after '" + wordToString(operandWords[0]) + "'",
    );
  }

  // squeeze applies to SET2 chars when translating or deleting, else SET1
  const sqSet = squeeze ? (operandWords.length > 1 ? set2 : set1) : [];
  const mapPairs: Array<[number, number]> = [];
  if (!del && set2.length > 0) {
    for (let i = 0; i < set1.length; i++) {
      mapPairs.push([set1[i], set2[Math.min(i, set2.length - 1)]]);
    }
  }

  const lines: string[] = [PS_SPLITLINES_FN];
  lines.push('$fx_dl = @{}');
  if (del) {
    lines.push('foreach ($c in [char[]](' + set1.join(', ') + ')) { $fx_dl[[int]$c] = $true }');
  }
  lines.push('$fx_map = @{}');
  for (const [a, b] of mapPairs) {
    lines.push('$fx_map[' + a + '] = [char]' + b);
  }
  lines.push('$fx_sq = @{}');
  if (squeeze) {
    lines.push('foreach ($c in [char[]](' + sqSet.join(', ') + ')) { $fx_sq[[int]$c] = $true }');
  }

  lines.push(STDIN_LINES);
  lines.push('foreach ($fx_line in $fx_in) {');
  lines.push('  $fx_sb = New-Object System.Text.StringBuilder');
  lines.push('  $fx_prev = -1');
  lines.push('  foreach ($fx_ch in $fx_line.ToCharArray()) {');
  lines.push('    $fx_o = [int]$fx_ch');
  if (del) lines.push('    if ($fx_dl.ContainsKey($fx_o)) { continue }');
  if (!del && set2.length > 0) {
    lines.push('    if ($fx_map.ContainsKey($fx_o)) { $fx_o = [int]$fx_map[$fx_o] }');
  }
  if (squeeze) {
    lines.push('    if ($fx_sq.ContainsKey($fx_o) -and $fx_o -eq $fx_prev) { continue }');
  }
  lines.push('    [void]$fx_sb.Append([char]$fx_o)');
  lines.push('    $fx_prev = $fx_o');
  lines.push('  }');
  lines.push('  $fx_sb.ToString()');
  lines.push('}');
  lines.push('$script:fx_exit = 0');
  return lines.join('\n');
};

/* ------------------------------------------------------------------ */

export const specs: CommandSpec[] = [
  {
    names: ['grep'],
    options: [
      { short: 'i', support: 'implemented' },
      { short: 'v', support: 'implemented' },
      { short: 'n', support: 'implemented' },
      { short: 'c', support: 'implemented' },
      { short: 'l', support: 'implemented' },
      { short: 'r', support: 'implemented' },
      { short: 'R', support: 'implemented' },
      { short: 'E', support: 'implemented' },
      { short: 'P', long: '--perl-regexp', support: 'implemented' },
      { short: 'F', support: 'implemented' },
      { short: 'w', support: 'implemented' },
      { short: 'q', support: 'implemented' },
      { short: 'o', support: 'implemented' },
      { short: 'h', support: 'implemented' },
      { short: 'H', support: 'implemented' },
      { short: 'A', takesValue: true, support: 'implemented' },
      { short: 'B', takesValue: true, support: 'implemented' },
      { short: 'C', takesValue: true, support: 'implemented' },
      { short: 'm', long: '--max-count', takesValue: true, support: 'implemented' },
      { short: 'e', long: '--regexp', takesValue: true, support: 'implemented' },
      { long: '--include', takesValue: true, support: 'implemented' },
      { long: '--exclude', takesValue: true, support: 'implemented' },
      { long: '--exclude-dir', takesValue: true, support: 'implemented' },
    ],
    effects: ['read'],
    platform: 'windows-ps51',
    dispatch: 'translated',
    usageExit: 2,
    handler: grep,
  },
  {
    names: ['sort'],
    options: [
      { short: 'r', long: '--reverse', support: 'implemented' },
      { short: 'n', long: '--numeric-sort', support: 'implemented' },
      { short: 'u', long: '--unique', support: 'implemented' },
      { short: 'f', long: '--ignore-case', support: 'implemented' },
      { short: 'b', long: '--ignore-leading-blanks', support: 'implemented' },
      { short: 't', takesValue: true, support: 'implemented' },
      { short: 'k', takesValue: true, support: 'implemented' },
      { short: 'z', long: '--zero-terminated', support: 'unsupported', reason: 'NUL-terminated records' },
    ],
    effects: ['read'],
    platform: 'windows-ps51',
    dispatch: 'translated',
    usageExit: 2,
    handler: sort,
  },
  {
    names: ['uniq'],
    options: [
      { short: 'c', support: 'implemented' },
      { short: 'd', support: 'implemented' },
      { short: 'u', support: 'implemented' },
      { short: 'i', support: 'implemented' },
    ],
    effects: ['read'],
    platform: 'windows-ps51',
    dispatch: 'translated',
    handler: uniq,
  },
  {
    names: ['cut'],
    options: [
      { short: 'd', takesValue: true, support: 'implemented' },
      { short: 'f', takesValue: true, support: 'implemented' },
      { short: 'c', takesValue: true, support: 'implemented' },
      { short: 'b', takesValue: true, support: 'implemented' },
      { short: 's', support: 'implemented' },
      { long: '--complement', support: 'implemented' },
    ],
    effects: ['read'],
    platform: 'windows-ps51',
    dispatch: 'translated',
    handler: cut,
  },
  {
    names: ['tr'],
    options: [
      { short: 'd', support: 'implemented' },
      { short: 's', support: 'implemented' },
      { short: 'c', long: '--complement', support: 'unsupported', reason: 'complement' },
      { short: 'C', support: 'unsupported', reason: 'complement' },
    ],
    effects: ['read'],
    platform: 'windows-ps51',
    dispatch: 'translated',
    handler: tr,
  },
];

/** sed/awk stay unspec'd (custom script parsers). egrep injects -E and stays its own handler. */
export const handlers: Record<string, Handler> = {
  egrep: (args, ctx) => grep([[{ kind: 'Text', text: '-E' }], ...args], ctx), // egrep = grep -E
  sed,
  awk,
  sort,
  uniq,
  cut,
  tr,
};
