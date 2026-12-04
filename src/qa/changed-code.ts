import {createHash} from 'node:crypto';

import {QaDiffFileStatusSchema, QaDiffImpactCategorySchema, QaDiffTruncationReasonSchema, SourceRefSchema} from './contracts/index.js';
import type {
  EvidenceChunk,
  SourceRef,
  QaBehaviorImpactSignal,
  QaChangedCodeAnalysis,
  QaDiffEvidenceStatus,
  QaDiffExclusion,
  QaDiffFile,
  QaDiffFileInput,
  QaDiffFileStatus,
  QaDiffHunk,
  QaDiffHunkInput,
  QaDiffImpactCategory,
  QaDiffLineRange,
  QaDiffMissingEvidenceCode,
  QaDiffSignalSource,
  QaDiffTruncationReason,
  QaDiffTruncationReport,
} from './contracts/index.js';

type DeepReadonly<T> = T extends (...args: never[]) => unknown ? T
  : T extends readonly (infer U)[] ? readonly DeepReadonly<U>[]
    : T extends object ? {readonly [K in keyof T]: DeepReadonly<T[K]>}
      : T;

export type DiffFileStatus = QaDiffFileStatus;
export type ImpactCategory = QaDiffImpactCategory;
export type SignalSource = QaDiffSignalSource;
export type EvidenceStatus = QaDiffEvidenceStatus;
export type DiffLineRange = QaDiffLineRange;

/** Normalized diff input supplied by a PR adapter or a local test double. */
export type ChangedCodeHunkInput = DeepReadonly<QaDiffHunkInput>;

export type ChangedCodeFileInput = DeepReadonly<QaDiffFileInput>;
export type ChangedCodeHunk = QaDiffHunk;
export type ChangedCodeFile = QaDiffFile;
export type BehaviorImpactSignal = QaBehaviorImpactSignal;
export type DiffExclusion = QaDiffExclusion;
export type DiffTruncationReason = QaDiffTruncationReason;
export type DiffTruncationReport = DeepReadonly<QaDiffTruncationReport>;

export interface LanguageParserImpact {
  category: ImpactCategory;
  summary?: string;
  confidence?: number;
}

/** Parser hooks inspect supplied diff text only; they never load or execute changed code. */
export interface LanguageParserHook {
  name: string;
  supports(path: string): boolean;
  analyze(input: {file: ChangedCodeFileInput; hunk: ChangedCodeHunk; content: string}): readonly LanguageParserImpact[];
}

export interface DiffChunkLimits {
  max_files: number;
  max_hunks: number;
  max_chunk_chars: number;
  max_total_chars: number;
  max_signals: number;
}

export type ChangedCodeAnalysis = DeepReadonly<QaChangedCodeAnalysis>;

export interface ChangedCodeOptions {
  limits?: Partial<DiffChunkLimits>;
  parser_hooks?: readonly LanguageParserHook[];
  /** Return a required, user-visible reason to exclude a file. No files are excluded by default. */
  exclude?: (file: ChangedCodeFileInput) => string | undefined;
  now?: () => string;
}

export class ChangedCodeInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ChangedCodeInputError';
  }
}

const defaultLimits: DiffChunkLimits = {
  max_files: 500,
  max_hunks: 2000,
  max_chunk_chars: 20_000,
  max_total_chars: 1_000_000,
  max_signals: 5_000,
};

const validStatuses = new Set<DiffFileStatus>(QaDiffFileStatusSchema.options);
const validCategories = new Set<ImpactCategory>(QaDiffImpactCategorySchema.options);
const maxInputTextChars = 1_000_000;

/**
 * Convert adapter-neutral changed files into bounded local evidence and advisory signals.
 * The returned EvidenceChunk objects intentionally use the existing QA-01 contract.
 */
export function analyzeChangedCode(
  files: readonly ChangedCodeFileInput[],
  options: ChangedCodeOptions = {},
): ChangedCodeAnalysis {
  const limits = resolveLimits(options.limits);
  const reasons = new Set<DiffTruncationReason>();
  const warnings: string[] = [];
  const evidenceChunks: EvidenceChunk[] = [];
  const signals: BehaviorImpactSignal[] = [];
  const exclusions: DiffExclusion[] = [];
  const normalizedFiles: ChangedCodeFile[] = [];
  const now = normalizeTimestamp(options.now?.() ?? new Date().toISOString());
  let remainingChars = limits.max_total_chars;

  files.forEach(validateFileInput);

  const filesToProcess = files.slice(0, limits.max_files);
  const omittedFiles = files.length - filesToProcess.length;
  if (omittedFiles > 0) reasons.add('max_files');
  let omittedHunks = files.slice(limits.max_files).reduce((total, file) => total + (file.hunks.length > 0 ? file.hunks.length : 1), 0);
  let processedHunks = 0;

  for (const file of filesToProcess) {
    const exclusionReason = getExclusionReason(file, options.exclude);
    if (exclusionReason) {
      exclusions.push({path: file.path, old_path: file.old_path, status: file.status, reason: exclusionReason});
    }

    const sourceHunks = file.hunks.length > 0 ? file.hunks : [{}];
    const hunkBudget = Math.max(0, limits.max_hunks - processedHunks);
    const hunksToProcess = sourceHunks.slice(0, hunkBudget);
    omittedHunks += sourceHunks.length - hunksToProcess.length;
    if (sourceHunks.length > hunksToProcess.length) reasons.add('max_hunks');
    processedHunks += hunksToProcess.length;

    const normalizedHunks: ChangedCodeHunk[] = [];
    for (const [hunkIndex, inputHunk] of hunksToProcess.entries()) {
      const hunkId = makeId('hunk', `${file.revision_id}:${file.path}:${file.old_path ?? ''}:${hunkIndex}`);
      const rawParts = extractContent(inputHunk);
      const isBinary = file.is_binary === true;
      const excluded = Boolean(exclusionReason);
      const inputMissingCode = inputHunk.missing_evidence_code ?? file.missing_evidence_code;
      const inputMissingReason = inputHunk.missing_evidence_reason ?? file.missing_evidence_reason;
      const contentAvailable = !isBinary && !excluded && !inputMissingCode && rawParts.evidenceText.length > 0;
      const providerContentTruncated = inputHunk.content_truncated === true || file.content_truncated === true;
      const providerTruncationReasons = [...(file.truncation_reasons ?? []), ...(inputHunk.truncation_reasons ?? [])];
      providerTruncationReasons.forEach(reason => reasons.add(reason));
      if (providerContentTruncated && providerTruncationReasons.length === 0) reasons.add('provider_content_limit');
      const hunk: ChangedCodeHunk = {
        hunk_id: hunkId,
        path: file.path,
        old_path: file.old_path,
        status: file.status,
        revision_id: file.revision_id,
        old_range: copyRange(inputHunk.old_range),
        new_range: copyRange(inputHunk.new_range),
        added_content: boundedText(rawParts.added, limits.max_chunk_chars),
        removed_content: boundedText(rawParts.removed, limits.max_chunk_chars),
        is_binary: isBinary,
        content_truncated: rawParts.truncated || providerContentTruncated,
      };

      if (rawParts.truncated) reasons.add('max_chunk_chars');

      const missingCode = excluded
        ? 'explicitly_excluded'
        : isBinary
          ? 'binary_file'
          : inputMissingCode ?? (!contentAvailable ? 'patch_unavailable' : remainingChars <= 0 ? 'diff_budget_exceeded' : undefined);
      const missingReason = excluded
        ? `explicitly_excluded:${exclusionReason}`
        : inputMissingCode
          ? inputMissingReason ?? inputMissingCode
          : missingCode;

      if (missingReason) {
        hunk.missing_evidence_code = missingCode ?? getMissingEvidenceCode(missingReason);
        hunk.missing_evidence_reason = missingReason;
        if (missingReason === 'diff_budget_exceeded') reasons.add('max_total_chars');
      } else {
        const evidenceText = boundedText(rawParts.evidenceText, Math.min(limits.max_chunk_chars, remainingChars));
        if (rawParts.evidenceText.length > limits.max_chunk_chars) reasons.add('max_chunk_chars');
        hunk.content_truncated ||= evidenceText.length < rawParts.evidenceText.length;
        if (hunk.content_truncated) reasons.add('max_total_chars');
        remainingChars -= evidenceText.length;
        const sourceRef = makeSourceRef(hunk);
        const evidence: EvidenceChunk = {
          evidence_id: makeId('evidence', hunk.hunk_id),
          source_ref: sourceRef,
          content: evidenceText,
          confidence: 1,
          provenance: {
            method: 'direct_observation',
            recorded_at: now,
            source_refs: [sourceRef],
          },
        };
        hunk.evidence_id = evidence.evidence_id;
        evidenceChunks.push(evidence);
      }

      normalizedHunks.push(hunk);
      appendSignals(signals, classifyHunk(file, hunk, rawParts.evidenceText, options.parser_hooks, warnings, reasons), limits.max_signals, reasons);
    }

    normalizedFiles.push({
      path: file.path,
      old_path: file.old_path,
      status: file.status,
      revision_id: file.revision_id,
      source_ref: file.source_ref,
      is_binary: file.is_binary === true,
      excluded_reason: exclusionReason,
      hunks: normalizedHunks,
    });
  }

  if (omittedHunks > 0) reasons.add('max_hunks');
  return {
    contract_version: 1,
    files: normalizedFiles,
    evidence_chunks: evidenceChunks,
    signals,
    exclusions,
    warnings,
    truncation: {
      truncated: reasons.size > 0,
      omitted_files: omittedFiles,
      omitted_hunks: omittedHunks,
      reasons: [...reasons],
    },
  };
}

function resolveLimits(input: Partial<DiffChunkLimits> | undefined): DiffChunkLimits {
  const limits = {...defaultLimits, ...input};
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isInteger(value) || value < 1) throw new ChangedCodeInputError(`Limit ${name} must be a positive integer`);
  }
  return limits;
}

function validateFileInput(file: ChangedCodeFileInput): void {
  validateText(file.path, 'path', 1024);
  if (file.old_path !== undefined) validateText(file.old_path, 'old_path', 1024);
  validateText(file.revision_id, 'revision_id', 256);
  if (!validStatuses.has(file.status)) throw new ChangedCodeInputError(`Unsupported diff status: ${String(file.status)}`);
  if (file.is_binary !== undefined && typeof file.is_binary !== 'boolean') throw new ChangedCodeInputError('is_binary must be a boolean');
  if (file.content_truncated !== undefined && typeof file.content_truncated !== 'boolean') throw new ChangedCodeInputError('content_truncated must be a boolean');
  validateMissingEvidence(file.missing_evidence_code, file.missing_evidence_reason);
  validateTruncationReasons(file.truncation_reasons);
  if (file.source_ref !== undefined) {
    const sourceRef = SourceRefSchema.safeParse(file.source_ref);
    if (!sourceRef.success || sourceRef.data.source_type !== 'implementation' || sourceRef.data.revision !== file.revision_id) {
      throw new ChangedCodeInputError('source_ref must identify the same implementation revision as the changed file');
    }
  }
  for (const hunk of file.hunks) {
    validateRange(hunk.old_range, 'old_range');
    validateRange(hunk.new_range, 'new_range');
    if (hunk.content_truncated !== undefined && typeof hunk.content_truncated !== 'boolean') throw new ChangedCodeInputError('hunk content_truncated must be a boolean');
    validateMissingEvidence(hunk.missing_evidence_code, hunk.missing_evidence_reason);
    validateTruncationReasons(hunk.truncation_reasons);
    for (const [name, value] of Object.entries({
      hunk_header: hunk.hunk_header,
      added_content: hunk.added_content,
      removed_content: hunk.removed_content,
      patch: hunk.patch,
    })) {
      if (value !== undefined) validateText(value, name, maxInputTextChars);
    }
  }
}

function validateMissingEvidence(code: string | undefined, reason: string | undefined): void {
  if ((code === undefined) !== (reason === undefined)) throw new ChangedCodeInputError('Missing-evidence details must accompany a missing-evidence code');
  if (reason !== undefined) validateText(reason, 'missing_evidence_reason', 1_024);
}

function validateTruncationReasons(reasons: readonly string[] | undefined): void {
  if (reasons === undefined) return;
  if (reasons.length > 20 || new Set(reasons).size !== reasons.length || reasons.some(reason => !QaDiffTruncationReasonSchema.options.includes(reason as DiffTruncationReason))) {
    throw new ChangedCodeInputError('truncation_reasons must contain at most 20 unique supported reasons');
  }
}

function validateRange(range: DiffLineRange | undefined, name: string): void {
  if (!range) return;
  if (!Number.isInteger(range.start) || range.start < 0 || !Number.isInteger(range.count) || range.count < 0) {
    throw new ChangedCodeInputError(`${name} must contain non-negative integer start and count values`);
  }
}

function validateText(value: string, name: string, maxLength: number): void {
  if (typeof value !== 'string' || value.length === 0) throw new ChangedCodeInputError(`${name} must be a non-empty string`);
  if (value.length > maxLength) throw new ChangedCodeInputError(`${name} exceeds the ${maxLength} character limit`);
  if (/[\u0000\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) throw new ChangedCodeInputError(`${name} contains control characters`);
}

function getExclusionReason(file: ChangedCodeFileInput, exclude: ChangedCodeOptions['exclude']): string | undefined {
  if (!exclude) return undefined;
  const reason = exclude(file);
  if (reason === undefined) return undefined;
  validateText(reason, 'exclusion reason', 500);
  return reason;
}

function extractContent(hunk: ChangedCodeHunkInput): {added: string; removed: string; evidenceText: string; truncated: boolean} {
  const patch = hunk.patch ?? '';
  const patchForParsing = patch.slice(0, maxInputTextChars);
  const parsed = parsePatchContent(patchForParsing);
  const added = boundedText(hunk.added_content ?? parsed.added, maxInputTextChars);
  const removed = boundedText(hunk.removed_content ?? parsed.removed, maxInputTextChars);
  const parts = [
    hunk.hunk_header ?? '',
    patchForParsing,
    `added:\n${added}`,
    `removed:\n${removed}`,
  ].filter(Boolean);
  const evidenceText = parts.join('\n');
  return {added, removed, evidenceText, truncated: patch.length > maxInputTextChars || evidenceText.length > maxInputTextChars};
}

function parsePatchContent(patch: string): {added: string; removed: string} {
  const added: string[] = [];
  const removed: string[] = [];
  for (const line of patch.split(/\r?\n/)) {
    if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@')) continue;
    if (line.startsWith('+')) added.push(line.slice(1));
    if (line.startsWith('-')) removed.push(line.slice(1));
  }
  return {added: added.join('\n'), removed: removed.join('\n')};
}

function classifyHunk(
  file: ChangedCodeFileInput,
  hunk: ChangedCodeHunk,
  evidenceText: string,
  parserHooks: readonly LanguageParserHook[] | undefined,
  warnings: string[],
  truncationReasons: Set<DiffTruncationReason>,
): BehaviorImpactSignal[] {
  const classifications = new Map<ImpactCategory, {source: SignalSource; summary?: string; confidence: number}>();
  for (const category of classifyPath(file.path, file.old_path, evidenceText)) {
    classifications.set(category, {source: category === 'unknown' ? 'content' : 'path', confidence: category === 'unknown' ? 0.4 : 0.8});
  }

  for (const parser of parserHooks ?? []) {
    let supported = false;
    try {
      supported = parser.supports(file.path);
    } catch {
      appendWarning(warnings, `Language parser ${parser.name} failed to select ${file.path}`, truncationReasons);
      continue;
    }
    if (!supported) continue;
    try {
      for (const impact of parser.analyze({file, hunk, content: evidenceText})) {
        if (!validCategories.has(impact.category)) {
          appendWarning(warnings, `Language parser ${parser.name} returned an unknown category for ${file.path}`, truncationReasons);
          continue;
        }
        classifications.set(impact.category, {
          source: 'language_parser',
          summary: impact.summary ? boundedText(impact.summary, 500) : undefined,
          confidence: clampConfidence(impact.confidence ?? 0.9),
        });
      }
    } catch {
      appendWarning(warnings, `Language parser ${parser.name} failed while inspecting ${file.path}`, truncationReasons);
    }
  }

  if (classifications.size === 0) classifications.set('unknown', {source: 'content', confidence: 0.4});
  const signalEvidenceStatus: EvidenceStatus = hunk.evidence_id ? 'available' : 'missing';
  return [...classifications.entries()].map(([category, classification]) => {
    const signalId = makeId('signal', `${hunk.hunk_id}:${category}`);
    const missingReason = signalEvidenceStatus === 'missing' ? hunk.missing_evidence_reason ?? 'patch_unavailable' : undefined;
    return {
      signal_id: signalId,
      category,
      summary: classification.summary || `Changed code may affect ${category} behavior; classification is advisory only.`,
      source: classification.source,
      hunk_id: hunk.hunk_id,
      advisory: true,
      evidence_status: signalEvidenceStatus,
      evidence_id: hunk.evidence_id,
      missing_evidence_code: signalEvidenceStatus === 'missing'
        ? hunk.missing_evidence_code ?? getMissingEvidenceCode(missingReason ?? 'patch_unavailable')
        : undefined,
      missing_evidence_reason: missingReason,
      confidence: classification.confidence,
    };
  });
}

function appendWarning(target: string[], warning: string, reasons: Set<DiffTruncationReason>): void {
  if (target.length >= 5_000) {
    reasons.add('max_warnings');
    return;
  }
  target.push(boundedText(warning, 500));
}

function classifyPath(path: string, oldPath: string | undefined, content: string): ImpactCategory[] {
  const pathText = `${path} ${oldPath ?? ''}`.toLowerCase().replaceAll('\\', '/');
  const contentText = content.toLowerCase();
  const categories = new Set<ImpactCategory>();
  if (/(^|\/)tests?(\/|\.|$)|(^|\/)__tests__\//.test(pathText) || /\.(test|spec)\.[a-z0-9]+$/.test(pathText)) categories.add('tests');
  if (/(^|\/)(components?|views?|pages?|ui|frontend|styles?)\//.test(pathText) || /\.(tsx|jsx|vue|svelte|css|scss)$/.test(pathText)) categories.add('ui');
  if (/(^|\/)(api|apis|routes?|controllers?|graphql|endpoints?)\//.test(pathText)) categories.add('api');
  if (/(auth|oauth|login|session|token|permission|rbac|security|csrf|secret)/.test(pathText) || /(authorize|access_token|csrf|jwt|permission|role)/.test(contentText)) {
    categories.add('auth');
    if (/(security|secret|csrf|permission|rbac)/.test(pathText) || /(csrf|permission|role|secret)/.test(contentText)) categories.add('security');
  }
  if (/(validation|validator|schema|sanitize|dto)/.test(pathText) || /(validate|invalid|required|sanitize|parse\()/.test(contentText)) categories.add('validation');
  if (/(^|\/)(db|database|databases|migrations?|models?|repositories|stores?)\//.test(pathText) || /\.(sql|prisma)$/.test(pathText) || /(alter table|insert into|transaction|database|repository)/.test(contentText)) categories.add('persistence');
  if (/(^|\/)(config|configs|\.github|\.aws)\//.test(pathText) || /(^|\/)(package|tsconfig|dockerfile|lock|\.env)[^/]*$/.test(pathText) || /\.(ya?ml|json|toml|ini)$/.test(pathText)) categories.add('config');
  return [...categories];
}

function appendSignals(
  target: BehaviorImpactSignal[],
  candidates: readonly BehaviorImpactSignal[],
  maxSignals: number,
  reasons: Set<DiffTruncationReason>,
): void {
  const remaining = maxSignals - target.length;
  target.push(...candidates.slice(0, Math.max(0, remaining)));
  if (candidates.length > Math.max(0, remaining)) reasons.add('max_signals');
}

function makeSourceRef(hunk: ChangedCodeHunk): SourceRef {
  return {
    source_id: makeId('diff-source', hunk.hunk_id),
    source_type: 'observed_evidence',
    revision: hunk.revision_id,
  };
}

function getMissingEvidenceCode(reason: string): QaDiffMissingEvidenceCode {
  if (reason.startsWith('explicitly_excluded:')) return 'explicitly_excluded';
  if (reason === 'binary_file') return 'binary_file';
  if (reason === 'diff_budget_exceeded') return 'diff_budget_exceeded';
  return 'patch_unavailable';
}

function makeId(prefix: string, value: string): string {
  const digest = createHash('sha256').update(value).digest('hex').slice(0, 24);
  return `${prefix}-${digest}`;
}

function copyRange(range: DiffLineRange | undefined): DiffLineRange | null {
  return range ? {start: range.start, count: range.count} : null;
}

function boundedText(value: string, maxLength: number): string {
  return value.slice(0, maxLength);
}

function normalizeTimestamp(value: string): string {
  if (Number.isNaN(Date.parse(value))) throw new ChangedCodeInputError('now must return an ISO timestamp');
  return new Date(value).toISOString();
}

function clampConfidence(value: number): number {
  if (!Number.isFinite(value)) return 0.5;
  return Math.max(0, Math.min(1, value));
}
