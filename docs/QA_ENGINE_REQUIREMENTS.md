# QA-07 requirement extraction

`src/qa/requirements.ts` provides a deterministic parser for explicit acceptance criteria. It has no network or model dependency and does not change existing UMB behavior or MCP tools.

## Input and supported formats

Pass one or more text sources with a stable `source_id`, immutable `revision`, and `kind`:

- `description` sources recognize acceptance criteria sections labeled `Acceptance Criteria`, `Acceptance Tests`, `Acceptance Conditions`, `Criteria`, or `AC`. Markdown headings, bold headings, and inline `Label: value` fields are supported.
- `acceptance_criteria` sources are treated as explicit criteria fields. Use `field_id` for a stable structured-field locator such as a Jira custom field ID.
- Bullets, numbered lists, task checkboxes, paragraphs within a recognized section, and Gherkin `Scenario` blocks are extracted. Gherkin scenarios are explicit even when the description has no acceptance criteria heading.

Only recognized explicit sections, structured acceptance fields, and Gherkin create normalized requirements. Requirement-like text elsewhere in a description is surfaced as an `inferred` or `unknown` candidate with a warning; it does not become a requirement. Missing criteria return an empty requirement list plus an actionable warning.

## IDs, text, and source spans

Each extracted criterion has a stable ID derived from its source ID, structured field ID (or source kind), normalized text, and duplicate occurrence. Unicode compatibility forms, whitespace, inline emphasis, list markers, and case do not change the ID. Source revision and character offsets are deliberately excluded, so moving unchanged text within a revision does not change its ID. Repeated identical criteria remain separate and receive occurrence-specific IDs.

Criterion text is preserved verbatim after removing list/task markers and trimming outer whitespace. Source spans use zero-based, half-open UTF-16 offsets into the original supplied text. The QA-01-compatible `SourceRef.locator` records the source field and span as `field:<encoded-field-id>#chars=<start>:<end>` or `<source-kind>#chars=<start>:<end>`.

## Diagnostics and limits

Warnings identify missing or empty criteria, vague or incomplete criteria, unlabeled requirement-like candidates, possible numeric conflicts, and QA-01 v1 compatibility limits. Messages include an action to make the source more testable or resolve the ambiguity.

Conflict detection is intentionally conservative. It reports direct opposite-polarity statements, selected explicit opposite-state terms, and lower/upper numeric bounds that cannot both hold for the same subject and scope. Opposite bounds with different or unspecified units are warnings for clarification. Both source criteria remain in the result, linked by stable criterion IDs. The parser does not inspect implementation code or infer expected behavior from it.

The QA-01 v1 `Requirement` shape has a 1,000-character limit per criterion, and v1 `ContextPack` allows at most 250 requirements. Oversize criteria remain intact in QA-07 metadata but are not emitted as v1 requirements; the result includes a compatibility warning. Requirement arrays above 250 are retained with a downstream capacity warning so the context packer can handle them deliberately.

## Optional extraction adapter

`extractRequirements` is synchronous and deterministic. A caller may explicitly pass existing prose candidates to `classifyAmbiguousCandidates` with an injected `AmbiguousTextExtractor`. That adapter can only classify existing candidates as `inferred` or `unknown`; it cannot create requirements or change the QA-01 v1 records. No adapter is called by the default extraction path.

The parser imports the QA-01 v1 `Requirement` type and tests every emitted record with the shared `RequirementSchema`. The v1 contract has no fields for spans, candidate classifications, warnings, or conflicts, so those stay in the QA-07 result wrapper. Persisting or paging those diagnostics requires downstream contract plumbing; this ticket does not change the shared contracts.
