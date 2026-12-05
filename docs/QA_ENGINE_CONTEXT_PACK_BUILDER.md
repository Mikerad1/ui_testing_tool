# QA Engine context pack builder (QA-14)

`buildContextPacks` assembles normalized QA-01 requirements and evidence into one or more QA-01-valid `ContextPack` values. The QA-14 result wrapper carries batching, token, omission, truncation, duplicate-provenance, and blocked-item metadata without changing the shared QA-01 contract.

## Packing rules

- A requirement is atomic: its title, description, acceptance criteria, and source references move together. Packs are split only between requirements.
- Mandatory evidence is placed before ranked optional excerpts. If a mandatory requirement cannot fit, feasible batches are returned and the requirement is listed in `blocked_mandatory_items`; it is never silently trimmed.
- Optional excerpts are considered in descending `ranking_score` (then original order). When a full excerpt does not fit, the builder searches for the longest deterministic prefix that fits. A prefix that has no useful non-whitespace content is omitted with a reason.
- Duplicate content (after normalizing line endings and outer whitespace) is counted once. The first canonical item keeps its evidence ID and all duplicate source references are merged into the canonical evidence provenance and the local `merged_evidence_references` manifest.

## Budget accounting

The caller injects one `ContextPackTokenCounter`. Every measurement is labeled `exact` or `estimate`; the builder does not silently substitute another tokenizer. The measured batch is the serialized host input, including the per-batch QA request, full QA-01 context pack, instructions, requirements, evidence, source references, retrieval metadata, and warnings. Targeted revisions reuse the same immutable context revision and report selected scenarios and feedback to the host agent; no server model call occurs.

`reserved_output_tokens` is reserved independently for every batch for the calling agent's response. `max_input_tokens_per_run` caps the aggregate host input across all batches. The QA-14 budget wrapper reports input, configured output reserve, and context totals separately. MCP response bytes are not packed into the model budget; the MCP transport independently bounds result pages.

Raw context packs are returned only through authorized, bounded `qa_result` context pages. Other MCP result sections project bounded metadata and never include the packs.

## Integration notes

The builder consumes normalized QA-01 values and does not invoke Jira, pull-request, retrieval, tokenizer, generation, persistence, or MCP providers. The default QA runtime calls it after collection and retrieval, persists the separate versioned batch manifest, and pauses at `awaiting_generation`. The calling agent reads the authorized batches, generates scenarios, and submits them to `qa_validate`. A blocked mandatory item stops the run before host generation; optional omissions and truncations remain visible in bounded summaries and reports.
