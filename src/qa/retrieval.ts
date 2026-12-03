import { createHash } from 'node:crypto';
import {
  ContextPackSchema,
  QaProjectIdentitySchema,
  RequirementSchema,
  SourceRefSchema,
  type ContextPack,
  type EvidenceChunk,
  type QaPortResult,
  type QaProjectIdentity,
  type Requirement,
  type RetrievalPort,
  type SourceRef,
} from './contracts/index.js';

/** Trust labels exposed by the local UMB retrieval lane. */
export type LocalUmbTrustStatus = 'verified' | 'agent_learned' | 'trusted_seed' | 'authored_unverified';

type SearchHit = {
  id: string;
};

type SearchPage = {
  data: readonly SearchHit[];
};

type TrustedNode = {
  id: string;
  project_id: string;
  environment: string;
  type: string;
  stable_key: string;
  canonical_key?: string;
  display_name: string;
  attributes_json: string;
  origin: string;
  verification_status: string;
  confidence: number;
  trust_basis?: string;
  content_hash?: string | null;
  updated_at?: string;
};

type Neighbor = {
  neighbor: { id: string };
};

type WorkflowCandidate = {
  workflow_id?: string;
  trust_basis?: string;
};

/**
 * The narrow read-only surface used by the adapter. Store implements this
 * shape, while tests and future hosts can inject a local fake without opening
 * SQLite or enabling any learning writer.
 */
export interface LocalUmbKnowledgeReader {
  readonly projectId: string;
  readonly memoryEnvironment: string;
  searchPage(query: string, options: { mode: 'prose'; page_size: number; trustYamlSeeds: boolean }): SearchPage;
  getTrustedNode(id: string, options: { trustYamlSeeds: boolean }): TrustedNode | null;
  getByTypeKey?(type: string, key: string): TrustedNode | null;
  neighbors(id: string, limit: number, options: { trustYamlSeeds: boolean }): readonly Neighbor[];
  recallWorkflowCandidates(input: {
    goal: string;
    currentUrl: string;
    limit: number;
    trustYamlSeeds: boolean;
  }): readonly WorkflowCandidate[];
}

export type LocalUmbRetrievalOptions = {
  /** Include current YAML-authored guidance, marked as unverified. */
  include_unverified_yaml?: boolean;
  /** Maximum number of bounded chunks returned by one retrieval. */
  max_evidence_chunks?: number;
  /** Maximum UTF-8 bytes used by the returned evidence chunk content. */
  max_evidence_bytes?: number;
  /** Maximum result page requested from the underlying memory search. */
  search_page_size?: number;
  /** Maximum workflow candidates considered as retrieval context. */
  workflow_limit?: number;
};

export type LocalUmbEvidenceRecord = {
  evidence: EvidenceChunk;
  project: QaProjectIdentity;
  environment_id: string;
  node_id: string;
  node_type: string;
  trust_status: LocalUmbTrustStatus;
  verification_status: string;
  origin: string;
  source_path?: string;
};

/** The contract pack plus local trust metadata for callers that need it. */
export type LocalUmbRetrievalResult = {
  context: ContextPack;
  records: readonly LocalUmbEvidenceRecord[];
};

const DEFAULT_OPTIONS: Required<LocalUmbRetrievalOptions> = {
  include_unverified_yaml: true,
  max_evidence_chunks: 50,
  max_evidence_bytes: 64 * 1024,
  search_page_size: 25,
  workflow_limit: 3,
};

const FAILURE = {
  invalid_request: (message: string): QaPortResult<never> => ({
    ok: false,
    error: { code: 'invalid_request', message, retryable: false, provider: 'retrieval' },
  }),
  environment_mismatch: (): QaPortResult<never> => ({
    ok: false,
    error: { code: 'environment_mismatch', message: 'Project and environment do not match the local UMB memory scope.', retryable: false, provider: 'retrieval' },
  }),
  unavailable: (): QaPortResult<never> => ({
    ok: false,
    error: { code: 'provider_unavailable', message: 'Local UMB memory retrieval is unavailable.', retryable: true, provider: 'retrieval' },
  }),
};

/**
 * Read-only QA retrieval over an existing UMB Store or a compatible local
 * reader. It never invokes reconciliation, NLP, candidate writes, or YAML
 * mutation. The returned ContextPack remains valid against QA-01; callers
 * needing trust details can use retrieveDetailed().
 */
export class LocalUmbKnowledgeRetrievalAdapter implements RetrievalPort {
  private readonly options: Required<LocalUmbRetrievalOptions>;

  constructor(private readonly reader: LocalUmbKnowledgeReader, options: LocalUmbRetrievalOptions = {}) {
    this.options = normalizeOptions(options);
  }

  async retrieve(input: {
    project: QaProjectIdentity;
    requirements: readonly Requirement[];
    source_refs: readonly SourceRef[];
  }): Promise<QaPortResult<ContextPack>> {
    const detailed = await this.retrieveDetailed(input);
    return detailed.ok ? { ok: true, value: detailed.value.context } : detailed;
  }

  async retrieveDetailed(input: {
    project: QaProjectIdentity;
    requirements: readonly Requirement[];
    source_refs: readonly SourceRef[];
  }): Promise<QaPortResult<LocalUmbRetrievalResult>> {
    const project = QaProjectIdentitySchema.safeParse(input?.project);
    if (!project.success) return FAILURE.invalid_request('Retrieval project identity is invalid.');
    if (project.data.project_id !== this.reader.projectId || project.data.environment_id !== this.reader.memoryEnvironment) {
      return FAILURE.environment_mismatch();
    }

    const requirements = parseRequirements(input?.requirements);
    if (!requirements) return FAILURE.invalid_request('Retrieval requirements are invalid.');
    const sourceRefs = SourceRefSchema.array().max(250).safeParse(input?.source_refs);
    if (!sourceRefs.success) return FAILURE.invalid_request('Retrieval source references are invalid.');

    try {
      const nodeIds = this.discoverNodeIds(requirements);
      const records = this.readRecords(project.data, nodeIds);
      const context = buildContextPack(project.data, requirements, sourceRefs.data, records);
      return { ok: true, value: { context, records } };
    } catch {
      return FAILURE.unavailable();
    }
  }

  /** Alias for hosts that prefer a descriptive method name. */
  retrieveWithMetadata(input: {
    project: QaProjectIdentity;
    requirements: readonly Requirement[];
    source_refs: readonly SourceRef[];
  }): Promise<QaPortResult<LocalUmbRetrievalResult>> {
    return this.retrieveDetailed(input);
  }

  private discoverNodeIds(requirements: readonly Requirement[]): string[] {
    const discovered = new Set<string>();
    const add = (id: unknown) => {
      if (typeof id === 'string' && id.length > 0 && id.length <= 256) discovered.add(id);
    };
    const expand = (id: string, depth: number) => {
      add(id);
      if (depth === 0 || discovered.size >= this.options.max_evidence_chunks * 4) return;
      for (const neighbor of this.reader.neighbors(id, 20, { trustYamlSeeds: this.options.include_unverified_yaml })) {
        if (discovered.size >= this.options.max_evidence_chunks * 4) break;
        expand(neighbor.neighbor.id, depth - 1);
      }
    };

    for (const requirement of requirements) {
      for (const query of requirementQueries(requirement)) {
        const page = this.reader.searchPage(query, {
          mode: 'prose',
          page_size: this.options.search_page_size,
          trustYamlSeeds: this.options.include_unverified_yaml,
        });
        for (const hit of page.data) {
          expand(hit.id, 2);
        }
      }

      const goal = requirementQueries(requirement)[0];
      if (goal) {
        const workflows = this.reader.recallWorkflowCandidates({
          goal,
          currentUrl: 'http://127.0.0.1/',
          limit: this.options.workflow_limit,
          trustYamlSeeds: this.options.include_unverified_yaml,
        });
        for (const workflow of workflows) {
          if (this.options.include_unverified_yaml || workflow.trust_basis !== 'authored_unverified') {
            const workflowId = workflow.workflow_id;
            if (typeof workflowId !== 'string' || workflowId.length === 0) continue;
            const workflowNode = this.reader.getByTypeKey?.('workflow', workflowId);
            if (workflowNode) {
              expand(workflowNode.id, 2);
            } else {
              addWorkflowId(workflow, add);
            }
          }
        }
      }
    }
    return [...discovered];
  }

  private readRecords(project: QaProjectIdentity, nodeIds: readonly string[]): LocalUmbEvidenceRecord[] {
    const records: LocalUmbEvidenceRecord[] = [];
    const seen = new Set<string>();
    for (const nodeId of nodeIds) {
      if (records.length >= this.options.max_evidence_chunks) break;
      const node = this.reader.getTrustedNode(nodeId, { trustYamlSeeds: this.options.include_unverified_yaml });
      const resolvedNode = node ?? (this.options.include_unverified_yaml ? this.reader.getByTypeKey?.('workflow', nodeId) : null) ?? null;
      if (!resolvedNode || seen.has(resolvedNode.id)) continue;
      if (resolvedNode.project_id !== project.project_id || resolvedNode.environment !== project.environment_id) continue;
      seen.add(resolvedNode.id);
      const record = makeRecord(project, resolvedNode, this.options.max_evidence_bytes);
      const nextBytes = Buffer.byteLength(record.evidence.content, 'utf8');
      const currentBytes = records.reduce((total, item) => total + Buffer.byteLength(item.evidence.content, 'utf8'), 0);
      if (currentBytes + nextBytes > this.options.max_evidence_bytes) break;
      records.push(record);
    }
    return records;
  }
}

/** Short alias for consumers that do not need the UMB prefix in the name. */
export const LocalKnowledgeRetrievalAdapter = LocalUmbKnowledgeRetrievalAdapter;

export function createLocalUmbRetrievalAdapter(reader: LocalUmbKnowledgeReader, options: LocalUmbRetrievalOptions = {}): LocalUmbKnowledgeRetrievalAdapter {
  return new LocalUmbKnowledgeRetrievalAdapter(reader, options);
}

function normalizeOptions(options: LocalUmbRetrievalOptions): Required<LocalUmbRetrievalOptions> {
  const numberOption = (value: number | undefined, fallback: number, min: number, max: number) => {
    if (value === undefined) return fallback;
    if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error('Invalid local retrieval bound');
    return value;
  };
  if (options.include_unverified_yaml !== undefined && typeof options.include_unverified_yaml !== 'boolean') throw new Error('Invalid local retrieval trust option');
  return {
    include_unverified_yaml: options.include_unverified_yaml ?? DEFAULT_OPTIONS.include_unverified_yaml,
    max_evidence_chunks: numberOption(options.max_evidence_chunks, DEFAULT_OPTIONS.max_evidence_chunks, 1, 500),
    max_evidence_bytes: numberOption(options.max_evidence_bytes, DEFAULT_OPTIONS.max_evidence_bytes, 1024, 256 * 1024),
    search_page_size: numberOption(options.search_page_size, DEFAULT_OPTIONS.search_page_size, 1, 50),
    workflow_limit: numberOption(options.workflow_limit, DEFAULT_OPTIONS.workflow_limit, 1, 3),
  };
}

function parseRequirements(value: readonly Requirement[] | undefined): Requirement[] | undefined {
  if (!Array.isArray(value) || value.length < 1 || value.length > 250) return undefined;
  const parsed = value.map(item => RequirementSchema.safeParse(item));
  if (!parsed.every(item => item.success)) return undefined;
  const requirements = parsed.map(item => item.data as Requirement);
  return new Set(requirements.map(item => item.requirement_id)).size === requirements.length ? requirements : undefined;
}

function requirementQueries(requirement: Requirement): string[] {
  const parts = [requirement.title, requirement.description, ...requirement.acceptance_criteria.slice(0, 3)];
  const queries: string[] = [];
  for (const part of parts) {
    const tokens = [...new Set(part.match(/[\p{L}\p{N}_-]+/gu) ?? [])].slice(0, 32);
    const query = tokens.join(' ').slice(0, 200).trim();
    if (query && !queries.includes(query)) queries.push(query);
  }
  return queries;
}

function addWorkflowId(workflow: WorkflowCandidate, add: (id: unknown) => void): void {
  if (typeof workflow.workflow_id !== 'string' || workflow.workflow_id.length === 0) return;
  // The reader resolves workflow IDs to node IDs in getTrustedNode. Keeping
  // the canonical key here also works for the Store's YAML projection.
  add(workflow.workflow_id);
}

function makeRecord(project: QaProjectIdentity, node: TrustedNode, maxBytes: number): LocalUmbEvidenceRecord {
  const trustStatus = trustStatusFor(node);
  const sourceRevision = typeof node.content_hash === 'string' && node.content_hash.length > 0
    ? node.content_hash
    : `memory:${node.updated_at ?? 'unknown'}`;
  const sourceId = stableHash(['source', project.project_id, project.environment_id, node.id, sourceRevision]);
  const evidenceId = stableHash(['evidence', project.project_id, project.environment_id, node.id, sourceRevision]);
  const sourceRef: SourceRef = {
    source_id: `umb-${sourceId}`,
    source_type: 'observed_evidence',
    revision: sourceRevision,
    locator: `umb-memory:${project.project_id}:${project.environment_id}:${node.id}`,
  };
  const content = boundedContent({
    record_type: node.type,
    stable_key: node.stable_key,
    display_name: node.display_name,
    project_id: project.project_id,
    environment_id: project.environment_id,
    trust_status: trustStatus,
    trust_basis: node.trust_basis ?? trustStatus,
    verification_status: node.verification_status,
    origin: node.origin,
    guidance_warning: trustStatus === 'authored_unverified' || trustStatus === 'trusted_seed'
      ? 'YAML-authored guidance is unverified and must not override Jira requirements.'
      : undefined,
    attributes: parseAttributes(node.attributes_json),
  }, Math.min(16 * 1024, Math.max(1024, maxBytes)));
  const evidence: EvidenceChunk = {
    evidence_id: `umb-${evidenceId}`,
    source_ref: sourceRef,
    content,
    confidence: boundedConfidence(node.confidence),
    provenance: {
      method: node.origin === 'yaml' ? 'provider_record' : 'direct_observation',
      recorded_at: validTimestamp(node.updated_at) ? node.updated_at! : new Date().toISOString(),
      source_refs: [sourceRef],
    },
  };
  return {
    evidence,
    project,
    environment_id: project.environment_id,
    node_id: node.id,
    node_type: node.type,
    trust_status: trustStatus,
    verification_status: node.verification_status,
    origin: node.origin,
  };
}

function buildContextPack(
  project: QaProjectIdentity,
  requirements: readonly Requirement[],
  inputSourceRefs: readonly SourceRef[],
  records: readonly LocalUmbEvidenceRecord[],
): ContextPack {
  const sourceRefs = uniqueSourceRefs([...inputSourceRefs, ...records.map(record => record.evidence.source_ref)]);
  const createdAt = new Date().toISOString();
  const context = {
    project,
    created_at: createdAt,
    requirements,
    evidence: records.map(record => record.evidence),
    source_refs: sourceRefs,
    confidence: records.length ? Math.max(...records.map(record => record.evidence.confidence)) : 0,
    provenance: {
      method: 'derived' as const,
      recorded_at: createdAt,
      source_refs: sourceRefs.slice(0, 100),
    },
  };
  return ContextPackSchema.parse(context);
}

function uniqueSourceRefs(sourceRefs: readonly SourceRef[]): SourceRef[] {
  const seen = new Set<string>();
  const result: SourceRef[] = [];
  for (const sourceRef of sourceRefs) {
    const key = JSON.stringify(sourceRef);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(sourceRef);
  }
  return result.slice(0, 500);
}

function trustStatusFor(node: TrustedNode): LocalUmbTrustStatus {
  if (node.verification_status === 'verified' || node.trust_basis === 'verified_fact') return 'verified';
  if (node.trust_basis === 'agent_learned') return 'agent_learned';
  if (node.trust_basis === 'trusted_seed') return 'trusted_seed';
  return 'authored_unverified';
}

function parseAttributes(value: string): unknown {
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const copy = { ...(parsed as Record<string, unknown>) };
      delete copy.__umb_memory_nlp;
      return copy;
    }
    return parsed;
  } catch {
    return { parse_error: true };
  }
}

function boundedContent(value: unknown, maxBytes: number): string {
  let content = JSON.stringify(value);
  if (content === undefined) content = '{"parse_error":true}';
  if (Buffer.byteLength(content, 'utf8') <= maxBytes) return content;
  const record = value as Record<string, unknown>;
  const compact = JSON.stringify({
    record_type: record.record_type,
    stable_key: record.stable_key,
    display_name: record.display_name,
    project_id: record.project_id,
    environment_id: record.environment_id,
    trust_status: record.trust_status,
    trust_basis: record.trust_basis,
    verification_status: record.verification_status,
    origin: record.origin,
    guidance_warning: record.guidance_warning,
    attributes_truncated: true,
  });
  return truncateUtf8(compact ?? '{"attributes_truncated":true}', maxBytes);
}

function truncateUtf8(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value;
  let output = '';
  for (const character of value) {
    if (Buffer.byteLength(output + character, 'utf8') > maxBytes) break;
    output += character;
  }
  return output;
}

function boundedConfidence(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
}

function validTimestamp(value: string | undefined): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function stableHash(parts: readonly string[]): string {
  const hash = createHash('sha256');
  for (const part of parts) hash.update(`${part.length}:`).update(part);
  return hash.digest('hex');
}
