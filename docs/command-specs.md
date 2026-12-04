# Command specs

Generated from `CommandSpec`. Unlisted commands still use unchecked `parseWords` (unknown flags ignored). Spec'd commands fail loud on unknown or unsupported options.

## Agent-daily 60 (C-5)

Curated command names: `basename`, `cat`, `cd`, `chmod`, `chown`, `clear`, `command`, `cp`, `cut`, `date`, `df`, `diff`, `dirname`, `du`, `echo`, `env`, `export`, `file`, `free`, `grep`, `groups`, `gunzip`, `gzip`, `head`, `hostname`, `id`, `ll`, `ln`, `ls`, `mkdir`, `mktemp`, `mv`, `nproc`, `printenv`, `printf`, `ps`, `pwd`, `readlink`, `realpath`, `rm`, `rmdir`, `sleep`, `sort`, `stat`, `tail`, `tee`, `timeout`, `touch`, `tr`, `type`, `uname`, `uniq`, `unset`, `unzip`, `uptime`, `wc`, `which`, `whoami`, `zcat`, `zip`

Coverage: **60 / 60 spec'd**.

## Intentional CommandSpec exclusions

These commands stay outside the generic option walker by design. This is a structural rationale, not a claim that every command-specific option path is already strict.

| Command | Rationale |
| --- | --- |
| `find` | option-looking predicates are parsed by the find expression compiler; generic short-option bundling would misread -name |
| `sed`, `awk` | program text and option grammar require command-specific parsing; any remaining unchecked options must be fixed there rather than treated as generic flags |
| `egrep` | semantic alias injects grep -E through its own handler; it must not be wrapped as an independent generic option parser |
| `tar` | argv is passed to Windows bsdtar; rejecting unlisted GNU/bsdtar options before native dispatch would reduce compatibility |

## `cp`

Effects: `read`, `write`

| Option | Value | Support |
| --- | --- | --- |
| `-r` | flag | implemented |
| `-R`, `--recursive` | flag | implemented |
| `-v`, `--verbose` | flag | implemented |
| `-n`, `--no-clobber` | flag | implemented |
| `-f`, `--force` | flag | implemented |
| `-i`, `--interactive` | flag | unsupported (interactive prompt) |

## `mv`

Effects: `read`, `write`, `delete`

| Option | Value | Support |
| --- | --- | --- |
| `-v`, `--verbose` | flag | implemented |
| `-n`, `--no-clobber` | flag | implemented |
| `-f`, `--force` | flag | implemented |
| `-i`, `--interactive` | flag | unsupported (interactive prompt) |

## `rm`

Effects: `delete`

| Option | Value | Support |
| --- | --- | --- |
| `-r` | flag | implemented |
| `-R`, `--recursive` | flag | implemented |
| `-f`, `--force` | flag | implemented |
| `-v`, `--verbose` | flag | implemented |
| `--preserve-root` | flag | implemented |
| `--no-preserve-root` | flag | implemented |
| `-i`, `--interactive` | flag | unsupported (interactive prompt) |

## `touch`

Effects: `write`

| Option | Value | Support |
| --- | --- | --- |
| `-c`, `--no-create` | flag | implemented |

## `du`

Effects: `read`

| Option | Value | Support |
| --- | --- | --- |
| `-s`, `--summarize` | flag | implemented |
| `-h`, `--human-readable` | flag | implemented |
| `-d`, `--max-depth` | required | implemented |

## `ls` / `ll`

Effects: `read`

| Option | Value | Support |
| --- | --- | --- |
| `-l`, `--long` | flag | implemented |
| `--format` | required | implemented |
| `-a`, `--all` | flag | implemented |
| `-A`, `--almost-all` | flag | implemented |
| `-d`, `--directory` | flag | implemented |
| `-h`, `--human-readable` | flag | implemented |
| `-F`, `--classify` | flag | implemented |
| `-p` | flag | implemented |
| `-t` | flag | implemented |
| `-S` | flag | implemented |
| `-r` | flag | implemented |
| `-R`, `--recursive` | flag | unsupported (recursive listing) |
| `--color` | required | implemented |

## `mkdir`

Effects: `write`

| Option | Value | Support |
| --- | --- | --- |
| `-p`, `--parents` | flag | implemented |
| `-v`, `--verbose` | flag | implemented |

## `rmdir`

Effects: `delete`

No options declared.

## `mktemp`

Effects: `write`

| Option | Value | Support |
| --- | --- | --- |
| `-d`, `--directory` | flag | implemented |

## `ln`

Effects: `read`, `write`

| Option | Value | Support |
| --- | --- | --- |
| `-s`, `--symbolic` | flag | implemented |

## `readlink`

Effects: `read`

| Option | Value | Support |
| --- | --- | --- |
| `-f`, `--canonicalize` | flag | implemented |

## `realpath`

Effects: `read`

No options declared.

## `basename`

Effects: `read`

No options declared.

## `dirname`

Effects: `read`

No options declared.

## `stat`

Effects: `read`

| Option | Value | Support |
| --- | --- | --- |
| `-c` | required | implemented |
| `--format` | required | implemented |
| `--printf` | required | implemented |

## `file`

Effects: `read`

No options declared.

## `df`

Effects: `read`

| Option | Value | Support |
| --- | --- | --- |
| `-h`, `--human-readable` | flag | implemented |
| `-H` | flag | implemented |

## `chmod`

Effects: `write`

| Option | Value | Support |
| --- | --- | --- |
| `-R`, `--recursive` | flag | unsupported (recursive chmod) |

## `chown`

Effects: `write`

No options declared.

## `diff`

Effects: `read`

| Option | Value | Support |
| --- | --- | --- |
| `-q`, `--brief` | flag | implemented |
| `-u`, `--unified` | flag | implemented |
| `-U` | flag | implemented |

## `tee`

Effects: `read`, `write`

| Option | Value | Support |
| --- | --- | --- |
| `-a`, `--append` | flag | implemented |

## `head`

Effects: `read`

| Option | Value | Support |
| --- | --- | --- |
| `-n`, `--lines` | required | implemented |
| `-c`, `--bytes` | required | implemented |
| `-q`, `--quiet` | flag | implemented |
| `--silent` | flag | implemented |
| `-v`, `--verbose` | flag | implemented |

## `echo`

Effects: none

| Option | Value | Support |
| --- | --- | --- |
| `-n` | flag | implemented |
| `-e` | flag | implemented |
| `-E` | flag | implemented |

## `printf`

Effects: none

No options declared.

## `cat`

Effects: `read`

| Option | Value | Support |
| --- | --- | --- |
| `-n` | flag | implemented |
| `-b` | flag | implemented |
| `-s` | flag | implemented |
| `-E` | flag | implemented |
| `-T` | flag | implemented |
| `-A` | flag | implemented |

## `tail`

Effects: `read`

| Option | Value | Support |
| --- | --- | --- |
| `-n`, `--lines` | required | implemented |
| `-c`, `--bytes` | required | implemented |
| `-q`, `--quiet` | flag | implemented |
| `--silent` | flag | implemented |
| `-v`, `--verbose` | flag | implemented |
| `-f` | flag | unsupported (no persistent tty) |
| `-F` | flag | unsupported (no persistent tty) |

## `wc`

Effects: `read`

| Option | Value | Support |
| --- | --- | --- |
| `-l` | flag | implemented |
| `-w` | flag | implemented |
| `-c` | flag | implemented |
| `-m` | flag | implemented |

## `grep`

Effects: `read`

| Option | Value | Support |
| --- | --- | --- |
| `-i` | flag | implemented |
| `-v` | flag | implemented |
| `-n` | flag | implemented |
| `-c` | flag | implemented |
| `-l` | flag | implemented |
| `-r` | flag | implemented |
| `-R` | flag | implemented |
| `-E` | flag | implemented |
| `-P`, `--perl-regexp` | flag | implemented |
| `-F` | flag | implemented |
| `-w` | flag | implemented |
| `-q` | flag | implemented |
| `-o` | flag | implemented |
| `-h` | flag | implemented |
| `-H` | flag | implemented |
| `-A` | required | implemented |
| `-B` | required | implemented |
| `-C` | required | implemented |
| `-m`, `--max-count` | required | implemented |
| `-e`, `--regexp` | required | implemented |
| `--include` | required | implemented |
| `--exclude` | required | implemented |
| `--exclude-dir` | required | implemented |

## `sort`

Effects: `read`

| Option | Value | Support |
| --- | --- | --- |
| `-r`, `--reverse` | flag | implemented |
| `-n`, `--numeric-sort` | flag | implemented |
| `-u`, `--unique` | flag | implemented |
| `-f`, `--ignore-case` | flag | implemented |
| `-b`, `--ignore-leading-blanks` | flag | implemented |
| `-t` | required | implemented |
| `-k` | required | implemented |
| `-z`, `--zero-terminated` | flag | unsupported (NUL-terminated records) |

## `uniq`

Effects: `read`

| Option | Value | Support |
| --- | --- | --- |
| `-c` | flag | implemented |
| `-d` | flag | implemented |
| `-u` | flag | implemented |
| `-i` | flag | implemented |

## `cut`

Effects: `read`

| Option | Value | Support |
| --- | --- | --- |
| `-d` | required | implemented |
| `-f` | required | implemented |
| `-c` | required | implemented |
| `-b` | required | implemented |
| `-s` | flag | implemented |
| `--complement` | flag | implemented |

## `tr`

Effects: `read`

| Option | Value | Support |
| --- | --- | --- |
| `-d` | flag | implemented |
| `-s` | flag | implemented |
| `-c`, `--complement` | flag | unsupported (complement) |
| `-C` | flag | unsupported (complement) |

## `gzip`

Effects: `read`, `write`, `delete`

| Option | Value | Support |
| --- | --- | --- |
| `-d`, `--decompress` | flag | implemented |
| `--uncompress` | flag | implemented |
| `-k`, `--keep` | flag | implemented |
| `-c`, `--stdout` | flag | implemented |
| `--to-stdout` | flag | implemented |
| `-t`, `--test` | flag | implemented |
| `-1`, `--fast` | flag | implemented |
| `-2` | flag | implemented |
| `-3` | flag | implemented |
| `-4` | flag | implemented |
| `-5` | flag | implemented |
| `-6` | flag | implemented |
| `-7` | flag | implemented |
| `-8` | flag | implemented |
| `-9`, `--best` | flag | implemented |
| `-f`, `--force` | flag | unsupported (force from terminal) |
| `-q`, `--quiet` | flag | unsupported (quiet) |
| `-v`, `--verbose` | flag | unsupported (verbose) |
| `-n`, `--no-name` | flag | unsupported (no-name) |
| `-r`, `--recursive` | flag | unsupported (recursive) |
| `-S`, `--suffix` | required | unsupported (suffix) |

## `gunzip`

Effects: `read`, `write`, `delete`

| Option | Value | Support |
| --- | --- | --- |
| `-d`, `--decompress` | flag | implemented |
| `--uncompress` | flag | implemented |
| `-k`, `--keep` | flag | implemented |
| `-c`, `--stdout` | flag | implemented |
| `--to-stdout` | flag | implemented |
| `-t`, `--test` | flag | implemented |
| `-1`, `--fast` | flag | implemented |
| `-2` | flag | implemented |
| `-3` | flag | implemented |
| `-4` | flag | implemented |
| `-5` | flag | implemented |
| `-6` | flag | implemented |
| `-7` | flag | implemented |
| `-8` | flag | implemented |
| `-9`, `--best` | flag | implemented |
| `-f`, `--force` | flag | unsupported (force from terminal) |
| `-q`, `--quiet` | flag | unsupported (quiet) |
| `-v`, `--verbose` | flag | unsupported (verbose) |
| `-n`, `--no-name` | flag | unsupported (no-name) |
| `-r`, `--recursive` | flag | unsupported (recursive) |
| `-S`, `--suffix` | required | unsupported (suffix) |

## `zcat`

Effects: `read`

| Option | Value | Support |
| --- | --- | --- |
| `-d`, `--decompress` | flag | implemented |
| `--uncompress` | flag | implemented |
| `-k`, `--keep` | flag | implemented |
| `-c`, `--stdout` | flag | implemented |
| `--to-stdout` | flag | implemented |
| `-t`, `--test` | flag | implemented |
| `-1`, `--fast` | flag | implemented |
| `-2` | flag | implemented |
| `-3` | flag | implemented |
| `-4` | flag | implemented |
| `-5` | flag | implemented |
| `-6` | flag | implemented |
| `-7` | flag | implemented |
| `-8` | flag | implemented |
| `-9`, `--best` | flag | implemented |
| `-f`, `--force` | flag | unsupported (force from terminal) |
| `-q`, `--quiet` | flag | unsupported (quiet) |
| `-v`, `--verbose` | flag | unsupported (verbose) |
| `-n`, `--no-name` | flag | unsupported (no-name) |
| `-r`, `--recursive` | flag | unsupported (recursive) |
| `-S`, `--suffix` | required | unsupported (suffix) |

## `zip`

Effects: `read`, `write`

| Option | Value | Support |
| --- | --- | --- |
| `-r` | flag | implemented |
| `-q` | flag | implemented |
| `-x`, `--exclude` | required | unsupported (exclude patterns) |

## `unzip`

Effects: `read`, `write`

| Option | Value | Support |
| --- | --- | --- |
| `-l` | flag | implemented |
| `-o` | flag | implemented |
| `-q` | flag | implemented |
| `-d`, `--directory` | required | implemented |

## `cd`

Effects: `read`

| Option | Value | Support |
| --- | --- | --- |
| `-L` | flag | implemented |
| `-P` | flag | unsupported (physical symlink/junction resolution) |
| `-e` | flag | unsupported (physical-resolution failure mode) |
| `-@` | flag | unsupported (extended-attribute directory view) |

## `pwd`

Effects: `read`

| Option | Value | Support |
| --- | --- | --- |
| `-L` | flag | implemented |
| `-P` | flag | unsupported (physical symlink/junction resolution) |
| `-W` | flag | unsupported (MSYS Windows-path output) |

## `export`

Effects: `read`, `write`

| Option | Value | Support |
| --- | --- | --- |
| `-f` | flag | unsupported (exporting functions (export -f) is not supported; call the function by name) |
| `-n` | flag | unsupported (all fauxnix variables live in the session environment) |
| `-p` | flag | unsupported (declare-style shell output) |

## `unset`

Effects: `write`

| Option | Value | Support |
| --- | --- | --- |
| `-v` | flag | implemented |
| `-f` | flag | unsupported (unsetting functions (unset -f) is not supported; redefine the function or start a new session) |
| `-n` | flag | unsupported (nameref variables are not supported) |

## `env`

Effects: `process`

| Option | Value | Support |
| --- | --- | --- |
| `-u`, `--unset` | required | implemented (literal variable names only) |
| `-i`, `--ignore-environment` | flag | unsupported (would silently keep inherited secrets; use env -u NAME or unset first) |
| `-0`, `--null` | flag | unsupported (NUL-terminated output) |
| `-C`, `--chdir` | required | unsupported (temporary working directory) |
| `-S`, `--split-string` | required | unsupported (shell-like string splitting) |

## `printenv`

Effects: `read`

| Option | Value | Support |
| --- | --- | --- |
| `-0`, `--null` | flag | unsupported (NUL-terminated output) |

## `ps`

Effects: `process`

| Option | Value | Support |
| --- | --- | --- |
| `-e`, `--everyone` | flag | implemented |
| `-A`, `--all` | flag | implemented |
| `-f` | flag | implemented |
| `-a` | flag | unsupported (terminal-based process selection) |
| `-x` | flag | unsupported (terminal-based process selection) |
| `-u` | flag | unsupported (BSD user-oriented format) |
| `--user` | required | unsupported (user filtering) |
| `-p`, `--pid` | required | unsupported (PID filtering) |
| `-o`, `--format` | required | unsupported (custom output columns) |
| `--sort` | required | unsupported (custom process ordering) |

## `sleep`

Effects: `process`

No options declared.

## `which`

Effects: `read`

| Option | Value | Support |
| --- | --- | --- |
| `-a`, `--all` | flag | unsupported (all matching PATH entries) |
| `-s` | flag | unsupported (silent status-only mode) |

## `type`

Effects: `read`

| Option | Value | Support |
| --- | --- | --- |
| `-a` | flag | unsupported (all matching definitions) |
| `-f` | flag | unsupported (suppressing function lookup (type -f) is not supported) |
| `-P` | flag | unsupported (forced PATH lookup) |
| `-p` | flag | unsupported (PATH-only lookup) |
| `-t` | flag | unsupported (type-name-only output) |

## `command`

Effects: `process`

| Option | Value | Support |
| --- | --- | --- |
| `-v` | flag | implemented |
| `-V` | flag | implemented |
| `-p` | flag | unsupported (guaranteed default utility PATH) |

## `whoami`

Effects: `read`

No options declared.

## `id`

Effects: `read`

| Option | Value | Support |
| --- | --- | --- |
| `-u` | flag | implemented |
| `-g` | flag | implemented |
| `-n` | flag | implemented |
| `-G` | flag | unsupported (supplementary group ID mapping) |
| `-r` | flag | unsupported (real versus effective IDs) |
| `-z` | flag | unsupported (NUL-terminated output) |
| `-Z` | flag | unsupported (SELinux security context) |

## `groups`

Effects: `read`

No options declared.

## `date`

Effects: `read`

| Option | Value | Support |
| --- | --- | --- |
| `-u`, `--utc` | flag | implemented |
| `-d`, `--date` | required | implemented (@SECONDS input only) |
| `-I`, `--iso-8601` | flag | unsupported (ISO precision selection) |
| `-R`, `--rfc-email` | flag | unsupported (RFC email formatting) |
| `--rfc-3339` | required | unsupported (RFC 3339 precision selection) |
| `-r`, `--reference` | required | unsupported (file timestamp lookup) |
| `-s`, `--set` | required | unsupported (changing the system clock) |

## `uname`

Effects: `read`

| Option | Value | Support |
| --- | --- | --- |
| `-a`, `--all` | flag | implemented |
| `-s`, `--kernel-name` | flag | implemented |
| `-n`, `--nodename` | flag | implemented |
| `-r`, `--kernel-release` | flag | implemented |
| `-v`, `--kernel-version` | flag | implemented |
| `-m`, `--machine` | flag | implemented |
| `-p`, `--processor` | flag | implemented |
| `-o`, `--operating-system` | flag | implemented |
| `-i`, `--hardware-platform` | flag | unsupported (hardware-platform distinction) |

## `hostname`

Effects: `read`

| Option | Value | Support |
| --- | --- | --- |
| `-s`, `--short` | flag | unsupported (short-name selection) |
| `-f`, `--fqdn` | flag | unsupported (FQDN lookup) |
| `-d`, `--domain` | flag | unsupported (DNS domain lookup) |
| `-i`, `--ip-address` | flag | unsupported (address lookup) |
| `-I`, `--all-ip-addresses` | flag | unsupported (all-address lookup) |
| `-F`, `--file` | required | unsupported (changing the hostname from a file) |

## `uptime`

Effects: `read`

| Option | Value | Support |
| --- | --- | --- |
| `-p`, `--pretty` | flag | unsupported (pretty duration output) |
| `-s`, `--since` | flag | unsupported (boot timestamp output) |

## `free`

Effects: `read`

| Option | Value | Support |
| --- | --- | --- |
| `-h`, `--human` | flag | implemented |
| `-k`, `--kibi` | flag | implemented |
| `-m`, `--mebi` | flag | implemented |
| `-g`, `--gibi` | flag | implemented |
| `-b`, `--bytes` | flag | unsupported (byte-unit output) |
| `--si` | flag | unsupported (powers-of-1000 units) |
| `-t`, `--total` | flag | unsupported (total row) |
| `-w`, `--wide` | flag | unsupported (wide buffer/cache columns) |
| `-s`, `--seconds` | required | unsupported (repeating output) |
| `-c`, `--count` | required | unsupported (repeating output) |

## `nproc`

Effects: `read`

| Option | Value | Support |
| --- | --- | --- |
| `--all` | flag | unsupported (installed versus available processor distinction) |
| `--ignore` | required | unsupported (processor-count subtraction) |

## `clear`

Effects: none

| Option | Value | Support |
| --- | --- | --- |
| `-x` | flag | unsupported (scrollback-preserving terminal control) |
| `-T` | required | unsupported (alternate terminal type) |

## `timeout`

Effects: `process`

| Option | Value | Support |
| --- | --- | --- |
| `-s`, `--signal` | required | unsupported (signal selection) |
| `-k`, `--kill-after` | required | unsupported (two-phase termination) |
| `--preserve-status` | flag | unsupported (child-status preservation after timeout) |
| `--foreground` | flag | unsupported (interactive foreground process groups) |
| `-v`, `--verbose` | flag | unsupported (signal diagnostics) |

## Unspec'd commands

`.`, `:`, `[`, `[[`, `alias`, `awk`, `base64`, `curl`, `dig`, `dirs`, `egrep`, `eval`, `exit`, `false`, `find`, `history`, `host`, `ifconfig`, `ip`, `kill`, `less`, `man`, `md5sum`, `more`, `netstat`, `nl`, `nslookup`, `pgrep`, `ping`, `pkill`, `popd`, `pushd`, `read`, `sed`, `seq`, `set`, `sha1sum`, `sha256sum`, `shift`, `source`, `ss`, `sudo`, `tac`, `tar`, `test`, `true`, `wait`, `wget`, `xargs`, `yes`
## Campaign additions

The tables above are the generated `CommandSpec` dump for this branch and still match `specsMarkdown()`. They describe **main**. Open PRs below are not merged. [#285](https://github.com/20000419/fauxnix/pull/285) and [#287](https://github.com/20000419/fauxnix/pull/287) also edit this file on their branches (the `grep -P` row, and the `export -f` / `unset -f` / `type -f` reasons). Those in-table edits stay on those branches. This appendix is the local record so the two copies do not contradict each other: do not read a campaign row as a `CommandSpec` that `fauxnix list --markdown` already emits.

### `wait` (merged, [#272](https://github.com/20000419/fauxnix/pull/272))

Unspec'd. No options. Collects background jobs from `cmd &` ([#272](https://github.com/20000419/fauxnix/pull/272), on main).

| Form | Value | Support |
| --- | --- | --- |
| `wait` | none | implemented (exit 0 after every outstanding job, even if a job failed) |
| `wait <pid>` | operand | implemented (adopts that child's exit code) |
| unknown pid | operand | implemented as a failure (`bash: wait: <pid>: no such child`, exit 127) |
| two or more pids | operands | unsupported (`wait: too many operands`, exit 2). Bash names each pid and can exit 127 |

No job control (`jobs` / `fg` / `bg` / `%n`). `&` cannot terminate an `&&` / `||` list. Output redirects and stdin feeds on `&` fail loud. Unredirected background output is discarded.

### `grep` `-P` ([#285](https://github.com/20000419/fauxnix/pull/285), not on main)

#285 adds this row to the generated `grep` table on that branch:

| Option | Value | Support |
| --- | --- | --- |
| `-P`, `--perl-regexp` | flag | implemented |

One literal pattern only. `-P` with `-E` or `-F` is a conflicting-matcher error. A second pattern is an error (`the -P option only supports a single pattern`). A non-literal pattern is a translate error so an unscreened feature cannot be passed through.

Still fail-loud (named, not handed to .NET): `\K`; `(*SKIP)`, `(*FAIL)`, `(*PRUNE)`, `(*ACCEPT)`, `(*MARK:…)`, `(*UCP)`, and any other `(*…)`; conditionals `(?(cond)yes|no)`; callouts `(?{ })`, `(??{ })`, `(?C)`; recursion `(?R)`, `(?1)`, `(?&name)`, `(?P>name)`; branch reset `(?|…)`; inline `(?U)` / `(?J)` / `(?X)` / `(?n)`; `\u` `\U` `\l` `\L`; `\p` / `\P`; `\h` `\H` `\v` `\V`; `\R` `\N` `\X` `\C` `\g`; class intersection `&&`; `\D` / `\W` / `\S` inside a character class.

`\d` `\w` `\s` and `\b` are ASCII. Possessive quantifiers become atomic groups. Zero-length `-o` matches are dropped. Variable-length lookbehind such as `(?<=a+)` is accepted here and rejected by the GNU grep this was compared with.

### `awk` control flow and builtins ([#284](https://github.com/20000419/fauxnix/pull/284), [#288](https://github.com/20000419/fauxnix/pull/288), not on main)

`awk` stays outside `CommandSpec`. On main, loops and the builtins below still throw at translate time.

[#284](https://github.com/20000419/fauxnix/pull/284) adds `if` / `else` / `else if` (dangling `else` binds to the inner `if`), `while (cond) stmt`, C-style `for (init; cond; step)`, and `?:`. Still fail-loud in that PR: `break`, `continue`, `next`, `do-while`, `for (i in a)`, range patterns, `getline`, user functions. `++` / `--` on a partial numeric string (`"3abc"`) does not follow gawk's leading-number conversion.

[#288](https://github.com/20000419/fauxnix/pull/288) is stacked on #284. It adds `sub`, `gsub`, `split`, `sprintf`, `index`, and `int`, and covers the existing `length` lowering. Still fail-loud: `sin`, `cos`, `getline`, `system`, `match`, `and`, `or`, and the rest of the unsupported-builtin list; `split`'s fourth `seps` argument; `a[i] =`, `delete`, `for (i in a)`, and `in`; `length(array)` (the array name used as a scalar fails loud). Arrays exist only so `split` can be read back. `sprintf` needs a string-literal format. `&` in a `sub` / `gsub` replacement is the matched text; `\1` stays two characters, not a backreference.

### Shell functions ([#287](https://github.com/20000419/fauxnix/pull/287), not on main)

Not on main (the parser still says functions are not supported). #287 accepts `name() { …; }`, `function name { …; }`, `function name() { …; }`, including a space before `()` and a glued `{`. Calls are not hoisted. `$1` `$#` `$@` and `shift` use a pushed positional frame. Plain assignment is global. `local` is dynamic (it is implemented, not ignored) and restores the previous slot on return. `return` / `return N` leave the function (`return 256` → 0, `return -1` → 255). `return` outside a function exits 2 and the script continues.

#287 changes these generated reasons on its branch. They stay unsupported. The reason text no longer claims functions do not exist:

| Option | Value | Support |
| --- | --- | --- |
| `export -f` | flag | unsupported (exporting functions (export -f) is not supported; call the function by name) |
| `unset -f` | flag | unsupported (unsetting functions (unset -f) is not supported; redefine the function or start a new session) |
| `type -f` | flag | unsupported (suppressing function lookup (type -f) is not supported) |

Still fail-loud: subshell bodies `name() (…)` and `if` / `for` / `while` / `case` bodies; redirections on the definition; a definition in a pipeline or background; `local -n`, `local -a`, other `local` options, and `declare -g`; overriding a builtin (`echo`, `head`, …); a function call in a pipeline; `local` inside `$(…)` or a pipeline; names that are not an identifier plus an optional hyphen. A host restart drops function bodies. `$(…)` is still not a subshell, so recursive `$(fib)` must use `local` or it clobbers the caller.

### `while read` pipeline ([#282](https://github.com/20000419/fauxnix/pull/282), not on main)

`while` / `until` as their own commands are already on main. #282 accepts `while` as a non-first pipeline stage only when the test is a single `read` or `read -r` (`cat f | while read x; do …; done`, `read -r a b`). The failing EOF `read` does not replace the last body command's status.

Still fail-loud: any other `while` test; `until` in a pipeline; `read` options other than `-r`; non-literal names; `IFS=` and any other custom IFS.

Not a subshell: names assigned by the loop stay in the session. Bash leaves them unset. A line object with no trailing newline still runs the body; bash would not. A raw multi-line chunk with a partial tail (`printf 'one\ntwo'`) still skips the body for that tail.

### C-style `for` ([#280](https://github.com/20000419/fauxnix/pull/280), not on main)

`for ((init; cond; step)); do …; done` desugars to a PowerShell `for` whose clauses call `fx-arith`. An empty condition is true. `break` / `continue` stay inside the loop (`continue` runs the step; `break` skips it). `for name in words` is unchanged.

Still unsupported: `break N` / `continue N`. `#` comments inside the `(( ))` header are not stripped. A non-numeric value bash would coerce to 0 is an error here instead of spinning. The `((expr))` arithmetic command is not this PR.

### `case` `;&` and `;;&` ([#275](https://github.com/20000419/fauxnix/pull/275), not on main)

On main only `;;` is accepted; `;&` / `;;&` are a translate error.

| Terminator | Support |
| --- | --- |
| `;;` | implemented on main (matching arm, then stop) |
| `;&` | implemented in #275 (run the next body; do not test its pattern) |
| `;;&` | implemented in #275 (run the arm, then keep testing later patterns against the original word) |

`;;`-only cases stay if/elseif. Fallthrough cases use flags, not a PowerShell loop, so `break` / `continue` still target the enclosing `for` / `while`. A lone `&` in an arm (`echo A & ;;`) stays a syntax error. The subject word is expanded once.

### `${name[@]:offset:length}` ([#276](https://github.com/20000419/fauxnix/pull/276), not on main)

On main this form is rejected. Scalar `${name:offset:length}` and `${name[i]}` are unchanged.

| Form | Support |
| --- | --- |
| `${name[@]:offset}` | implemented in #276 (through the end) |
| `${name[@]:offset:length}` | implemented in #276 (integer or `$name` operands) |
| `${name[*]:offset:length}` | unsupported |
| `${name[i]:offset:length}` | implemented (scalar substring of that element, including a negative length) |
| `${name[@]:-word}` / `${name[@]:+word}` | unsupported (`:-` needs a space to be a negative offset: `${name[@]: -2}`) |

A negative offset counts from the end and is not clamped past index 0 (the result is empty). A negative length is an error only when the offset is in range: exit 1, zero words, and later `;` segments still run (bash aborts the non-interactive shell). Offset and length are not arithmetic expressions. Unquoted `${name[@]:offset:length}` is not IFS-split, same as `${name[@]}`. `${name[i]:-word}` / `:+` / `:?` / `-` / `+` / `?` and `${name[i]/pat/str}` / `//` use the element, same as the scalar operators. `${name[i]:=word}` and `${name[i]#pat}` stay rejected.

### `+=` ([#278](https://github.com/20000419/fauxnix/pull/278), not on main)

| Form | Support |
| --- | --- |
| `A+=text` | implemented in #278 (string concatenation; on an array, concatenates onto element 0) |
| `A+=(x y)` | implemented in #278 (appends elements; unset name creates an array; a scalar is promoted to element 0) |
| `((expr))`, including `((i+=1))` | implemented in #278 (status 0 when the value is non-zero, 1 when it is 0 or invalid) |
| `$((i+=1))` | already on main |
| `declare -i` / numeric `+=` | unsupported (`A+=2` on `A=1` is `12`) |
| `for ((;;))` | not this PR ([#280](https://github.com/20000419/fauxnix/pull/280)) |

Unquoted `$b` and globs inside `A+=(…)` are not IFS-split or pathname-expanded, same as `A=(…)` today. `A+='x y'` and `a+=$b` without parentheses are one string.

### Glob operands and literal `ln` ([#283](https://github.com/20000419/fauxnix/pull/283), not on main)

No new flags. Operands of `du`, `find`, `touch`, `chmod`, and `chown` go through the existing glob helper. Unquoted `*` / `?` expand. Quoted globs stay literal. An unmatched `*` / `?` is left as that literal name, and the command fails if the file is absent. `find` globs path operands only; an unquoted `-name` pattern is still expression text. An unquoted `[q]` class is not a glob. `chmod -R` stays unsupported in the table above. `chown` still cannot change the owner; missing operands and absent files match Git Bash's errors, and an existing file stays silent.

`ln` operands are not shell-globbed. The link path is literal (`CreateHardLinkW` / `CreateSymbolicLinkW` after `GetFullPath`), so `FileSystem::` and `HKCU:` are not PowerShell providers and `[ ]` `*` `?` are not wildcards. `-s` is still a real symlink when the process may create one. A new name that contains `*` fails as an illegal NTFS name (Git Bash maps a literal `*` to U+F02A).

### `fauxnix doctor --strict` ([#279](https://github.com/20000419/fauxnix/pull/279), not on main)

CLI verb, not a translated command. Default `fauxnix doctor` stays non-fatal for harness and facade warnings. `fauxnix check` failures already exit 1 with or without the flag. Unknown arguments exit 1 before the probe.

| Option | Value | Support |
| --- | --- | --- |
| `--strict` | flag | implemented in #279 |

With `--strict`, the process also fails when a harness config exists but is wrong (unreadable JSON, fauxnix not listed, launcher mismatch, or extra Qwen fauxnix entries), when the experimental facade is installed but stale, when the PowerShell probe failed, when `LanguageMode` is not `FullLanguage`, or when the effective execution policy is `Restricted` or `AllSigned`.

Still non-fatal under `--strict`: a harness that is simply not installed, a facade that is not installed, and effective policies `RemoteSigned`, `Unrestricted`, `Bypass`, `Undefined`, and `Default`. The report adds `LanguageMode` and the effective execution policy. A custom MCP key that still points at fauxnix is named; an absolute launcher tuple under that key counts as configured.

### Also in this campaign (not new command flags)

- [#286](https://github.com/20000419/fauxnix/pull/286) keeps a pipeline trailing newline through `cat` / `head` / `tail` / `nl` / `tac` and strips the native-stdin UTF-8 BOM. `grep` / `sed` / `awk` can still drop that newline. Not merged.
- [#281](https://github.com/20000419/fauxnix/pull/281) adds `scripts/fetch-stub.mjs` and `scripts/benchmark-facade-parity.mjs`. Not a shell builtin. Not merged.
- [#277](https://github.com/20000419/fauxnix/pull/277) grows the differential corpus from 270 cases to 404. Tests only. The README figure stays 270 until that PR merges.
