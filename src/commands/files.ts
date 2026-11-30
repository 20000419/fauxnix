import { FauxnixParseError, Word, wordToString } from '../ast.js';
import {
  CommandSpec,
  Handler,
  OptionSpec,
  OptionSupport,
  parseWords,
  psStr,
} from '../registry.js';
import { argListExpr, exprOfWord, globOperandExpr, operandExpr } from '../translator.js';
import { PS_WRITE_FN, fxTermLine } from './text-output.js';
import { PS_MOVE_REPLACE_FN } from './move-native.js';

/* ------------------------------------------------------------------ */
/* Shared PS snippets                                                  */
/* ------------------------------------------------------------------ */

/**
 * Glob resolution emitted into handlers: bash expands globs before the
 * command runs; PowerShell must do it explicitly. Unmatched globs stay
 * literal (bash behavior → downstream "No such file or directory").
 */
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

/**
 * Bash pathname expansion spells a relative glob as a relative path
 * (`b*.txt` → `b.txt`). `fx-glob` returns a full path on a hit; this
 * maps that hit back for display. Non-globs and unmatched literals
 * (not rooted) stay as the operand string.
 */
const PS_GLOB_SHOW_FN = [
  'function fx-gshow($pat, $hit) {',
  '  $h = [string]$hit',
  '  $p = [string]$pat',
  '  if ([IO.Path]::IsPathRooted($p) -or -not [IO.Path]::IsPathRooted($h)) { return $h }',
  '  try {',
  '    $cwd = [string]$env:FAUXNIX_CWD',
  '    if ($cwd -eq "") { $cwd = [string](Get-Location).ProviderPath }',
  '    $cwd = [IO.Path]::GetFullPath($cwd)',
  '    $full = [IO.Path]::GetFullPath($h)',
  "    $pref = $cwd.TrimEnd('\\') + '\\'",
  '    if ($full.StartsWith($pref, [StringComparison]::OrdinalIgnoreCase)) {',
  "      return $full.Substring($pref.Length).Replace('\\', '/')",
  '    }',
  '  } catch {}',
  '  return $h',
  '}',
].join('\n');

/** PS helper: read a file as text, UTF-8 first then GBK fallback. */
const PS_READTEXT_FN = [
  'function fx-read($p) {',
  '  $b = [IO.File]::ReadAllBytes($p)',
  '  try { return (New-Object System.Text.UTF8Encoding($false, $true)).GetString($b) }',
  '  catch { try { return [System.Text.Encoding]::GetEncoding(936).GetString($b) } catch { return [System.Text.Encoding]::ASCII.GetString($b) } }',
  '}',
].join('\n');

/** PS helper: GNU-style mtime string (MMM d HH:mm, or MMM d YYYY when old). */
const PS_FTIME_FN = [
  'function fx-time($d) {',
  "  if ($null -eq $d) { return 'Jan  1 00:00' }",
  "  $m = @{1='Jan';2='Feb';3='Mar';4='Apr';5='May';6='Jun';7='Jul';8='Aug';9='Sep';10='Oct';11='Nov';12='Dec'}[[int]$d.Month]",
  "  $day = '{0,2}' -f $d.Day",
  '  $old = (((Get-Date) - $d).TotalDays -gt 182) -or (((Get-Date) - $d).TotalDays -lt -182)',
  "  if ($old) { return ($m + ' ' + $day + ' ' + $d.Year) }",
  "  return ($m + ' ' + $day + ' ' + $d.ToString('HH:mm'))",
  '}',
].join('\n');

/** PS helper: human-readable size (GNU style: 1.5K, 2.3M...). */
const PS_HSIZE_FN = [
  'function fx-hsize($n) {',
  "  $u = 'B'; if ($n -ge 1GB) { $n = [math]::Round($n / 1GB, 1); $u = 'G' } elseif ($n -ge 1MB) { $n = [math]::Round($n / 1MB, 1); $u = 'M' } elseif ($n -ge 1KB) { $n = [math]::Round($n / 1KB, 1); $u = 'K' }",
  "  return ('{0}{1}' -f $n, $u)",
  '}',
].join('\n');

/** Operand Words → PS array expression of string exprs. */
function psArray(words: Word[], fn: (w: Word) => string = operandExpr): string {
  return argListExpr(words, fn);
}

/** GNU-style link: symlink or Windows junction. HardLink is a regular file. */
function psIsLink(it: string): string {
  return `(${it}.LinkType -eq 'SymbolicLink' -or ${it}.LinkType -eq 'Junction')`;
}

/* ------------------------------------------------------------------ */
/* ls                                                                  */
/* ------------------------------------------------------------------ */

const ls: Handler = (args) => {
  const { flags, longs, values, operandWords } = parseWords(args, [], ['--format', '--color']);
  const long =
    flags.has('l') || longs.has('--long') || values.get('--format') === 'long';
  const all = flags.has('a') || longs.has('--all');
  const almost = flags.has('A') || longs.has('--almost-all');
  const dirOnly = flags.has('d') || longs.has('--directory');
  const human = flags.has('h') || longs.has('--human-readable');
  const classify = flags.has('F') || flags.has('p') || longs.has('--classify');
  const sortByTime = flags.has('t');
  const sortBySize = flags.has('S');
  const reverse = flags.has('r');
  const targets = operandWords.length ? argListExpr(operandWords, globOperandExpr) : "@('.')";

  return [
    PS_GLOB_FN,
    PS_FTIME_FN,
    PS_HSIZE_FN,
    'function fx-mode($it) {',
    "  $t = '-'; if ($it.PSIsContainer) { $t = 'd' } elseif " + psIsLink('$it') + " { $t = 'l' }",
    "  if ($it.PSIsContainer) { return ($t + 'rwxr-xr-x') }",
    "  $ro = $it.Attributes.ToString().Contains('ReadOnly')",
    '  $ex = $false',
    "  if (-not $it.PSIsContainer) { $ex = @('.exe','.bat','.cmd','.ps1','.com','.msi','.sh','.py') -contains $it.Extension.ToLower() }",
    "  if ($ro) { return ($t + 'r--r--r--') }",
    "  if ($ex) { return ($t + 'rwxr-xr-x') }",
    "  return ($t + 'rw-r--r--')",
    '}',
    'function fx-name($it) {',
    '  $n = $it.Name; if ($fx_operandMode -and $it.FauxnixOperand) { $n = $it.FauxnixOperand }',
    '  if (' + (classify ? '$true' : '$false') + ') {',
    "    if ($it.PSIsContainer) { $n = $n + '/' } elseif (@('.exe','.bat','.cmd','.com','.msi','.ps1') -contains $it.Extension.ToLower()) { $n = $n + '*' } elseif " +
      psIsLink('$it') +
      " { $n = $n + '@' }",
    '  }',
    '  return $n',
    '}',
    '$fx_targets = ' + targets,
    '$fx_all = @()',
    '$fx_operandCount = 0',
    'foreach ($fx_t in $fx_targets) {',
    '  foreach ($fx_g in (fx-glob $fx_t)) {',
    '    $fx_operandCount++',
    '    if (-not (Test-Path -LiteralPath $fx_g)) {',
    '      [Console]::Error.WriteLine("ls: cannot access \'" + $fx_t + "\': No such file or directory"); $script:fx_exit = 2; continue',
    '    }',
    '    $fx_entry = Get-Item -LiteralPath $fx_g -Force',
    '    $fx_entry | Add-Member -NotePropertyName FauxnixOperand -NotePropertyValue ([string]$fx_g) -Force',
    '    $fx_all += ,$fx_entry',
    '  }',
    '}',
    'function fx-render-ls-group($fx_show, $fx_operandMode) {',
    'if (' + (sortByTime ? '$true' : '$false') + ') { $fx_show = @($fx_show | Sort-Object -Property LastWriteTime -Descending) }',
    'elseif (' + (sortBySize ? '$true' : '$false') + ') { $fx_show = @($fx_show | Sort-Object -Property Length -Descending) }',
    'else { $fx_show = @($fx_show | Sort-Object -Property Name) }',
    'if (' + (reverse ? '$true' : '$false') + ') { [array]::Reverse($fx_show) }',
    'foreach ($fx_it in $fx_show) {',
    '  if (' + (long ? '$true' : '$false') + ') {',
    '    $fx_size = 4096',
    '    if (-not $fx_it.PSIsContainer) { try { $fx_size = $fx_it.Length } catch { $fx_size = 0 } }',
    '    if (' + (human ? '$true' : '$false') + ') { $fx_s = fx-hsize $fx_size } else { $fx_s = [string]$fx_size }',
    "    '{0} 1 {1} {2} {3,13} {4} {5}' -f (fx-mode $fx_it), $env:USERNAME, $env:USERNAME, $fx_s, (fx-time $fx_it.LastWriteTime), (fx-name $fx_it)",
    '  } else {',
    '    fx-name $fx_it',
    '  }',
    '}',
    '}',
    'if (' + (dirOnly ? '$true' : '$false') + ') { fx-render-ls-group $fx_all $true }',
    'else {',
    '  $fx_files = @($fx_all | Where-Object { -not $_.PSIsContainer })',
    '  if ($fx_files.Count -gt 0) { fx-render-ls-group $fx_files $true }',
    '  $fx_directories = @($fx_all | Where-Object { $_.PSIsContainer } | Sort-Object -Property FauxnixOperand)',
    ...(reverse ? ['  [array]::Reverse($fx_directories)'] : []),
    '  $fx_needSeparator = $fx_files.Count -gt 0',
    '  foreach ($fx_directory in $fx_directories) {',
    '    if ($fx_operandCount -gt 1) {',
    "      if ($fx_needSeparator) { '' }",
    "      ([string]$fx_directory.FauxnixOperand) + ':'",
    '    }',
    '    $fx_children = @(Get-ChildItem -LiteralPath $fx_directory.FullName -Force:' + (all || almost ? '$true' : '$false') + ')',
    '    fx-render-ls-group $fx_children $false',
    '    $fx_needSeparator = $true',
    '  }',
    '}',
  ].join('\n');
};

/* ------------------------------------------------------------------ */
/* cp / mv / rm                                                        */
/* ------------------------------------------------------------------ */

const cp: Handler = (args) => {
  const { flags, longs, operandWords } = parseWords(args);
  const recurse = flags.has('r') || flags.has('R') || longs.has('--recursive');
  const verbose = flags.has('v') || longs.has('--verbose');
  const noclobber = flags.has('n') || longs.has('--no-clobber');
  return [
    PS_GLOB_FN,
    '$fx_all = ' + argListExpr(operandWords, globOperandExpr),
    "if ($fx_all.Count -lt 2) { $fx_srcs = @(); $fx_dst = '' } else { $fx_dst = [string]$fx_all[$fx_all.Count - 1]; $fx_srcs = @($fx_all[0..($fx_all.Count - 2)]) }",
    '$fx_srcs = @($fx_srcs | ForEach-Object { fx-glob $_ })',
    "if ($fx_srcs.Count -eq 0) { [Console]::Error.WriteLine('cp: missing file operand'); $script:fx_exit = 1 }",
    "elseif ($fx_dst -eq '') { [Console]::Error.WriteLine('cp: missing destination file operand'); $script:fx_exit = 1 }",
    'elseif ($fx_srcs.Count -gt 1 -and -not (Test-Path -LiteralPath $fx_dst -PathType Container)) { [Console]::Error.WriteLine("cp: target \'" + $fx_dst + "\' is not a directory"); $script:fx_exit = 1 }',
    'else {',
    '  foreach ($fx_g in $fx_srcs) {',
    '    if (-not (Test-Path -LiteralPath $fx_g)) { [Console]::Error.WriteLine("cp: cannot stat \'" + $fx_g + "\': No such file or directory"); $script:fx_exit = 1; continue }',
    '    $fx_isdir = (Test-Path -LiteralPath $fx_g -PathType Container)',
    '    if ($fx_isdir -and ' + (recurse ? '$false' : '$true') + ') { [Console]::Error.WriteLine("cp: -r not specified; omitting directory \'" + $fx_g + "\'"); $script:fx_exit = 1; continue }',
    '    $fx_target = $fx_dst',
    '    if (Test-Path -LiteralPath $fx_dst -PathType Container) { $fx_target = Join-Path $fx_dst (Split-Path $fx_g -Leaf) }',
    '    if (' + (noclobber ? '$true' : '$false') + ' -and (Test-Path -LiteralPath $fx_target)) { continue }',
    '    try {',
    '      Copy-Item -LiteralPath $fx_g -Destination $fx_target -Recurse:' + (recurse ? '$true' : '$false') + ' -Force -ErrorAction Stop',
    '      if (' + (verbose ? '$true' : '$false') + ') { [Console]::Error.WriteLine("\'" + $fx_g + "\' -> \'" + $fx_target + "\'") }',
    '    } catch { [Console]::Error.WriteLine("cp: cannot copy \'" + $fx_g + "\': " + $_.Exception.Message); $script:fx_exit = 1 }',
    '  }',
    '}',
  ].join('\n');
};

const mv: Handler = (args) => {
  const { flags, longs, operandWords } = parseWords(args);
  const verbose = flags.has('v') || longs.has('--verbose');
  const noclobber = flags.has('n') || longs.has('--no-clobber');
  return [
    PS_GLOB_FN,
    PS_MOVE_REPLACE_FN,
    '$fx_all = ' + argListExpr(operandWords, globOperandExpr),
    "if ($fx_all.Count -lt 2) { $fx_srcs = @(); $fx_dst = '' } else { $fx_dst = [string]$fx_all[$fx_all.Count - 1]; $fx_srcs = @($fx_all[0..($fx_all.Count - 2)]) }",
    '$fx_srcs = @($fx_srcs | ForEach-Object { fx-glob $_ })',
    "if ($fx_srcs.Count -eq 0) { [Console]::Error.WriteLine('mv: missing file operand'); $script:fx_exit = 1 }",
    "elseif ($fx_dst -eq '') { [Console]::Error.WriteLine('mv: missing destination file operand'); $script:fx_exit = 1 }",
    'elseif ($fx_srcs.Count -gt 1 -and -not (Test-Path -LiteralPath $fx_dst -PathType Container)) { [Console]::Error.WriteLine("mv: target \'" + $fx_dst + "\' is not a directory"); $script:fx_exit = 1 }',
    'else {',
    '  foreach ($fx_g in $fx_srcs) {',
    '    if (-not (Test-Path -LiteralPath $fx_g)) { [Console]::Error.WriteLine("mv: cannot stat \'" + $fx_g + "\': No such file or directory"); $script:fx_exit = 1; continue }',
    '    $fx_target = $fx_dst',
    '    if (Test-Path -LiteralPath $fx_dst -PathType Container) { $fx_target = Join-Path $fx_dst (Split-Path $fx_g -Leaf) }',
    '    if (' + (noclobber ? '$true' : '$false') + ' -and (Test-Path -LiteralPath $fx_target)) { continue }',
    '    try {',
    '      if (Test-Path -LiteralPath $fx_target) {',
    '        $fx_sourcePath = (Resolve-Path -LiteralPath $fx_g -ErrorAction Stop).ProviderPath',
    '        $fx_targetPath = (Resolve-Path -LiteralPath $fx_target -ErrorAction Stop).ProviderPath',
    "        if ($fx_sourcePath.TrimEnd([char[]]'\\/') -eq $fx_targetPath.TrimEnd([char[]]'\\/')) {",
    '          [Console]::Error.WriteLine("mv: \'" + $fx_g + "\' and \'" + $fx_target + "\' are the same file"); $script:fx_exit = 1; continue',
    '        }',
    '        $fx_sourceItem = Get-Item -LiteralPath $fx_g -Force -ErrorAction Stop',
    '        $fx_targetItem = Get-Item -LiteralPath $fx_target -Force -ErrorAction Stop',
    '        if (-not $fx_sourceItem.PSIsContainer -and $fx_targetItem.PSIsContainer) {',
    '          [Console]::Error.WriteLine("mv: cannot overwrite directory \'" + $fx_target + "\' with non-directory \'" + $fx_g + "\'"); $script:fx_exit = 1; continue',
    '        }',
    '        if ($fx_sourceItem.PSIsContainer -and -not $fx_targetItem.PSIsContainer) {',
    '          [Console]::Error.WriteLine("mv: cannot overwrite non-directory \'" + $fx_target + "\' with directory \'" + $fx_g + "\'"); $script:fx_exit = 1; continue',
    '        }',
    '        if ($fx_targetItem.PSIsContainer) {',
    '          if (@(Get-ChildItem -LiteralPath $fx_target -Force -ErrorAction Stop).Count -gt 0) {',
    '            [Console]::Error.WriteLine("mv: cannot move \'" + $fx_g + "\' to \'" + $fx_target + "\': Directory not empty"); $script:fx_exit = 1; continue',
    '          }',
    '          [Console]::Error.WriteLine("mv: replacement of an existing empty directory is unsupported; both directories retained"); $script:fx_exit = 1; continue',
    '        } else {',
    '          fx-move-replace-file $fx_sourcePath $fx_targetPath',
    '        }',
    '      } else {',
    // No force retry if a destination appears after the preflight.
    '        Move-Item -LiteralPath $fx_g -Destination $fx_target -ErrorAction Stop',
    '      }',
    '      if (' + (verbose ? '$true' : '$false') + ') { [Console]::Error.WriteLine("renamed \'" + $fx_g + "\' -> \'" + $fx_target + "\'") }',
    '    } catch { [Console]::Error.WriteLine("mv: cannot move \'" + $fx_g + "\': " + $_.Exception.Message); $script:fx_exit = 1 }',
    '  }',
    '}',
  ].join('\n');
};

/**
 * PS helper: map a caught ErrorRecord/exception to the GNU strerror text that
 * coreutils would print. The whole InnerException chain is inspected (an
 * outer generic IOException may wrap the specific cause); only Win32-facility
 * HResults (0x8007xxxx) are decoded. Unknown failures return the caller's
 * deterministic fallback, never the localized .NET message.
 */
export const PS_IOERR_FN = [
  'function fx-ioerr1($x) {',
  "  if ($x -is [UnauthorizedAccessException] -or $x -is [Security.SecurityException]) { return 'Permission denied' }",
  "  if ($x -is [IO.PathTooLongException]) { return 'File name too long' }",
  "  if ($x -is [IO.DirectoryNotFoundException] -or $x -is [IO.FileNotFoundException] -or $x -is [IO.DriveNotFoundException] -or $x -is [System.Management.Automation.ItemNotFoundException] -or $x -is [System.Management.Automation.DriveNotFoundException]) { return 'No such file or directory' }",
  '  if ((($x.HResult -shr 16) -band 0xFFFF) -ne 0x8007) { return $null }',
  '  switch ($x.HResult -band 0xFFFF) {',
  "    { $_ -in 2, 3 } { return 'No such file or directory' }",
  "    5 { return 'Permission denied' }",
  "    19 { return 'Read-only file system' }",
  "    { $_ -in 32, 33 } { return 'Device or resource busy' }",
  "    { $_ -in 80, 183 } { return 'File exists' }",
  "    112 { return 'No space left on device' }",
  "    123 { return 'Invalid argument' }",
  "    145 { return 'Directory not empty' }",
  "    206 { return 'File name too long' }",
  "    267 { return 'Not a directory' }",
  '  }',
  '  return $null',
  '}',
  'function fx-ioerr($e, [string]$fallback) {',
  '  $x = $e',
  '  if ($x -is [System.Management.Automation.ErrorRecord]) { $x = $x.Exception }',
  '  $fx_depth = 0',
  '  while ($null -ne $x -and $fx_depth -lt 16) {',
  '    $fx_r = fx-ioerr1 $x',
  '    if ($null -ne $fx_r) { return $fx_r }',
  '    $x = $x.InnerException',
  '    $fx_depth++',
  '  }',
  '  return $fallback',
  '}',
].join('\n');

/**
 * GNU rm's preserve-root failsafe. The last of --preserve-root /
 * --no-preserve-root wins; preserving is the default. (`--preserve-root=all`
 * is rejected by the spec layer: its cross-device check is not implemented.)
 */
function rmPreservesRoot(args: Word[]): boolean {
  let preserve = true;
  for (const w of args) {
    const t = wordToString(w);
    if (t === '--') break;
    if (t === '--preserve-root') preserve = true;
    else if (t === '--no-preserve-root') preserve = false;
  }
  return preserve;
}

const rm: Handler = (args) => {
  const { flags, longs, operandWords } = parseWords(args);
  const recurse = flags.has('r') || flags.has('R') || longs.has('--recursive');
  const force = flags.has('f') || longs.has('--force');
  const verbose = flags.has('v') || longs.has('--verbose');
  const guardRoot = recurse && rmPreservesRoot(args);
  const b = (v: boolean) => (v ? '$true' : '$false');
  const danger = (operand: string) =>
    "if (" + operand + " -eq '/') { [Console]::Error.WriteLine(\"rm: it is dangerous to operate recursively on '/'\") } " +
    "else { [Console]::Error.WriteLine(\"rm: it is dangerous to operate recursively on '\" + " + operand + " + \"' (same as '/')\") }; " +
    "[Console]::Error.WriteLine('rm: use --no-preserve-root to override this failsafe'); $script:fx_exit = 1; continue";
  return [
    PS_GLOB_FN,
    PS_IOERR_FN,
    '$fx_files = ' + psArray(operandWords, globOperandExpr),
    'if ($fx_files.Count -eq 0 -and ' + b(!force) + ") { [Console]::Error.WriteLine('rm: missing operand'); $script:fx_exit = 1 }",
    '$fx_guardroot = ' + b(guardRoot),
    'foreach ($fx_f in $fx_files) {',
    '  $fx_s = [string]$fx_f',
    // GNU always refuses a last component of "." or ".."; on Windows a drive
    // prefix ("C:..", drive-relative) is also a component boundary.
    "  $fx_leaf = ($fx_s -replace '^[A-Za-z]:', '').TrimEnd([char[]]@('/', '\\'))",
    "  $fx_leaf = $fx_leaf.Substring($fx_leaf.LastIndexOfAny([char[]]@('/', '\\')) + 1)",
    "  if ($fx_leaf -eq '.' -or $fx_leaf -eq '..') { [Console]::Error.WriteLine(\"rm: refusing to remove '.' or '..' directory: skipping '\" + $fx_s + \"'\"); $script:fx_exit = 1; continue }",
    // "/", "//", "///" all name the root; refuse before Test-Path, which may
    // treat "//"-prefixed text as a (malformed) UNC path and report it absent.
    "  if ($fx_guardroot -and $fx_s -match '^[/\\\\]+$') { " + danger('$fx_s') + ' }',
    '  foreach ($fx_g in (fx-glob $fx_f)) {',
    '    if (-not (Test-Path -LiteralPath $fx_g)) {',
    '      if (' + b(!force) + ') { [Console]::Error.WriteLine("rm: cannot remove \'" + $fx_g + "\': No such file or directory"); $script:fx_exit = 1 }',
    '      continue',
    '    }',
    '    $fx_isdir = (Test-Path -LiteralPath $fx_g -PathType Container)',
    '    if ($fx_isdir -and ' + b(!recurse) + ') { [Console]::Error.WriteLine("rm: cannot remove \'" + $fx_g + "\': Is a directory"); $script:fx_exit = 1; continue }',
    '    if ($fx_isdir -and $fx_guardroot) {',
    // Fail closed: if the path cannot be canonicalized, do not delete it.
    '      $fx_rp = $null',
    '      try { $fx_rp = [IO.Path]::GetFullPath((Resolve-Path -LiteralPath $fx_g -ErrorAction Stop).ProviderPath) } catch {}',
    '      if ($null -eq $fx_rp) { [Console]::Error.WriteLine("rm: cannot remove \'" + $fx_g + "\': cannot resolve path for the --preserve-root check"); $script:fx_exit = 1; continue }',
    '      $fx_root = [IO.Path]::GetPathRoot($fx_rp)',
    "      if ([string]::IsNullOrEmpty($fx_root) -or $fx_rp.TrimEnd([char[]]@('/', '\\')) -ieq ([string]$fx_root).TrimEnd([char[]]@('/', '\\'))) { " + danger('$fx_g') + ' }',
    '    }',
    // A directory symlink/junction is removed as a link; never traverse into
    // its target (Windows PowerShell 5.1 Remove-Item -Recurse can follow it).
    '    if ($fx_isdir -and ' + b(recurse) + ') {',
    '      $fx_item = Get-Item -LiteralPath $fx_g -Force -ErrorAction SilentlyContinue',
    '      if ($null -ne $fx_item -and ($fx_item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {',
    '        try {',
    '          [IO.Directory]::Delete($fx_item.FullName, $false)',
    '          if (' + b(verbose) + ') { [Console]::Error.WriteLine("removed \'" + $fx_g + "\'") }',
    '        } catch { [Console]::Error.WriteLine("rm: cannot remove \'" + $fx_g + "\': " + (fx-ioerr $_ \'Permission denied\')); $script:fx_exit = 1 }',
    '        continue',
    '      }',
    '    }',
    '    try {',
    '      Remove-Item -LiteralPath $fx_g -Recurse:' + b(recurse) + ' -Force -ErrorAction Stop',
    '      if (' + b(verbose) + ') { [Console]::Error.WriteLine("removed \'" + $fx_g + "\'") }',
    '    } catch { [Console]::Error.WriteLine("rm: cannot remove \'" + $fx_g + "\': " + (fx-ioerr $_ \'Permission denied\')); $script:fx_exit = 1 }',
    '  }',
    '}',
  ].join('\n');
};

/* ------------------------------------------------------------------ */
/* mkdir / rmdir / touch / mktemp                                      */
/* ------------------------------------------------------------------ */

const mkdir: Handler = (args) => {
  const { flags, longs, operandWords } = parseWords(args);
  const parents = flags.has('p') || longs.has('--parents');
  const verbose = flags.has('v') || longs.has('--verbose');
  return [
    PS_IOERR_FN,
    '$fx_dirs = ' + psArray(operandWords),
    "if ($fx_dirs.Count -eq 0) { [Console]::Error.WriteLine('mkdir: missing operand'); $script:fx_exit = 1 }",
    'foreach ($fx_d in $fx_dirs) {',
    '  if (Test-Path -LiteralPath $fx_d) {',
    '    if (' + (parents ? '$false' : '$true') + ' -or -not (Test-Path -LiteralPath $fx_d -PathType Container)) { [Console]::Error.WriteLine("mkdir: cannot create directory \'" + $fx_d + "\': File exists"); $script:fx_exit = 1 }',
    '    continue',
    '  }',
    '  try {',
    // Literal creation (#255): [IO.Directory] never interprets wildcard
    // characters or PS provider prefixes (Env:, Function:) the way
    // New-Item -Path does.
    ...(parents
      ? ['    [void][IO.Directory]::CreateDirectory($fx_d)']
      : [
          '    $fx_par = [IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($fx_d))',
          '    if ($null -ne $fx_par -and -not (Test-Path -LiteralPath $fx_par -PathType Container)) { throw [IO.DirectoryNotFoundException]::new() }',
          '    [void][IO.Directory]::CreateDirectory($fx_d)',
        ]),
    '    if (' + (verbose ? '$true' : '$false') + ') { [Console]::Error.WriteLine("mkdir: created directory \'" + $fx_d + "\'") }',
    '  } catch { [Console]::Error.WriteLine("mkdir: cannot create directory \'" + $fx_d + "\': " + (fx-ioerr $_ \'No such file or directory\')); $script:fx_exit = 1 }',
    '}',
  ].join('\n');
};

const rmdir: Handler = (args) => {
  const { operandWords } = parseWords(args);
  return [
    '$fx_dirs = ' + psArray(operandWords),
    "if ($fx_dirs.Count -eq 0) { [Console]::Error.WriteLine('rmdir: missing operand'); $script:fx_exit = 1 }",
    'foreach ($fx_d in $fx_dirs) {',
    '  if (-not (Test-Path -LiteralPath $fx_d -PathType Container)) { [Console]::Error.WriteLine("rmdir: failed to remove \'" + $fx_d + "\': No such file or directory"); $script:fx_exit = 1; continue }',
    '  if ((Get-ChildItem -LiteralPath $fx_d -Force).Count -gt 0) { [Console]::Error.WriteLine("rmdir: failed to remove \'" + $fx_d + "\': Directory not empty"); $script:fx_exit = 1; continue }',
    '  try { Remove-Item -LiteralPath $fx_d -Force -ErrorAction Stop } catch { [Console]::Error.WriteLine("rmdir: failed to remove \'" + $fx_d + "\': " + $_.Exception.Message); $script:fx_exit = 1 }',
    '}',
  ].join('\n');
};

const touch: Handler = (args) => {
  const { flags, longs, operandWords } = parseWords(args);
  const noCreate = flags.has('c') || longs.has('--no-create');
  return [
    PS_IOERR_FN,
    PS_GLOB_FN,
    '$fx_files = ' + psArray(operandWords, globOperandExpr),
    "if ($fx_files.Count -eq 0) { [Console]::Error.WriteLine('touch: missing file operand'); $script:fx_exit = 1 }",
    'foreach ($fx_pat in $fx_files) {',
    '  foreach ($fx_f in (fx-glob $fx_pat | Sort-Object)) {',
    '    if (Test-Path -LiteralPath $fx_f) {',
    '      try { (Get-Item -LiteralPath $fx_f -Force -ErrorAction Stop).LastWriteTime = Get-Date } catch { [Console]::Error.WriteLine("touch: cannot touch \'" + $fx_f + "\': " + (fx-ioerr $_ \'Permission denied\')); $script:fx_exit = 1 }',
    '    } else {',
    '      if (' + (noCreate ? '$true' : '$false') + ') { continue }',
    // Literal creation (#255): .NET File.Create never reads wildcard
    // characters or PS provider prefixes into the name. Unmatched globs
    // arrive here as the literal shell spelling (fx-wclit).
    '      try { $fx_nfs = [IO.File]::Create($fx_f); $fx_nfs.Close() }',
    '      catch { [Console]::Error.WriteLine("touch: cannot touch \'" + $fx_f + "\': " + (fx-ioerr $_ \'No such file or directory\')); $script:fx_exit = 1 }',
    '    }',
    '  }',
    '}',
  ].join('\n');
};

const mktemp: Handler = (args) => {
  const { flags, longs } = parseWords(args);
  const dir = flags.has('d') || longs.has('--directory');
  return [
    'try {',
    '  if (' + (dir ? '$true' : '$false') + ') {',
    "    $fx_p = Join-Path $env:TEMP ('fauxnix-' + ([IO.Path]::GetRandomFileName() -replace '\\.', ''))",
    '    New-Item -ItemType Directory -Path $fx_p -ErrorAction Stop | Out-Null',
    '  } else {',
    '    $fx_p = [IO.Path]::GetTempFileName()',
    '  }',
    '  $fx_p',
    "} catch { [Console]::Error.WriteLine('mktemp: failed to create file: ' + $_.Exception.Message); $script:fx_exit = 1 }",
  ].join('\n');
};

/* ------------------------------------------------------------------ */
/* ln / readlink / realpath                                            */
/* ------------------------------------------------------------------ */

// PS 5.1 New-Item has no -LiteralPath. -Path treats FileSystem:: / HKCU:
// as providers and [ ] * ? as wildcards. kernel32 gets a filesystem path
// from [IO.Path]::GetFullPath, which rejects those spellings.
const linkNativeSource = String.raw`
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
namespace Fauxnix {
  public static class FileLinkV1 {
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CreateHardLinkW(string lpFileName, string lpExistingFileName, IntPtr lpSecurityAttributes);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true)]
    [return: MarshalAs(UnmanagedType.U1)]
    private static extern bool CreateSymbolicLinkW(string lpSymlinkFileName, string lpTargetFileName, int dwFlags);

    public static void HardLink(string linkPath, string existingPath) {
      if (!CreateHardLinkW(linkPath, existingPath, IntPtr.Zero))
        throw new Win32Exception(Marshal.GetLastWin32Error());
    }
    public static void SymbolicLink(string linkPath, string target, bool directory) {
      int flags = 0;
      if (directory) flags = 1;
      if (CreateSymbolicLinkW(linkPath, target, flags | 2)) return;
      int error = Marshal.GetLastWin32Error();
      if (error == 87) {
        if (CreateSymbolicLinkW(linkPath, target, flags)) return;
        error = Marshal.GetLastWin32Error();
      }
      throw new Win32Exception(error);
    }
  }
}
`;

const ln: Handler = (args) => {
  const { flags, longs, operandWords } = parseWords(args);
  const sym = flags.has('s') || longs.has('--symbolic');
  const label = sym ? 'symbolic link' : 'hard link';
  const create = sym
    ? [
        '    $fx_dir = $false',
        '    try { if ([IO.Directory]::Exists([IO.Path]::GetFullPath([string]$fx_src))) { $fx_dir = $true } } catch { $fx_dir = $false }',
        '    [Fauxnix.FileLinkV1]::SymbolicLink([string]$fx_link, [string]$fx_src, $fx_dir)',
      ]
    : [
        '    $fx_exist = [IO.Path]::GetFullPath([string]$fx_src)',
        '    [Fauxnix.FileLinkV1]::HardLink([string]$fx_link, [string]$fx_exist)',
      ];
  return [
    'function fx-ln-type {',
    "  if (-not ('Fauxnix.FileLinkV1' -as [type])) {",
    '    Add-Type -TypeDefinition ' + psStr(linkNativeSource) + ' -ErrorAction Stop',
    '  }',
    '}',
    '$fx_ops = ' + argListExpr(operandWords),
    "if ($fx_ops.Count -lt 2) { $fx_src = ''; $fx_dst = '' } else { $fx_src = [string]$fx_ops[0]; $fx_dst = [string]$fx_ops[1] }",
    "if ($fx_src -eq '' -or $fx_dst -eq '') { [Console]::Error.WriteLine('ln: missing file operand'); $script:fx_exit = 1 }",
    'else {',
    '  $fx_show = [string]$fx_dst',
    '  try {',
    '    fx-ln-type',
    '    $fx_link = [IO.Path]::GetFullPath([string]$fx_dst)',
    '    if ([IO.Directory]::Exists($fx_link)) {',
    "      $fx_leaf = [IO.Path]::GetFileName(([string]$fx_src).TrimEnd([char[]]@('\\', '/')))",
    "      if ($fx_leaf -eq '') { throw [IO.IOException]::new('No such file or directory') }",
    '      $fx_link = [IO.Path]::Combine($fx_link, $fx_leaf)',
    "      $fx_show = $fx_show.TrimEnd([char[]]@('\\', '/')) + '/' + [string]$fx_leaf",
    '    }',
    ...create,
    '  } catch { [Console]::Error.WriteLine("ln: failed to create ' + label + ' \'" + [string]$fx_show + "\': " + $_.Exception.Message); $script:fx_exit = 1 }',
    '}',
  ].join('\n');
};

const readlink: Handler = (args) => {
  const { flags, longs, operandWords } = parseWords(args);
  const canon = flags.has('f') || longs.has('--canonicalize');
  return [
    '$fx_p = ' + (operandWords.length ? operandExpr(operandWords[0]) : "''"),
    "if ($fx_p -eq '') { [Console]::Error.WriteLine('readlink: missing operand'); $script:fx_exit = 1 }",
    'elseif (-not (Test-Path -LiteralPath $fx_p)) { [Console]::Error.WriteLine("readlink: " + $fx_p + ": No such file or directory"); $script:fx_exit = 1 }',
    'else {',
    '  if (' + (canon ? '$true' : '$false') + ') { (Resolve-Path -LiteralPath $fx_p).ProviderPath }',
    '  else {',
    '    $fx_it = Get-Item -LiteralPath $fx_p -Force',
    '    if ' +
      psIsLink('$fx_it') +
      ' { $fx_tgt = \'\'; try { $fx_tgt = [string](@($fx_it.Target)[0]) } catch {}; $fx_tgt }',
    '    else { $script:fx_exit = 1 }',
    '  }',
    '}',
  ].join('\n');
};

const realpath: Handler = (args) => {
  const { operandWords } = parseWords(args);
  return [
    '$fx_ps = ' + psArray(operandWords),
    "if ($fx_ps.Count -eq 0) { [Console]::Error.WriteLine('realpath: missing operand'); $script:fx_exit = 1 }",
    'foreach ($fx_p in $fx_ps) {',
    '  if (-not (Test-Path -LiteralPath $fx_p)) { [Console]::Error.WriteLine("realpath: " + $fx_p + ": No such file or directory"); $script:fx_exit = 1; continue }',
    '  (Resolve-Path -LiteralPath $fx_p).ProviderPath',
    '}',
  ].join('\n');
};

/* ------------------------------------------------------------------ */
/* basename / dirname                                                  */
/* ------------------------------------------------------------------ */

const basename: Handler = (args) => {
  const { operandWords } = parseWords(args);
  return [
    '$fx_ps = ' + argListExpr(operandWords, exprOfWord),
    "if ($fx_ps.Count -eq 0) { [Console]::Error.WriteLine('basename: missing operand'); $script:fx_exit = 1 }",
    'elseif ($fx_ps.Count -eq 2) {',
    '  $fx_p = [string]$fx_ps[0]',
    '  $fx_sfx = [string]$fx_ps[1]',
    "  $fx_n = [IO.Path]::GetFileName(($fx_p.TrimEnd('/')).TrimEnd('\\'))",
    "  if ($fx_n -eq '') { $fx_n = '/' }",
    "  if ($fx_sfx -ne '' -and $fx_n.EndsWith($fx_sfx) -and ($fx_n.Length -gt $fx_sfx.Length)) { $fx_n = $fx_n.Substring(0, $fx_n.Length - $fx_sfx.Length) }",
    '  $fx_n',
    '} else {',
    '  foreach ($fx_p in $fx_ps) {',
    "    $fx_n = [IO.Path]::GetFileName(($fx_p.TrimEnd('/')).TrimEnd('\\'))",
    "    if ($fx_n -eq '') { $fx_n = '/' }",
    '    $fx_n',
    '  }',
    '}',
  ].join('\n');
};

const dirname: Handler = (args) => {
  const { operandWords } = parseWords(args);
  return [
    '$fx_ps = ' + argListExpr(operandWords, exprOfWord),
    "if ($fx_ps.Count -eq 0) { [Console]::Error.WriteLine('dirname: missing operand'); $script:fx_exit = 1 }",
    'foreach ($fx_p in $fx_ps) {',
    "  $fx_n = ($fx_p.TrimEnd('/')).TrimEnd('\\')",
    "  $fx_i = [math]::Max($fx_n.LastIndexOf('/'), $fx_n.LastIndexOf('\\'))",
    "  if ($fx_i -lt 0) { '.' }",
    '  elseif ($fx_i -eq 0) { $fx_n.Substring(0, 1) }',
    "  else { $fx_n.Substring(0, $fx_i).Replace('\\', '/') }",
    '}',
  ].join('\n');
};

/* ------------------------------------------------------------------ */
/* stat / file                                                         */
/* ------------------------------------------------------------------ */

const STAT_DIRECTIVES: Record<string, string> = {
  '%%': psStr('%'),
  '%s': '[string]$fx_size',
  '%n': '$fx_g',
  '%F': '$fx_ft',
  '%a': "$fx_mode.TrimStart('0')",
  '%Y': '[string]$fx_epoch',
  '%y': "$fx_it.LastWriteTime.ToString('yyyy-MM-dd HH:mm:ss')",
};

/** Expand the existing stat directives once; inserted metadata is literal. */
function statFormatExpr(format: string): string {
  // Only odd slots are recognized directives. Other text, including unknown
  // directives, stays quoted rather than being mistaken for a lookup key.
  return format.split(/(%[%snFaYy])/)
    .map((part, index) => index % 2 ? STAT_DIRECTIVES[part] : psStr(part))
    .join(' + ');
}

/** GNU --printf escapes are scanned beside directives, never before them. */
function statPrintfFormat(format: string): { expr: string; warnings: string[]; error?: string } {
  const warnings: string[] = [];
  let error: string | undefined;
  const controls: Record<string, number> = { a: 7, b: 8, e: 27, f: 12, n: 10, r: 13, t: 9, v: 11 };
  const expr = format.split(/(%[%snFaYy]|\\(?:[0-7]{1,3}|x[0-9a-fA-F]{1,2}|[\s\S]|$))/)
    .map((part, index) => {
      if (index % 2 === 0) return psStr(part);
      if (part.startsWith('%')) return STAT_DIRECTIVES[part];
      const escape = part.slice(1);
      let byte: number | undefined;
      if (/^[0-7]{1,3}$/.test(escape)) byte = parseInt(escape, 8) & 255;
      else if (/^x[0-9a-fA-F]{1,2}$/.test(escape)) byte = parseInt(escape.slice(1), 16);
      if (byte !== undefined) {
        if (byte >= 128) {
          error = 'stat: fauxnix: non-ASCII numeric byte escapes are not supported by the text output contract';
        }
        return '[string][char]' + byte;
      }
      if (Object.hasOwn(controls, escape)) return '[string][char]' + controls[escape];
      if (escape === '\\') return psStr('\\');
      if (escape === '') {
        warnings.push('stat: warning: backslash at end of format');
        return psStr('\\');
      }
      warnings.push("stat: warning: unrecognized escape '\\" + escape + "'");
      return psStr(escape);
    }).join(' + ');
  return { expr, warnings, error };
}

const stat: Handler = (args, ctx) => {
  const { valueEntries, operandWords } = parseWords(args, ['c'], ['--format', '--printf']);
  const formatOption = valueEntries.at(-1);
  const fmt = formatOption?.value ?? null;
  const printfMode = formatOption?.name === '--printf';
  const format = printfMode ? statPrintfFormat(fmt ?? '') : { expr: statFormatExpr(fmt ?? ''), warnings: [] };
  if (format.error) return '[Console]::Error.WriteLine(' + psStr(format.error) + '); $script:fx_exit = 1';
  return [
    PS_FTIME_FN,
    PS_GLOB_FN,
    ...(printfMode ? [PS_WRITE_FN, fxTermLine(ctx.position), '$fx_stat_out = New-Object System.Text.StringBuilder'] : []),
    '$fx_files = ' + psArray(operandWords, globOperandExpr),
    "if ($fx_files.Count -eq 0) { [Console]::Error.WriteLine('stat: missing operand'); $script:fx_exit = 1 }",
    'foreach ($fx_f in $fx_files) {',
    '  foreach ($fx_g in (fx-glob $fx_f)) {',
    '    if (-not (Test-Path -LiteralPath $fx_g)) { [Console]::Error.WriteLine("stat: cannot statx \'" + $fx_g + "\': No such file or directory"); $script:fx_exit = 1; continue }',
    '    $fx_it = Get-Item -LiteralPath $fx_g -Force',
    '    $fx_size = 0; if (-not $fx_it.PSIsContainer) { try { $fx_size = $fx_it.Length } catch {} }',
    "    $fx_ft = 'regular file'; if ($fx_it.PSIsContainer) { $fx_ft = 'directory' } elseif " +
      psIsLink('$fx_it') +
      " { $fx_ft = 'symbolic link' }",
    "    $fx_ro = $fx_it.Attributes.ToString().Contains('ReadOnly')",
    "    $fx_mode = '0664'; if ($fx_it.PSIsContainer) { $fx_mode = '0775' } elseif ($fx_ro) { $fx_mode = '0444' }",
    "    $fx_epoch = [long][math]::Floor(($fx_it.LastWriteTime.ToUniversalTime() - [datetime]'1970-01-01').TotalSeconds)",
    '    if (' + (fmt !== null ? '$true' : '$false') + ') {',
    ...format.warnings.map((warning) => '      [Console]::Error.WriteLine(' + psStr(warning) + ')'),
    '      $fx_o = ' + format.expr,
    printfMode ? '      [void]$fx_stat_out.Append($fx_o)' : '      $fx_o',
    '    } else {',
    '      "  File: " + $fx_g',
    '      ("  Size: {0}`tBlocks: {1}`tIO Block: 4096  {2}" -f $fx_size, [math]::Ceiling($fx_size / 512), $fx_ft)',
    '      "Device: 8h/8d`tInode: 0`tLinks: 1"',
    '      ("Access: ({0})  Uid: {1}   Gid: {1}" -f $fx_mode, $env:USERNAME)',
    "      (\"Modify: {0}.000000000 +0000\" -f $fx_it.LastWriteTime.ToString('yyyy-MM-dd HH:mm:ss'))",
    '    }',
    '  }',
    '}',
    ...(printfMode ? ['fx-write ($fx_stat_out.ToString()) $fx_term'] : []),
  ].join('\n');
};

const file: Handler = (args) => {
  const { operandWords } = parseWords(args);
  return [
    PS_GLOB_FN,
    PS_READTEXT_FN,
    '$fx_files = ' + psArray(operandWords, globOperandExpr),
    "if ($fx_files.Count -eq 0) { [Console]::Error.WriteLine('file: missing operand'); $script:fx_exit = 1 }",
    'foreach ($fx_f in $fx_files) {',
    '  foreach ($fx_g in (fx-glob $fx_f)) {',
    '    if (-not (Test-Path -LiteralPath $fx_g)) { [Console]::Error.WriteLine($fx_g + ": cannot open (No such file or directory)"); $script:fx_exit = 1; continue }',
    '    $fx_it = Get-Item -LiteralPath $fx_g -Force',
    // `"$fx_g: …"` is a PS scope (`$fx_g:symbolic`), not "name: text".
    '    if ($fx_it.PSIsContainer) { $fx_g + \': directory\'; continue }',
    '    if ' +
      psIsLink('$fx_it') +
      ' { $fx_tgt = \'\'; try { $fx_tgt = [string](@($fx_it.Target)[0]) } catch {}; $fx_g + \': symbolic link to \' + $fx_tgt; continue }',
    '    $fx_ext = $fx_it.Extension.ToLower()',
    '    if (@(\'.exe\', \'.dll\', \'.sys\') -contains $fx_ext) { $fx_g + \': PE32+ executable (console) Intel 80386, for MS Windows\'; continue }',
    '    $fx_bytes = [IO.File]::ReadAllBytes($fx_g)',
    '    if ($fx_bytes.Length -eq 0) { $fx_g + \': empty\'; continue }',
    '    $fx_nul = $false',
    '    $fx_lim = [math]::Min(8192, $fx_bytes.Length)',
    '    for ($fx_i = 0; $fx_i -lt $fx_lim; $fx_i++) { if ($fx_bytes[$fx_i] -eq 0) { $fx_nul = $true; break } }',
    '    if ($fx_nul) { $fx_g + \': data\'; continue }',
    '    $fx_txt = fx-read $fx_g',
    '    if ($fx_txt.StartsWith(\'#!/\')) { $fx_g + \': \' + $fx_txt.Split("`n")[0].Trim() + \' a /bin/sh script text executable\' }',
    '    else {',
    '      $fx_nonascii = $false',
    '      foreach ($fx_c in $fx_txt.ToCharArray()) { if ([int]$fx_c -gt 127) { $fx_nonascii = $true; break } }',
    '      if ($fx_nonascii) { $fx_g + \': UTF-8 Unicode text\' } else { $fx_g + \': ASCII text\' }',
    '    }',
    '  }',
    '}',
  ].join('\n');
};

/* ------------------------------------------------------------------ */
/* du / df                                                             */
/* ------------------------------------------------------------------ */

const du: Handler = (args) => {
  const { flags, longs, values, missingValue, operandWords } = parseWords(
    args,
    ['d'],
    ['--max-depth'],
  );
  const sum = flags.has('s') || longs.has('--summarize');
  const human = flags.has('h') || longs.has('--human-readable');
  if (missingValue.includes('-d') || missingValue.includes('--max-depth')) {
    return (
      '[Console]::Error.WriteLine(' +
      psStr("du: option requires an argument -- 'max-depth'") +
      '); $script:fx_exit = 1'
    );
  }
  const maxDepthRaw = values.get('-d') ?? values.get('--max-depth');
  let maxDepth: number | null = null;
  if (maxDepthRaw !== undefined) {
    if (!/^\d+$/.test(maxDepthRaw)) {
      return (
        '[Console]::Error.WriteLine(' +
        psStr("du: invalid maximum depth '" + maxDepthRaw + "'") +
        '); $script:fx_exit = 1'
      );
    }
    maxDepth = parseInt(maxDepthRaw, 10);
  }
  if (sum && maxDepth !== null && maxDepth !== 0) {
    return (
      '[Console]::Error.WriteLine(' +
      psStr('du: summarizing conflicts with --max-depth=' + String(maxDepth)) +
      '); $script:fx_exit = 1'
    );
  }
  const targets = operandWords.length ? argListExpr(operandWords, globOperandExpr) : "@('.')";
  const onlyRoot = sum || maxDepth === 0;
  return [
    PS_HSIZE_FN,
    PS_GLOB_FN,
    PS_GLOB_SHOW_FN,
    'function fx-size($p) {',
    '  $t = 0',
    '  Get-ChildItem -LiteralPath $p -Recurse -Force -File -ErrorAction SilentlyContinue | ForEach-Object { $t += $_.Length }',
    '  return [math]::Ceiling($t / 1KB)',
    '}',
    '$fx_ts = ' + targets,
    'foreach ($fx_pat in $fx_ts) {',
    '  foreach ($fx_hit in (fx-glob $fx_pat | Sort-Object)) {',
    '    $fx_io = [string]$fx_hit',
    '    $fx_t = [string](fx-gshow $fx_pat $fx_hit)',
    '    if (-not (Test-Path -LiteralPath $fx_io)) { [Console]::Error.WriteLine("du: cannot access \'" + $fx_t + "\': No such file or directory"); $script:fx_exit = 1; continue }',
    '    if (' + (onlyRoot ? '$true' : '$false') + ') {',
    '      $fx_kb = fx-size $fx_io',
    '      if (' + (human ? '$true' : '$false') + ') { "{0}`t{1}" -f (fx-hsize ($fx_kb * 1KB)), $fx_t } else { "{0}`t{1}" -f $fx_kb, $fx_t }',
    '    } else {',
    '      $fx_root = (Get-Item -LiteralPath $fx_io -Force).FullName',
    '      foreach ($fx_d in @(Get-ChildItem -LiteralPath $fx_io -Recurse -Force -Directory -ErrorAction SilentlyContinue)) {',
    '      $fx_kb = fx-size $fx_d.FullName',
    "      $fx_rel = './' + $fx_d.FullName.Substring($fx_root.Length).TrimStart('\\').Replace('\\', '/')",
    maxDepth !== null && maxDepth > 0
      ? "      $fx_ddepth = @($fx_rel.ToCharArray() | Where-Object { $_ -eq '/' }).Count; if ($fx_ddepth -gt " +
        maxDepth +
        ') { continue }'
      : '',
    '      if (' + (human ? '$true' : '$false') + ') { "{0}`t{1}" -f (fx-hsize ($fx_kb * 1KB)), $fx_rel } else { "{0}`t{1}" -f $fx_kb, $fx_rel }',
    '    }',
    '      $fx_kb = fx-size $fx_io',
    '      if (' + (human ? '$true' : '$false') + ') { "{0}`t{1}" -f (fx-hsize ($fx_kb * 1KB)), $fx_t } else { "{0}`t{1}" -f $fx_kb, $fx_t }',
    '    }',
    '  }',
    '}',
  ].join('\n');
};

const df: Handler = (args) => {
  const { flags, longs } = parseWords(args);
  const human = flags.has('h') || flags.has('H') || longs.has('--human-readable');
  return [
    PS_HSIZE_FN,
    '"Filesystem      Size  Used Avail Use% Mounted on"',
    'foreach ($fx_d in (Get-PSDrive -PSProvider FileSystem)) {',
    '  if ($null -eq $fx_d.Free) { continue }',
    '  $fx_used = $fx_d.Used; $fx_free = $fx_d.Free; $fx_tot = $fx_used + $fx_free',
    '  if ($fx_tot -eq 0) { continue }',
    '  $fx_pct = [int](100 * $fx_used / $fx_tot)',
    '  if (' + (human ? '$true' : '$false') + ') {',
    '    "{0,-15} {1,4} {2,4} {3,4} {4,3}% {5}" -f ($fx_d.Name + \':\'), (fx-hsize $fx_tot), (fx-hsize $fx_used), (fx-hsize $fx_free), $fx_pct, $fx_d.Root',
    '  } else {',
    '    "{0,-15} {1,8:d} {2,8:d} {3,8:d} {4,3}% {5}" -f ($fx_d.Name + \':\'), [math]::Floor($fx_tot / 1KB), [math]::Floor($fx_used / 1KB), [math]::Floor($fx_free / 1KB), $fx_pct, $fx_d.Root',
    '  }',
    '}',
  ].join('\n');
};

/* ------------------------------------------------------------------ */
/* find                                                                */
/* ------------------------------------------------------------------ */

type FindNode =
  | { kind: 'true' }
  | { kind: 'and'; left: FindNode; right: FindNode }
  | { kind: 'or'; left: FindNode; right: FindNode }
  | { kind: 'not'; inner: FindNode }
  | { kind: 'name'; pat: string; ci: boolean }
  | { kind: 'type'; t: 'f' | 'd' | 'l' }
  | { kind: 'size'; ps: string }
  | { kind: 'mtime'; ps: string }
  | { kind: 'delete' }
  | { kind: 'print' };

interface FindPlan {
  ast: FindNode;
  maxDepth: string | null;
  minDepth: string | null;
  hasDelete: boolean;
  hasPrint: boolean;
  hasSize: boolean;
}

function findFail(msg: string): never {
  throw new FauxnixParseError(msg);
}

function canStartFindFactor(t: string): boolean {
  return (
    t === '!' ||
    t === '-not' ||
    t === '(' ||
    t === '-name' ||
    t === '-iname' ||
    t === '-type' ||
    t === '-size' ||
    t === '-mtime' ||
    t === '-delete' ||
    t === '-print' ||
    t === '-maxdepth' ||
    t === '-mindepth'
  );
}

/** GNU find expression: `!` tightest, juxtaposition/`-a` next, `-o` loosest. */
function parseFindPreds(preds: string[]): FindPlan {
  const plan: FindPlan = {
    ast: { kind: 'true' },
    maxDepth: null,
    minDepth: null,
    hasDelete: false,
    hasPrint: false,
    hasSize: false,
  };
  let i = 0;
  const peek = (): string | null => (i < preds.length ? preds[i] : null);
  const take = (): string => preds[i++];
  const needArg = (opt: string): string => {
    if (i >= preds.length) findFail("find: missing argument to '" + opt + "'");
    return take();
  };

  const parsePrimary = (): FindNode => {
    const t = take();
    if (t === '-name' || t === '-iname') {
      return { kind: 'name', pat: needArg(t), ci: t === '-iname' };
    }
    if (t === '-type') {
      const v = needArg(t);
      if (v !== 'f' && v !== 'd' && v !== 'l') findFail('find: Unknown argument to -type: ' + v);
      return { kind: 'type', t: v };
    }
    if (t === '-size') {
      const v = needArg(t);
      const ps = sizeOf(v);
      if (!ps) findFail("find: Invalid argument '" + v + "' to -size");
      plan.hasSize = true;
      return { kind: 'size', ps };
    }
    if (t === '-mtime') {
      const v = needArg(t);
      const ps = mtimeOf(v);
      if (!ps) findFail("find: Invalid argument '" + v + "' to -mtime");
      return { kind: 'mtime', ps };
    }
    if (t === '-delete') {
      plan.hasDelete = true;
      return { kind: 'delete' };
    }
    if (t === '-print') {
      plan.hasPrint = true;
      return { kind: 'print' };
    }
    if (t === '-maxdepth' || t === '-mindepth') {
      const v = needArg(t);
      if (!/^\d+$/.test(v)) {
        findFail(
          'find: expected a non-negative decimal integer argument to ' +
            t +
            ", but got '" +
            v +
            "'",
        );
      }
      if (t === '-maxdepth' && plan.maxDepth === null) plan.maxDepth = v;
      if (t === '-mindepth' && plan.minDepth === null) plan.minDepth = v;
      return { kind: 'true' };
    }
    if (t.startsWith('-')) findFail("find: unknown predicate '" + t + "'");
    findFail("find: paths must precede expression: '" + t + "'");
  };

  const parseFactor = (): FindNode => {
    const t = peek();
    if (t === null) findFail('find: expected an expression');
    if (t === '-o' || t === '-or' || t === '-a' || t === '-and') {
      findFail(
        "find: invalid expression; you have used a binary operator '" +
          t +
          "' with nothing before it.",
      );
    }
    if (t === '!' || t === '-not') {
      take();
      if (peek() === null) findFail("find: expected an expression after '" + t + "'");
      if (peek() === ')') findFail("find: expected an expression between '" + t + "' and ')'");
      return { kind: 'not', inner: parseFactor() };
    }
    if (t === '(') {
      take();
      if (peek() === ')') findFail('find: invalid expression; empty parentheses are not allowed.');
      if (peek() === null) {
        findFail("find: invalid expression; expected to find a ')' but didn't see one.");
      }
      const inner = parseOr();
      if (peek() !== ')') {
        findFail("find: invalid expression; expected to find a ')' but didn't see one.");
      }
      take();
      return inner;
    }
    if (t === ')') findFail("find: invalid expression; you have too many ')'");
    return parsePrimary();
  };

  const parseAnd = (): FindNode => {
    let left = parseFactor();
    while (true) {
      const t = peek();
      if (t === null || t === ')' || t === '-o' || t === '-or') break;
      if (t === '-a' || t === '-and') {
        take();
        if (peek() === null || peek() === ')') {
          findFail("find: expected an expression after '" + t + "'");
        }
        left = { kind: 'and', left, right: parseFactor() };
        continue;
      }
      if (canStartFindFactor(t)) {
        left = { kind: 'and', left, right: parseFactor() };
        continue;
      }
      findFail("find: paths must precede expression: '" + t + "'");
    }
    return left;
  };

  const parseOr = (): FindNode => {
    let left = parseAnd();
    while (peek() === '-o' || peek() === '-or') {
      const op = take();
      if (peek() === null || peek() === ')') {
        findFail("find: expected an expression after '" + op + "'");
      }
      left = { kind: 'or', left, right: parseAnd() };
    }
    return left;
  };

  if (preds.length === 0) {
    plan.ast = { kind: 'print' };
    plan.hasPrint = true;
    return plan;
  }
  plan.ast = parseOr();
  if (i < preds.length) {
    if (preds[i] === ')') findFail("find: invalid expression; you have too many ')'");
    findFail("find: paths must precede expression: '" + preds[i] + "'");
  }
  if (!plan.hasDelete && !plan.hasPrint) {
    plan.ast = { kind: 'and', left: plan.ast, right: { kind: 'print' } };
    plan.hasPrint = true;
  }
  return plan;
}

function emitFind(n: FindNode): string {
  switch (n.kind) {
    case 'true':
      return '$true';
    case 'and':
      return '(' + emitFind(n.left) + ' -and ' + emitFind(n.right) + ')';
    case 'or':
      return '(' + emitFind(n.left) + ' -or ' + emitFind(n.right) + ')';
    case 'not':
      return '(-not ' + emitFind(n.inner) + ')';
    case 'name':
      if (n.ci) return "($fx_i.Name.ToLower() -like '" + likeOf(n.pat).toLowerCase() + "')";
      return "($fx_i.Name -clike '" + likeOf(n.pat) + "')";
    case 'type':
      if (n.t === 'f') return '(-not $fx_i.PSIsContainer)';
      if (n.t === 'd') return '($fx_i.PSIsContainer)';
      return psIsLink('$fx_i');
    case 'size':
      return '(' + n.ps + ')';
    case 'mtime':
      return '(' + n.ps + ')';
    case 'delete':
      return '(fx-find-delete)';
    case 'print':
      return '(fx-find-print)';
  }
}

const find: Handler = (args) => {
  const raw = args.map((w) => wordToString(w));
  let pathEnd = 0;
  while (
    pathEnd < raw.length &&
    !raw[pathEnd].startsWith('-') &&
    !['(', ')', '!', '-a', '-o', '-not', '-and', '-or'].includes(raw[pathEnd])
  ) {
    pathEnd++;
  }
  const pathWords = args.slice(0, pathEnd);
  const preds = raw.slice(pathEnd);

  if (preds.includes('-exec') || preds.includes('-execdir')) {
    return (
      '[Console]::Error.WriteLine(' +
      psStr(
        'find: -exec is not supported by fauxnix; use `find . -name "*.log" -delete` or grep -r instead',
      ) +
      '); $script:fx_exit = 1'
    );
  }

  const plan = parseFindPreds(preds);
  const expr = emitFind(plan.ast);
  const paths = pathWords.length ? argListExpr(pathWords, globOperandExpr) : "@('.')";

  return [
    PS_GLOB_FN,
    PS_GLOB_SHOW_FN,
    plan.hasPrint
      ? 'function fx-find-print { $script:fx_find_print = $true; $true }'
      : '',
    plan.hasDelete
      ? 'function fx-find-delete { try { Remove-Item -LiteralPath $fx_i.FullName -Force -ErrorAction SilentlyContinue | Out-Null } catch {}; $true }'
      : '',
    '$fx_paths = ' + paths,
    'foreach ($fx_pat in $fx_paths) {',
    '  foreach ($fx_hit in (fx-glob $fx_pat | Sort-Object)) {',
    '    $fx_io = [string]$fx_hit',
    '    $fx_p = [string](fx-gshow $fx_pat $fx_hit)',
    '    if (-not (Test-Path -LiteralPath $fx_io)) { [Console]::Error.WriteLine("find: \'" + $fx_p + "\': No such file or directory"); $script:fx_exit = 1; continue }',
    // Get-ChildItem on a file returns the file itself, which used to list
    // file operands twice. Descend only into containers.
    '    $fx_rootItem = Get-Item -LiteralPath $fx_io -Force',
    '    $fx_root = $fx_rootItem.FullName',
    '    $fx_all = @($fx_rootItem)',
    '    if ($fx_rootItem.PSIsContainer) { $fx_all += @(Get-ChildItem -LiteralPath $fx_io -Recurse -Force -ErrorAction SilentlyContinue) }',
    plan.hasDelete ? '  [array]::Reverse($fx_all)' : '',
    '  foreach ($fx_i in $fx_all) {',
    "    $fx_rel = $fx_i.FullName.Substring($fx_root.Length).TrimStart('\\').Replace('\\', '/')",
    "    if ($fx_rel -eq '') { $fx_disp = $fx_p } else { $fx_disp = ($fx_p.TrimEnd('/') + '/' + $fx_rel) }",
    '    $fx_depth = 0; if ($fx_rel -ne \'\') { $fx_depth = 1; foreach ($fx_c in $fx_rel.ToCharArray()) { if ($fx_c -eq \'/\') { $fx_depth++ } } }',
    '    if ($fx_depth -lt ' + (plan.minDepth ?? '0') + ') { continue }',
    plan.maxDepth !== null ? '    if ($fx_depth -gt ' + plan.maxDepth + ') { continue }' : '',
    plan.hasSize
      ? '    $fx_sz = 0; if (-not $fx_i.PSIsContainer) { try { $fx_sz = $fx_i.Length } catch {} }'
      : '',
    plan.hasPrint ? '    $script:fx_find_print = $false' : '',
    '    if (' + expr + ') { }',
    plan.hasPrint ? '    if ($script:fx_find_print) { $fx_disp }' : '',
    '  }',
    '  }',
    '}',
  ]
    .filter((l) => l !== '')
    .join('\n');
};

/** fnmatch glob → PowerShell -like pattern (same semantics for * and ?). */
function likeOf(glob: string): string {
  return glob.replace(/'/g, "''");
}

function sizeOf(expr: string | null): string | null {
  if (expr === null) return null;
  const m = expr.match(/^([+-]?)(\d+)([kMG]?|c)?$/);
  if (!m) return null;
  const sign = m[1];
  const n = parseInt(m[2], 10);
  const unit = m[3] ?? '';
  let bytes: number;
  if (unit === 'c') bytes = n;
  else if (unit === 'k') bytes = n * 1024;
  else if (unit === 'M') bytes = n * 1024 * 1024;
  else if (unit === 'G') bytes = n * 1024 * 1024 * 1024;
  else bytes = n * 512; // find default unit: 512-byte blocks
  if (sign === '+') return '$fx_sz -ge ' + bytes;
  if (sign === '-') return '$fx_sz -le ' + bytes;
  return '$fx_sz -eq ' + bytes;
}

function mtimeOf(expr: string | null): string | null {
  if (expr === null) return null;
  const m = expr.match(/^([+-]?)(\d+)$/);
  if (!m) return null;
  const sign = m[1];
  const days = m[2];
  if (sign === '+') return '(((Get-Date) - $fx_i.LastWriteTime).TotalDays -ge ' + days + ')';
  if (sign === '-') return '(((Get-Date) - $fx_i.LastWriteTime).TotalDays -le ' + days + ')';
  return '([math]::Floor(((Get-Date) - $fx_i.LastWriteTime).TotalDays) -eq ' + days + ')';
}

/* ------------------------------------------------------------------ */
/* chmod / chown                                                       */
/* ------------------------------------------------------------------ */

const chmod: Handler = (args) => {
  const { operandWords } = parseWords(args);
  if (operandWords.length < 2) {
    return '[Console]::Error.WriteLine(\'chmod: missing operand\'); $script:fx_exit = 1';
  }
  const mode = wordToString(operandWords[0]);
  const m = mode.match(/^([0-7]{3,4})$/);
  const readOnly = m ? (parseInt(m[1].slice(-3)[0], 8) & 2) === 0 : null;
  return [
    PS_GLOB_FN,
    '$fx_files = ' + psArray(operandWords.slice(1), globOperandExpr),
    'foreach ($fx_pat in $fx_files) {',
    '  foreach ($fx_f in (fx-glob $fx_pat | Sort-Object)) {',
    '    if (-not (Test-Path -LiteralPath $fx_f)) { [Console]::Error.WriteLine("chmod: cannot access \'" + [string]$fx_f + "\': No such file or directory"); $script:fx_exit = 1; continue }',
    '    try {',
    '      $fx_it = Get-Item -LiteralPath $fx_f -Force',
    '      if (' + (readOnly === true ? '$true' : '$false') + ') { $fx_it.Attributes = $fx_it.Attributes -bor [IO.FileAttributes]::ReadOnly }',
    '      elseif (' + (readOnly === false ? '$true' : '$false') + ') { $fx_it.Attributes = $fx_it.Attributes -band (-bnot [IO.FileAttributes]::ReadOnly) }',
    '      # symbolic modes (+x, u+w ...): Windows has no exec bit — accepted as a no-op',
    '    } catch { [Console]::Error.WriteLine("chmod: changing permissions of \'" + [string]$fx_f + "\': " + $_.Exception.Message); $script:fx_exit = 1 }',
    '  }',
    '}',
  ].join('\n');
};

const chown: Handler = (args) => {
  // No owner change on Windows. Git Bash /usr/bin/chown still exits 1 when
  // the operand is missing or the file is absent; an existing file is silent.
  const { operandWords } = parseWords(args);
  const help = '[Console]::Error.WriteLine("Try \'chown --help\' for more information.")';
  if (operandWords.length === 0) {
    return [
      "[Console]::Error.WriteLine('chown: missing operand')",
      help,
      '$script:fx_exit = 1',
    ].join('\n');
  }
  const owner = exprOfWord(operandWords[0]);
  if (operandWords.length === 1) {
    return [
      '$fx_owner = [string](' + owner + ')',
      '[Console]::Error.WriteLine("chown: missing operand after \'" + $fx_owner + "\'")',
      help,
      '$script:fx_exit = 1',
    ].join('\n');
  }
  return [
    PS_GLOB_FN,
    '$fx_owner = [string](' + owner + ')',
    '$fx_files = ' + psArray(operandWords.slice(1), globOperandExpr),
    'foreach ($fx_pat in $fx_files) {',
    '  foreach ($fx_f in (fx-glob $fx_pat | Sort-Object)) {',
    '    if (-not (Test-Path -LiteralPath $fx_f)) { [Console]::Error.WriteLine("chown: cannot access \'" + [string]$fx_f + "\': No such file or directory"); $script:fx_exit = 1 }',
    '  }',
    '}',
  ].join('\n');
};

/* ------------------------------------------------------------------ */
/* diff — LCS-based, GNU normal format (+ -q, -u)                      */
/* ------------------------------------------------------------------ */

const diff: Handler = (args) => {
  const { flags, longs, operandWords } = parseWords(args);
  const unified = flags.has('u') || flags.has('U') || longs.has('--unified');
  const brief = flags.has('q') || longs.has('--brief');
  void unified;
  return [
    PS_READTEXT_FN,
    'function fx-dr($x, $y) { if ($x -eq $y) { return [string]$x } else { return ([string]$x) + \',\' + ([string]$y) } }',
    '$fx_ops = ' + argListExpr(operandWords),
    "if ($fx_ops.Count -lt 2) { $fx_a = ''; $fx_b = '' } else { $fx_a = [string]$fx_ops[0]; $fx_b = [string]$fx_ops[1] }",
    "if ($fx_a -eq '' -or $fx_b -eq '') { [Console]::Error.WriteLine('diff: missing operand'); $script:fx_exit = 2 }",
    'elseif (-not (Test-Path -LiteralPath $fx_a)) { [Console]::Error.WriteLine("diff: " + $fx_a + ": No such file or directory"); $script:fx_exit = 2 }',
    'elseif (-not (Test-Path -LiteralPath $fx_b)) { [Console]::Error.WriteLine("diff: " + $fx_b + ": No such file or directory"); $script:fx_exit = 2 }',
    'else {',
    '  $fx_la = @((fx-read $fx_a) -split "`r?`n")',
    "  if ($fx_la.Count -eq 1 -and $fx_la[0] -eq '') { $fx_la = @() }",
    '  $fx_lb = @((fx-read $fx_b) -split "`r?`n")',
    "  if ($fx_lb.Count -eq 1 -and $fx_lb[0] -eq '') { $fx_lb = @() }",
    '  $fx_same = ($fx_la.Count -eq $fx_lb.Count)',
    '  if ($fx_same) { for ($fx_i = 0; $fx_i -lt $fx_la.Count; $fx_i++) { if ($fx_la[$fx_i] -cne $fx_lb[$fx_i]) { $fx_same = $false; break } } }',
    '  if ($fx_same) { }',
    '  elseif (' + (brief ? '$true' : '$false') + ') { "Files " + $fx_a + " and " + $fx_b + " differ"; $script:fx_exit = 1 }',
    '  elseif ($fx_la.Count -gt 4000 -or $fx_lb.Count -gt 4000) { "Files " + $fx_a + " and " + $fx_b + " differ (too large for a fauxnix line diff)"; $script:fx_exit = 1 }',
    '  else {',
    '    $fx_n = $fx_la.Count; $fx_m = $fx_lb.Count',
    '    $fx_w = $fx_m + 1',
    "    $fx_dp = New-Object 'int[]' (($fx_n + 1) * $fx_w)",
    '    for ($fx_i = $fx_n - 1; $fx_i -ge 0; $fx_i--) {',
    '      for ($fx_j = $fx_m - 1; $fx_j -ge 0; $fx_j--) {',
    '        if ($fx_la[$fx_i] -ceq $fx_lb[$fx_j]) { $fx_dp[($fx_i * $fx_w) + $fx_j] = $fx_dp[(($fx_i + 1) * $fx_w) + ($fx_j + 1)] + 1 }',
    '        else { $fx_r = $fx_dp[(($fx_i + 1) * $fx_w) + $fx_j]; $fx_d2 = $fx_dp[($fx_i * $fx_w) + ($fx_j + 1)]; if ($fx_r -ge $fx_d2) { $fx_dp[($fx_i * $fx_w) + $fx_j] = $fx_r } else { $fx_dp[($fx_i * $fx_w) + $fx_j] = $fx_d2 } }',
    '      }',
    '    }',
    "    $fx_ops = @()  # tuples: @('<op>', text, aIndex, bIndex)",
    '    $fx_i = 0; $fx_j = 0',
    '    while ($fx_i -lt $fx_n -and $fx_j -lt $fx_m) {',
    "      if ($fx_la[$fx_i] -ceq $fx_lb[$fx_j]) { $fx_ops += ,@('=', $fx_la[$fx_i], $fx_i, $fx_j); $fx_i++; $fx_j++ }",
    "      elseif ($fx_dp[(($fx_i + 1) * $fx_w) + $fx_j] -ge $fx_dp[($fx_i * $fx_w) + ($fx_j + 1)]) { $fx_ops += ,@('-', $fx_la[$fx_i], $fx_i, $fx_j); $fx_i++ }",
    "      else { $fx_ops += ,@('+', $fx_lb[$fx_j], $fx_i, $fx_j); $fx_j++ }",
    '    }',
    "    while ($fx_i -lt $fx_n) { $fx_ops += ,@('-', $fx_la[$fx_i], $fx_i, $fx_j); $fx_i++ }",
    "    while ($fx_j -lt $fx_m) { $fx_ops += ,@('+', $fx_lb[$fx_j], $fx_i, $fx_j); $fx_j++ }",
    '    $script:fx_exit = 1',
    '    $fx_k = 0',
    '    while ($fx_k -lt $fx_ops.Count) {',
    "      if ($fx_ops[$fx_k][0] -eq '=') { $fx_k++; continue }",
    '      $fx_start = $fx_k',
    "      while ($fx_k -lt $fx_ops.Count -and $fx_ops[$fx_k][0] -ne '=') { $fx_k++ }",
    '      $fx_del = @(); $fx_add = @()',
    "      for ($fx_x = $fx_start; $fx_x -lt $fx_k; $fx_x++) { if ($fx_ops[$fx_x][0] -eq '-') { $fx_del += ,@($fx_ops[$fx_x][1], $fx_ops[$fx_x][2]) } else { $fx_add += ,@($fx_ops[$fx_x][1], $fx_ops[$fx_x][3]) } }",
    '      $fx_a1 = 0; $fx_a2 = 0; $fx_b1 = 0; $fx_b2 = 0',
    '      if ($fx_del.Count -gt 0) { $fx_a1 = $fx_del[0][1] + 1; $fx_a2 = $fx_del[$fx_del.Count - 1][1] + 1 }',
    '      if ($fx_add.Count -gt 0) { $fx_b1 = $fx_add[0][1] + 1; $fx_b2 = $fx_add[$fx_add.Count - 1][1] + 1 }',
    '      $fx_range = \'\'',
    "      if ($fx_del.Count -eq 0) { $fx_range = ([string]$fx_ops[$fx_start][2]) + 'a' + (fx-dr $fx_b1 $fx_b2) }",
    "      elseif ($fx_add.Count -eq 0) { $fx_range = (fx-dr $fx_a1 $fx_a2) + 'd' + ([string]$fx_ops[$fx_start][3]) }",
    "      else { $fx_range = (fx-dr $fx_a1 $fx_a2) + 'c' + (fx-dr $fx_b1 $fx_b2) }",
    '      $fx_range',
    "      foreach ($fx_d in $fx_del) { '< ' + $fx_d[0] }",
    "      if ($fx_del.Count -gt 0 -and $fx_add.Count -gt 0) { '---' }",
    "      foreach ($fx_ad in $fx_add) { '> ' + $fx_ad[0] }",
    '    }',
    '  }',
    '}',
  ].join('\n');
};

function opt(
  short: string | undefined,
  long: string | undefined,
  support: OptionSupport = 'implemented',
  extra: Partial<OptionSpec> = {},
): OptionSpec {
  const o: OptionSpec = { support };
  if (short) o.short = short;
  if (long) o.long = long;
  return extra.takesValue || extra.reason ? { ...o, ...extra } : o;
}

function fileSpec(
  names: string[],
  effects: CommandSpec['effects'],
  options: OptionSpec[],
  handler: Handler,
): CommandSpec {
  return {
    names,
    options,
    effects,
    platform: 'windows-ps51',
    dispatch: 'translated',
    handler,
  };
}

const INTERACTIVE: Partial<OptionSpec> = { reason: 'interactive prompt' };

/** Destructive file commands migrated first (#130). Unspec'd handlers stay unchecked.
 *  cp `-f` is always-on overwrite. mv `-f` retains safe same-volume regular-file
 *  replacement and never overrides preservation limits or permissions. */
export const specs: CommandSpec[] = [
  fileSpec(
    ['cp'],
    ['read', 'write'],
    [
      opt('r', undefined),
      opt('R', '--recursive'),
      opt('v', '--verbose'),
      opt('n', '--no-clobber'),
      opt('f', '--force'),
      opt('i', '--interactive', 'unsupported', INTERACTIVE),
    ],
    cp,
  ),
  fileSpec(
    ['mv'],
    ['read', 'write', 'delete'],
    [
      opt('v', '--verbose'),
      opt('n', '--no-clobber'),
      opt('f', '--force'),
      opt('i', '--interactive', 'unsupported', INTERACTIVE),
    ],
    mv,
  ),
  fileSpec(
    ['rm'],
    ['delete'],
    [
      opt('r', undefined),
      opt('R', '--recursive'),
      opt('f', '--force'),
      opt('v', '--verbose'),
      opt(undefined, '--preserve-root'),
      opt(undefined, '--no-preserve-root'),
      opt('i', '--interactive', 'unsupported', INTERACTIVE),
    ],
    rm,
  ),
  fileSpec(
    ['touch'],
    ['write'],
    [opt('c', '--no-create')],
    touch,
  ),
  fileSpec(
    ['du'],
    ['read'],
    [
      opt('s', '--summarize'),
      opt('h', '--human-readable'),
      opt('d', '--max-depth', 'implemented', { takesValue: true }),
    ],
    du,
  ),
  fileSpec(
    ['ls', 'll'],
    ['read'],
    [
      opt('l', '--long'),
      opt(undefined, '--format', 'implemented', { takesValue: true }),
      opt('a', '--all'),
      opt('A', '--almost-all'),
      opt('d', '--directory'),
      opt('h', '--human-readable'),
      opt('F', '--classify'),
      opt('p', undefined),
      opt('t', undefined),
      opt('S', undefined),
      opt('r', undefined),
      opt('R', '--recursive', 'unsupported', { reason: 'recursive listing' }),
      // GNU optional WHEN; takesValue so --color=auto is valid. No ANSI.
      opt(undefined, '--color', 'implemented', { takesValue: true }),
    ],
    ls,
  ),
  fileSpec(['mkdir'], ['write'], [opt('p', '--parents'), opt('v', '--verbose')], mkdir),
  fileSpec(['rmdir'], ['delete'], [], rmdir),
  fileSpec(['mktemp'], ['write'], [opt('d', '--directory')], mktemp),
  fileSpec(['ln'], ['read', 'write'], [opt('s', '--symbolic')], ln),
  fileSpec(['readlink'], ['read'], [opt('f', '--canonicalize')], readlink),
  fileSpec(['realpath'], ['read'], [], realpath),
  fileSpec(['basename'], ['read'], [], basename),
  fileSpec(['dirname'], ['read'], [], dirname),
  fileSpec(
    ['stat'],
    ['read'],
    [
      opt('c', undefined, 'implemented', { takesValue: true }),
      opt(undefined, '--format', 'implemented', { takesValue: true }),
      opt(undefined, '--printf', 'implemented', { takesValue: true }),
    ],
    stat,
  ),
  fileSpec(['file'], ['read'], [], file),
  fileSpec(['df'], ['read'], [opt('h', '--human-readable'), opt('H', undefined)], df),
  fileSpec(
    ['chmod'],
    ['write'],
    [opt('R', '--recursive', 'unsupported', { reason: 'recursive chmod' })],
    chmod,
  ),
  fileSpec(['chown'], ['write'], [], chown),
  fileSpec(
    ['diff'],
    ['read'],
    [opt('q', '--brief'), opt('u', '--unified'), opt('U', undefined)],
    diff,
  ),
];

export const handlers: Record<string, Handler> = {
  ls,
  ll: ls, // common alias
  mkdir,
  rmdir,
  mktemp,
  ln,
  readlink,
  realpath,
  basename,
  dirname,
  stat,
  file,
  df,
  du,
  find,
};
