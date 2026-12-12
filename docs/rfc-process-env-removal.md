# RFC: delete process variables without turning them into empty strings

Tracking: #319. Related: #297.

## Why

Passing PowerShell's `$null` to a .NET string parameter can pass an empty
string instead. [Since .NET 9](https://learn.microsoft.com/en-us/dotnet/core/compatibility/core-libraries/9.0/empty-env-variable)
that sets a variable to `""` rather than deleting it. A shadow unset marker
can hide the name from shell expansion, but not from `printenv`, native
children or the session checkpoint.

## Contract

- Send [`[NullString]::Value`](https://learn.microsoft.com/en-us/dotnet/api/system.management.automation.language.nullstring)
  when removing a process variable. Keep the non-interactive .NET API from
  #297; do not prompt through the PowerShell provider.
- `unset` must remove the entry, including after the host restarts. Temporary
  unsets and prefix assignments must restore the previous presence and value.
- An explicit empty assignment remains an assignment. The host protocol's
  existing empty override still requests removal.

## Non-goals

No protocol, user/machine environment, shell-name casing or export policy changes.

## Tests

Check generated removals, then exercise the resident host on PowerShell
Desktop and Core. Compare presence in a native child with Git Bash for
`unset`, `env -u` and temporary prefixes. Check checkpoint omission and
recovery after timeout and cancellation.
