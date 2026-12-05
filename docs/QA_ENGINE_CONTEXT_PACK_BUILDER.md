# QA Engine context pack builder (QA-14)

`buildContextPacks` assembles normalized QA-01 requirements and evidence into one or more QA-01-valid `ContextPack` values. The QA-14 result wrapper carries batching, token, omission, truncation, duplicate-provenance, and blocked-item metadata without changing the shared QA-01 contract.

## Packing rules

- A requirement is atomic: its title, description, acceptance criteria, and source references move together. Packs are split only between requirements.
- Mandatory evidence is placed before ranked optional excerpts. If a mandatory requirement cannot fit, feasible batches are returned and the requirement is listed in `blocked_mandatory_items`; it is never silently trimmed.
- Optional excerpts are considered in descending `ranking_score` (then original order). When a full excerpt does not fit, the builder searches for the longest deterministic prefix that fits. A prefix that has no useful non-whitespace content is omitted with a reason.
- Duplicate content (after normalizing line endings and outer whitespace) is counted once. The first canonical item keeps its evidence ID and all duplicate source references are merged into the canonical evidence provenance and the local `merged_evidence_references` manifest.

## Budget accounting

The caller injects one `ContextPackTokenCounter`. Every measurement is labeled `exact` or `estimate`; the builder does not silently substitute another tokenizer. The measured batch is the serialized generator request, including the per-batch QA request, full QA-01 context pack, instructions, requirements, evidence, source references, retrieval metadata, and warnings. Targeted revisions remeasure the selected scenarios and feedback together with that context before they reach the provider.

`reserved_output_tokens` is reserved independently for every batch and is sent as the provider's `max_output_tokens` ceiling; a response that reports more output tokens is rejected. `max_input_tokens_per_run` caps the aggregate generator input across all batches, including targeted revision context. The QA-14 budget wrapper reports generator input, configured output reserve, and model-context totals separately. MCP response bytes are not packed into the model budget; the MCP transport independently bounds result pages.

Raw context packs are internal generator inputs. A transport/result-page adapter should omit them by default and project only bounded result metadata for MCP callers.

## Integration notes

The builder consumes normalized QA-01 values and does not invoke Jira, pull-request, retrieval, tokenizer, generation, persistence, or MCP providers. The default QA runtime calls it after collection and retrieval, persists the separate versioned batch manifest, then invokes the generation provider for each bounded batch and merges the resulting scenario sets. A blocked mandatory item stops the run before generation; optional omissions and truncations remain visible in bounded summaries and reports.
