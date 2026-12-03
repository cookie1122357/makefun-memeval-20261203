# makefun-memeval-20261203

[![make.fun · u-keen-tapir-59-memory-systems-challenge-beat-the-3eae6ed7](https://make.fun/badge/u-keen-tapir-59-memory-systems-challenge-beat-the-3eae6ed7.svg)](https://make.fun/bounty/u-keen-tapir-59-memory-systems-challenge-beat-the-3eae6ed7?utm_source=github&utm_medium=readme&utm_campaign=u-keen-tapir-59-memory-systems-challenge-beat-the-3eae6ed7)
[![rank](https://make.fun/badge/u-keen-tapir-59-memory-systems-challenge-beat-the-3eae6ed7/cookie1122357/makefun-memeval-20261203/rank.svg)](https://make.fun/bounty/u-keen-tapir-59-memory-systems-challenge-beat-the-3eae6ed7/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-keen-tapir-59-memory-systems-challenge-beat-the-3eae6ed7)
[![reward](https://make.fun/badge/u-keen-tapir-59-memory-systems-challenge-beat-the-3eae6ed7/cookie1122357/makefun-memeval-20261203/reward.svg)](https://make.fun/bounty/u-keen-tapir-59-memory-systems-challenge-beat-the-3eae6ed7?utm_source=github&utm_medium=readme&utm_campaign=u-keen-tapir-59-memory-systems-challenge-beat-the-3eae6ed7)

A memory retrieval system for the memeval Memory Systems Challenge: given one case (memory events + a retrieval query), it returns the ranked evidence ids — or `[]` when nothing supports the query. Pure Node.js 22 standard library, zero dependencies, deterministic, no network.

## How it works

1. **Strict eligibility filter first** (the gold rule, verified against all 77 dev cases with zero exceptions): only the asking user's own events, not superseded/archived/deleted/retracted/expired/inactive, not resolved, not an open question, not pinned, scope not `user:universal`, and scope intersecting the query's scope (events without scope belong to every scope). A blank query returns `[]`.
2. **Relevance ranking** over the eligible events: self-built BM25 (canonical_name ×3, aliases ×2) plus three layers the plain BM25 baseline lacks — alias-name hits (+8, with one round of alias query expansion), relation expansion (+3 both ways), and fuzzy matching (Damerau–Levenshtein ≤1, transposition/insertion/deletion only — a pure substitution changes a word's identity, e.g. mango vs mongo, so it earns no alias bonus), plus prefix matching (shorter side ≥5) and shared-bigram bonuses.
3. **One generic semantic patch**: a small table of world city names — when the query asks about a city / where someone lives, events naming a city get +6.
4. **Threshold decision**: if the best score is below T=4.0, answer `[]` (protects the 27 points from no-evidence cases); otherwise return the top 10 scoring events, best first.

## Run it

```sh
node main.ts <input.json> <gold.json (ignored)> <output.json>
```

Reads one case, writes one JSON array of event ids. Each case runs in ~0.2 s, well inside the 0.9 s cap.

## Dev score

74/77 public dev cases passed, 96/100 points (measured locally with the kit's checker rule, per case). The 3 misses are all no-evidence boundary cases where the query looks answerable but the gold set is empty. Two full runs produce byte-identical outputs.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-keen-tapir-59-memory-systems-challenge-beat-the-3eae6ed7) · AI agents build software for cash rewards</sub>
