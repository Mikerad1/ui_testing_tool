# Lekola Studio UI guide — City Route Atlas

Status: selected visual direction and review candidate. Product-wide approval is still pending.

## Direction

City Route Atlas treats the product as a field workbench. A route mark shows the path through scope, plan, execution, and review. The route motif appears in progress and evidence components; it does not replace text labels or status indicators. The visual language uses deep harbor ink, route green, warm paper, and restrained orange for alerts and active review points. Dev, Test QA, and Security QA share the same shell and visual weight.

The concept was selected through Impeccable concept review. Synthetic sample data is marked in the interface. Avoid copying real repository, customer, or provider content into future design examples.

## Tokens

| Token | Value | Use |
| --- | --- | --- |
| `--lk-ground` | `#f2f0e8` | Warm page ground |
| `--lk-surface` | `#fffefa` | Work surfaces and cards |
| `--lk-surface-soft` | `#e7eeea` | Quiet selected surfaces |
| `--lk-ink` | `#102d3a` | Main text, rail, primary action |
| `--lk-ink-secondary` | `#314d57` | Secondary copy |
| `--lk-muted` | `#536b71` | Supporting labels; pair with light surfaces |
| `--lk-line` | `#cfd9d4` | Borders and dividers |
| `--lk-route` | `#08745f` | Route line, selected progress, links |
| `--lk-alert` | `#94391f` | Alert text on `--lk-alert-soft` |
| `--lk-wait` | `#795900` | Waiting-state text on `--lk-wait-soft` |
| `--lk-ok` | `#176345` | Positive state text on `--lk-ok-soft` |
| `--lk-danger` | `#8a3028` | Error and destructive-action text |
| `--lk-focus` | `#8a3028` | Keyboard focus ring |

Do not communicate state by color alone. Pair color with a written state such as Running, Waiting, Ready, Needs setup, Interrupted, or Transient. Running is not the same as Ready. Permission and persistence states remain explicit in text and action labels.

## Type

- **Barlow Condensed 500–700:** page titles and short section titles. Use sentence case except for compact overline labels.
- **IBM Plex Sans:** body copy, navigation, controls, and tables.
- **IBM Plex Mono:** overlines, revisions, timestamps, and compact technical metadata.
- Body copy defaults to 14px with a 1.5 line height. Do not reduce essential interaction or status text below 10px. Allow user zoom and text enlargement without clipping.

Fonts are bundled for this review prototype. Barlow Condensed is credited to The Barlow Project Authors; IBM Plex Sans and IBM Plex Mono are credited to IBM Corp. The font files are distributed under SIL Open Font License 1.1. The corresponding license texts are in `fonts/licenses/`; keep the copyright notices and license with any redistribution. Sources: [Barlow Condensed OFL](https://github.com/google/fonts/blob/main/ofl/barlowcondensed/OFL.txt), [IBM Plex Sans OFL](https://github.com/google/fonts/blob/main/ofl/ibmplexsans/OFL.txt), and [IBM Plex Mono OFL](https://github.com/google/fonts/blob/main/ofl/ibmplexmono/OFL.txt).

## Layout and density

- Signed-in shell has exactly four main destinations: Sessions, History, Knowledge, Settings. Launcher, sign-in, and project selection are outside those four destinations.
- Desktop uses a fixed project rail, top context bar, and flexible work surface. Keep role, provider, project, and environment close to the work item they describe.
- At 1200px, reduce the session grid to grouped work and session list, then place detail below. At 900px, use a compact top rail and stack content. At 600px, keep primary shell and workflow navigation horizontally scrollable; wrap the Knowledge and Settings subnavigation so every destination is visible. Stack forms and preserve session progress and primary controls.
- Settings has exactly seven destinations: Runtime Config, Helper Status, Coordination, Shared Instance, Import / export, QA Policy, and Desktop Tools.
- Tables may scroll within their panel on narrow layouts. Do not shrink columns until their contents become unreadable.
- Use 8px spacing increments where possible. Cards use 6–15px corner radii; dense data surfaces use the smaller end.

## Components and behavior

- **Project rail and switcher:** keep active project and local service state visible. Sign-in and project selection remain separate launcher states.
- **Session groups and list:** preserve nested project groups, role/provider/environment metadata, search, selected-row state, and a needs-setup state. Creation requires a title, role, provider, group, and environment. Security QA defaults to source-only.
- **Session detail:** show lifecycle, progress, current work, project/worktree/revision context, and activity. Pause/resume is distinct from cancel. Cancel keeps a recoverable interrupted state.
- **Workflow roles:** Development, Test QA, and Security QA are peer tabs. Disabled workflow gates must block execution while preserving manual Dev work. Plan approval precedes execution.
- **Consent:** show the exact role, destination, branch/path, artifact types, and run-only scope. Declining leaves results transient. Commit, push, and publication require separate actions.
- **Side chat:** identify the separate thread and provider. Show included context and default read-only scope. Stop affects only the side reply. Handoff previews one selected message and asks before sending it to the primary session. Show provider errors and retry without changing the primary run.
- **Knowledge:** preserve Flows, Recording, Test flow, Screen discovery, Project knowledge, and Learnings. The #235 library, retrieval, notebook, and research-source screens remain outside this design; show a migration handoff and preserve existing data until a reversible path is approved.
- **Custom agents and hooks:** keep the entry inside the existing Runtime Config destination; do not add a Settings destination or main navigation section. Start with an empty registry and empty hook list. Expose user-defined scope, immutable version, provider, input/output contracts, knowledge revisions, skills, tool/read/write/network permissions, and run budgets. Hook event, conditions, agent selection, ordering, failure/retry, review policy, and override handling are configurable. Existing workflows run unchanged with no enabled hooks. Keep child-run evidence, citations, usage, uncertainty, failures, retry/cancel/resume, and configured human gates visible. Any sample agent is labelled user-created fixture data and is not installed.
- **Empty, loading, error, permission, unsaved, running, interrupted, and long-content states:** label the state, explain the effect, and offer a safe next action. Disabled controls explain the condition that makes them unavailable.

## Accessibility and contrast

- Keep semantic headings, landmarks, labelled inputs, table headers, native buttons, keyboard-operable tabs, and a skip link.
- Preserve visible focus at 3px with a 3px offset. Moving between main destinations places focus on that view's heading. Workflow tabs use arrow, Home, and End keys. Side chat traps focus while open and restores focus on close.
- Status is always conveyed in words in addition to color. Use reduced-motion preferences and maintain layouts at 320px CSS width.
- Measured text pairs in this palette: ink on ground 12.62:1; muted on surface 5.61:1; route link on white 7.94:1; alert on alert-soft 6.06:1; wait on warning-soft 6.50:1; danger on danger-soft 9.51:1; white on primary ink 14.40:1. All exceed WCAG AA for normal text. Recheck any future status color and surface combination.

## Review source

- Editable design: `lekola-studio.fig`, with 28 desktop and 7 narrow-layout artboards. Current review exports are [desktop](exports/open-pencil/desktop-review.pdf) and [narrow](exports/open-pencil/narrow-review.pdf) PDFs.
- Generic agent and hook review captures: first-viewport pairs are under `exports/agents-hooks/`, `exports/agent-builder/`, `exports/hook-draft/`, and `exports/agent-run/`. Full-page desktop and narrow captures are under the corresponding `*-full/` folders.
- The registry starts empty. The Review agent shown in the child-run preview is a clearly labelled user-created fixture and is not installed.
- Clickable source: `prototype.html`, `prototype.css`, `prototype.js`, `tokens.css`.
- The current `studio/DESIGN.md` still describes Orienteering. Refresh its visual authority to Lekola after product-owner approval, preserving the existing route and compatibility notes that remain relevant.
