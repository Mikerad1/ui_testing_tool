# Studio runtime configuration

Open **Runtime config** in the Studio sidebar or **Navigate** menu. The **Runtime configuration** editor compares the validated configuration currently used by the selected project with the latest on-disk YAML. It never reads or returns `.env` contents. Environment-variable references are redacted, as are URL credentials and query strings. Pending settings remain visibly pending with the action needed to apply them.

## Apply points

| Apply point | Settings | Boundary |
| --- | --- | --- |
| Live | `project.name`; `browser.diagnostics.*`; `memory.persistent_learning_writes`; `memory.trust_yaml_seeds` | A compatible config candidate is validated as a whole, written atomically, then swapped synchronously for this project. Diagnostic capacity trims older events immediately and increments the dropped count. |
| Next run | `application_auth.*`; `security.high_risk`; `mcp_servers` | New workflow/sign-in calls use the updated values. Each active workflow keeps the policy it started with; its subsequent actions also honor newly added approval rules. A removed rule stays effective only for that already-running workflow. Enabled project MCP definitions are added only to new Codex app-server processes after local approval for the exact definition; existing sessions retain their captured MCP configuration. |
| Listener restart | `server.host`; `server.port`; `server.auth.*` | Studio never changes the listener address or authentication in place. Restart UMB to bind or authenticate with the configured values. |
| Process restart | Project identity/base URL; browser engine, headless/TLS/viewport/origin policy and snapshot redaction; coordination; artifact policy; memory database/environment/runtime/patterns; knowledge path; QA configuration; `version` | Current browser contexts and supporting services cannot be safely rebound in place. Studio saves these only as pending YAML and tells the operator to restart UMB. Snapshot-redaction changes specifically require a restart to invalidate old cursors and avoid mixing redaction rules across pages. |

The complete inventory is generated from the project config schema. Optional settings are shown even when unset; configured QA subsettings are listed by path. Values changed on disk through YAML publication remain pending until a deliberate apply or the listed restart boundary. When **Apply compatible settings** is used, it applies every compatible live/next-run value from the latest validated on-disk config, not just the toggle that prompted the click; restart-only values remain pending. Open Studio drafts block the operation so an unrelated unreviewed flow/knowledge draft cannot be published accidentally.

## Safe apply behavior

- Studio writes only the project config file for a runtime apply. It refuses to run while another Studio YAML draft is open rather than publishing flow or knowledge files accidentally.
- Writes are serialized per project, checked against the source revision, validated against the full config schema and project path policy, and atomically renamed into place.
- Only compatible live/next-run fields are swapped into the in-memory project config. Listener and process-restart settings remain unchanged in memory. An incompatible projection (for example, interactive auth paired with the still-running headless browser) is rejected without changing disk or memory.
- The apply is scoped to the selected project. Other projects and already-running browser contexts are not rebound.
- MCP configuration values are transport-typed and validated. Project entries use explicit executable/argument arrays or Streamable HTTP URLs with environment-variable references; secret values are never loaded into Studio. Project configuration alone cannot authorize execution: each enabled definition needs a local approval bound to the project root and exact definition hash. Disabling or changing a definition removes its prior approval. The local approval file stores only names and hashes and is written outside the project root.
- New Codex app-server processes receive project MCP settings through per-process Codex CLI config overrides. Lekola does not write global Codex settings. Project entries receive isolated names so they do not shadow inherited Codex entries. Explicit status checks query only a matching server in an already-running session; no check runs on page load.
- Config editing remains behind Studio's existing operator session and same-origin write checks. The MCP listener stays loopback-only; Studio does not open a new listener.

Future configuration controls (including #98's broader UI editing work) should use this same project-scoped, revision-checked apply endpoint and setting classifier rather than writing YAML or mutating `Config` directly. This preserves the validation, project isolation, redaction, and runtime/restart boundary rules.
