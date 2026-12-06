# Browser snapshot benchmark

Run the synthetic form-and-table benchmark with:

```sh
npm run browser:snapshot-benchmark
```

It serves a local customer form with a 40-row table and 80 row actions, captures raw, compact, and detailed responses, and reports serialized response bytes, estimated tokens, preprocessing duration, and element counts. Token estimates use the repository's existing conservative estimate of one token per four UTF-8 bytes. The deterministic compact-only interaction reports task completion and additional snapshot requests; it does not use an LLM.

## Results

The benchmark could not run in this checkout because the `tsx` executable is not installed (`sh: 1: tsx: command not found`). Rerun it after installing the locked Node dependencies and Playwright Chromium, then copy its JSON output here. The ticket's 50–80% reduction target remains unverified.

| Mode | Response bytes | Estimated tokens | Duration (ms) | Elements |
| --- | ---: | ---: | ---: | ---: |
| Raw | Not measured | Not measured | Not measured | Not measured |
| Compact | Not measured | Not measured | Not measured | Not measured |
| Detailed | Not measured | Not measured | Not measured | Not measured |

| Metric | Result |
| --- | ---: |
| Compact token reduction vs raw | Not measured |
| Simulated task completion | Not measured |
| Additional snapshot requests | Not measured |
