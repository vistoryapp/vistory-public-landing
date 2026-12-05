// Internal scheduler entry point for post-cutover collection events only.
// No cron schedule is configured here: selecting a Vercel plan/cadence and
// enabling this worker remain separate production release decisions.
const crypto = require('node:crypto');
const { processEvent } = require('./collection-event-worker');

function equalSecret(provided, expected) {
  if (!provided || !expected) return false;
  const left = Buffer.from(provided);
  const right = Buffer.from(expected);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function serviceHeaders(key) {
  return { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' };
}

module.exports = async (req, res) => {
  if (req.method !== 'GET') return res.status(405).json({ error: 'method_not_allowed' });
  if (process.env.COLLECTION_WORKER_ENABLED !== 'true') return res.status(503).json({ error: 'worker_disabled' });
  const authorization = String(req.headers.authorization || '');
  const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
  if (!equalSecret(token, process.env.CRON_SECRET)) return res.status(401).json({ error: 'unauthorized' });

  const url = process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceKey) return res.status(503).json({ error: 'dispatcher_unavailable' });
  try {
    const candidates = await fetch(`${url}/rest/v1/rpc/list_collection_event_dispatch_candidates`, {
      method: 'POST',
      headers: serviceHeaders(serviceKey),
      body: JSON.stringify({ p_limit: 10 }),
    });
    if (!candidates.ok) throw new Error('candidate lookup failed');
    const rows = await candidates.json();
    let processed = 0;
    for (const row of Array.isArray(rows) ? rows : []) {
      if (typeof row?.event_id !== 'string') continue;
      try { await processEvent(row.event_id); processed += 1; } catch { /* later dispatcher run retries safely */ }
    }
    return res.status(200).json({ status: 'processed', attempted: Array.isArray(rows) ? rows.length : 0, processed });
  } catch {
    return res.status(503).json({ error: 'dispatcher_unavailable' });
  }
};
