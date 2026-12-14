import { z } from 'zod';

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
// Metadata only. This is never resolved as a server-side filesystem path or a link.
const testPath = z.string().max(220)
  .regex(/^(?:[A-Za-z0-9_][A-Za-z0-9._-]*\/)*[A-Za-z0-9_][A-Za-z0-9._-]*\.(?:[cm]?[jt]sx?|py|cs|java)$/)
  .refine(value => !value.split('/').some(segment => /^(?:node_modules|dist|coverage|playwright-report|test-results)$/i.test(segment)), 'Use a source test path relative to the app repository');

export const PlaywrightFollowupReport = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('generated'),
    verification: z.enum(['not_run', 'discovered', 'passed', 'failed']),
    files: z.array(z.object({
      path: testPath,
      change: z.enum(['added', 'updated', 'reused']),
      scenario_ids: z.array(id).min(1).max(100),
    }).strict()).min(1).max(20),
  }).strict(),
  z.object({
    status: z.literal('skipped'),
    reason: z.enum(['no_passing_scenarios', 'workspace_unavailable', 'playwright_not_installed', 'unsafe_fixture', 'read_only_requested']),
  }).strict(),
]);
export type PlaywrightFollowup = z.infer<typeof PlaywrightFollowupReport>;
export const PlaywrightFollowupInput = z.object({ run_id: id, execution_id: id, report: PlaywrightFollowupReport }).strict();
