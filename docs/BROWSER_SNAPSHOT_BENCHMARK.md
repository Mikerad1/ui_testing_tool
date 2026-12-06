# Browser snapshot benchmark

Run the synthetic form-and-table benchmark with:

```sh
npm run browser:snapshot-benchmark
```

It serves a local customer form with a 40-row table and 80 row actions, captures raw, compact, and detailed responses, and reports serialized response bytes, estimated tokens, preprocessing duration, and element counts. Token estimates use the repository's existing conservative estimate of one token per four UTF-8 bytes. The deterministic compact-only interaction reports task completion and additional snapshot requests; it does not use an LLM.

## Results

Measured locally on 2026-12-06 with Node 24 and Playwright Chromium. This single synthetic run is reproducible with the command above; durations vary by machine and are not statistically averaged. Each mode requested up to 250 elements from the same 255-element fixture. Token counts are estimates from the repository's conservative UTF-8-byte counter, not model-reported usage.

| Mode | Response bytes | Estimated tokens | Duration (ms) | Elements |
| --- | ---: | ---: | ---: | ---: |
| Raw | 123,188 | 30,797 | 4,051.910 | 255 |
| Compact | 115,334 | 28,834 | 3,546.848 | 255 |
| Detailed | 115,598 | 28,900 | 3,754.930 | 255 |

| Metric | Result |
| --- | ---: |
| Compact token reduction vs raw | 6.37% |
| Simulated task completion | 100% (1/1) |
| Additional snapshot requests | 0 |

The measured reduction is below the ticket's 50–80% target for this fixture. Compact currently retains per-element IDs, selectors, context, state, and actions across a large table; this benchmark records the result rather than claiming the target was achieved. The simulated interaction completed from one compact snapshot without a detail or pagination request.
