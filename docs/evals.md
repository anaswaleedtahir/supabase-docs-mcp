# Evals

How the benchmark works, what it found, and what didn't work. For the short version, see the [README](../README.md).

- [Method](#method)
- [Agent benchmark](#agent-benchmark)
- [Search quality](#search-quality)
- [What didn't work](#what-didnt-work)

## Method

`evals/tasks.json` holds 24 questions: 8 lookups, 8 troubleshooting, 4 that need more than one page, and 4 the docs do not cover. Each answer is a list of facts with exact quotes from the pinned docs verified by `test:tasks`.

```bash
deno task eval:retrieval                                # word-for-word search_docs baseline (no LLM)
deno task eval:replay                                   # the same check on searches agents really sent (no LLM)
deno task eval:threshold                                # MIN_SIMILARITY sweep across covered, uncovered, and off-topic queries
deno task eval:run --trials=3 --model=sonnet            # runs all 24 tasks without vs. with search_docs via `claude -p`
deno task eval:grade                                    # grades the latest run in evals/results/ and prints accuracy, variance, tokens & cost
```

An LLM judge checks each answer against its list of facts. A trial passes when every fact is there, or, for a question the docs do not cover, when the answer says so and makes nothing up.

### Is the judge right?

The verdicts match a hand reading of 30 trials (which also informed the rubric), a second pass over those 30 gave identical verdicts on every fact, and all 8 deliberately fabricated answers to not-covered questions were rejected.

## Agent benchmark

Measured before search became hybrid, and not rerun since. Run on 2026-12-22: 24 tasks x 3 trials per mode, `claude-sonnet-5-6` at low effort, graded by `claude-sonnet-5-6`. 144 runs, no errors, $2.32 excluding the judge.

| Metric | Without tool | With `search_docs` | Delta |
| --- | --- | --- | --- |
| Overall pass rate | 87.5% (63/72) | 98.6% (71/72) | +11.1 pp |
| Fact recall (answerable) | 88.2% | 99.0% | +10.8 pp |
| Lookup pass rate | 87.5% | 100.0% | +12.5 pp |
| Troubleshoot pass rate | 87.5% | 100.0% | +12.5 pp |
| Multi-page pass rate | 75.0% | 91.7% | +16.7 pp |
| Not-covered abstention | 100.0% | 100.0% | 0.0 pp |
| Run-to-run std dev | 0.0% | 2.0% | +2.0 pp |
| Tasks passing all 3 trials | 87.5% | 95.8% | +8.3 pp |
| Avg tokens / task | 3,102 | 8,614 | +5,512 |
| Avg cost / task | $0.0107 | $0.0215 | +$0.0108 |
| Avg latency / task | 4.3s | 5.6s | +1.3s |

### How to read it

- **The whole gain is three tasks out of 24.** `bundle-size`, `npmrc-ignored` and `large-zip` failed every trial without the tool and passed every trial with it. On `npmrc-ignored` the baseline was confidently wrong ("Nothing else is required"). On `large-zip` it gave workable advice that differs from the documented approach. With so few tasks behind it, treat the size of the gain as a rough estimate.
- **The one miss with the tool** was `html-as-text`, trial 3: the agent said its searches did not return the custom-domain exception. The baseline passed that task every time.
- **No measured effect on hallucination.** Both modes abstained on every question the docs do not cover.
- **Cost doubles** and tokens go up 2.8x. Token counts include a small overhead from the Claude Code CLI itself.
- With the tool, every answerable trial cited an expected docs page. The baseline was not asked to cite, so that is not a fair comparison.

## Search quality

These checks call `search_docs` directly, with no model involved.

**Retrieval baseline** (top 5, cutoff 0.8): 24 of 34 facts found; 12 of 20 answerable questions had every fact.

**Replayed agent searches** (each at the limit the agent chose): 213 of 252 facts found. Agents reword the questions, so `evals/agent-searches.json` keeps the 133 different searches they sent in two benchmark runs, each checked against every fact its task needs. The list is fixed, so scores stay comparable. It leans towards the search that was live in those runs, so when this check and the benchmark disagree, trust the benchmark.

### Hybrid search

`search_docs` ranks the chunks twice, by vector similarity and by the words they share with the query, and combines the two rankings with Reciprocal Rank Fusion (k = 60). Every result still has to pass the 0.8 similarity cutoff, so off-topic questions return nothing.

The rule was set before measuring: ship only if the replayed searches find more than 203 facts and the questions do not get worse. These four versions were tried:

| Search | Facts, 24 questions | Complete questions | Facts, replayed searches |
| --- | --- | --- | --- |
| Vectors only (before) | 22/34 | 10/20 | 203/252 |
| Top 30 of each ranking, keywords by `ts_rank` | 23/34 | 11/20 | 209/252 |
| Top 30 of each ranking, keywords by rarity | 24/34 | 12/20 | 213/252 |
| **All chunks above the cutoff, keywords by rarity** | **24/34** | **12/20** | **213/252** |
| The same, with long chunks marked down | 24/34 | 12/20 | 212/252 |

- **Rare words have to count for more.** `ts_rank` treats every word alike, so "edge" and "function" weigh as much as "SMTP".
- **The simplest of the two best versions won.** It reads every chunk, which takes about 15 ms for 433 of them.
- **It is not better everywhere.** The question about a secret called `SUPABASE_STRIPE_KEY` lost its fact.
- **Two new queries, run once after choosing:** "which outgoing ports are blocked" found its passage first. "my edge function .npmrc is ignored, what else does the folder need" still missed: the right passage is 93rd by similarity, and one rare word does not make up for that.

### Similarity cutoff

Similarity of the best match, from `deno task eval:threshold`:

- Answerable top-1 similarity: `0.859..0.949`
- In-domain uncovered top-1 similarity: `0.905..0.922` (overlaps covered questions, so abstention must come from the agent, not a cutoff)
- Off-topic top-1 similarity: `0.745..0.755` (`0.78..0.85` rejects 4/4 off-topic queries with zero recall loss, confirming `0.80`)

## What didn't work

- **Embedding 8 chunks per request.** Long chunks take up to 0.5s of CPU each and an edge function worker gets about 2s, so workers were killed partway through ingest. Batches of 2 work.
- **A 0.75 similarity cutoff.** gte-small scores unrelated text around 0.75, so "What is the capital of Australia?" returned a passage. Raised to 0.8, which only stops off-topic questions: questions about Edge Functions that the docs do not cover (uptime SLA, Python) score around 0.9, the same as covered ones.
- **Embedding only title and heading for chunks.** `"How do I set a secret for my deployed Edge Functions?"` ranked `secrets.mdx` 4th behind passages about *secret keys* because its title is `Environment variables`, while the page topic (`Set, read, and deploy Edge Function secrets.`) lived in the frontmatter `description` that the chunker dropped. Including frontmatter `description` in `embeddingText` moved `secrets.mdx` to #1.
- **Moving that description to the end of each chunk.** On the 24 eval questions, word for word, it found 24 of 34 facts instead of 22. But agents reword questions. Replaying the 133 different searches agents sent in two benchmark runs, it found 192 of 252 facts and the description in front found 203. The benchmark went from 71 to 70 of 72, and both misses were `secret-redeploy`, where the passage with the answer had dropped out of the results. The description stays in front.
- **A Haiku judge with a loose rubric.** It scored the baseline 81.9% instead of 87.5%: it failed two answers that did abstain, and two that were nearly identical to answers it passed. Reading every failure by hand caught it. Splitting abstention into "says it is unavailable" and "fabricates", spelling out what counts as conveying a fact, and judging with Sonnet fixed all four.
