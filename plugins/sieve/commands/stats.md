---
description: Show the tokens Sieve kept out of the context window, and an estimate of the cost that saved
allowed-tools: Bash(sieve stats:*)
---

Run `sieve stats` with the Bash tool and show its output as it is. Do not round, re-estimate or extrapolate the numbers: the token counts are measured by Sieve. The dollar line is an estimate from a price per million input tokens that the user can set in `~/.sieve/config.toml` under `[stats]`; say so if the user asks where it comes from.

If `sieve` reports that it is not installed, tell the user to run `/sieve:install`.
