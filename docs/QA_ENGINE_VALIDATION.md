# QA-16 Scenario Validation

`src/qa/validation.ts` provides the local QA-16 validation seam for QA-01 scenario records.

## Responsibilities

- Render QA-01 `Scenario` records as deterministic Gherkin and parse them with the maintained Cucumber Gherkin parser.
- Preserve explicit `Given`, `When`, `Then`, `And`, and `But` keywords. Untyped steps map to `Given`, `When`, `And`, and `Then` by position; a one-step scenario is a `Then` assertion.
- Validate project identity, requirement references, evidence IDs, test type applicability, expected behavior metadata, and parser syntax.
- Group exact duplicates deterministically and optionally group near duplicates through an injected comparator.
- Return a local coverage matrix with independent generated, approved, executed, passing, and `NOT_RUN` lifecycle axes.
- Return bounded, targeted regeneration requests. QA-16 never invokes `GenerationPort`; the caller decides whether to execute a request.

## QA-15 integration boundary

QA-01 v1 intentionally does not contain QA-15 fields such as test type, expected behavior, tags, or evidence IDs. Callers should supply those fields through `Qa16ScenarioMetadataById`. Missing metadata fails closed for the affected scenario and creates targeted diagnostics; it never becomes passing coverage through inference.

The richer result is deliberately local. `coverage_report` projects only the unchanged QA-01 aggregate `CoverageReport`, so existing QA Engine consumers remain backward compatible.

## Example

```ts
const result = await validateQa16({
  project: context.project,
  context,
  scenarios,
  metadata: {
    'scenario-search': {
      test_type: 'functional',
      expected_behavior: { kind: 'visible', description: 'A result is visible.' },
      evidence_ids: ['evidence-1'],
    },
  },
  options: {
    approved_scenario_ids: ['scenario-search'],
    execution_outcomes: {
      'scenario-search': { state: 'passed' },
    },
  },
});
```

Approval never implies execution. A scenario without an approved selection or per-scenario execution outcome remains `NOT_RUN`, even when another aggregate run reports success.
