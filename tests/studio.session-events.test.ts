import test from 'node:test';
import assert from 'node:assert/strict';
import {
  appendStudioSessionEvent,
  MAX_STUDIO_ASSISTANT_MESSAGE_CHARS,
  normalizeStudioSessionEvents,
  type StudioSessionEvent,
} from '../src/studio/sessions.js';

test('more than 100 streamed fragments remain one complete assistant message', () => {
  const fragments = Array.from({ length: 140 }, (_, index) => 'part-' + index + '|');
  let events: StudioSessionEvent[] = [];
  for (const text of fragments) {
    events = appendStudioSessionEvent(events, { type: 'message_delta', messageId: 'answer-primary', text });
  }

  assert.deepEqual(events, [{
    type: 'assistant_message',
    messageId: 'answer-primary',
    text: fragments.join(''),
    truncated: false,
  }]);
});

test('interleaved message IDs, requests, and lifecycle events keep their order and identity', () => {
  const events = normalizeStudioSessionEvents([
    { type: 'message_delta', messageId: 'answer-a', text: 'First ' },
    { type: 'approval_requested', requestId: 'approval-a', action: 'Write the reviewed change?', rationale: 'Requested by the user.' },
    { type: 'message_delta', messageId: 'answer-b', text: 'Separate ' },
    { type: 'message_delta', messageId: 'answer-a', text: 'message.' },
    { type: 'question_requested', requestId: 'question-a', question: 'Which check should run?' },
    { type: 'message_delta', messageId: 'answer-b', text: 'reply.' },
    { type: 'turn_completed', messageId: 'turn-a' },
    { type: 'state_changed', state: 'interrupted', resumable: true },
  ]);

  assert.deepEqual(events, [
    { type: 'assistant_message', messageId: 'answer-a', text: 'First message.', truncated: false },
    { type: 'approval_requested', requestId: 'approval-a', action: 'Write the reviewed change?', rationale: 'Requested by the user.' },
    { type: 'assistant_message', messageId: 'answer-b', text: 'Separate reply.', truncated: false },
    { type: 'question_requested', requestId: 'question-a', question: 'Which check should run?' },
    { type: 'turn_completed', messageId: 'turn-a' },
    { type: 'state_changed', state: 'interrupted', resumable: true },
  ]);
});

test('legacy message deltas migrate by exact concatenation without changing surrounding events', () => {
  const legacy: StudioSessionEvent[] = [
    { type: 'message_delta', messageId: 'legacy-answer', text: 'were' },
    { type: 'message_delta', messageId: 'legacy-answer', text: ' not ' },
    { type: 'approval_requested', requestId: 'legacy-approval', action: 'Continue?' },
    { type: 'message_delta', messageId: 'legacy-answer', text: 'run.' },
    { type: 'user_message', messageId: '9e3da495-1790-45a1-a005-2abc9a1f2642', text: 'Please check the run.' },
  ];

  assert.deepEqual(normalizeStudioSessionEvents(legacy), [
    { type: 'assistant_message', messageId: 'legacy-answer', text: 'were not run.', truncated: false },
    { type: 'approval_requested', requestId: 'legacy-approval', action: 'Continue?' },
    { type: 'user_message', messageId: '9e3da495-1790-45a1-a005-2abc9a1f2642', text: 'Please check the run.' },
  ]);
});

test('oversized assistant replies preserve a bounded prefix and stay visibly truncated after more deltas and reload', () => {
  const stream: StudioSessionEvent[] = [
    { type: 'message_delta', messageId: 'long-answer', text: 'a'.repeat(MAX_STUDIO_ASSISTANT_MESSAGE_CHARS) },
    { type: 'message_delta', messageId: 'long-answer', text: 'b' },
    { type: 'message_delta', messageId: 'long-answer', text: 'c'.repeat(100) },
    { type: 'approval_requested', requestId: 'approval-after-limit', action: 'Review the saved session?' },
    { type: 'state_changed', state: 'completed', resumable: false },
  ];
  const events = normalizeStudioSessionEvents(stream);
  const assistant = events[0];

  assert.deepEqual(assistant, {
    type: 'assistant_message',
    messageId: 'long-answer',
    text: 'a'.repeat(MAX_STUDIO_ASSISTANT_MESSAGE_CHARS),
    truncated: true,
  });
  assert.deepEqual(normalizeStudioSessionEvents(events), events);
  assert.deepEqual(events.slice(1), [
    { type: 'approval_requested', requestId: 'approval-after-limit', action: 'Review the saved session?' },
    { type: 'state_changed', state: 'completed', resumable: false },
  ]);
});

test('the history bound counts complete normalized events rather than streamed fragments', () => {
  const events = normalizeStudioSessionEvents(Array.from({ length: 140 }, (_, index) => ({
    type: 'message_delta' as const,
    messageId: 'answer-' + index,
    text: 'complete-' + index,
  })));

  assert.equal(events.length, 100);
  assert.deepEqual(events[0], { type: 'assistant_message', messageId: 'answer-40', text: 'complete-40', truncated: false });
  assert.deepEqual(events.at(-1), { type: 'assistant_message', messageId: 'answer-139', text: 'complete-139', truncated: false });
});
