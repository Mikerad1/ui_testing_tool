---
name: UMB Studio
description: Calm field-guide clarity for project-scoped testing and workflow operations.
colors:
  field-paper: "#f6f7f3"
  canvas: "#f8f9f5"
  surface: "#ffffff"
  subtle: "#edf0e8"
  trail-ink: "#17211b"
  muted-ink: "#5e6961"
  divider: "#d8ddd5"
  control-border: "#898e85"
  route-violet: "#6429b5"
  route-violet-hover: "#502091"
  route-violet-pale: "#f0eaf8"
  info-blue: "#1f5b75"
  info-pale: "#e7f2f6"
  positive-green: "#176637"
  positive-pale: "#e8f4eb"
  warning-amber: "#874723"
  warning-pale: "#fbefe5"
  danger-red: "#992e28"
  danger-pale: "#fbeae7"
typography:
  display:
    fontFamily: '"Inter Variable", "IBM Plex Sans", sans-serif'
    fontSize: "clamp(27px, 3vw, 42px)"
    fontWeight: 760
    lineHeight: 1.12
    letterSpacing: "-0.025em"
  headline:
    fontFamily: '"IBM Plex Sans", sans-serif'
    fontSize: "clamp(23px, 2vw, 30px)"
    fontWeight: 720
    letterSpacing: "-0.025em"
  body:
    fontFamily: '"IBM Plex Sans", sans-serif'
    fontSize: "13px"
  label:
    fontFamily: '"IBM Plex Sans", sans-serif'
    fontSize: "12px"
    fontWeight: 650
rounded:
  xs: "5px"
  sm: "6px"
  md: "8px"
  pill: "999px"
spacing:
  xs: "4px"
  sm: "8px"
  md: "12px"
  lg: "16px"
components:
  button-primary:
    backgroundColor: "{colors.route-violet}"
    textColor: "#ffffff"
    rounded: "{rounded.sm}"
    padding: "6px 9px"
    height: "36px"
  button-primary-hover:
    backgroundColor: "{colors.route-violet-hover}"
  button-secondary:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.route-violet}"
    rounded: "{rounded.sm}"
    padding: "6px 9px"
    height: "36px"
  text-input:
    backgroundColor: "{colors.canvas}"
    textColor: "{colors.trail-ink}"
    rounded: "{rounded.xs}"
    padding: "6px 8px"
    height: "36px"
  surface-card:
    backgroundColor: "{colors.surface}"
    rounded: "{rounded.md}"
    padding: "12px"
  navigation-current:
    backgroundColor: "{colors.route-violet-pale}"
    textColor: "{colors.route-violet}"
    rounded: "{rounded.sm}"
    padding: "0 8px"
    height: "36px"
  status-positive:
    backgroundColor: "{colors.positive-pale}"
    textColor: "{colors.positive-green}"
    rounded: "{rounded.pill}"
    padding: "4px 8px"
---
# Design System: UMB Studio

## Overview

**Creative North Star: "Orienteering"**

Treat Studio as a field guide to a complex workspace: make the next action, current location, and project context easy to read at a glance. Clear labels, compact controls, and consistent navigation help operators move with confidence while keeping each action close to the object it affects. The committed `UMB-Orienteering-Design-System.fig` remains the visual authority; Page 1 defines the visual system, while Product flows describes journeys rather than a separate destination.

**Key Characteristics:**
- Calm, purposeful hierarchy with field-guide clarity.
- Project and workflow context stays visible as people move between tasks.
- Status labels and keyboard focus carry meaning before color does.

## Colors

A light paper and white working palette keeps the workspace readable; Route Violet marks the active path and primary action, while semantic colors support explicit status labels.

### Primary

- **Route Violet** (#6429b5): Primary action, active navigation, selected workflow nodes, and the visible focus ring. Its deeper hover value is #502091 and its pale wash is #f0eaf8.

### Neutral

- **Field Paper** (#f6f7f3): Main authenticated workbench ground.
- **Working Canvas** (#f8f9f5) and **White Surface** (#ffffff): Input and card surfaces with gentle separation from the paper.
- **Trail Ink** (#17211b) and **Quiet Ink** (#5e6961): Primary text and supporting text.
- **Map Line** (#d8ddd5) and **Control Border** (#898e85): Hairline structure and stronger control boundaries.

### Status

- **Information Blue** (#1f5b75) and its #e7f2f6 wash: Explanatory and informational state.
- **Waypoint Green** (#176637) and its #e8f4eb wash: Ready or positive status.
- **Caution Amber** (#874723) and its #fbefe5 wash: Unsaved, attention, or warning status.
- **Alert Red** (#992e28) and its #fbeae7 wash: Errors and destructive actions.

**The Status Leads Rule.** Status color supports a visible label and focus treatment; it never carries the only meaning.

## Typography

**Display / Body / Label Fonts:** Inter Variable for selected display and branded areas, with IBM Plex Sans as the app-wide family and fallback. The typography is compact and highly legible; short headings use firm weights, while secondary copy uses measured line-height and muted ink.

### Hierarchy

- **Display** (760, clamp(27px, 3vw, 42px), 1.12 line-height, -0.025em tracking): Sign-in promise and brand statement.
- **Headline** (720, clamp(23px, 2vw, 30px), -0.025em tracking): Authenticated page heading.
- **Title** (22px, -0.025em tracking): Configuration and section headings.
- **Body** (13px baseline; supporting descriptions commonly 12px): Forms, records, and operational copy.
- **Label** (12px, 650 weight; compact metadata often 10–11px): Field labels, state labels, and navigation groups.

## Layout

The shell stays fluid from the 320px minimum viewport. At 1160px and above it gives the navigation rail 184px and the remaining width to the active page; below that, navigation and content stack. Use the 8px base rhythm, with 12px panel insets and 16px outer shell breathing room. At wide widths, the Workflow Builder separates its project/step rail, canvas, and inspector; on narrow screens keep the ordered step list and inspector usable, with the canvas available as an additional view. Repository fields use two columns above 620px and stack below.

## Elevation & Depth

Build most hierarchy with white and pale tonal surfaces plus 1px borders. Menus float above their anchor with a soft shadow (0 6px 18px rgba(23, 33, 27, .16)); dialogs can use that same restrained lift so focus stays on the decision while the panel remains clearly bounded by a border.

**Shadow Vocabulary:** 0 6px 18px rgba(23, 33, 27, .16) for floating menus and decision dialogs.

## Shapes

Use an 8px radius for major panels, 5–6px for controls and compact action surfaces, and pill ends for status and locality badges. Fine 1px borders define cards and controls; reserve the 2px Route Violet outline for selected workflow nodes and the 2px focus outline for keyboard navigation.

## Components

Use the existing UI SDK Angular controls where they fit the established patterns, then apply the shared Studio tokens and local CSS states.

**Buttons — Direct and compact.** Primary actions use a filled Route Violet surface with white text; quiet actions stay white with a fine border and ink or violet text. Buttons are generally 36px high with 6px 9px padding; hover darkens the primary fill or shifts quiet surfaces to the subtle neutral. Focus has a 2px Route Violet outline with a 2px offset, and disabled controls use muted text and a subtle fill.

**Inputs — Calm working controls.** Inputs and selects use the canvas or white surface, a 1px control border, 5–6px corners, and 6px 8px padding. Keep labels directly above controls and helper copy below in muted ink; focus uses the same 2px violet outline.

**Cards — Bounded work surfaces.** Cards use white surfaces, 1px neutral lines, 8px corners, and 10–14px insets. Reserve pale fills for nested or selected areas so the page remains easy to scan.

**Navigation — A visible route.** Group Build, Knowledge, and Operate destinations in the signed-in shell. Keep action controls on the page they affect, and retain browser history and deep links. The active destination has a pale violet fill and stronger violet label; compact nav rows remain at least 36px tall, with mobile links at least 44px.

**Status chips — Text first.** Rounded badges pair explicit state text with a semantic pale background and matching foreground. Color remains secondary to the text label and visible focus.

**Menus and dialogs — Briefly lifted.** Menus and decision dialogs sit above their source content with a restrained shadow, clear border, and short, direct action labels. Destructive confirmation identifies what will be removed and shows the relevant dirty-work warning before a final action.

## Do's and Don'ts

### Do:

- **Do** use the shared Studio tokens for color and theme decisions.
- **Do** keep action controls on the screen they affect and preserve deep links and browser history.
- **Do** pair status color with readable labels and visible keyboard focus.
- **Do** keep project data scoped locally and use demo data only in fixtures.

### Don't:

- **Don't** make color carry status meaning on its own.
- **Don't** make the workflow canvas the only editing surface on narrow screens.
- **Don't** blur the draft and publish boundary.
