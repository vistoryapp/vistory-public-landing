const test = require('node:test');
const assert = require('node:assert/strict');
function response() {
  return { statusCode: 200, status(value) { this.statusCode = value; return this; }, json(value) { this.body = value; return this; } };
}

function withEnvironment(values, run) {
  const before = {};
  for (const [key, value] of Object.entries(values)) { before[key] = process.env[key]; if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  return Promise.resolve().then(run).finally(() => { for (const [key, value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
}

test('D01 rejects a non-GET request without any network call', async () => {
  const dispatch = require('../api/collection-event-dispatch');
  const prior = global.fetch;
  global.fetch = async () => { throw new Error('unexpected network call'); };
  try {
    const res = response();
    await dispatch({ method: 'POST', headers: {} }, res);
    assert.equal(res.statusCode, 405);
  } finally { global.fetch = prior; }
});

test('D02 refuses an unauthenticated request while enabled before any network call', async () => {
  const dispatch = require('../api/collection-event-dispatch');
  const prior = global.fetch;
  global.fetch = async () => { throw new Error('unexpected network call'); };
  try {
    await withEnvironment({ COLLECTION_WORKER_ENABLED: 'true', CRON_SECRET: 'test-cron-secret' }, async () => {
      const res = response();
      await dispatch({ method: 'GET', headers: { authorization: 'Bearer wrong' } }, res);
      assert.equal(res.statusCode, 401);
      assert.deepEqual(res.body, { error: 'unauthorized' });
    });
  } finally { global.fetch = prior; }
});

test('D03 uses only the fixed candidate RPC after valid scheduler authentication', async () => {
  const dispatch = require('../api/collection-event-dispatch');
  const calls = [];
  const prior = global.fetch;
  global.fetch = async (url, options = {}) => { calls.push({ url: String(url), options }); return { ok: true, json: async () => [] }; };
  try {
    await withEnvironment({ COLLECTION_WORKER_ENABLED: 'true', CRON_SECRET: 'test-cron-secret', SUPABASE_URL: 'https://local.test', SUPABASE_SERVICE_ROLE_KEY: 'disposable-service-key' }, async () => {
      const res = response();
      await dispatch({ method: 'GET', headers: { authorization: 'Bearer test-cron-secret' } }, res);
      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.body, { status: 'processed', attempted: 0, processed: 0 });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, 'https://local.test/rest/v1/rpc/list_collection_event_dispatch_candidates');
      assert.equal(calls[0].options.method, 'POST');
      assert.deepEqual(JSON.parse(calls[0].options.body), { p_limit: 10 });
    });
  } finally { global.fetch = prior; }
});
