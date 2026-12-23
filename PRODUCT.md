# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Developers, Test QA practitioners, and Security QA practitioners who work in project-scoped software delivery workflows. They need to configure a project and its repositories and environments, coordinate AI-assisted work, review evidence and decisions, and keep project data isolated. Product and engineering owners review the design baseline and approve changes before frontend implementation.

## Product Purpose

Lekola Studio is the planned evolution of UMB into a local-first, project-scoped workbench for development, Test QA, and Security QA. It brings role-aware sessions and workflows into one Studio while preserving UMB's existing browser testing, flow authoring, recording, screen discovery, QA, and knowledge capabilities. Success means each role can do its work in the correct project and environment, understand what an agent is doing, and review or resume work without losing existing project data or capabilities.

## Positioning

Lekola Studio combines provider-neutral, role-aware agent work with UMB's existing browser QA and project knowledge in one local-first workbench. It supports Codex, Copilot, and Claude Code through a shared harness, without requiring one provider or a mandatory remote service.

## Operating Context

The Studio is an Angular web interface hosted by the local UMB service and by the Tauri desktop app. Users select or create a project, configure a required development repository and optional QA repositories, choose Local, Development, QA, or UAT environments, and work through sessions, workflow approvals, execution, findings, history, and knowledge. Existing local projects and configured repositories are the source of truth. Design examples in this public repository use synthetic content and must be labelled as samples.

## Capabilities and Constraints

- Current UMB capabilities to preserve include Flows, Recording, Test flow, Screen discovery, Project knowledge, Learnings, Dev History, QA history and policy, coordination, shared-instance settings, and desktop tools.
- The Lekola Studio target adds provider-aware Dev, Test QA, and Security QA sessions, nested session groups, contextual side chat, independent project environments, and Development and Security QA workflows.
- Custom agents and workflow hooks are generic, user-defined configuration. New projects start with an empty agent registry and no hooks; a user creates or imports a definition and explicitly configures its scope, instructions, provider/model, skills and tools, knowledge revisions, permissions, contracts, budgets, version, hook conditions, review policy, and failure handling before it can run. Child execution is isolated and provider-neutral, with structured findings, evidence, uncertainty, usage, and recoverable lifecycle states; human gates run outside the model and only when configured. Samples in the design are user-created fixtures, never defaults.
- Test QA and Security QA results may use an optional QA repository. Missing repositories must not silently redirect artifacts to the development repository; persistence there needs explicit permission.
- Sessions and side chat remain project- and role-scoped. Side chat is read-only by default and requires an explicit reviewed handoff to affect primary-agent work.
- Keep exactly four main navigation sections: Sessions, History, Knowledge, and Settings. The Settings section contains Runtime Config, Helper Status, Coordination, Shared Instance, Import / export, QA Policy, and Desktop Tools. Repository and environment setup belongs in project setup or existing settings.
- The Knowledge screen design in this baseline covers existing Flows, Recording, Test flow, Screen discovery, Project knowledge, and Learnings. Coordinate the future Document Library, Retrieval, Technical Notebook, and Research Sources redesign with the separate #234/#235 work; retire legacy knowledge UI only after a safe reversible migration and export path.
- Backend contracts may proceed independently. New and changed frontend screens follow the approved design baseline. Keep CLI/MCP compatibility, project isolation, existing data, deep links, and working capabilities in scope.

## Brand Commitments

Use the name Lekola Studio for the new product identity. Preserve UMB compatibility and user data during migration. The new visual identity must be original and cohesive across Studio and the desktop launcher; the existing UMB Orienteering visual system is a historical reference, not the new visual authority.

## Evidence on Hand

- Existing Angular Studio source under `studio/src/` and its current project selector, sign-in, workflow shell, feature screens, and navigation IDs.
- Existing Tauri launcher source under `desktop/` and `src-tauri/`.
- Existing UMB example project and docs in this repository; these are public synthetic examples, not customer data.
- No private customer content, provider credentials, or production project screenshots are available for design use.

## Product Principles

1. Keep Dev, Test QA, and Security QA as equal roles in one workbench.
2. Make project, provider, role, environment, and evidence scope visible when they affect work.
3. Preserve existing UMB capabilities and data through a clear, reversible migration.
4. Make consequential actions and artifact persistence explicit and reviewable.
5. Keep local operation useful without requiring a specific provider or new external service.

## Accessibility & Inclusion

Support keyboard navigation, visible focus, readable contrast, labelled state and status, and desktop and narrow-window layouts. Colour must not carry status on its own.
