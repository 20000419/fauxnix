# Facade parity (RFC #224 T6/T7)

Same deterministic commands on three channels. An **error** is an exit-code or stderr mismatch versus Git Bash (`C:\Program Files\Git\bin\bash.exe`) after CRLF→LF and trim. Stdout-only differences are not errors. The missing-file command is an error only when it disagrees with Git Bash. A channel that cannot run is **skipped** with a reason — never a zero.

| Command | Git Bash + facade | PowerShell | in-process executor |
|---|---|---|---|
| `echo hello` | bash 0 / facade 0 | 0 | 0 |
| `printf 'a\nb\n' \| wc -l` | bash 0 / facade 0 | 0 | 0 |
| `cat words.txt` | bash 0 / facade 0 | stderr | 0 |
| `cat missing-fixture.txt` | bash 0 / facade 0 | stderr | 0 |
| `echo routed > routed.txt` | bash 0 / facade 0 | 0 | 0 |
| `echo *.txt` | bash 0 / facade 0 | 0 | 0 |
| `echo "a  b" 'c d'` | bash 0 / facade 0 | 0 | 0 |
| `X=world; echo "hi $X"` | bash 0 / facade 0 | stderr | 0 |
| `X=abcd; echo ${X:1:2}` | bash 0 / facade 0 | stderr | 0 |
| `echo $((3*7+1))` | bash 0 / facade 0 | 0 | 0 |
| `for i in 1 2 3; do printf "%s," "$i"; done; echo` | bash 0 / facade 0 | exit+stderr | 0 |
| `for ((i=0;i<3;i++)); do printf "%s" "$i"; done; echo` | bash 0 / facade 0 | exit+stderr | 0 |
| `if [ -f words.txt ]; then echo yes; else echo no; fi` | bash 0 / facade 0 | exit+stderr | 0 |
| `case b in a) echo A;; b) echo B;; *) echo S;; esac` | bash 0 / facade 0 | exit+stderr | 0 |
| `f() { echo "in:$1"; }; f x` | bash 0 / facade 0 | exit+stderr | 0 |
| `cat << 'EOF' heredoc line EOF` | bash 0 / facade 0 | exit+stderr | 0 |
| `printf 'p q ' \| while read l; do echo "got $l"; done` | bash 0 / facade 0 | exit+stderr | 0 |
| `printf '1\n2\n' \| awk '{s+=$1} END {print s}'` | bash 0 / facade 0 | 0 | 0 |
| `echo hello \| sed 's/l/L/g'` | bash 0 / facade 0 | 0 | 0 |
| `printf 'x\ny\n' \| grep x` | bash 0 / facade 0 | 0 | 0 |
| `echo more >> routed.txt` | bash 0 / facade 0 | 0 | 0 |
| `cat missing-fixture.txt 2>&1 \| wc -l` | bash 0 / facade exit+stderr | exit | exit+stderr |
| `grep -q hello words.txt; echo rc=$?` | bash 0 / facade 0 | stderr | 0 |
| `false; echo code=$?` | bash 0 / facade 0 | 0 | 0 |
| `echo *.md` | bash 0 / facade 0 | 0 | 0 |
| **Totals** | **bash 0/25 · facade 1/25** | **13/25** | **1/25** |

## Channels

- Git Bash + facade: oracle `C:\Program Files\Git\bin\bash.exe`; facade ran via existing binary.
- PowerShell: `powershell.exe -NoProfile -Command` (same command text, not a model-authored PowerShell rewrite).
- in-process executor: `FauxnixSession` from `dist/executor.js` (not MCP).

node v24.16.0, win32/x64, cwd `D:\github_project\fauxnix`. Cells: `0` agreement, `exit` / `stderr` / `exit+stderr` disagreement, `skipped` / `unscored` when that channel or the oracle did not run.
