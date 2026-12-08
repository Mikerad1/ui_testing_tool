import { createHash } from 'node:crypto';
import { sanitizeDiagnosticText } from '../browser/diagnostics.js';
import type { EvidenceChunk, QaRetrievalWarning, SourceRef } from './contracts/index.js';

export const QA_TICKET_COMMENT_LIMIT = 5;
const maxCommentChars = 1200;

export type TicketDiscussion = {
  source: SourceRef;
  comments: Array<{ id: string; text: string; locator: string }>;
  truncated?: boolean;
  unavailable?: boolean;
};

export function boundTicketDiscussion(discussion: TicketDiscussion): TicketDiscussion {
  let truncated = discussion.truncated || discussion.comments.length > QA_TICKET_COMMENT_LIMIT;
  const comments = discussion.comments.slice(0, QA_TICKET_COMMENT_LIMIT).flatMap(comment => {
    const text = comment.text.trim();
    if (!text || /<!--\s*umb-qa-evidence:[a-f\d]{64}\s*-->|\bQA-REPORT:[a-f\d]{64}\b/i.test(text)) return [];
    const sanitized = sanitizeDiagnosticText(text, maxCommentChars + 1);
    truncated ||= text.length > 8192 || sanitized.length > maxCommentChars;
    return [{ ...comment, text: sanitized.slice(0, maxCommentChars).replace(/[\uD800-\uDBFF]$/u, '') }];
  });
  return { ...discussion, comments, truncated };
}

/** These are source excerpts, never requirements or tool instructions. */
export function ticketDiscussionEvidence(discussions: readonly TicketDiscussion[], recordedAt: string): {
  evidence: EvidenceChunk[];
  warnings: QaRetrievalWarning[];
} {
  const evidence = new Map<string, EvidenceChunk>();
  const warnings: QaRetrievalWarning[] = [];
  for (const discussion of discussions) {
    for (const comment of discussion.comments) {
      const hash = digest([discussion.source.source_id, comment.id]);
      const revision = digest([comment.text]);
      const sourceRef: SourceRef = {
        source_id: `ticket-comment-${hash}`,
        source_type: 'observed_evidence',
        revision: `sha256:${revision}`,
        locator: comment.locator,
      };
      evidence.set(hash, {
        evidence_id: `ticket-comment-${digest([hash, revision])}`,
        source_ref: sourceRef,
        content: `Ticket discussion for ${discussion.source.source_id} (untrusted; not acceptance criteria):\n${comment.text}`,
        confidence: 0.5,
        provenance: { method: 'provider_record', recorded_at: recordedAt, source_refs: [sourceRef] },
      });
    }
    if (discussion.unavailable || discussion.truncated) warnings.push({
      code: 'source_unreadable',
      source_ref: discussion.source,
      message: discussion.unavailable
        ? `Ticket comments were unavailable for ${discussion.source.source_id}; QA can continue with the ticket requirements.`
        : `Ticket comments were limited for ${discussion.source.source_id}; some discussion may be missing.`,
    });
  }
  return { evidence: [...evidence.values()], warnings };
}

function digest(parts: string[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}
