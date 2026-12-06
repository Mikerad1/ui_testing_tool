import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { filterSnapshotElements, inferSnapshotActions, redactRawSnapshot, sanitizeSnapshotUrl, toSnapshotElement, type SnapshotElement } from '../src/browser/snapshot.js';

test('snapshot action inference reflects the current element capability and state', () => {
  assert.deepEqual(inferSnapshotActions({ tag: 'button', role: 'button', enabled: true }), ['click', 'press']);
  assert.deepEqual(inferSnapshotActions({ tag: 'input', role: 'textbox', inputType: 'email', enabled: true, editable: true }), ['click', 'fill', 'type', 'press']);
  assert.deepEqual(inferSnapshotActions({ tag: 'input', inputType: 'password', enabled: false, editable: false }), []);
  assert.deepEqual(inferSnapshotActions({ tag: 'input', inputType: 'file', enabled: true }), ['click', 'upload', 'press']);
  assert.deepEqual(inferSnapshotActions({ tag: 'input', inputType: 'checkbox', role: 'checkbox', enabled: true, editable: true }), ['click', 'press']);
  assert.deepEqual(inferSnapshotActions({ tag: 'select', enabled: true, editable: true }), ['click', 'select', 'press']);
});

test('snapshot filters use types, parent relationships, text, and visibility', () => {
  const elements: SnapshotElement[] = [
    { umbId: 'form', selector: 'getByRole("form")', type: 'form', accessibleName: 'Customer form', state: { visible: true } },
    { umbId: 'name', selector: 'getByLabel("Name")', type: 'input', parentId: 'form', label: 'Name', actions: ['fill'], state: { visible: true, enabled: true } },
    { umbId: 'hidden', selector: 'getByRole("button")', type: 'button', parentId: 'form', accessibleName: 'Hidden action', actions: ['click'], state: { visible: false, enabled: true } },
    { umbId: 'nested', selector: 'locator("#nested")', type: 'section', parentId: 'form' },
    { umbId: 'nested-control', selector: 'getByLabel("Nested")', type: 'input', parentId: 'nested', label: 'Nested', actions: ['fill'] },
    { umbId: 'disabled', selector: 'getByRole("button", { name: "Off" })', type: 'button', role: 'button', state: { visible: true, enabled: false } },
  ];
  assert.deepEqual(filterSnapshotElements(elements, { interactive_only: true, parent_id: 'form', visible_only: true }).map(item => item.umbId), ['name']);
  assert.deepEqual(filterSnapshotElements(elements, { interactive_only: true }).map(item => item.umbId), ['name', 'hidden', 'nested-control', 'disabled']);
  assert.deepEqual(filterSnapshotElements(elements, { types: ['button'], text: 'hidden' }).map(item => item.umbId), ['hidden']);
  assert.deepEqual(filterSnapshotElements(elements, { parent_id: 'form' }).map(item => item.umbId), ['form', 'name', 'hidden', 'nested', 'nested-control']);
});

test('snapshot serialization omits inapplicable optional properties and is deterministic', () => {
  const source: SnapshotElement = { umbId: 'e1', selector: 'getByRole("button", { name: "Save", exact: true })', type: 'button', accessibleName: 'Save', state: { visible: true, enabled: true }, actions: ['click'], validation: {}, attributes: {} };
  const first = toSnapshotElement(source, 'compact'), second = toSnapshotElement(source, 'compact');
  assert.deepEqual(first, second);
  assert.equal('content' in first, false);
  assert.equal('validation' in first, false);
  assert.equal('attributes' in first, false);
  assert.equal('value' in first, false);
});

test('snapshot URLs and raw trees redact credential material without discarding ordinary values', () => {
  const url = sanitizeSnapshotUrl('https://user:pass@example.test/callback?code=abc&token=xyz&tab=overview#/callback?access_token=frag');
  assert(!url.includes('user'));
  assert(!url.includes('pass'));
  assert(!url.includes('abc'));
  assert(!url.includes('xyz'));
  assert(url.includes('overview'));
  const raw = redactRawSnapshot('textbox value="visible" input value="password-sentinel" link https://example.test/?token=raw-sentinel', ['password-sentinel']);
  assert(!raw.includes('password-sentinel'));
  assert(!raw.includes('raw-sentinel'));
  assert(raw.includes('visible'));
  assert(raw.includes('[redacted]'));
});
