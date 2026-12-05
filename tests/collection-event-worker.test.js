const test = require('node:test');
const assert = require('node:assert/strict');
const worker = require('../api/collection-event-worker');
const collection = '11111111-1111-4111-8111-111111111111';
const event = '22222222-2222-4222-8222-222222222222';
const marker = '33333333-3333-4333-8333-333333333333';
const revision = '44444444-4444-4444-8444-444444444444';
const groupA = '55555555-5555-4555-8555-555555555555';
const groupB = '66666666-6666-4666-8666-666666666666';
const challengeA = '77777777-7777-4777-8777-777777777777';
const challengeB = '88888888-8888-4888-8888-888888888888';

function reply(value, status = 200) {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(value) };
}

function response() {
  return { statusCode: 200, status(value) { this.statusCode = value; return this; }, json(value) { this.body = value; return this; } };
}

test('W01 rejects non-POST requests without any network call', async () => {
  const prior = global.fetch;
  global.fetch = async () => { throw new Error('unexpected network call'); };
  try {
    const res = response();
    await worker({ method: 'GET', headers: {}, body: {} }, res);
    assert.equal(res.statusCode, 405);
    assert.deepEqual(res.body, { error: 'method_not_allowed' });
  } finally { global.fetch = prior; }
});

test('W02 refuses a validly signed call while the worker is disabled before any network call', async () => {
  const oldEnabled = process.env.COLLECTION_WORKER_ENABLED;
  const oldSecret = process.env.COLLECTION_WORKER_HMAC_SECRET;
  process.env.COLLECTION_WORKER_ENABLED = 'false';
  process.env.COLLECTION_WORKER_HMAC_SECRET = 'test-worker-secret';
  const timestamp = String(Date.now());
  const signature = worker.expectedSignature(event, timestamp, process.env.COLLECTION_WORKER_HMAC_SECRET);
  const prior = global.fetch;
  global.fetch = async () => { throw new Error('unexpected network call'); };
  try {
    const res = response();
    await worker({ method: 'POST', headers: { 'x-vistory-worker-timestamp': timestamp, 'x-vistory-worker-signature': signature }, body: { event_id: event } }, res);
    assert.equal(res.statusCode, 503);
    assert.deepEqual(res.body, { error: 'worker_disabled' });
  } finally {
    global.fetch = prior;
    if (oldEnabled === undefined) delete process.env.COLLECTION_WORKER_ENABLED; else process.env.COLLECTION_WORKER_ENABLED = oldEnabled;
    if (oldSecret === undefined) delete process.env.COLLECTION_WORKER_HMAC_SECRET; else process.env.COLLECTION_WORKER_HMAC_SECRET = oldSecret;
  }
});

test('W03 persists one immutable challenge per server-provided group audience', async () => {
  const calls = [];
  let persisted = [];
  const prior = global.fetch;
  global.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    if (options.method === 'POST') {
      const rows = JSON.parse(options.body);
      const array = Array.isArray(rows) ? rows : [rows];
      persisted = array.map((row, index) => ({ id: index === 0 ? challengeA : challengeB, group_id: row.group_id }));
      return reply(persisted, 201);
    }
    return reply(persisted);
  };
  const prepared = {
    status: 'ready', collection_id: collection, collection_event_id: event, marker_id: marker,
    revision_id: revision, narrative: 'immutable revision only', group_ids: [groupA, groupB],
    fires_at: '2026-10-06T14:00:00.000Z', closes_at: '2026-10-07T14:00:00.000Z',
  };
  const question = { question: 'Q', answer_a: 'A', answer_b: 'B', answer_c: 'C', answer_d: 'D', correct_answer: 'a' };
  try {
    await worker.persistChallenges('https://local.test', 'disposable-service-key', prepared, question);
    assert.equal(calls.length, 3);
    const rows = JSON.parse(calls[1].options.body);
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((row) => row.group_id), [groupA, groupB]);
    assert.ok(rows.every((row) => row.collection_id === collection && row.marker_content_revision_id === revision && row.content_revision_binding_status === 'bound'));
  } finally { global.fetch = prior; }
});

test('W04 notification handling skips a user without an eligible push target and never calls the push provider', async () => {
  const calls = [];
  const prior = global.fetch;
  global.fetch = async (url, options = {}) => { calls.push({ url: String(url), options }); return reply([]); };
  try {
    await worker.processNotification('https://local.test', 'disposable-service-key', event, { target_user_id: groupA }, { marker_id: marker, title: 'Immutable title' });
    assert.equal(calls.length, 1);
    assert.ok(calls[0].url.includes('/rest/v1/users?'));
    assert.ok(!calls.some((call) => call.url.includes('exp.host')));
  } finally { global.fetch = prior; }
});

test('W05 dispatcher projects notification recipients and processes later trivia after a push failure', async (t) => {
  const dispatcher = require('../api/collection-event-dispatch');
  const now = Date.now();
  let collectedAt = now - 60 * 60 * 1000;
  const config = {
    COLLECTION_PUSH_CUTOFF_UTC: new Date(collectedAt).toISOString(),
    SUPABASE_URL: 'https://database.invalid',
    SUPABASE_SERVICE_ROLE_KEY: 'synthetic-database-key',
    ANTHROPIC_API_KEY: 'synthetic-provider-key',
    COLLECTION_WORKER_ENABLED: 'true',
    CRON_SECRET: 'synthetic-cron-key',
  };
  const origEnv = Object.fromEntries(Object.keys(config).map((key) => [key, process.env[key]]));
  Object.assign(process.env, config);
  const pushTarget = '99999999-9999-4999-8999-999999999999';
  const effects = [
    { effect_key: 'activity:one', effect_type: 'group_activity', target_user_id: null },
    { effect_key: 'discovery:one', effect_type: 'discovery', target_user_id: pushTarget },
    { effect_key: 'push:one', effect_type: 'notification', target_user_id: pushTarget },
    { effect_key: 'trivia:one', effect_type: 'trivia', target_user_id: null },
  ];
  const chronology = [];
  let failPush = false;
  let persisted = [];
  const completed = new Set();
  const previousFetch = global.fetch;
  const originalNow = Date.now;
  Date.now = () => now;
  global.fetch = async (input, options = {}) => {
    const url = new URL(input);
    const path = url.pathname;
    const body = options.body ? JSON.parse(options.body) : {};
    if (url.hostname === 'exp.host') {
      assert.equal(body.to, 'synthetic-push-token');
      chronology.push('push provider');
      return reply({}, failPush ? 502 : 200);
    }
    if (url.hostname === 'api.anthropic.com') {
      chronology.push('trivia provider');
      return { ok: true, json: async () => ({ content: [{ type: 'text', text: JSON.stringify({
        question: 'What did the demo marker describe?', answer_a: 'A fictional mill', answer_b: 'A fort',
        answer_c: 'A canal', answer_d: 'A school', correct_answer: 'a',
      }) }] }) };
    }
    assert.equal(url.hostname, 'database.invalid');
    if (path.endsWith('/list_collection_event_dispatch_candidates')) {
      assert.equal(body.p_limit, 10);
      return { ok: true, json: async () => [{ event_id: event }] };
    }
    if (path.endsWith('/register_collection_event_effects')) return reply(null);
    if (path.endsWith('/collection_event_effects')) {
      const fields = url.searchParams.get('select').split(',');
      return reply(effects.filter((item) => !completed.has(item.effect_key))
        .map((item) => Object.fromEntries(fields.map((field) => [field, item[field]]))));
    }
    if (path.endsWith('/claim_collection_event_effect')) return reply(true);
    if (path.endsWith('/execute_collection_event_db_effect') || path.endsWith('/complete_collection_event_effect')) {
      completed.add(body.p_effect_key);
      chronology.push(body.p_effect_key);
      return reply(true);
    }
    if (path.endsWith('/fail_collection_event_effect')) {
      chronology.push(body.p_error);
      return reply(true);
    }
    if (path.endsWith('/prepare_trivia_generation_for_event')) return reply({
      status: 'ready', marker_id: marker, collection_id: collection, collection_event_id: event,
      revision_id: revision, group_ids: [groupA, groupB], narrative: 'A fictional mill',
      fires_at: new Date(collectedAt + 60 * 60 * 1000).toISOString(),
      closes_at: new Date(collectedAt + 25 * 60 * 60 * 1000).toISOString(),
    });
    if (path.endsWith('/users')) {
      assert.equal(url.searchParams.get('id'), 'eq.' + pushTarget);
      return reply([{ push_token: 'synthetic-push-token', notifications_enabled: true }]);
    }
    assert.equal(path, '/rest/v1/trivia_challenges');
    if (options.method === 'POST') {
      persisted = body.map((item, index) => ({ ...item, id: [challengeA, challengeB][index] }));
      return reply(persisted, 201);
    }
    return reply(persisted);
  };
  const dispatch = async () => {
    const result = response();
    await dispatcher({ method: 'GET', headers: { authorization: 'Bearer synthetic-cron-key' } }, result);
    assert.equal(result.statusCode, 200);
    return result.body;
  };
  try {
    assert.equal((await dispatch()).processed, 1);
    assert.deepEqual(chronology, ['activity:one', 'discovery:one', 'push provider', 'push:one', 'trivia provider', 'trivia:one']);
    assert.deepEqual(persisted.map((item) => [item.group_id, item.marker_content_revision_id]), [[groupA, revision], [groupB, revision]]);

    completed.clear();
    persisted = [];
    chronology.length = 0;
    failPush = true;
    assert.equal((await dispatch()).processed, 0);
    assert.deepEqual(chronology, ['activity:one', 'discovery:one', 'push provider', 'push provider 502', 'trivia provider', 'trivia:one']);

    chronology.length = 0;
    failPush = false;
    assert.equal((await dispatch()).processed, 1);
    assert.deepEqual(chronology, ['push provider', 'push:one']);
    assert.equal(persisted.length, 2);
    assert.ok(persisted.every((row) =>
      Date.parse(row.fires_at) === collectedAt + 60 * 60 * 1000 &&
      Date.parse(row.closes_at) === collectedAt + 25 * 60 * 60 * 1000));
    const reset = () => {
      completed.clear();
      persisted = [];
      chronology.length = 0;
    };

    await t.test('pre-cutoff push is completed once, while unexpired trivia keeps its window', async () => {
      reset();
      process.env.COLLECTION_PUSH_CUTOFF_UTC = new Date(now - 30 * 60 * 1000).toISOString();
      assert.equal((await dispatch()).processed, 1);
      assert.deepEqual(chronology, ['activity:one', 'discovery:one', 'push:one', 'trivia provider', 'trivia:one']);
      assert.equal(persisted.length, 2);
      chronology.length = 0;
      assert.equal((await dispatch()).processed, 1);
      assert.deepEqual(chronology, []);
    });

    await t.test('expired trivia at its exact close is completed without calling the provider', async () => {
      reset();
      collectedAt = now - 25 * 60 * 60 * 1000;
      assert.equal((await dispatch()).processed, 1);
      assert.deepEqual(chronology, ['activity:one', 'discovery:one', 'push:one', 'trivia:one']);
      assert.deepEqual(persisted, []);
    });

    collectedAt = now - 60 * 60 * 1000;
    for (const [label, cutoff] of [
      ['missing', undefined],
      ['malformed', '2026-02-30T12:00:00Z'],
      ['future', new Date(now + 1).toISOString()],
    ]) {
      await t.test(label + ' cutoff fails push without blocking fresh trivia', async () => {
        reset();
        if (cutoff === undefined) delete process.env.COLLECTION_PUSH_CUTOFF_UTC;
        else process.env.COLLECTION_PUSH_CUTOFF_UTC = cutoff;
        assert.equal((await dispatch()).processed, 0);
        assert.deepEqual(chronology, ['activity:one', 'discovery:one', 'invalid or missing collection push cutoff', 'trivia provider', 'trivia:one']);
        assert.equal(completed.has('push:one'), false);
        assert.equal(persisted.length, 2);
      });
    }

  } finally {
    global.fetch = previousFetch;
    Date.now = originalNow;
    for (const [name, value] of Object.entries(origEnv)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
});
