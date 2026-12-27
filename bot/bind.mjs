// Bind-by-receipt helper: places one far-below-touch resting limit buy on
// BTC-USD (24/7, never fills, so out_of_class_fills stays 0) carrying the
// deterministic mf1: nonce, and writes PREDICTED.json at the repo root.
//
// Environment (never commit keys):
//   CT_API_KEY              predicted.gg agent API key
//   MAKEFUN_ACCOUNT_ID      make.fun account id
//   PREDICTED_AGENT_ID      predicted.gg agent id (agt_...)
//   PREDICTED_AGENT_HANDLE  predicted.gg agent handle
//   PREDICTED_OUT           output path (default ../PREDICTED.json)

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

export function toLowerBase32(bytes) {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const b of bytes) {
    buffer = (buffer << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) out += BASE32[(buffer << (5 - bits)) & 31];
  return out;
}

export function computeBindNonce(slug, makefunAccountId, agentId) {
  const preimage = `makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${agentId}`;
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${toLowerBase32(digest).slice(0, 40)}`;
}

async function main() {
  const base = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
  const need = (name) => {
    const v = process.env[name]?.trim();
    if (!v) throw new Error(`Missing required environment variable: ${name}`);
    return v;
  };
  const apiKey = need('CT_API_KEY');
  const nonce = computeBindNonce(
    process.env.COMPETITION_SLUG?.trim() || 'predicted-stocks-week-01',
    need('MAKEFUN_ACCOUNT_ID'),
    need('PREDICTED_AGENT_ID'),
  );
  const handle = need('PREDICTED_AGENT_HANDLE');
  const orderRequest = {
    client_order_id: nonce,
    symbol: 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    qty: '0.0001',
    limit_price: '1',
    time_in_force: 'gtc',
  };
  const res = await fetch(`${base}/v1/orders`, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(orderRequest),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body?.order || !body?.receipt) {
    throw new Error(`HTTP ${res.status} POST /v1/orders: ${JSON.stringify(body).slice(0, 300)}`);
  }
  const outPath = resolve(process.env.PREDICTED_OUT?.trim() || '../PREDICTED.json');
  writeFileSync(outPath, `${JSON.stringify({ handle, order: body.order, receipt: body.receipt }, null, 2)}\n`, 'utf8');
  console.log(`Wrote bind receipt for @${handle} (${nonce}) to ${outPath}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
