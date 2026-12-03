# QA Engine context pack builder (QA-14)

`buildContextPacks` assembles normalized QA-01 requirements and evidence into one or more QA-01-valid `ContextPack` values. The QA-14 result wrapper carries batching, token, omission, truncation, duplicate-provenance, and blocked-item metadata without changing the shared QA-01 contract.

## Packing rules

- A requirement is atomic: its title, description, acceptance criteria, and source references move together. Packs are split only between requirements.
- Mandatory evidence is placed before ranked optional excerpts. If a mandatory requirement cannot fit, feasible batches are returned and the requirement is listed in `blocked_mandatory_items`; it is never silently trimmed.
- Optional excerpts are considered in descending `ranking_score` (then original order). When a full excerpt does not fit, the builder searches for the longest deterministic prefix that fits. A prefix that has no useful non-whitespace content is omitted with a reason.
- Duplicate content (after normalizing line endings and outer whitespace) is counted once. The first canonical item keeps its evidence ID and all duplicate source references are merged into the canonical evidence provenance and the local `merged_evidence_references` manifest.

## Budget accounting

The caller injects one `ContextPackTokenCounter`. Every measurement is labeled `exact` or `estimate`; the builder does not silently substitute another tokenizer. Instructions, separators, requirements, evidence, and prefixes are measured through that counter.

`reserved_output_tokens` is reserved independently for every batch. `max_input_tokens_per_run` caps the aggregate generator input across all batches. The local QA-14 budget wrapper reports generator input, configured output reserve, and model-context totals separately. MCP response bytes are intentionally not packed into the model budget: the result marks that channel for a future transport adapter to measure and cap independently.

Raw context packs are internal generator inputs. A transport/result-page adapter should omit them by default and project only bounded result metadata for MCP callers.

## Integration notes

The builder consumes normalized QA-01 values and does not invoke Jira, pull-request, retrieval, tokenizer, generation, persistence, or MCP providers. QA-07/QA-10/QA-11/QA-12 can supply their existing normalized requirements and bounded/ranked evidence. A future generation adapter should consume one batch at a time and stop or report the local blocked status without discarding feasible batches.
