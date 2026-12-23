# Lekola Studio design review pack

This package is a review candidate for issue #230. The selected direction is **City Route Atlas**. Product-wide approval remains pending.

## Files

- [Product facts and constraints](../../PRODUCT.md)
- [Screen map and #235 migration boundary](screen-map.md)
- [Style and component guide](STYLE_GUIDE.md)
- [Editable OpenPencil source](lekola-studio.fig)
- [Clickable prototype](prototype.html)
- [Prototype logic](prototype.js), [styles](prototype.css), and [design tokens](tokens.css)
- [Lekola route mark](assets/lekola-mark.svg)
- [Direction concept card](../../.impeccable/mocks/decision/city-route-atlas.html)

The prototype uses synthetic sample content only. It does not connect to a provider, modify a repository, run browser traffic, or persist project data.

## Review exports

Exports are generated at 1440×900 and 390×844 with Impeccable’s first-viewport capture. Every recorded action check passes. Read each folder’s `desktop.png` and `mobile.png` pair.

The editable OpenPencil file contains 28 desktop artboards and a separate narrow-layout page with three focused artboards. Review the editor exports in [desktop PDF](exports/open-pencil/desktop-review.pdf) and [narrow PDF](exports/open-pencil/narrow-review.pdf).

| Screen | Export folder |
| --- | --- |
| Sessions | [sessions](exports/) |
| History | [history](exports/history/) |
| Knowledge · Flows | [knowledge](exports/knowledge/) |
| Knowledge · Recording | [recording](exports/knowledge/recording/) |
| Knowledge · Test flow | [test flow](exports/knowledge/test-flow/) |
| Knowledge · Screen discovery | [screen discovery](exports/knowledge/screen-discovery/) |
| Knowledge · Project knowledge | [project knowledge](exports/knowledge/project-knowledge/) |
| Knowledge · Learnings | [learnings](exports/knowledge/learnings/) |
| Settings · Runtime Config | [settings](exports/settings/) |
| Settings · Helper Status | [helper status](exports/settings/helper-status/) |
| Settings · Coordination | [coordination](exports/settings/coordination/) |
| Settings · Shared Instance | [shared instance](exports/settings/shared-instance/) |
| Settings · Import / export | [import and export](exports/settings/import-export/) |
| Settings · QA Policy | [QA policy](exports/settings/qa-policy/) |
| Settings · Desktop Tools | [desktop tools](exports/settings/desktop-tools/) |
| Dev workflow | [Dev](exports/workflow-dev/) |
| Test QA workflow | [Test QA](exports/workflow-test-qa/) |
| Security QA workflow | [Security QA](exports/workflow-security-qa/) |
| Project setup | [project setup](exports/project-setup/) |
| Project selection | [project selection](exports/project-selection/) |
| Launcher | [launcher](exports/launcher/) |
| Sign-in | [sign-in](exports/signin/) |
| Specialists, hooks, execution review, and POPIA checkpoint | [specialists](exports/specialists/) |

## Prototype entry points

Serve the repository directory over localhost and open `design/lekola-studio/prototype.html`; then use the four main sections. The query examples below load focused review states:

- `prototype.html?knowledge=Recording#knowledge`
- `prototype.html?knowledge=Test%20flow#knowledge`
- `prototype.html?knowledge=Screen%20discovery#knowledge`
- `prototype.html?knowledge=Project%20knowledge#knowledge`
- `prototype.html?knowledge=Learnings#knowledge`
- `prototype.html?setting=Helper%20Status#settings`
- `prototype.html?setting=Coordination#settings`
- `prototype.html?setting=Shared%20Instance#settings`
- `prototype.html?setting=Import%20%2F%20export#settings`
- `prototype.html?setting=QA%20Policy#settings`
- `prototype.html?setting=Desktop%20Tools#settings`
- `prototype.html?role=Dev#workflow`, `?role=Test%20QA#workflow`, or `?role=Security%20QA#workflow`

Connected paths cover launcher/sign-in/project selection/setup, role-aware session creation and grouping, session pause/interruption/resume, side-chat send/stop/failure/retry/handoff, all three workflows, consent versus transient results, browser recording, flow replay, screen-discovery permission, project knowledge migration, the seven Settings destinations, custom specialists/hooks, child execution review, and a human-reviewed POPIA checkpoint.

## Review limitations

The web prototype is simulated and does not connect to a provider, modify a repository, run browser traffic, or persist project data. The editable `.fig` file and review PDFs are design references, not production UI.

The existing [Studio design note](../../studio/DESIGN.md) still names Orienteering and remains unchanged pending product-owner visual approval. Issue #230 and dependent frontend issues remain behind the approval gate.
