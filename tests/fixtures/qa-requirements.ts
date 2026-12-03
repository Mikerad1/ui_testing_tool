import type { RequirementExtractionRequest } from '../../src/qa/requirements.js';

export const qaRequirementFixtures = {
  markdown: {
    sources: [{
      source_id: 'jira-QA-35',
      revision: 'jira:42',
      kind: 'description',
      text: [
        '## Summary',
        'A user can manage an account.',
        '',
        '## Acceptance Criteria',
        '- [ ] **A user can sign in.**',
        '1. A user can reset a password.',
        '',
        '## Notes',
        'The implementation should use the existing token service.',
      ].join('\n'),
    }],
  } satisfies RequirementExtractionRequest,
  structuredField: {
    sources: [{
      source_id: 'jira-QA-35',
      revision: 'jira:42',
      kind: 'acceptance_criteria',
      field_id: 'customfield_12345',
      scope_id: 'account-authentication',
      text: '- The user can sign in.\n- The user can reset a password.',
    }],
  } satisfies RequirementExtractionRequest,
  gherkin: {
    sources: [{
      source_id: 'jira-QA-35',
      revision: 'jira:42',
      kind: 'description',
      text: [
        'Feature: Sign in',
        '  Scenario: valid credentials',
        '    Given a registered account',
        '    When the user signs in',
        '    Then the home page is shown',
        '',
        '  Scenario: invalid credentials',
        '    Given an unknown account',
        '    When the user signs in',
      ].join('\n'),
    }],
  } satisfies RequirementExtractionRequest,
} as const;
