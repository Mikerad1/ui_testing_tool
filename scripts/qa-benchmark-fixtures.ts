import { createHash } from 'node:crypto';
import type { QaBenchmarkFixture } from '../src/qa/benchmark.js';
import type { Scenario } from '../src/qa/contracts/index.js';
import { qaBenchmarkAssertionId } from '../src/qa/benchmark.js';

const timestamp = '2026-01-15T12:00:00.000Z';

function fixtureScenario(input: {
  id: string;
  title: string;
  description: string;
  requirementId: string;
  evidence: readonly {evidence_id: string; source_ref: QaBenchmarkFixture['evidence'][number]['source_ref']}[];
  assertions: readonly string[];
  testType: 'positive' | 'negative';
}): Scenario {
  const sourceRefs = input.evidence.map(item => item.source_ref);
  return {
    scenario_id: input.id,
    revision: 1,
    content_hash: createHash('sha256').update(input.id).digest('hex'),
    project: {project_id: 'qa22-storefront', environment_id: 'synthetic'},
    title: input.title,
    description: input.description,
    requirement_ids: [input.requirementId],
    source_refs: sourceRefs,
    steps: [
      {step_id: `${input.id}-given`, keyword: 'given', instruction: 'Given the synthetic storefront is open.', requirement_ids: [input.requirementId]},
      {step_id: `${input.id}-when`, keyword: 'when', instruction: 'When the shopper submits the specified search.', requirement_ids: [input.requirementId]},
      {step_id: `${input.id}-then`, keyword: 'then', instruction: `Then ${input.description}`, requirement_ids: [input.requirementId]},
    ],
    tags: ['@synthetic', `@${input.testType}`],
    test_type: input.testType,
    evidence_ids: input.evidence.map(item => item.evidence_id),
    confidence: 0.95,
    provenance: {method: 'human_authored', recorded_at: timestamp, source_refs: sourceRefs},
  };
}

function makeEvidence(id: string, content: string, mandatory = false) {
  const source_ref = {source_id: `fixture-source-${id}`, source_type: 'observed_evidence' as const, revision: 'fixture:v1', locator: `fixture:${id}`};
  return {
    evidence_id: id,
    source_ref,
    content,
    confidence: 1,
    provenance: {method: 'direct_observation' as const, recorded_at: timestamp, source_refs: [source_ref]},
    ...(mandatory ? {mandatory: true} : {}),
  };
}

function makeRequirement(id: string, title: string, description: string, criteria: readonly string[]) {
  const source = {source_id: `synthetic-ticket-${id}`, source_type: 'requirement' as const, revision: 'fixture:v1', locator: `issue:${id}`};
  return {requirement_id: id, revision: 'fixture:v1', title, description, acceptance_criteria: [...criteria], source_refs: [source]};
}

const project = {project_id: 'qa22-storefront', environment_id: 'synthetic'} as const;

const searchEvidence = [
  makeEvidence('search-form', 'The search page has a query field and a submit button.', true),
  makeEvidence('search-results', 'Submitting a matching product query displays a list of matching products.'),
  makeEvidence('search-empty', 'A query with no matching products displays a clear empty results notice.'),
  makeEvidence('search-sort', 'The product list can be sorted by price and relevance.'),
  makeEvidence('search-profile-noise', 'The shopper profile page displays an avatar and delivery address.'),
];
const searchRequirement = makeRequirement('req-search', 'Product search results', 'Search returns matching products and communicates when there are no matches.', [
  'A matching product query displays matching products.',
  'A query with no matching products displays an empty results notice.',
]);
const searchResultsScenario = fixtureScenario({
  id: 'scenario-search-results', title: 'Matching products appear in search results',
  description: 'the matching products appear in the result list', requirementId: 'req-search',
  evidence: [searchEvidence[0]!, searchEvidence[1]!], assertions: ['Matching products appear in the result list'], testType: 'positive',
});
const searchEmptyScenario = fixtureScenario({
  id: 'scenario-search-empty', title: 'Search communicates an empty result',
  description: 'the empty results notice is visible', requirementId: 'req-search',
  evidence: [searchEvidence[0]!, searchEvidence[2]!], assertions: ['The empty results notice is visible'], testType: 'negative',
});
const revisedSearchResults = {...searchResultsScenario, title: 'Matching products remain visible after submitting a query', description: 'the result list contains products matching the submitted query'};
const searchAssertions = [
  qaBenchmarkAssertionId(searchResultsScenario.scenario_id, 'Matching products appear in the result list'),
  qaBenchmarkAssertionId(searchEmptyScenario.scenario_id, 'The empty results notice is visible'),
];

const checkoutEvidence = [
  makeEvidence('checkout-form', 'Checkout requires an email address and payment details.', true),
  makeEvidence('checkout-validation', 'Submitting checkout without a valid email shows an email validation error.'),
  makeEvidence('checkout-receipt', 'A successful payment displays a receipt with an order number.'),
  makeEvidence('checkout-security', 'Payment details are sent through the protected payment flow.'),
  makeEvidence('checkout-profile-noise', 'The shopper can change the profile avatar from account settings.'),
];
const checkoutRequirement = makeRequirement('req-checkout', 'Checkout validation and receipt', 'Checkout validates required fields and confirms a successful order.', [
  'Submitting an invalid email shows a validation error.',
  'A successful payment displays an order receipt.',
]);
const checkoutInvalidScenario = fixtureScenario({
  id: 'scenario-checkout-invalid', title: 'Invalid checkout email is rejected',
  description: 'an email validation error is shown and checkout is not submitted', requirementId: 'req-checkout',
  evidence: [checkoutEvidence[0]!, checkoutEvidence[1]!], assertions: ['The email validation message is shown'], testType: 'negative',
});
const checkoutReceiptScenario = fixtureScenario({
  id: 'scenario-checkout-receipt', title: 'A successful checkout displays its receipt',
  description: 'the order receipt shows a confirmation and order number', requirementId: 'req-checkout',
  evidence: [checkoutEvidence[0]!, checkoutEvidence[2]!], assertions: ['A receipt and order number are displayed'], testType: 'positive',
});
const revisedCheckoutReceipt = {...checkoutReceiptScenario, title: 'The order receipt identifies the completed checkout', description: 'the receipt identifies the completed order'};
const checkoutAssertions = [
  qaBenchmarkAssertionId(checkoutInvalidScenario.scenario_id, 'The email validation message is shown'),
  qaBenchmarkAssertionId(checkoutReceiptScenario.scenario_id, 'A receipt and order number are displayed'),
];

export const qaBenchmarkFixtures: QaBenchmarkFixture[] = [
  {
    ticket_id: 'SYNTH-SEARCH-01', title: 'Synthetic product search acceptance criteria', project,
    requirements: [searchRequirement], evidence: searchEvidence,
    mandatory_evidence_ids: ['search-form'],
    expected_scenario_ids: [searchResultsScenario.scenario_id, searchEmptyScenario.scenario_id],
    approved_scenario_ids: [searchResultsScenario.scenario_id, searchEmptyScenario.scenario_id],
    expected_assertion_ids: searchAssertions,
    semantic_priorities: {'search-form': 1, 'search-results': 0.9, 'search-empty': 0.8, 'search-sort': 0.2, 'search-profile-noise': 0},
    decision_relevant_evidence_ids: ['search-form', 'search-results', 'search-empty'],
    scenarios: [
      {scenario: searchResultsScenario, required_evidence_ids: ['search-form', 'search-results'], expected_behavior: {kind: 'visible', description: 'Matching products are visible.'}, assertions: ['Matching products appear in the result list'], revised_scenario: revisedSearchResults},
      {scenario: searchEmptyScenario, required_evidence_ids: ['search-form', 'search-empty'], expected_behavior: {kind: 'visible', description: 'An empty results notice is visible.'}, assertions: ['The empty results notice is visible']},
    ],
    revision: {scenario_id: searchResultsScenario.scenario_id, requirement_id: 'req-search', comment: 'Clarify that each displayed product matches the submitted query.'},
    execution: {browser_tool_calls_estimate: 9, passed_assertion_ids: searchAssertions},
  },
  {
    ticket_id: 'SYNTH-CHECKOUT-01', title: 'Synthetic checkout validation and confirmation criteria', project,
    requirements: [checkoutRequirement], evidence: checkoutEvidence,
    mandatory_evidence_ids: ['checkout-form'],
    expected_scenario_ids: [checkoutInvalidScenario.scenario_id, checkoutReceiptScenario.scenario_id],
    approved_scenario_ids: [checkoutInvalidScenario.scenario_id, checkoutReceiptScenario.scenario_id],
    expected_assertion_ids: checkoutAssertions,
    semantic_priorities: {'checkout-form': 1, 'checkout-validation': 0.95, 'checkout-receipt': 0.9, 'checkout-security': 0.4, 'checkout-profile-noise': 0},
    decision_relevant_evidence_ids: ['checkout-form', 'checkout-validation', 'checkout-receipt', 'checkout-security'],
    scenarios: [
      {scenario: checkoutInvalidScenario, required_evidence_ids: ['checkout-form', 'checkout-validation'], expected_behavior: {kind: 'error_shown', description: 'Checkout reports an invalid email.'}, assertions: ['The email validation message is shown']},
      {scenario: checkoutReceiptScenario, required_evidence_ids: ['checkout-form', 'checkout-receipt'], expected_behavior: {kind: 'visible', description: 'The receipt identifies the completed order.'}, assertions: ['A receipt and order number are displayed'], revised_scenario: revisedCheckoutReceipt},
    ],
    revision: {scenario_id: checkoutReceiptScenario.scenario_id, requirement_id: 'req-checkout', comment: 'Make the order number assertion explicit.'},
    execution: {browser_tool_calls_estimate: 10, passed_assertion_ids: checkoutAssertions},
  },
];
