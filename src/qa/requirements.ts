import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Requirement as QaV1Requirement } from './contracts/index.js';

export interface RequirementTextSource {
  source_id: string;
  revision: string;
  kind: 'description' | 'acceptance_criteria';
  text: string;
  /** Stable field identifier for structured Jira fields, such as `customfield_12345`. */
  field_id?: string;
  /** Explicit scope shared by fields that describe the same behavior. */
  scope_id?: string;
}

export interface RequirementExtractionRequest {
  sources: readonly RequirementTextSource[];
}

export interface RequirementSourceSpan {
  source_id: string;
  revision: string;
  locator: string;
  /** Zero-based UTF-16 offset into the original source text, inclusive. */
  start: number;
  /** Zero-based UTF-16 offset into the original source text, exclusive. */
  end: number;
}

export interface ExplicitCriterion {
  criterion_id: string;
  requirement_id: string;
  classification: 'explicit';
  text: string;
  source_span: RequirementSourceSpan;
  scope_id: string;
}

export interface RequirementCandidate {
  criterion_id: string;
  classification: 'inferred' | 'unknown';
  text: string;
  source_span: RequirementSourceSpan;
  scope_id: string;
}

export type ExtractedCriterion = ExplicitCriterion | RequirementCandidate;

export type RequirementWarningCode =
  | 'missing_acceptance_criteria'
  | 'empty_acceptance_criteria_field'
  | 'ambiguous_criterion'
  | 'unlabeled_requirement_candidate'
  | 'incomplete_gherkin'
  | 'possible_conflict'
  | 'qa_contract_limit';

export interface RequirementExtractionWarning {
  warning_id: string;
  code: RequirementWarningCode;
  message: string;
  action: string;
  source_span?: RequirementSourceSpan;
  criterion_ids: string[];
}

export interface RequirementConflict {
  conflict_id: string;
  kind: 'opposite_polarity' | 'opposite_terms' | 'incompatible_bounds';
  criterion_ids: string[];
  message: string;
  scope_id: string;
}

export interface RequirementExtractionResult {
  requirements: QaV1Requirement[];
  criteria: ExtractedCriterion[];
  warnings: RequirementExtractionWarning[];
  conflicts: RequirementConflict[];
}

export interface AmbiguousTextExtractor {
  classify(input: {
    candidates: readonly RequirementCandidate[];
  }): Promise<readonly { criterion_id: string; classification: 'inferred' | 'unknown' }[]>;
}

const stableId = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const sourceSchema = z.object({
  source_id: stableId,
  revision: z.string().min(1).max(256),
  kind: z.enum(['description', 'acceptance_criteria']),
  text: z.string().max(100_000),
  field_id: z.string().min(1).max(256).optional(),
  scope_id: stableId.optional(),
}).strict();
const requestSchema = z.object({ sources: z.array(sourceSchema).max(20) }).strict();

const MAX_QA_V1_CRITERION_LENGTH = 1000;
const MAX_QA_V1_CONTEXT_REQUIREMENTS = 250;
const ACCEPTANCE_LABELS = new Set([
  'acceptance criteria',
  'acceptance tests',
  'acceptance conditions',
  'criteria',
  'ac',
]);
const NON_ACCEPTANCE_SECTION_LABELS = new Set([
  'background', 'context', 'definition of done', 'dependencies', 'description', 'details',
  'goal', 'implementation', 'notes', 'priority', 'requirements', 'scope', 'summary',
]);
const VAGUE_LANGUAGE = /\b(?:as expected|appropriately|properly|quick(?:ly)?|soon|user[- ]friendly|etc\.?|and so on|tbd|tbc|maybe|somehow)\b|\?{2,}/i;
const NORMATIVE_LANGUAGE = /\b(?:must|shall|should|required|requires|need to|needs to|will|cannot|can't|must not|should not)\b/i;

interface SourceLine {
  start: number;
  end: number;
  text: string;
  number: number;
}

interface Header {
  label: string;
  level: number;
  inlineValueStart?: number;
}

interface RawCriterion {
  text: string;
  start: number;
  end: number;
  malformedGherkin?: boolean;
}

type InternalCriterion = ExplicitCriterion;

interface BoundClaim {
  subject: string;
  unit: string;
  direction: 'lower' | 'upper';
  value: number;
  exclusive: boolean;
  criterion_id: string;
  scope_id: string;
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 32);
}

function normalizeIdentityText(value: string): string {
  return value.normalize('NFKC')
    .replace(/\*\*(.*?)\*\*/g, '$1')
    .replace(/__(.*?)__/g, '$1')
    .replace(/~~(.*?)~~/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\s+/gu, ' ')
    .trim()
    .toLocaleLowerCase('en-US');
}

function makeIdentityId(prefix: 'req' | 'candidate', source: RequirementTextSource, text: string, occurrence: number): string {
  const sourceKey = source.field_id ?? source.kind;
  return `${prefix}:${digest(`${source.source_id}\0${sourceKey}\0${normalizeIdentityText(text)}\0${occurrence}`)}`;
}

function splitLines(text: string): SourceLine[] {
  const lines: SourceLine[] = [];
  let start = 0;
  let number = 0;
  while (start < text.length) {
    const newline = text.indexOf('\n', start);
    const rawEnd = newline < 0 ? text.length : newline;
    const end = rawEnd > start && text[rawEnd - 1] === '\r' ? rawEnd - 1 : rawEnd;
    lines.push({ start, end, text: text.slice(start, end), number });
    number += 1;
    start = newline < 0 ? text.length : newline + 1;
  }
  if (text.length === 0) return [];
  return lines;
}

function normalizeHeaderLabel(value: string): string {
  return value.replace(/[*_`]/g, '').replace(/\s+/g, ' ').trim().toLocaleLowerCase('en-US');
}

function parseHeader(line: SourceLine): Header | undefined {
  const markdown = line.text.match(/^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/);
  const bold = line.text.match(/^\s{0,3}(\*\*|__)(.+?)\1\s*(.*?)\s*$/);
  const raw = markdown?.[2] ?? bold?.[2];
  if (raw !== undefined) {
    const boldSuffix = markdown ? '' : bold?.[3] ?? '';
    const match = raw.match(/^(.+?)\s*:\s*(.*?)\s*$/);
    if (match) {
      const innerValue = match[2] ?? '';
      const value = innerValue || boldSuffix.replace(/^:\s*/, '');
      const colon = line.text.indexOf(':');
      const boldValue = boldSuffix.replace(/^\s*:\s*/, '');
      const inlineValueStart = bold && !markdown && !innerValue && boldSuffix
        ? line.start + line.text.lastIndexOf(boldValue)
        : line.start + colon + 1 + (line.text.slice(colon + 1).length - line.text.slice(colon + 1).trimStart().length);
      return {
        label: normalizeHeaderLabel(match[1] ?? ''),
        level: markdown?.[1]?.length ?? 0,
        ...(value ? { inlineValueStart } : {}),
      };
    }
    if (bold && !markdown && boldSuffix.trim()) {
      const suffix = boldSuffix.trimStart();
      if (suffix.startsWith(':')) {
        const value = suffix.slice(1).trimStart();
        if (value) {
          const suffixStart = line.text.lastIndexOf(boldSuffix);
          const whitespace = boldSuffix.length - boldSuffix.trimStart().length;
          const afterColon = suffix.slice(1);
          const leadingValue = afterColon.length - afterColon.trimStart().length;
          return { label: normalizeHeaderLabel(raw), level: 0, inlineValueStart: line.start + suffixStart + whitespace + 1 + leadingValue };
        }
      }
    }
    return { label: normalizeHeaderLabel(raw), level: markdown?.[1]?.length ?? 0 };
  }

  const field = line.text.match(/^\s{0,3}(?:\*\*)?([^:#*]+?)(?:\*\*)?\s*:\s*(.*?)\s*$/);
  if (!field) return undefined;
  const fieldName = normalizeHeaderLabel(field[1] ?? '');
  if (/^(?:feature|rule|background|scenario|scenario outline|examples)$/.test(fieldName)) return undefined;
  const colon = line.text.indexOf(':');
  const afterColon = line.text.slice(colon + 1);
  const leading = afterColon.length - afterColon.trimStart().length;
  const value = field[2] ?? '';
  return {
    label: fieldName,
    level: 0,
    ...(value ? { inlineValueStart: line.start + colon + 1 + leading } : {}),
  };
}

function isAcceptanceHeader(header: Header | undefined): boolean {
  return header !== undefined && ACCEPTANCE_LABELS.has(header.label.replace(/:$/, ''));
}

function isStyledHeading(line: SourceLine): boolean {
  return /^\s{0,3}#{1,6}\s/.test(line.text) || /^\s{0,3}(\*\*|__).*?\1\s*$/.test(line.text);
}

function endsAcceptanceSection(line: SourceLine, header: Header | undefined, activeLevel: number): boolean {
  if (!header || isAcceptanceHeader(header)) return false;
  if (isStyledHeading(line)) return header.level === 0 || activeLevel === 0 || header.level <= activeLevel;
  return NON_ACCEPTANCE_SECTION_LABELS.has(header.label);
}

function isListItem(line: SourceLine): { contentStart: number } | undefined {
  const match = line.text.match(/^\s*(?:[-*+]\s+|\d+[.)]\s+)(?:\[[ xX]\]\s*)?/);
  if (!match) return undefined;
  return { contentStart: line.start + match[0].length };
}

function stripListMarker(source: string, start: number, end: number): { start: number; end: number } {
  const raw = source.slice(start, end);
  const match = raw.match(/^\s*(?:[-*+]\s+|\d+[.)]\s+)(?:\[[ xX]\]\s*)?/);
  return match ? { start: start + match[0].length, end } : { start, end };
}

function trimSpan(source: string, start: number, end: number): { start: number; end: number; text: string } | undefined {
  while (start < end && /\s/u.test(source[start] ?? '')) start += 1;
  while (end > start && /\s/u.test(source[end - 1] ?? '')) end -= 1;
  if (start >= end) return undefined;
  return { start, end, text: source.slice(start, end) };
}

function isScenarioLine(line: SourceLine): boolean {
  return /^\s*Scenario(?:\s+Outline)?\s*:/i.test(line.text);
}

function isGherkinStep(line: SourceLine): boolean {
  return /^\s*(?:Given|When|Then|And|But)\b/i.test(line.text);
}

function isGherkinBoundary(line: SourceLine): boolean {
  return /^\s*(?:Feature|Rule|Background)\s*:/i.test(line.text) || /^\s{0,3}#{1,6}\s/.test(line.text);
}

function isGherkinContainer(line: SourceLine): boolean {
  return /^\s*(?:Feature|Rule|Background|Examples)\s*:/i.test(line.text);
}

function getScenario(sourceText: string, lines: SourceLine[], startIndex: number, endIndex: number): { raw: RawCriterion; nextIndex: number } {
  let lastNonBlank = startIndex;
  let hasGiven = false;
  let hasWhen = false;
  let hasThen = false;
  let cursor = startIndex;
  for (; cursor < endIndex; cursor += 1) {
    const line = lines[cursor]!;
    if (cursor > startIndex && (isScenarioLine(line) || isGherkinBoundary(line))) break;
    if (cursor > startIndex && !line.text.trim() && cursor + 1 < endIndex) {
      const next = lines[cursor + 1]!;
      if (next.text.trim() && !isGherkinStep(next) && !/^\s*(?:Examples|Scenario|Scenario Outline)\s*:/i.test(next.text) && !/^\s*\|/.test(next.text)) break;
    }
    if (line.text.trim()) lastNonBlank = cursor;
    if (/^\s*Given\b/i.test(line.text)) hasGiven = true;
    if (/^\s*When\b/i.test(line.text)) hasWhen = true;
    if (/^\s*Then\b/i.test(line.text)) hasThen = true;
  }
  const first = lines[startIndex]!;
  const last = lines[lastNonBlank]!;
  const raw = trimSpan(sourceText, first.start, last.end);
  return {
    raw: {
      text: raw?.text ?? first.text.trim(),
      start: raw?.start ?? first.start,
      end: raw?.end ?? first.end,
      malformedGherkin: !(hasGiven && hasWhen && hasThen),
    },
    nextIndex: cursor,
  };
}
function rawRange(lines: SourceLine[], startIndex: number, endIndex: number): { start: number; end: number } {
  const first = lines[startIndex]!;
  const last = lines[endIndex]!;
  return { start: first.start, end: last.end };
}

function parseExplicitRegion(source: RequirementTextSource, lines: SourceLine[], startIndex: number, endIndex: number): RawCriterion[] {
  const rawCriteria: RawCriterion[] = [];
  let cursor = startIndex;
  while (cursor < endIndex) {
    const line = lines[cursor]!;
    const header = parseHeader(line);
    if (isGherkinContainer(line)) {
      cursor += 1;
      continue;
    }
    if (!line.text.trim() || (header && !isAcceptanceHeader(header) && isStyledHeading(line))) {
      cursor += 1;
      continue;
    }
    if (isScenarioLine(line)) {
      const scenario = getScenario(source.text, lines, cursor, endIndex);
      rawCriteria.push(scenario.raw);
      cursor = Math.max(scenario.nextIndex, cursor + 1);
      continue;
    }
    if (isGherkinStep(line)) {
      const firstIndex = cursor;
      let lastIndex = cursor;
      let hasThen = false;
      while (cursor < endIndex) {
        const stepLine = lines[cursor]!;
        if (isGherkinStep(stepLine)) {
          lastIndex = cursor;
          if (/^\s*Then\b/i.test(stepLine.text)) hasThen = true;
          cursor += 1;
          continue;
        }
        if (stepLine.text.trim() === '' || /^\s*\|/.test(stepLine.text)) {
          if (stepLine.text.trim() !== '') lastIndex = cursor;
          cursor += 1;
          continue;
        }
        break;
      }
      const range = rawRange(lines, firstIndex, lastIndex);
      const trimmed = trimSpan(source.text, range.start, range.end);
      if (trimmed) rawCriteria.push({ ...trimmed, malformedGherkin: !hasThen });
      continue;
    }
    const list = isListItem(line);
    if (list) {
      const firstIndex = cursor;
      let lastIndex = cursor;
      cursor += 1;
      while (cursor < endIndex) {
        const next = lines[cursor]!;
        if (!next.text.trim() || isListItem(next) || isScenarioLine(next) || isGherkinStep(next) || parseHeader(next)) break;
        if (next.text.match(/^\s{2,}\S/)) lastIndex = cursor;
        else break;
        cursor += 1;
      }
      const first = lines[firstIndex]!;
      const last = lines[lastIndex]!;
      const contentStart = isListItem(first)?.contentStart ?? first.start;
      const trimmed = trimSpan(source.text, contentStart, last.end);
      if (trimmed) rawCriteria.push(trimmed);
      continue;
    }

    const firstIndex = cursor;
    let lastIndex = cursor;
    cursor += 1;
    while (cursor < endIndex) {
      const next = lines[cursor]!;
      if (!next.text.trim() || isListItem(next) || isScenarioLine(next) || isGherkinStep(next) || parseHeader(next)) break;
      lastIndex = cursor;
      cursor += 1;
    }
    const range = rawRange(lines, firstIndex, lastIndex);
    const trimmed = trimSpan(source.text, range.start, range.end);
    if (trimmed) rawCriteria.push(trimmed);
  }
  return rawCriteria;
}

function findExplicitCriteria(source: RequirementTextSource): { criteria: RawCriterion[]; claimedLines: Set<number> } {
  const lines = splitLines(source.text);
  const criteria: RawCriterion[] = [];
  const claimedLines = new Set<number>();
  if (source.kind === 'acceptance_criteria') {
    criteria.push(...parseExplicitRegion(source, lines, 0, lines.length));
    for (let i = 0; i < lines.length; i += 1) claimedLines.add(i);
    return { criteria, claimedLines };
  }

  for (let index = 0; index < lines.length; index += 1) {
    const header = parseHeader(lines[index]!);
    if (!isAcceptanceHeader(header)) continue;
    let endIndex = index + 1;
    while (endIndex < lines.length) {
      const nextHeader = parseHeader(lines[endIndex]!);
      if (endsAcceptanceSection(lines[endIndex]!, nextHeader, header!.level)) break;
      endIndex += 1;
    }
    if (header?.inlineValueStart !== undefined) {
      const line = lines[index]!;
      const adjusted = stripListMarker(source.text, header.inlineValueStart, line.end);
      const inline = trimSpan(source.text, adjusted.start, adjusted.end);
      if (inline) criteria.push(inline);
    }
    criteria.push(...parseExplicitRegion(source, lines, index + 1, endIndex));
    for (let lineNumber = index; lineNumber < endIndex; lineNumber += 1) claimedLines.add(lineNumber);
    index = endIndex - 1;
  }

  // Gherkin scenarios are explicit requirements even when the description omits an acceptance heading.
  for (let index = 0; index < lines.length;) {
    if (claimedLines.has(index)) {
      index += 1;
      continue;
    }
    const line = lines[index]!;
    if (isScenarioLine(line)) {
      const scenario = getScenario(source.text, lines, index, lines.length);
      criteria.push(scenario.raw);
      for (let lineNumber = index; lineNumber < scenario.nextIndex; lineNumber += 1) claimedLines.add(lineNumber);
      index = Math.max(scenario.nextIndex, index + 1);
      continue;
    }
    if (isGherkinStep(line)) {
      const firstIndex = index;
      let lastIndex = index;
      let hasThen = false;
      while (index < lines.length && !claimedLines.has(index)) {
        const stepLine = lines[index]!;
        if (isGherkinStep(stepLine)) {
          lastIndex = index;
          if (/^\s*Then\b/i.test(stepLine.text)) hasThen = true;
          index += 1;
        } else if (!stepLine.text.trim() || /^\s*\|/.test(stepLine.text)) {
          if (stepLine.text.trim()) lastIndex = index;
          index += 1;
        } else break;
      }
      const range = rawRange(lines, firstIndex, lastIndex);
      const raw = trimSpan(source.text, range.start, range.end);
      if (raw) criteria.push({ ...raw, malformedGherkin: !hasThen });
      for (let lineNumber = firstIndex; lineNumber <= lastIndex; lineNumber += 1) claimedLines.add(lineNumber);
      continue;
    }
    index += 1;
  }
  return { criteria, claimedLines };
}

function makeSpan(source: RequirementTextSource, start: number, end: number): RequirementSourceSpan {
  const anchor = source.field_id ? `field:${encodeURIComponent(source.field_id)}` : source.kind;
  const locator = `${anchor}#chars=${start}:${end}`;
  return { source_id: source.source_id, revision: source.revision, locator, start, end };
}

function sourceScope(source: RequirementTextSource): string {
  return source.scope_id ?? `${source.source_id}@${source.revision}`;
}

function makeWarning(
  code: RequirementWarningCode,
  message: string,
  action: string,
  criterionIds: string[] = [],
  span?: RequirementSourceSpan,
): RequirementExtractionWarning {
  const stableDetail = `${code}\0${span?.source_id ?? ''}\0${span?.revision ?? ''}\0${span?.locator ?? ''}\0${span?.start ?? ''}\0${span?.end ?? ''}\0${[...criterionIds].sort().join(',')}`;
  return {
    warning_id: `warning:${digest(stableDetail)}`,
    code,
    message,
    action,
    ...(span ? { source_span: span } : {}),
    criterion_ids: [...criterionIds].sort(),
  };
}

function titleFor(text: string): string {
  const firstLine = text.split(/\r?\n/, 1)[0]?.trim() ?? '';
  return firstLine.slice(0, 300) || 'Acceptance criterion';
}

function vaguePhrase(text: string): string | undefined {
  return text.match(VAGUE_LANGUAGE)?.[0];
}

function collectCandidates(source: RequirementTextSource, claimedLines: Set<number>): RawCriterion[] {
  if (source.kind !== 'description') return [];
  const lines = splitLines(source.text);
  const candidates: RawCriterion[] = [];
  for (const line of lines) {
    if (claimedLines.has(line.number) || !line.text.trim() || isGherkinContainer(line) || isScenarioLine(line) || isGherkinStep(line)) continue;
    const header = parseHeader(line);
    if (header && !isAcceptanceHeader(header) && header.inlineValueStart === undefined) continue;
    const list = isListItem(line);
    const start = header?.inlineValueStart ?? list?.contentStart ?? line.start;
    const adjusted = stripListMarker(source.text, start, line.end);
    const content = trimSpan(source.text, adjusted.start, adjusted.end);
    if (!content || (!NORMATIVE_LANGUAGE.test(content.text) && !vaguePhrase(content.text))) continue;
    candidates.push(content);
  }
  return candidates;
}

function normalizeModalText(text: string): string {
  return normalizeIdentityText(text)
    .replace(/\bcan't\b/g, 'can not')
    .replace(/\bcannot\b/g, 'can not')
    .replace(/\bwon't\b/g, 'will not')
    .replace(/\bdoesn't\b/g, 'does not')
    .replace(/\bisn't\b/g, 'is not')
    .replace(/\baren't\b/g, 'are not')
    .replace(/[.!?]+$/g, '')
    .trim();
}

function polarityClaim(text: string): { key: string; negative: boolean } | undefined {
  const normalized = normalizeModalText(text).replace(/^(?:given|when|then|and|but)\s+/, '');
  const match = normalized.match(/^(.*?)\s+(must|shall|should|can|may|will|is|are|does|do|has|have)\s+(not\s+)?(.+)$/);
  if (!match) return undefined;
  const subject = normalizeIdentityText(match[1] ?? '');
  const verb = match[2] ?? '';
  const rest = normalizeIdentityText(match[4] ?? '');
  if (!subject || !rest) return undefined;
  return { key: `${subject} ${verb} ${rest}`, negative: Boolean(match[3]) };
}

const OPPOSITE_WORD_PAIRS: Array<[string, string]> = [
  ['visible', 'hidden'], ['enabled', 'disabled'], ['allowed', 'disallowed'], ['allow', 'deny'],
  ['accept', 'reject'], ['accepted', 'rejected'], ['present', 'absent'], ['required', 'optional'],
  ['success', 'failure'], ['successful', 'unsuccessful'], ['always', 'never'],
];

function oppositeWordClaim(text: string): { key: string; side: 0 | 1 } | undefined {
  const normalized = normalizeModalText(text).replace(/^(?:given|when|then|and|but)\s+/, '');
  for (const [index, [left, right]] of OPPOSITE_WORD_PAIRS.entries()) {
    const leftMatch = new RegExp(`\\b${left}\\b`, 'i').exec(normalized);
    const rightMatch = new RegExp(`\\b${right}\\b`, 'i').exec(normalized);
    if (Boolean(leftMatch) === Boolean(rightMatch)) continue;
    const term = leftMatch ? left : right;
    const key = normalizeIdentityText(normalized.replace(new RegExp(`\\b${term}\\b`, 'i'), '<opposite>'));
    return { key: `${index}:${key}`, side: leftMatch ? 0 : 1 };
  }
  return undefined;
}

function parseBound(text: string, criterion: InternalCriterion): BoundClaim[] {
  const normalized = normalizeModalText(text).replace(/^(?:given|when|then|and|but)\s+/, '');
  const pattern = /\b(at least|minimum(?: of)?|no less than|greater than or equal to|>=|greater than|more than|>|at most|maximum(?: of)?|no more than|less than or equal to|<=|less than|<)\s*(\d+(?:\.\d+)?)\s*([a-z%]+)?/gi;
  const claims: BoundClaim[] = [];
  for (const match of normalized.matchAll(pattern)) {
    const operator = (match[1] ?? '').toLocaleLowerCase('en-US');
    const lower = /at least|minimum|no less than|greater than|more than|>=|greater than or equal to/.test(operator);
    const exclusive = /^(?:greater than|more than|>|less than|<)$/.test(operator);
    const subject = normalizeIdentityText(normalized.slice(0, match.index).replace(/\b(?:must|shall|should|be|is|are)\b/g, ' '));
    let unit = normalizeIdentityText(match[3] ?? '');
    if (unit.length > 3 && unit.endsWith('s')) unit = unit.slice(0, -1);
    if (!subject) continue;
    claims.push({
      subject,
      unit,
      direction: lower ? 'lower' : 'upper',
      value: Number(match[2]),
      exclusive,
      criterion_id: criterion.criterion_id,
      scope_id: criterion.scope_id,
    });
  }
  return claims;
}

function makeConflict(kind: RequirementConflict['kind'], members: InternalCriterion[], message: string): RequirementConflict {
  const ids = [...new Set(members.map(item => item.criterion_id))].sort();
  const scopeId = members[0]!.scope_id;
  return {
    conflict_id: `conflict:${digest(`${kind}\0${scopeId}\0${ids.join('\0')}`)}`,
    kind,
    criterion_ids: ids,
    message,
    scope_id: scopeId,
  };
}

function detectConflicts(criteria: InternalCriterion[]): { conflicts: RequirementConflict[]; warnings: RequirementExtractionWarning[] } {
  const conflicts = new Map<string, RequirementConflict>();
  const warnings = new Map<string, RequirementExtractionWarning>();
  const byId = new Map(criteria.map(criterion => [criterion.criterion_id, criterion]));
  const polarity = new Map<string, { positive: Set<string>; negative: Set<string> }>();
  const opposites = new Map<string, { left: Set<string>; right: Set<string> }>();
  const bounds: BoundClaim[] = [];

  for (const criterion of criteria) {
    const claim = polarityClaim(criterion.text);
    if (claim) {
      const key = `${criterion.scope_id}\0${claim.key}`;
      const bucket = polarity.get(key) ?? { positive: new Set<string>(), negative: new Set<string>() };
      bucket[claim.negative ? 'negative' : 'positive'].add(criterion.criterion_id);
      polarity.set(key, bucket);
    }
    const opposite = oppositeWordClaim(criterion.text);
    if (opposite) {
      const key = `${criterion.scope_id}\0${opposite.key}`;
      const bucket = opposites.get(key) ?? { left: new Set<string>(), right: new Set<string>() };
      bucket[opposite.side === 0 ? 'left' : 'right'].add(criterion.criterion_id);
      opposites.set(key, bucket);
    }
    bounds.push(...parseBound(criterion.text, criterion));
  }

  const recordGroup = (ids: Iterable<string>, kind: RequirementConflict['kind'], message: string) => {
    const members = [...new Set(ids)].map(id => byId.get(id)).filter((item): item is InternalCriterion => item !== undefined);
    if (members.length < 2) return;
    const conflict = makeConflict(kind, members, message);
    conflicts.set(conflict.conflict_id, conflict);
  };
  for (const bucket of polarity.values()) {
    if (bucket.positive.size && bucket.negative.size) {
      recordGroup([...bucket.positive, ...bucket.negative], 'opposite_polarity', 'These acceptance criteria state opposite requirements for the same subject and action. Clarify the intended behavior.');
    }
  }
  for (const bucket of opposites.values()) {
    if (bucket.left.size && bucket.right.size) {
      recordGroup([...bucket.left, ...bucket.right], 'opposite_terms', 'These acceptance criteria use directly opposite states for the same statement. Clarify the intended state.');
    }
  }

  const bySubject = new Map<string, BoundClaim[]>();
  for (const bound of bounds) {
    const key = `${bound.scope_id}\0${bound.subject}`;
    const bucket = bySubject.get(key) ?? [];
    bucket.push(bound);
    bySubject.set(key, bucket);
  }
  for (const bucket of bySubject.values()) {
    const lower = bucket.filter(item => item.direction === 'lower');
    const upper = bucket.filter(item => item.direction === 'upper');
    if (!lower.length || !upper.length) continue;
    const lowerUnits = new Set(lower.map(item => item.unit));
    const upperUnits = new Set(upper.map(item => item.unit));
    const sharedUnits = [...lowerUnits].filter(unit => upperUnits.has(unit));
    if (lowerUnits.size > 1 || upperUnits.size > 1 || [...lowerUnits][0] !== [...upperUnits][0]) {
      const warning = makeWarning(
        'possible_conflict',
        'These acceptance criteria use opposite numeric bounds with different or unspecified units.',
        'Specify matching units and confirm the intended lower and upper limits.',
        [...lower, ...upper].map(item => item.criterion_id),
      );
      warnings.set(warning.warning_id, warning);
    }
    for (const unit of sharedUnits) {
      const unitLower = lower.filter(item => item.unit === unit);
      const unitUpper = upper.filter(item => item.unit === unit);
      const strongestLower = unitLower.reduce((value, item) => Math.max(value, item.value), Number.NEGATIVE_INFINITY);
      const strongestUpper = unitUpper.reduce((value, item) => Math.min(value, item.value), Number.POSITIVE_INFINITY);
      const lowerExtremes = unitLower.filter(item => item.value === strongestLower);
      const upperExtremes = unitUpper.filter(item => item.value === strongestUpper);
      const exclusiveEqualBound = strongestLower === strongestUpper && (lowerExtremes.some(item => item.exclusive) || upperExtremes.some(item => item.exclusive));
      if (strongestLower > strongestUpper || exclusiveEqualBound) {
        recordGroup(
          [...lowerExtremes, ...upperExtremes].map(item => item.criterion_id),
          'incompatible_bounds',
          'These acceptance criteria have incompatible lower and upper bounds. Correct one of the limits.',
        );
      }
    }
  }
  return { conflicts: [...conflicts.values()], warnings: [...warnings.values()] };
}

function makeRequirement(source: RequirementTextSource, criterion: ExplicitCriterion): QaV1Requirement | undefined {
  if (criterion.text.length > MAX_QA_V1_CRITERION_LENGTH) return undefined;
  return {
    requirement_id: criterion.requirement_id,
    revision: source.revision,
    title: titleFor(criterion.text),
    description: '',
    acceptance_criteria: [criterion.text],
    source_refs: [{
      source_id: source.source_id,
      source_type: 'requirement',
      revision: source.revision,
      locator: criterion.source_span.locator,
    }],
  };
}

/**
 * Deterministically extracts explicit criteria. It does not invoke an LLM, adapter, or network service.
 * Description sources require a recognized acceptance heading or Gherkin; structured acceptance fields
 * are explicit by construction. Source spans use JS UTF-16 offsets into the supplied original text.
 */
export function extractRequirements(input: RequirementExtractionRequest): RequirementExtractionResult {
  const request = requestSchema.parse(input);
  const requirements: QaV1Requirement[] = [];
  const criteria: ExtractedCriterion[] = [];
  const internalExplicit: InternalCriterion[] = [];
  const warnings: RequirementExtractionWarning[] = [];
  const seenOccurrences = new Map<string, number>();
  let sawAcceptanceField = false;

  for (const source of request.sources) {
    if (source.kind === 'acceptance_criteria') sawAcceptanceField = true;
    const { criteria: rawCriteria, claimedLines } = findExplicitCriteria(source);
    const seenSpans = new Set<string>();
    for (const raw of rawCriteria) {
      const spanKey = `${raw.start}:${raw.end}`;
      if (seenSpans.has(spanKey)) continue;
      seenSpans.add(spanKey);
      const identity = `${source.source_id}\0${source.field_id ?? source.kind}\0${normalizeIdentityText(raw.text)}`;
      const occurrence = (seenOccurrences.get(identity) ?? 0) + 1;
      seenOccurrences.set(identity, occurrence);
      const requirementId = makeIdentityId('req', source, raw.text, occurrence);
      const span = makeSpan(source, raw.start, raw.end);
      const explicit: InternalCriterion = {
        criterion_id: requirementId,
        requirement_id: requirementId,
        classification: 'explicit',
        text: raw.text,
        source_span: span,
        scope_id: sourceScope(source),
      };
      internalExplicit.push(explicit);
      criteria.push(explicit);
      if (raw.malformedGherkin) {
        warnings.push(makeWarning(
          'incomplete_gherkin',
          'This Gherkin criterion is missing a Given, When, or Then step.',
          'Complete the scenario with a setup, action, and observable expected result.',
          [requirementId],
          span,
        ));
      }
      const vague = vaguePhrase(raw.text);
      if (vague) {
        warnings.push(makeWarning(
          'ambiguous_criterion',
          `This acceptance criterion contains vague language: “${vague}”.`,
          'Replace the vague phrase with a specific observable result or measurable threshold.',
          [requirementId],
          span,
        ));
      }
      const requirement = makeRequirement(source, explicit);
      if (requirement) requirements.push(requirement);
      else warnings.push(makeWarning(
        'qa_contract_limit',
        'This explicit criterion exceeds the QA-01 v1 1,000-character acceptance criterion limit; its full text is retained in QA-07 metadata.',
        'Shorten the criterion or arrange a shared-contract update before passing it to a QA-01 v1 provider.',
        [requirementId],
        span,
      ));
    }

    for (const raw of collectCandidates(source, claimedLines)) {
      const classification = vaguePhrase(raw.text) ? 'unknown' : 'inferred';
      const identity = `${source.source_id}\0${source.field_id ?? source.kind}\0${normalizeIdentityText(raw.text)}`;
      const occurrence = (seenOccurrences.get(identity) ?? 0) + 1;
      seenOccurrences.set(identity, occurrence);
      const candidate: RequirementCandidate = {
        criterion_id: makeIdentityId('candidate', source, raw.text, occurrence),
        classification,
        text: raw.text,
        source_span: makeSpan(source, raw.start, raw.end),
        scope_id: sourceScope(source),
      };
      criteria.push(candidate);
      warnings.push(makeWarning(
        'unlabeled_requirement_candidate',
        classification === 'inferred'
          ? 'This requirement-like statement is outside an explicit acceptance criteria section.'
          : 'This ambiguous statement is outside an explicit acceptance criteria section.',
        'Move it into acceptance criteria if it is intended as a testable requirement, or clarify that it is informational.',
        [candidate.criterion_id],
        candidate.source_span,
      ));
    }
  }

  if (sawAcceptanceField && request.sources.some(source => source.kind === 'acceptance_criteria' && !source.text.trim())) {
    for (const source of request.sources.filter(item => item.kind === 'acceptance_criteria' && !item.text.trim())) {
      const span = makeSpan(source, 0, 0);
      warnings.push(makeWarning(
        'empty_acceptance_criteria_field',
        'An acceptance criteria field is present but empty.',
        'Add explicit acceptance criteria or remove the empty field.',
        [],
        span,
      ));
    }
  }
  if (internalExplicit.length === 0) {
    warnings.push(makeWarning(
      'missing_acceptance_criteria',
      'No explicit acceptance criteria were found.',
      'Add an acceptance criteria section or structured field with observable criteria, or provide Gherkin scenarios with Given, When, and Then steps.',
    ));
  }

  if (requirements.length > MAX_QA_V1_CONTEXT_REQUIREMENTS) {
    warnings.push(makeWarning(
      'qa_contract_limit',
      `The extraction contains ${requirements.length} requirements, exceeding the QA-01 v1 ContextPack limit of ${MAX_QA_V1_CONTEXT_REQUIREMENTS}.`,
      'Split the ticket requirements across context packs or coordinate a shared-contract update before context assembly.',
      requirements.slice(MAX_QA_V1_CONTEXT_REQUIREMENTS).map(item => item.requirement_id),
    ));
  }

  const conflictResult = detectConflicts(internalExplicit);
  warnings.push(...conflictResult.warnings);
  return {
    requirements,
    criteria,
    warnings: [...new Map(warnings.map(warning => [warning.warning_id, warning])).values()],
    conflicts: conflictResult.conflicts,
  };
}

/**
 * Optional, explicitly invoked helper for an injected classifier. It may classify existing prose
 * candidates as inferred or unknown, but cannot add acceptance criteria or alter QA v1 requirements.
 */
export async function classifyAmbiguousCandidates(
  result: RequirementExtractionResult,
  extractor: AmbiguousTextExtractor,
): Promise<RequirementExtractionResult> {
  const candidates = result.criteria.filter((item): item is RequirementCandidate => item.classification !== 'explicit');
  if (candidates.length === 0) return result;
  const decisions = await extractor.classify({ candidates });
  const candidatesById = new Map(candidates.map(candidate => [candidate.criterion_id, candidate]));
  const classifications = new Map<string, 'inferred' | 'unknown'>();
  for (const decision of decisions) {
    if (!candidatesById.has(decision.criterion_id)) continue;
    classifications.set(decision.criterion_id, decision.classification);
  }
  return {
    ...result,
    criteria: result.criteria.map(item => item.classification === 'explicit'
      ? item
      : { ...item, classification: classifications.get(item.criterion_id) ?? item.classification }),
  };
}
