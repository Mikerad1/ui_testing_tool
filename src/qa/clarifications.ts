import { createHash } from 'node:crypto';
import { z } from 'zod';

export const QaClarificationQuestionTexts = z.array(z.string().trim().min(1).max(400)).min(1).max(5)
  .refine(items => new Set(items).size === items.length, 'Clarification questions must be unique.');

export const QaClarificationQuestionSchema = z.object({
  id: z.string().regex(/^[a-f0-9]{64}$/),
  text: z.string().min(1).max(400),
  answer: z.string().min(1).max(500).optional(),
}).strict();

export const QaClarificationSetSchema = z.object({
  context_revision: z.string().regex(/^[a-f0-9]{64}$/),
  questions: z.array(QaClarificationQuestionSchema).max(5),
}).strict();

export type QaClarificationQuestion = z.infer<typeof QaClarificationQuestionSchema>;

export function qaClarificationId(contextRevision: string, text: string): string {
  return createHash('sha256').update(JSON.stringify([contextRevision, text])).digest('hex');
}
