# pi-token-stats

A pi extension that shows token usage across your pi sessions as an Opus 5.5
equivalent-cost estimate. Adds the `/tokens` and `/token-stats` commands.

This is a fork of [reaishijie/pi-token-stats](https://github.com/reaishijie/pi-token-stats)
with some tweaks: cost is rendered as an Opus 5.5-equivalent estimate instead
of billed cost, and usage from delegated agents, subagent child runs, and
cache warming is counted alongside the session's own messages.

## Usage

```
/tokens [days] [--full]
```

- `days` — limit the report to the last `N` days. With no argument, all
  history is counted. `--days N` / `-d N` also work.
- `--full` / `-f` — list every model on its own row, including retired ones.

By default, models outside the current model list — the scoped list when you
have one, otherwise every available model — merge into one "older models" row.
Scoped models stay listed even when they have no usage in the range. A model
recorded under more than one provider name over time is combined into a single
row, shown under its current provider.

The report shows an overview (input, output, cache read, cache write, total,
equivalent cost) and a per-model breakdown. `Total` is the sum of input +
output + cache read + cache write across all counted requests; `Total
(compact)` is the same number in K/M/B form.

## What gets counted

- Assistant messages from every session file in the session directory.
- Usage entries for model work that is not a session message: delegated
  agents, subagent child runs, and cache warming — so delegated usage is not
  invisible.

The session directory is taken from `PI_CODING_AGENT_SESSION_DIR`, or
`PI_CODING_AGENT_DIR/sessions`, or `~/.pi/agent/sessions`. It reads local
session files only — no API keys, no network calls.

## Cost basis

Every cost column is an estimate: the same token counts priced at Opus 5.5
list rates ($4/M input, $20/M output, $0.40/M cache read, $5/M cache write).
It is not real spend — local and subscription providers do not bill per token.

## Install

```bash
pi install git:github.com/irishfire117/pi-token-stats
```

The extension has no dependencies beyond the packages pi provides.
