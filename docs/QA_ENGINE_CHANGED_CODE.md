# QA Engine changed-code analysis

QA-10 is a pure, dependency-injected transformation in `src/qa/changed-code.ts`. It accepts normalized pull-request file and hunk input from a provider or test double and returns bounded local changed-code records, QA-01 `EvidenceChunk` values, advisory behavior-impact signals, explicit exclusions, warnings, and a truncation report.

The module does not call Git, load repository files, execute changed code, register MCP tools, or persist state. Language parser hooks receive only the normalized hunk metadata and bounded text supplied by the caller. No files are excluded by default. A caller may exclude a generated or lockfile change only by returning a non-empty reason; the file remains visible in the result and its signals mark missing evidence.

Signals are informational. They identify possible UI, API, auth, validation, persistence, test, config, security, or unknown impact and always point to a hunk. Signals with unavailable evidence retain the hunk ID and an explicit reason such as `binary_file`, `patch_unavailable`, `diff_budget_exceeded`, or `explicitly_excluded:<reason>`. They do not create expected behavior, requirements, scenarios, or execution decisions.

The output reuses the existing QA-01 `EvidenceChunk` shape without changing QA-01 contracts. The structured hunk and signal fields needed by downstream adapters are tracked separately in the follow-up contract ticket because they do not fit the current v1 wire shapes.
