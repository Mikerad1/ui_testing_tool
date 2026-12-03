import {test} from 'node:test';
import assert from 'node:assert/strict';

import {createHttpJevDecisionProvider} from '../src/qa/http-jev-adapter.js';
import {DecisionProviderRequestSchema, type DecisionProviderRequest} from '../src/qa/decision-gates.js';

const request: DecisionProviderRequest = {
  project: {project_id: 'storefront', environment_id: 'staging'},
  state: JSON.stringify({requirements: ['QA-1'], context: ['checkout']}),
  questions: [{
    question_id: 'additional_evidence',
    kind: 'additional_evidence',
    instructions: 'Is more evidence required?',
    criteria: {yes: 'More evidence is required.', no: 'Evidence is sufficient.', unsure: 'Cannot determine.'},
  }],
};

function response(body: unknown, status = 200, headers: HeadersInit = {}): Response {
  return {ok: status >= 200 && status < 300, status, headers: new Headers(headers), text: async () => JSON.stringify(body)} as Response;
}

test('sends the standard Jev/Ollaya System One request and validates typed answers', async () => {
  let requestedUrl = '';
  let requestedBody: Record<string, unknown> | undefined;
  const provider = createHttpJevDecisionProvider({
    endpoint: 'http://127.0.0.1:11435/v1',
    model: 'laya',
    model_revision: 'laya:en@sha256:test',
    credential: 'local-secret',
    fetch: (async (input, init) => {
      requestedUrl = String(input);
      requestedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return response({
        model: 'laya:en',
        answers: {additional_evidence: {type: 'choice', choice: 'unsure', confidence: 0.91, probabilities: {yes: 0.1, no: 0.1, unsure: 0.8}}},
        usage: {input_tokens: 12, output_tokens: 0},
      }, 200, {'x-typesafe-request-id': 'jev-request-1'});
    }) as typeof fetch,
  });

  const result = await provider.decide(request);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(requestedUrl, 'http://127.0.0.1:11435/v1/systemone');
  assert.equal(requestedBody?.model, 'laya');
  assert.equal(requestedBody?.state, request.state);
  assert.deepEqual(Object.keys(requestedBody?.questions as object), ['additional_evidence']);
  assert.equal(result.value.model, 'laya:en');
  assert.equal(result.value.model_revision, 'laya:en@sha256:test');
  assert.equal(result.value.request_id, 'jev-request-1');
  assert.equal(result.value.answers.additional_evidence?.choice, 'unsure');
  assert.equal(result.value.answers.additional_evidence?.confidence, 0.91);
});

test('accepts an explicit decisions alias and validates the request shape before transport', async () => {
  let called = false;
  const provider = createHttpJevDecisionProvider({
    endpoint: 'https://models.example.test/root/v1/decisions',
    model: 'jev-latest',
    model_revision: 'jev:v1',
    fetch: (async input => {
      called = true;
      assert.equal(String(input), 'https://models.example.test/root/v1/decisions');
      return response({model: 'jev-latest', answers: {}});
    }) as typeof fetch,
  });
  const invalid = await provider.decide({...request, questions: []});
  assert.equal(invalid.ok, false);
  assert.equal(called, false);
  if (!invalid.ok) assert.equal(invalid.error.reason, 'invalid_request');
  assert.equal(DecisionProviderRequestSchema.safeParse(request).success, true);
});

test('maps malformed responses, model unavailability, timeouts, and oversized responses to bounded failures', async () => {
  const malformed = createHttpJevDecisionProvider({endpoint: 'https://models.example.test', model: 'laya', model_revision: 'laya:v1', fetch: async () => response('{not-json') as never});
  const malformedResult = await malformed.decide(request);
  assert.equal(malformedResult.ok, false);
  if (!malformedResult.ok) assert.equal(malformedResult.error.reason, 'malformed_response');

  const unavailable = createHttpJevDecisionProvider({endpoint: 'https://models.example.test', model: 'missing', model_revision: 'missing:v1', fetch: async () => response({error: 'private provider body'}, 404)});
  const unavailableResult = await unavailable.decide(request);
  assert.equal(unavailableResult.ok, false);
  if (!unavailableResult.ok) {
    assert.equal(unavailableResult.error.reason, 'provider_unavailable');
    assert.equal(unavailableResult.error.message.includes('private provider body'), false);
  }

  const timeout = createHttpJevDecisionProvider({endpoint: 'http://127.0.0.1:11435', model: 'laya', model_revision: 'laya:v1', timeout_ms: 5, fetch: async () => new Promise<Response>(() => {})});
  const timeoutResult = await timeout.decide(request);
  assert.equal(timeoutResult.ok, false);
  if (!timeoutResult.ok) assert.equal(timeoutResult.error.reason, 'timeout');

  const oversized = createHttpJevDecisionProvider({endpoint: 'https://models.example.test', model: 'laya', model_revision: 'laya:v1', max_response_bytes: 10, fetch: async () => response({model: 'laya', answers: {additional_evidence: {type: 'choice', choice: 'yes', confidence: 0.9}}})});
  const oversizedResult = await oversized.decide(request);
  assert.equal(oversizedResult.ok, false);
  if (!oversizedResult.ok) assert.equal(oversizedResult.error.reason, 'malformed_response');
});

test('rejects unsafe endpoints and unsupported choices', async () => {
  assert.throws(() => createHttpJevDecisionProvider({endpoint: 'http://models.example.test', model: 'laya', model_revision: 'laya:v1'}), /HTTPS or loopback HTTP/);
  assert.throws(() => createHttpJevDecisionProvider({endpoint: 'https://user:password@models.example.test', model: 'laya', model_revision: 'laya:v1'}), /credentials/);
  assert.throws(() => createHttpJevDecisionProvider({endpoint: 'https://models.example.test/v1/../admin', model: 'laya', model_revision: 'laya:v1'}), /traversal/);

  const provider = createHttpJevDecisionProvider({endpoint: 'https://models.example.test', model: 'laya', model_revision: 'laya:v1', fetch: async () => response({model: 'laya', answers: {additional_evidence: {type: 'choice', choice: 'maybe', confidence: 0.9}}})});
  const result = await provider.decide(request);
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.reason, 'malformed_response');
});
