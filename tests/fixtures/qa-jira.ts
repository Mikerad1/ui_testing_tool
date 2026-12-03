export const jiraIssueFixture = {
  id: '10042',
  key: 'QA-42',
  fields: {
    summary: 'Complete a checkout',
    description: {
      type: 'doc',
      version: 1,
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'The checkout page is described in ' },
            { type: 'text', text: 'the product guide', marks: [{ type: 'link', attrs: { href: 'https://docs.example.test/checkout' } }] },
            { type: 'text', text: '.' },
          ],
        },
        {
          type: 'paragraph',
          content: [{ type: 'mention', attrs: { id: 'account-17', text: '@qa-owner' } }],
        },
      ],
    },
    issuetype: { id: '10001', name: 'Story' },
    status: { id: '3', name: 'In Progress' },
    created: '2026-12-01T09:00:00.000+0200',
    updated: '2026-12-02T11:30:00.000+0200',
    resolutiondate: null,
    parent: { id: '10000', key: 'QA-10', fields: { summary: 'Checkout flow' } },
    subtasks: [{ id: '10043', key: 'QA-43', fields: { summary: 'Validate card payment' } }],
    issuelinks: [
      {
        type: { id: '10002', name: 'blocks', inward: 'is blocked by', outward: 'blocks' },
        outwardIssue: { id: '10044', key: 'QA-44', fields: { summary: 'Payment confirmation' } },
      },
    ],
    customfield_10001: {
      type: 'doc',
      version: 1,
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'Valid payment displays confirmation.' }] },
        {
          type: 'bulletList',
          content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Invalid payment shows an error.' }] }] }],
        },
      ],
    },
  },
};

export const jiraCommentPagesFixture = {
  first: {
    startAt: 0,
    maxResults: 2,
    total: 3,
    comments: [
      {
        id: '50001',
        author: { accountId: 'account-17', displayName: 'QA Owner' },
        created: '2026-12-02T12:00:00.000+0200',
        updated: '2026-12-02T12:00:00.000+0200',
        body: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Please verify the invalid card path.' }] }] },
      },
      {
        id: '50002',
        author: { accountId: 'account-18', displayName: 'Reviewer' },
        created: '2026-12-02T13:00:00.000+0200',
        updated: '2026-12-02T13:00:00.000+0200',
        body: 'The card sandbox supports a decline response.',
      },
    ],
  },
  second: {
    startAt: 2,
    maxResults: 2,
    total: 3,
    comments: [
      {
        id: '50003',
        author: { accountId: 'account-19', displayName: 'Engineer' },
        created: '2026-12-02T14:00:00.000+0200',
        updated: '2026-12-02T14:00:00.000+0200',
        body: 'A declined payment stays on the checkout page.',
      },
    ],
  },
};
