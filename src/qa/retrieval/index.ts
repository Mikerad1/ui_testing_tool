import {Buffer} from 'node:buffer';
import {createHash} from 'node:crypto';
import type Database from 'better-sqlite3';
import {
  ContextPackSchema,
  type ContextPack,
  type QaFailure,
  type QaPortResult,
  type QaProjectIdentity,
  type QaRetrievalWarning,
  type QaSourceType,
  type Requirement,
  type RetrievalPort,
  type SourceRef,
} from '../contracts/index.js';

const TOKEN_PATTERN = /[\p{L}\p{N}\p{M}]+/gu;
const MAX_INDEX_CHUNKS = 500;
const MAX_RESULTS = 50;
const MAX_WARNINGS = 100;

type SourceIdentity = Pick<SourceRef, 'source_id' | 'source_type' | 'revision'>;

/** A source-boundary excerpt supplied by a source adapter. */
export type QaRetrievalChunk = Readonly<{
  project: QaProjectIdentity;
  source_ref: SourceRef;
  content: string;
}>;

export type QaSourceProviderResult = Readonly<{
  chunks: readonly QaRetrievalChunk[];
  warnings?: readonly QaRetrievalWarning[];
}>;

/** Host adapters load source-boundary chunks without exposing network details here. */
export interface QaSourceProvider {
  load(input: { project: QaProjectIdentity; source_refs: readonly SourceRef[] }): Promise<QaPortResult<QaSourceProviderResult>>;
}

export type QaLexicalSearchInput = Readonly<{
  requirement_text: string;
  changed_symbols: readonly string[];
  limit: number;
}>;

export type QaLexicalMatch = Readonly<{
  chunk: QaRetrievalChunk;
  score: number;
  coverage: number;
  changed_symbol_matches: number;
  matched_tokens: readonly string[];
}>;

/** Index boundary used by the retriever. Implementations may be SQLite-backed or in-memory. */
export interface QaLexicalIndex {
  replace(chunks: readonly QaRetrievalChunk[]): void;
  search(input: QaLexicalSearchInput): readonly QaLexicalMatch[];
}

export type QaLexicalRetrieverOptions = Readonly<{
  max_results?: number;
  clock?: () => Date;
}>;

export function normalizeQaText(value: string): string {
  return value.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
}

function tokensOf(value: string): string[] {
  return normalizeQaText(value).match(TOKEN_PATTERN) ?? [];
}

function uniqueTokens(value: string): string[] {
  return [...new Set(tokensOf(value))];
}

function sourceRefKey(reference: SourceRef): string {
  return [reference.source_id, reference.source_type, reference.revision, reference.locator ?? ''].join('\u0000');
}

function sourceIdentityKey(reference: SourceRef): string {
  return [reference.source_id, reference.source_type].join('\u0000');
}

function sourceTypeRank(sourceType: QaSourceType): number {
  return {requirement: 0, implementation: 1, observed_evidence: 2, documentation: 3}[sourceType];
}

function utf8Compare(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'));
}

function compareSourceRefs(left: SourceRef, right: SourceRef): number {
  return utf8Compare(left.source_id, right.source_id)
    || sourceTypeRank(left.source_type) - sourceTypeRank(right.source_type)
    || utf8Compare(left.revision, right.revision)
    || utf8Compare(left.locator ?? '', right.locator ?? '');
}

function compareMatches(left: QaLexicalMatch, right: QaLexicalMatch): number {
  return right.score - left.score
    || right.coverage - left.coverage
    || right.changed_symbol_matches - left.changed_symbol_matches
    || sourceTypeRank(left.chunk.source_ref.source_type) - sourceTypeRank(right.chunk.source_ref.source_type)
    || compareSourceRefs(left.chunk.source_ref, right.chunk.source_ref)
    || utf8Compare(left.chunk.content, right.chunk.content);
}

function contentFingerprint(content: string): string {
  return createHash('sha256').update('qa11-excerpt\u0000v1\u0000').update(normalizeQaText(content)).digest('hex');
}

function punctuationShape(content: string): string {
  return normalizeQaText(content).replace(/[\p{L}\p{N}\p{M}\s]/gu, '');
}

function areNearDuplicates(left: string, right: string): boolean {
  const normalizedLeft = normalizeQaText(left);
  const normalizedRight = normalizeQaText(right);
  if (normalizedLeft === normalizedRight) return true;
  if (!normalizedLeft || !normalizedRight || punctuationShape(normalizedLeft) !== punctuationShape(normalizedRight)) return false;

  const leftTokens = new Set(tokensOf(normalizedLeft));
  const rightTokens = new Set(tokensOf(normalizedRight));
  if (!leftTokens.size || !rightTokens.size) return false;
  const shared = [...leftTokens].filter(token => rightTokens.has(token)).length;
  const symmetricDifference = leftTokens.size + rightTokens.size - (shared * 2);
  const jaccard = shared / (leftTokens.size + rightTokens.size - shared);
  const lengthRatio = Math.min(normalizedLeft.length, normalizedRight.length) / Math.max(normalizedLeft.length, normalizedRight.length);
  return symmetricDifference <= 1 && jaccard >= 0.95 && lengthRatio >= 0.95;
}

function queryTerms(input: QaLexicalSearchInput): string[] {
  return [...new Set([
    ...tokensOf(input.requirement_text),
    ...input.changed_symbols.flatMap(tokensOf),
  ])].slice(0, 128);
}

function rankChunks(
  chunks: readonly QaRetrievalChunk[],
  documentFrequency: ReadonlyMap<string, number>,
  input: QaLexicalSearchInput,
): QaLexicalMatch[] {
  const terms = queryTerms(input);
  if (!terms.length) return [];

  const matches: QaLexicalMatch[] = [];
  for (const chunk of chunks) {
    const normalized = normalizeQaText(chunk.content);
    const chunkTokens = tokensOf(normalized);
    const tokenCounts = new Map<string, number>();
    for (const token of chunkTokens) tokenCounts.set(token, (tokenCounts.get(token) ?? 0) + 1);
    const matchedTokens = terms.filter(term => tokenCounts.has(term));
    if (!matchedTokens.length) continue;

    let score = 0;
    for (const token of matchedTokens) {
      const inverseFrequency = 1_000_000 / ((documentFrequency.get(token) ?? 0) + 1);
      score += inverseFrequency * Math.min(3, tokenCounts.get(token) ?? 1);
    }
    const changedSymbolMatches = input.changed_symbols.filter(symbol => normalizeQaText(symbol) && normalized.includes(normalizeQaText(symbol))).length;
    matches.push({
      chunk,
      score,
      coverage: matchedTokens.length / terms.length,
      changed_symbol_matches: changedSymbolMatches,
      matched_tokens: matchedTokens,
    });
  }

  return matches.sort(compareMatches).slice(0, Math.min(Math.max(1, input.limit), MAX_RESULTS));
}

export class InMemoryQaLexicalIndex implements QaLexicalIndex {
  #chunks: QaRetrievalChunk[] = [];

  replace(chunks: readonly QaRetrievalChunk[]): void {
    this.#chunks = [...chunks].slice(0, MAX_INDEX_CHUNKS);
  }

  search(input: QaLexicalSearchInput): readonly QaLexicalMatch[] {
    const documentFrequency = new Map<string, number>();
    for (const chunk of this.#chunks) {
      for (const token of new Set(tokensOf(chunk.content))) documentFrequency.set(token, (documentFrequency.get(token) ?? 0) + 1);
    }
    return rankChunks(this.#chunks, documentFrequency, input);
  }
}

/** SQLite-backed QA index. The schema is isolated from the existing UMB memory tables. */
export class SqliteQaLexicalIndex implements QaLexicalIndex {
  readonly #database: Database.Database;

  constructor(database: Database.Database) {
    this.#database = database;
    this.#database.exec(`
      CREATE TABLE IF NOT EXISTS qa11_lexical_chunks (
        chunk_id TEXT PRIMARY KEY,
        chunk_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS qa11_lexical_tokens (
        chunk_id TEXT NOT NULL,
        token TEXT NOT NULL,
        PRIMARY KEY (chunk_id, token)
      );
      CREATE INDEX IF NOT EXISTS qa11_lexical_tokens_lookup ON qa11_lexical_tokens(token, chunk_id);
    `);
  }

  replace(chunks: readonly QaRetrievalChunk[]): void {
    const insertChunk = this.#database.prepare('INSERT INTO qa11_lexical_chunks(chunk_id, chunk_json) VALUES(?, ?)');
    const insertToken = this.#database.prepare('INSERT INTO qa11_lexical_tokens(chunk_id, token) VALUES(?, ?)');
    const replace = this.#database.transaction((items: readonly QaRetrievalChunk[]) => {
      this.#database.exec('DELETE FROM qa11_lexical_tokens; DELETE FROM qa11_lexical_chunks;');
      const seen = new Set<string>();
      for (const chunk of items.slice(0, MAX_INDEX_CHUNKS)) {
        const chunkId = contentFingerprint(`${sourceRefKey(chunk.source_ref)}\u0000${chunk.content}`);
        if (seen.has(chunkId)) continue;
        seen.add(chunkId);
        insertChunk.run(chunkId, JSON.stringify(chunk));
        for (const token of new Set(tokensOf(chunk.content))) insertToken.run(chunkId, token);
      }
    });
    replace(chunks);
  }

  search(input: QaLexicalSearchInput): readonly QaLexicalMatch[] {
    const terms = queryTerms(input);
    if (!terms.length) return [];
    const placeholders = terms.map(() => '?').join(',');
    const candidates = this.#database.prepare(`SELECT DISTINCT chunk_id FROM qa11_lexical_tokens WHERE token IN (${placeholders})`).all(...terms) as Array<{chunk_id: string}>;
    if (!candidates.length) return [];
    const candidatePlaceholders = candidates.map(() => '?').join(',');
    const chunks = this.#database.prepare(`SELECT chunk_json FROM qa11_lexical_chunks WHERE chunk_id IN (${candidatePlaceholders})`).all(...candidates.map(item => item.chunk_id))
      .map(row => JSON.parse((row as {chunk_json: string}).chunk_json) as QaRetrievalChunk);
    const frequencies = this.#database.prepare(`SELECT token, COUNT(*) AS document_frequency FROM qa11_lexical_tokens WHERE token IN (${placeholders}) GROUP BY token`).all(...terms) as Array<{token: string; document_frequency: number}>;
    return rankChunks(chunks, new Map(frequencies.map(item => [item.token, item.document_frequency])), input);
  }
}

export class InMemoryQaSourceProvider implements QaSourceProvider {
  readonly #chunks: readonly QaRetrievalChunk[];
  readonly #warnings: readonly QaRetrievalWarning[];

  constructor(chunks: readonly QaRetrievalChunk[], warnings: readonly QaRetrievalWarning[] = []) {
    this.#chunks = chunks;
    this.#warnings = warnings;
  }

  async load(input: { project: QaProjectIdentity; source_refs: readonly SourceRef[] }): Promise<QaPortResult<QaSourceProviderResult>> {
    const requested = new Map(input.source_refs.map(reference => [sourceIdentityKey(reference), reference]));
    const chunks = this.#chunks.filter(chunk => requested.has(sourceIdentityKey(chunk.source_ref)));
    const present = new Set(chunks.map(chunk => sourceIdentityKey(chunk.source_ref)));
    const missing = input.source_refs.filter(reference => !present.has(sourceIdentityKey(reference)));
    const warnings = [
      ...this.#warnings,
      ...missing.map(source_ref => ({code: 'source_missing' as const, message: `Source ${source_ref.source_id} was not available.`, source_ref})),
    ].slice(0, MAX_WARNINGS);
    return {ok: true, value: {chunks, ...(warnings.length ? {warnings} : {})}};
  }
}

type DedupeGroup = {
  representative: QaLexicalMatch;
  members: QaLexicalMatch[];
};

function deduplicate(matches: readonly QaLexicalMatch[]): DedupeGroup[] {
  const groups: DedupeGroup[] = [];
  for (const match of matches) {
    const group = groups.find(candidate => areNearDuplicates(candidate.representative.chunk.content, match.chunk.content));
    if (group) group.members.push(match);
    else groups.push({representative: match, members: [match]});
  }
  return groups;
}

function uniqueSourceRefs(references: readonly SourceRef[]): SourceRef[] {
  return [...new Map(references.map(reference => [sourceRefKey(reference), reference])).values()].sort(compareSourceRefs);
}

function retrievalFailure(code: QaFailure['code'], message: string, retryable: boolean): QaPortResult<never> {
  return {ok: false, error: {code, message, retryable, provider: 'retrieval'}};
}

function validateChunks(
  project: QaProjectIdentity,
  requested: readonly SourceRef[],
  chunks: readonly QaRetrievalChunk[],
): QaPortResult<null> {
  const requestedByIdentity = new Map(requested.map(reference => [sourceIdentityKey(reference), reference]));
  for (const chunk of chunks) {
    if (chunk.project.project_id !== project.project_id || chunk.project.environment_id !== project.environment_id) {
      return retrievalFailure('environment_mismatch', 'Retrieved source belongs to a different project or environment', false);
    }
    const expected = requestedByIdentity.get(sourceIdentityKey(chunk.source_ref));
    if (!expected) return retrievalFailure('invalid_reference', `Retrieved source ${chunk.source_ref.source_id} was not requested`, false);
    if (expected.revision !== chunk.source_ref.revision) {
      return retrievalFailure('stale_revision', `Retrieved source ${chunk.source_ref.source_id} has a stale revision`, false);
    }
  }
  return {ok: true, value: null};
}

function requirementText(requirements: readonly Requirement[]): string {
  return requirements.flatMap(requirement => [requirement.title, requirement.description, ...requirement.acceptance_criteria]).join(' ');
}

function selectionReasons(match: QaLexicalMatch, group: DedupeGroup): string[] {
  const reasons = ['matched_requirement_text', 'query_term_coverage'];
  if (match.changed_symbol_matches > 0) reasons.push('matched_changed_symbol');
  if (group.members.length > 1) reasons.push('merged_duplicate_provenance');
  return reasons;
}

export class QaLexicalRetriever implements RetrievalPort {
  readonly #sourceProvider: QaSourceProvider;
  readonly #index: QaLexicalIndex;
  readonly #maxResults: number;
  readonly #clock: () => Date;

  constructor(sourceProvider: QaSourceProvider, index: QaLexicalIndex, options: QaLexicalRetrieverOptions = {}) {
    this.#sourceProvider = sourceProvider;
    this.#index = index;
    this.#maxResults = Math.min(Math.max(1, options.max_results ?? MAX_RESULTS), MAX_RESULTS);
    this.#clock = options.clock ?? (() => new Date());
  }

  async retrieve(input: { project: QaProjectIdentity; requirements: readonly Requirement[]; source_refs: readonly SourceRef[]; changed_symbols?: readonly string[] }): Promise<QaPortResult<ContextPack>> {
    if (!input.requirements.length) return retrievalFailure('invalid_request', 'Retrieval requires at least one requirement', false);
    const loaded = await this.#sourceProvider.load({project: input.project, source_refs: input.source_refs});
    if (!loaded.ok) return loaded;
    const validation = validateChunks(input.project, input.source_refs, loaded.value.chunks);
    if (!validation.ok) return validation;

    this.#index.replace(loaded.value.chunks);
    const matches = this.#index.search({
      requirement_text: requirementText(input.requirements),
      changed_symbols: input.changed_symbols ?? [],
      limit: this.#maxResults,
    });
    const groups = deduplicate(matches);
    const recordedAt = this.#clock().toISOString();
    const evidence = groups.map(group => {
      const representative = group.representative;
      const fingerprint = contentFingerprint(representative.chunk.content);
      const evidenceId = `qa11-${fingerprint}`;
      const sourceRef: SourceRef = {
        source_id: evidenceId,
        source_type: 'observed_evidence',
        revision: `qa11:${fingerprint}`,
        locator: 'retrieval:lexical',
      };
      const provenanceRefs = [...new Map(group.members.map(match => [sourceRefKey(match.chunk.source_ref), match.chunk.source_ref])).values()]
        .sort(compareSourceRefs)
        .slice(0, 100);
      return {
        evidence_id: evidenceId,
        source_ref: sourceRef,
        content: representative.chunk.content,
        confidence: representative.coverage,
        score: representative.score,
        selection_reasons: selectionReasons(representative, group),
        provenance: {method: 'derived' as const, recorded_at: recordedAt, source_refs: provenanceRefs},
      };
    });
    const sourceRefs = uniqueSourceRefs(loaded.value.chunks.map(chunk => chunk.source_ref));
    const warnings = loaded.value.warnings?.slice(0, MAX_WARNINGS);
    const context = {
      project: input.project,
      created_at: recordedAt,
      requirements: [...input.requirements],
      evidence,
      source_refs: [...new Map([...input.source_refs, ...sourceRefs].map(reference => [sourceRefKey(reference), reference])).values()].sort(compareSourceRefs).slice(0, 500),
      confidence: evidence.length ? Math.max(...evidence.map(item => item.confidence)) : 0,
      provenance: {method: 'derived' as const, recorded_at: recordedAt, source_refs: sourceRefs.slice(0, 100)},
      ...(warnings?.length ? {warnings} : {}),
    };
    const parsed = ContextPackSchema.safeParse(context);
    if (!parsed.success) return retrievalFailure('internal_error', 'Retrieved context did not satisfy the QA-01 contract', false);
    return {ok: true, value: parsed.data};
  }
}
