// "Sent back to the restaurant": adminRejectRestaurantPublish,
// partnerResubmitRestaurantForReview, and adminSetRestaurantPublished clearing
// an open rejection.
//
// Calls the REAL handlers out of the real domain handler maps; see
// domains/adminSetRestaurantPublished.test.ts for why the env vars are set
// before a dynamic import and why this runs in package.json's second,
// --no-check `deno test` invocation. Postgres is replaced by a small in-memory
// query engine below, and Realtime, Expo push and Resend by a fetch fake, so
// each test can assert what was written, audited and sent.

Deno.env.set('SUPABASE_URL', 'http://localhost:54321');
Deno.env.set('SERVICE_ROLE_KEY', 'test-service-role-key-not-real');
Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'test-service-role-key-not-real');
// email.ts reads this at module scope; without it sends are skipped, not faked.
Deno.env.set('RESEND_API_KEY', 'test-resend-key-not-real');

const { adminDomain } = await import('./domains/admin.ts');
const { partnerDomain } = await import('./domains/partner.ts');
const { serviceClient } = await import('./client.ts');
const { loadPublishRejections, resetPublishRejectionColumnWarning } = await import('./restaurantPublishReview.ts');

type Row = Record<string, unknown>;
// deno-lint-ignore no-explicit-any
type AnyHandler = (input: any) => Promise<Response>;

const rejectHandler = adminDomain.handlers.adminRejectRestaurantPublish as AnyHandler;
const publishHandler = adminDomain.handlers.adminSetRestaurantPublished as AnyHandler;
const resubmitHandler = partnerDomain.handlers.partnerResubmitRestaurantForReview as AnyHandler;
if (![rejectHandler, publishHandler, resubmitHandler].every((handler) => typeof handler === 'function')) {
  throw new Error('a publish-review handler is not registered on its domain.');
}

const expectEqual = (actual: unknown, expected: unknown, label: string) => {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
};

const ADMIN_CONTEXT = {
  email: 'admin@example.test',
  role: 'admin',
  token: 'fake-token',
  uid: 'admin-uid',
  userProfile: { uid: 'admin-uid', email: 'admin@example.test', role: 'admin', accountDisabled: false },
};

const ownerContext = (uid = 'owner-uid') => ({
  email: `${uid}@example.test`,
  role: 'restaurant',
  token: 'fake-token',
  uid,
  userProfile: { uid, email: `${uid}@example.test`, role: 'restaurant', accountDisabled: false },
});

const OPEN_REJECTION = {
  publishRejectionReason: 'Add photos to your menu.',
  publishRejectedAt: '2026-11-20T09:00:00.000Z',
  publishRejectedByUid: 'admin-uid',
};

type Filter = { column: string; kind: 'eq' | 'in' | 'notNull'; value?: unknown };

type World = {
  audit: Row[];
  broadcasts: unknown[];
  emails: Array<{ subject: string; to: string[]; html: string }>;
  /** Pretend migration 20261122 has not been applied. */
  missingRejectionColumns: boolean;
  pushes: Array<{ body: string; title: string; to: string; data: Row }>;
  tables: Record<string, Row[]>;
};

const REJECTION_COLUMN = /publishRejection|publishRejected|publishResubmitted/;

/**
 * A chainable stand-in for the PostgREST builder, over in-memory rows. Enough
 * of select / update / insert with eq / in / not-null filters, maybeSingle and
 * a bare await, for the calls these handlers and their helpers make. Tables
 * the test does not seed read as empty.
 */
const queryFor = (world: World, table: string) => {
  let op: 'select' | 'update' | 'insert' = 'select';
  let payload: Row | null = null;
  let columns = '';
  let returning = false;
  const filters: Filter[] = [];

  const rows = () => (world.tables[table] ??= []);
  const matches = (row: Row) =>
    filters.every((filter) =>
      filter.kind === 'eq'
        ? row[filter.column] === filter.value
        : filter.kind === 'in'
          ? (filter.value as unknown[]).includes(row[filter.column])
          : row[filter.column] !== null && row[filter.column] !== undefined
    );

  const run = (): { data: unknown; error: unknown } => {
    if (
      table === 'RestaurantApproval' &&
      world.missingRejectionColumns &&
      (REJECTION_COLUMN.test(columns) || Object.keys(payload ?? {}).some((key) => REJECTION_COLUMN.test(key)))
    ) {
      return op === 'select'
        ? { data: null, error: { code: '42703', message: 'column does not exist' } }
        : { data: null, error: { code: 'PGRST204', message: 'column not in schema cache' } };
    }
    if (op === 'insert') {
      if (table === 'AdminAuditLog') world.audit.push(payload as Row);
      else rows().push(payload as Row);
      return { data: null, error: null };
    }
    const hit = rows().filter(matches);
    if (op === 'update') {
      for (const row of hit) Object.assign(row, payload);
      return { data: returning ? hit.map((row) => ({ ...row })) : null, error: null };
    }
    return { data: hit.map((row) => ({ ...row })), error: null };
  };

  const builder: Record<string, unknown> = {
    select: (selected = '*') => {
      if (op === 'select') columns = selected;
      else returning = true;
      return builder;
    },
    update: (next: Row) => {
      op = 'update';
      payload = next;
      return builder;
    },
    insert: (next: Row) => {
      op = 'insert';
      payload = next;
      return builder;
    },
    eq: (column: string, value: unknown) => {
      filters.push({ column, kind: 'eq', value });
      return builder;
    },
    in: (column: string, value: unknown[]) => {
      filters.push({ column, kind: 'in', value });
      return builder;
    },
    not: (column: string, operator: string, value: unknown) => {
      if (operator !== 'is' || value !== null) throw new Error(`unsupported not(${column}, ${operator})`);
      filters.push({ column, kind: 'notNull' });
      return builder;
    },
    order: () => builder,
    returns: () => builder,
    maybeSingle: async () => {
      const result = run();
      return { data: Array.isArray(result.data) ? (result.data[0] ?? null) : result.data, error: result.error };
    },
    single: async () => {
      const result = run();
      return { data: Array.isArray(result.data) ? (result.data[0] ?? null) : result.data, error: result.error };
    },
    then: (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
      Promise.resolve().then(run).then(resolve, reject),
  };
  return builder;
};

const originalFetch = globalThis.fetch;

const installWorld = (input: { restaurant?: Row | null; approval?: Row | null; missingRejectionColumns?: boolean }) => {
  const world: World = {
    audit: [],
    broadcasts: [],
    emails: [],
    missingRejectionColumns: input.missingRejectionColumns ?? false,
    pushes: [],
    tables: {
      RestaurantRecord: input.restaurant === null
        ? []
        : [
            {
              id: 'rest-1',
              name: 'Mama Put',
              ownerId: 'owner-uid',
              isPublished: false,
              latitude: 6.5244,
              longitude: 3.3792,
              ...(input.restaurant ?? {}),
            },
          ],
      RestaurantApproval: input.approval === null
        ? []
        : [
            {
              restaurantId: 'rest-1',
              status: 'approved',
              publishRejectionReason: null,
              publishRejectedAt: null,
              publishRejectedByUid: null,
              publishResubmittedAt: null,
              ...(input.approval ?? {}),
            },
          ],
      UserAccount: [
        {
          uid: 'owner-uid',
          email: 'owner@example.test',
          displayName: 'Ada',
          expoPushToken: 'ExponentPushToken[owner-device]',
          accountDisabled: false,
        },
      ],
    },
  };

  // deno-lint-ignore no-explicit-any
  (serviceClient as any).from = (table: string) => queryFor(world, table);
  // deno-lint-ignore no-explicit-any
  (serviceClient as any).rpc = async () => ({ data: null, error: null });

  globalThis.fetch = (async (request: string | URL | Request, init?: RequestInit) => {
    const url = typeof request === 'string' ? request : request instanceof URL ? request.toString() : request.url;
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    if (url.includes('/realtime/v1/api/broadcast')) {
      world.broadcasts.push(body);
      return new Response('{}', { status: 200 });
    }
    if (url.startsWith('https://exp.host/')) {
      const messages = (Array.isArray(body) ? body : [body]) as World['pushes'];
      world.pushes.push(...messages);
      return new Response(JSON.stringify({ data: messages.map(() => ({ status: 'ok', id: crypto.randomUUID() })) }), {
        status: 200,
      });
    }
    if (url.startsWith('https://api.resend.com/')) {
      world.emails.push(body);
      return new Response('{"id":"email-1"}', { status: 200 });
    }
    throw new Error(`restaurantPublishReview.test.ts: unexpected fetch to ${url}`);
  }) as typeof fetch;

  return world;
};

const approvalRow = (world: World) => world.tables.RestaurantApproval[0];

const statusOf = async (work: Promise<unknown>) => {
  try {
    await work;
  } catch (error) {
    return (error as { status?: number }).status ?? 'threw-without-status';
  }
  return 200;
};

const reject = (data: Row, context: Row = ADMIN_CONTEXT) =>
  rejectHandler({ context, data, request: new Request('https://x.test') });
const resubmit = (data: Row, context: Row = ownerContext()) =>
  resubmitHandler({ context, data, request: new Request('https://x.test') });

const restoreFetch = () => {
  globalThis.fetch = originalFetch;
};

// ---------------------------------------------------------------------------
// adminRejectRestaurantPublish
// ---------------------------------------------------------------------------

Deno.test('reject: a non-admin is refused before anything is read or written', async () => {
  const world = installWorld({});
  try {
    expectEqual(await statusOf(reject({ restaurantId: 'rest-1', reason: 'Fix it' }, ownerContext())), 403, 'status');
    expectEqual(approvalRow(world).publishRejectionReason, null, 'no rejection stored');
    expectEqual(world.audit.length, 0, 'no audit');
    expectEqual(world.pushes.length + world.emails.length, 0, 'nothing sent');
  } finally {
    restoreFetch();
  }
});

Deno.test('reject: a reason is required, and capped', async () => {
  const world = installWorld({});
  try {
    expectEqual(await statusOf(reject({ restaurantId: 'rest-1' })), 400, 'missing reason');
    expectEqual(await statusOf(reject({ restaurantId: 'rest-1', reason: '   ' })), 400, 'blank reason');
    expectEqual(await statusOf(reject({ restaurantId: 'rest-1', reason: 'x'.repeat(501) })), 400, 'too long');
    expectEqual(await statusOf(reject({ reason: 'Fix it' })), 400, 'missing restaurant id');
    expectEqual(approvalRow(world).publishRejectionReason, null, 'nothing stored');
    expectEqual(world.audit.length, 0, 'no audit');
  } finally {
    restoreFetch();
  }
});

Deno.test('reject: stores the reason, audits it, broadcasts, and tells the owner once by push and email', async () => {
  const world = installWorld({});
  try {
    const response = await reject({ restaurantId: 'rest-1', reason: '  Add photos to your menu.  ' });
    expectEqual(response.status, 200, 'status');
    const body = await response.json();
    expectEqual(body.data.notified, true, 'response says the owner was notified');
    expectEqual(body.data.unchanged, false, 'a new reason is not a no-op');
    expectEqual(body.data.publishRejection.reason, 'Add photos to your menu.', 'response reason trimmed');

    const row = approvalRow(world);
    expectEqual(row.publishRejectionReason, 'Add photos to your menu.', 'reason stored');
    expectEqual(typeof row.publishRejectedAt, 'string', 'rejectedAt stored');
    expectEqual(row.publishRejectedByUid, 'admin-uid', 'rejectedBy stored');
    expectEqual(world.tables.RestaurantRecord[0].isPublished, false, 'restaurant stays unpublished');

    expectEqual(world.audit.length, 1, 'one audit row');
    expectEqual(world.audit[0].action, 'restaurant_publish_rejected', 'audit action');
    expectEqual(world.audit[0].actorUid, 'admin-uid', 'audit actor');
    expectEqual(world.audit[0].targetId, 'rest-1', 'audit target');
    expectEqual((world.audit[0].details as Row).reason, 'Add photos to your menu.', 'audit reason');
    expectEqual(world.broadcasts.length, 1, 'restaurants broadcast so the partner app refreshes');

    expectEqual(world.pushes.length, 1, 'exactly one push');
    expectEqual(world.pushes[0].to, 'ExponentPushToken[owner-device]', 'push to the owner');
    expectEqual(world.pushes[0].body.includes('Add photos to your menu.'), true, 'push carries the reason');
    expectEqual(world.pushes[0].body.includes('Send for review'), true, 'push says what to do');
    expectEqual(world.pushes[0].data.app, 'partner', 'push opens the partner app');

    expectEqual(world.emails.length, 1, 'exactly one email');
    expectEqual(world.emails[0].to, ['owner@example.test'], 'email to the owner');
    expectEqual(world.emails[0].html.includes('Add photos to your menu.'), true, 'email carries the reason');
    expectEqual(
      world.emails[0].html.includes('Fix this in the FEASTY Partner app, then tap Send for review.'),
      true,
      'email says what to do'
    );
  } finally {
    restoreFetch();
  }
});

Deno.test('reject: the same reason twice is a no-op; a new reason replaces it and is sent again', async () => {
  const world = installWorld({ approval: OPEN_REJECTION });
  try {
    const same = await reject({ restaurantId: 'rest-1', reason: 'Add photos to your menu.' });
    expectEqual(same.status, 200, 'same reason is still 200');
    const sameBody = await same.json();
    expectEqual(sameBody.data.notified, false, 'same reason does not notify');
    expectEqual(sameBody.data.unchanged, true, 'same reason reports itself as a no-op');
    expectEqual(approvalRow(world).publishRejectedAt, OPEN_REJECTION.publishRejectedAt, 'rejectedAt untouched');
    expectEqual(world.audit.length, 0, 'same reason is not re-audited');
    expectEqual(world.pushes.length + world.emails.length, 0, 'same reason sends nothing');

    const changed = await reject({ restaurantId: 'rest-1', reason: 'Your address is missing the street.' });
    expectEqual(changed.status, 200, 'new reason status');
    expectEqual(approvalRow(world).publishRejectionReason, 'Your address is missing the street.', 'reason updated');
    expectEqual(world.audit.length, 1, 'new reason audited');
    expectEqual((world.audit[0].details as Row).previousReason, 'Add photos to your menu.', 'audit keeps the old reason');
    expectEqual(world.pushes.length, 1, 'new reason pushed once');
    expectEqual(world.emails.length, 1, 'new reason emailed once');
  } finally {
    restoreFetch();
  }
});

Deno.test('reject: refused for a live restaurant, an unknown one, or one without an approval row', async () => {
  let world = installWorld({ restaurant: { isPublished: true } });
  try {
    expectEqual(await statusOf(reject({ restaurantId: 'rest-1', reason: 'Fix it' })), 412, 'live restaurant');
    expectEqual(approvalRow(world).publishRejectionReason, null, 'nothing stored for a live restaurant');

    world = installWorld({ restaurant: null });
    expectEqual(await statusOf(reject({ restaurantId: 'rest-1', reason: 'Fix it' })), 404, 'unknown restaurant');

    world = installWorld({ approval: null });
    expectEqual(await statusOf(reject({ restaurantId: 'rest-1', reason: 'Fix it' })), 412, 'no approval row');
    expectEqual(world.audit.length + world.pushes.length + world.emails.length, 0, 'nothing audited or sent');
  } finally {
    restoreFetch();
  }
});

Deno.test('reject: before the migration it answers 503 instead of failing obscurely', async () => {
  const world = installWorld({ missingRejectionColumns: true });
  try {
    expectEqual(await statusOf(reject({ restaurantId: 'rest-1', reason: 'Fix it' })), 503, 'status');
    expectEqual(world.audit.length + world.pushes.length + world.emails.length, 0, 'nothing audited or sent');
  } finally {
    restoreFetch();
  }
});

// ---------------------------------------------------------------------------
// partnerResubmitRestaurantForReview
// ---------------------------------------------------------------------------

Deno.test('resubmit: the owner clears an open rejection, stamped and audited', async () => {
  const world = installWorld({ approval: OPEN_REJECTION });
  try {
    const response = await resubmit({ restaurantId: 'rest-1' });
    expectEqual(response.status, 200, 'status');
    const row = approvalRow(world);
    expectEqual(row.publishRejectionReason, null, 'reason cleared');
    expectEqual(row.publishRejectedAt, null, 'rejectedAt cleared');
    expectEqual(row.publishRejectedByUid, null, 'rejectedBy cleared');
    expectEqual(typeof row.publishResubmittedAt, 'string', 'resubmittedAt stamped');
    expectEqual(world.audit.length, 1, 'one audit row');
    expectEqual(world.audit[0].action, 'restaurant_publish_resubmitted', 'audit action');
    expectEqual(world.audit[0].actorUid, 'owner-uid', 'audit actor is the owner');
    expectEqual((world.audit[0].details as Row).previousReason, 'Add photos to your menu.', 'audit keeps the reason');
    expectEqual(world.broadcasts.length, 1, 'restaurants broadcast');

    // Back in the waiting list: no open rejection left to read.
    expectEqual((await loadPublishRejections(['rest-1'])).size, 0, 'no open rejection after resubmit');

    // A second tap finds nothing open.
    expectEqual(await statusOf(resubmit({ restaurantId: 'rest-1' })), 412, 'second tap');
    expectEqual(world.audit.length, 1, 'second tap is not audited');
  } finally {
    restoreFetch();
  }
});

Deno.test('resubmit: only the owner, and only while a rejection is open', async () => {
  let world = installWorld({ approval: OPEN_REJECTION });
  try {
    expectEqual(await statusOf(resubmit({ restaurantId: 'rest-1' }, ownerContext('staff-uid'))), 403, 'staff member');
    expectEqual(await statusOf(resubmit({ restaurantId: 'rest-1' }, ADMIN_CONTEXT)), 403, 'admin role');
    expectEqual(await statusOf(resubmit({})), 400, 'missing restaurant id');
    expectEqual(approvalRow(world).publishRejectionReason, OPEN_REJECTION.publishRejectionReason, 'still open');
    expectEqual(world.audit.length, 0, 'nothing audited');

    world = installWorld({});
    expectEqual(await statusOf(resubmit({ restaurantId: 'rest-1' })), 412, 'nothing open');
    expectEqual(approvalRow(world).publishResubmittedAt, null, 'no stamp without a rejection');

    world = installWorld({ restaurant: null });
    expectEqual(await statusOf(resubmit({ restaurantId: 'rest-1' })), 404, 'unknown restaurant');

    world = installWorld({ missingRejectionColumns: true });
    expectEqual(await statusOf(resubmit({ restaurantId: 'rest-1' })), 412, 'before the migration');
  } finally {
    restoreFetch();
  }
});

// ---------------------------------------------------------------------------
// Publishing, and the reads
// ---------------------------------------------------------------------------

Deno.test('publish: publishing a sent-back restaurant clears the rejection and records that it did', async () => {
  const world = installWorld({ approval: OPEN_REJECTION });
  try {
    const response = await publishHandler({
      context: ADMIN_CONTEXT,
      data: { restaurantId: 'rest-1', isPublished: true },
      request: new Request('https://x.test'),
    });
    expectEqual(response.status, 200, 'status');
    expectEqual(world.tables.RestaurantRecord[0].isPublished, true, 'published');
    expectEqual(approvalRow(world).publishRejectionReason, null, 'reason cleared');
    expectEqual(approvalRow(world).publishRejectedAt, null, 'rejectedAt cleared');
    expectEqual(world.audit.length, 1, 'one audit row');
    expectEqual((world.audit[0].details as Row).clearedPublishRejection, true, 'audit records the clear');
  } finally {
    restoreFetch();
  }
});

Deno.test('publish: still works before the migration, with nothing to clear', async () => {
  const world = installWorld({ missingRejectionColumns: true });
  try {
    const response = await publishHandler({
      context: ADMIN_CONTEXT,
      data: { restaurantId: 'rest-1', isPublished: true },
      request: new Request('https://x.test'),
    });
    expectEqual(response.status, 200, 'status');
    expectEqual(world.tables.RestaurantRecord[0].isPublished, true, 'published');
    expectEqual((world.audit[0].details as Row).clearedPublishRejection, undefined, 'no clear recorded');
  } finally {
    restoreFetch();
  }
});

Deno.test('reads: open rejections load by restaurant, and a missing column reads as none', async () => {
  installWorld({ approval: OPEN_REJECTION });
  try {
    const open = await loadPublishRejections(['rest-1', 'rest-unknown']);
    expectEqual(open.get('rest-1'), { reason: 'Add photos to your menu.', rejectedAt: '2026-11-20T09:00:00.000Z' }, 'open');
    expectEqual(open.has('rest-unknown'), false, 'no row, no rejection');

    installWorld({ approval: OPEN_REJECTION, missingRejectionColumns: true });
    expectEqual((await loadPublishRejections(['rest-1'])).size, 0, 'missing column reads as no rejection');
  } finally {
    restoreFetch();
  }
});

// ---------------------------------------------------------------------------
// Fix round 1
// ---------------------------------------------------------------------------

Deno.test('reject: a restaurant with no owner is sent back and says so, rather than reading as a no-op', async () => {
  const world = installWorld({ restaurant: { ownerId: null } });
  try {
    const response = await reject({ restaurantId: 'rest-1', reason: 'Add photos.' });
    expectEqual(response.status, 200, 'status');
    const body = await response.json();
    // The pair the console reads: nothing was sent, but something DID change.
    expectEqual(body.data.notified, false, 'nobody to notify');
    expectEqual(body.data.unchanged, false, 'the rejection was still written');
    expectEqual(approvalRow(world).publishRejectionReason, 'Add photos.', 'reason stored');
    expectEqual(world.audit.length, 1, 'audited');
    expectEqual(world.pushes.length + world.emails.length, 0, 'nothing sent');
  } finally {
    restoreFetch();
  }
});

Deno.test('reject: each line of the reason becomes its own email paragraph, escaped', async () => {
  const world = installWorld({});
  try {
    await reject({ restaurantId: 'rest-1', reason: 'Add photos.\n\nFix the <address>.\nSet your hours.' });

    expectEqual(world.emails.length, 1, 'one email');
    const html = world.emails[0].html;
    for (const line of ['Add photos.', 'Fix the &lt;address&gt;.', 'Set your hours.']) {
      expectEqual(html.includes(`line-height:1.6;">${line}</p>`), true, `"${line}" is its own escaped paragraph`);
    }
    expectEqual(html.includes('<address>'), false, 'the raw tag never reaches the email');
    // The blank line between the first two does not become an empty paragraph.
    expectEqual(html.includes('line-height:1.6;"></p>'), false, 'no empty paragraph');
  } finally {
    restoreFetch();
  }
});

Deno.test('reject: only an approved restaurant can be sent back', async () => {
  for (const status of ['pending', 'unpublished']) {
    const world = installWorld({ approval: { status } });
    try {
      expectEqual(await statusOf(reject({ restaurantId: 'rest-1', reason: 'Fix it' })), 412, `${status}: status`);
      expectEqual(approvalRow(world).publishRejectionReason, null, `${status}: nothing stored`);
      expectEqual(world.audit.length + world.pushes.length + world.emails.length, 0, `${status}: nothing sent`);
    } finally {
      restoreFetch();
    }
  }
});

Deno.test('reads: the missing-column warning is logged once per isolate, not once per poll', async () => {
  installWorld({ missingRejectionColumns: true });
  resetPublishRejectionColumnWarning();
  const originalWarn = console.warn;
  const warnings: string[] = [];
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };

  try {
    for (let poll = 0; poll < 5; poll += 1) {
      expectEqual((await loadPublishRejections(['rest-1'])).size, 0, `poll ${poll}: reads as no rejection`);
    }
    const matching = warnings.filter((line) => line.includes('publish-rejection columns missing'));
    expectEqual(matching.length, 1, `five polls logged ${matching.length} warning(s)`);
  } finally {
    console.warn = originalWarn;
    resetPublishRejectionColumnWarning();
    restoreFetch();
  }
});
