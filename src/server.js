// HTTP front of x402 pay-per-launch.
//
//   GET  /api/launch   what a launch costs and whether launches are open
//   POST /api/launch   body { name, symbol, description?, link?, image? }
//                      without a payment: 402 with a PAYMENT-REQUIRED header (x402 v2)
//                      with PAYMENT-SIGNATURE: charges the USDC, launches, answers with the token
//                      with `wallet`, `signature`, `nonce` and `expires` in the body and free
//                      launches on: launches for nothing. The relayer pays the gas and `wallet`
//                      becomes the creator, once its signature of the launch message is verified.
//                      One per wallet.
import { createServer } from 'node:http';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { CHAIN_ID, FREE_SCHEMA, NETWORK, ROUTE, SIGN_TTL_S, USDC, INPUT_SCHEMA, cleanWallet, launchMessage, messageTemplate, parseBody, parseProof, readConfig } from './config.js';
import { runFreeLaunch, runPaidLaunch } from './flow.js';
import { openStore } from './store.js';

const MAX_BODY = 32 * 1024; // a smart wallet's signature can run to several kilobytes

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error('body too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null')); } catch { reject(Object.assign(new Error('the body is not valid JSON'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(JSON.stringify(body ?? {}));
}

/** Fixed-window counter per key, in memory. */
function limiter() {
  const hits = new Map();
  return (key, max, windowMs) => {
    const now = Date.now();
    const h = hits.get(key);
    if (!h || now > h.until) { hits.set(key, { n: 1, until: now + windowMs }); return false; }
    h.n += 1;
    return h.n > max;
  };
}

/** `chain` is injected so the server can be tested without a key or a network. */
export function createApp(cfg, chain, store) {
  const limited = limiter();
  const scan = (hash) => `https://basescan.org/tx/${hash}`;
  const payment = (payer, tx) => ({ payer, amount_usdc: cfg.priceUsd, tx, basescan: tx ? scan(tx) : null });
  const DAY = 24 * 60 * 60_000;
  const freeToday = () => store.count(DAY, (r) => r.free);

  async function status() {
    if (!cfg.enabled) return { live: false, reason: 'not configured', network: NETWORK, asset: USDC };
    let funded = null;
    try { funded = (await chain.balance()) >= BigInt(Math.round(cfg.maxGasEth * 2e18)); } catch { /* unknown */ }
    return { live: funded !== false, reason: funded === false ? 'the relayer needs gas' : null, free: cfg.free && freeToday() < cfg.freePerDay, price_usdc: cfg.priceUsd, per_wallet: cfg.perWallet, network: NETWORK, asset: USDC, pay_to: chain.payTo, relayer: chain.relayer, body: INPUT_SCHEMA,
      free_body: FREE_SCHEMA,
      sign: { method: 'personal_sign', domain: cfg.signDomain, chain_id: CHAIN_ID, ttl_s: SIGN_TTL_S, smart_wallets: ['ERC-1271', 'ERC-6492'], message: messageTemplate(cfg.signDomain) } };
  }

  function reply(res, out) {
    if (out.free) return replyFree(res, out);
    switch (out.kind) {
      case 'launched':
        return send(res, 200, {
          ok: true, status: 'launched', token: out.token, name: out.input.name, symbol: out.input.symbol, creator: out.payer,
          launch_tx: out.launchTx, url: `https://www.clanker.world/clanker/${out.token}`, basescan: scan(out.launchTx),
          payment: payment(out.payer, out.settleTx), ...(out.replay ? { replay: true } : {}),
        }, out.headers);
      case 'pending':
        return send(res, 202, { ok: false, status: 'pending', launch_tx: out.launchTx, basescan: scan(out.launchTx), payment: payment(out.payer, out.settleTx), retry_same_payment: true, message: 'The launch was sent and is not confirmed yet. Do not pay again: send this same request with the same PAYMENT-SIGNATURE header in a minute to get the result.' });
      case 'paid':
        console.error('[launch] paid, not launched:', out.payer, out.reason);
        return send(res, 502, { ok: false, status: 'paid', payment: payment(out.payer, out.settleTx), retry_same_payment: true, message: 'The payment settled but the launch is not on chain. Do not pay again: send this same request with the same PAYMENT-SIGNATURE header and it launches without another charge.' }, out.headers);
      case 'uncertain':
        console.error('[launch] uncertain send:', out.payer, out.reason);
        return send(res, 502, { ok: false, status: 'uncertain', payment: payment(out.payer, out.settleTx), message: `The payment settled and the launch may or may not have been sent. It is not retried automatically, because a second send could launch a second token. Check ${cfg.siteUrl} for contact and quote the payment transaction.` });
      case 'settling':
        console.error('[launch] settlement outcome unknown:', out.reason);
        return send(res, 503, { ok: false, status: 'settling', retry_same_payment: true, message: 'The payment is still settling. Do not pay again: send this same request with the same PAYMENT-SIGNATURE header shortly.' }, { 'retry-after': String(out.retryAfterS) });
      case 'payment':
        return send(res, out.response.status, out.response.body ?? {}, out.response.headers);
      case 'expired':
        return send(res, 402, { error: 'this payment authorization expired without being charged. Send the request again without a payment header to get a fresh PAYMENT-REQUIRED.' });
      default:
        return send(res, out.status, { error: out.error });
    }
  }

  function replyFree(res, out) {
    switch (out.kind) {
      case 'launched':
        return send(res, 200, {
          ok: true, status: 'launched', token: out.token, name: out.input.name, symbol: out.input.symbol, creator: out.payer,
          launch_tx: out.launchTx, url: `https://www.clanker.world/clanker/${out.token}`, basescan: scan(out.launchTx), ...(out.replay ? { replay: true } : {}),
        });
      case 'pending':
        return send(res, 202, { ok: false, status: 'pending', launch_tx: out.launchTx, basescan: scan(out.launchTx), retry_same_request: true, message: 'The launch was sent and is not confirmed yet. Send this same request again in a minute to get the result.' });
      case 'paid':
        console.error('[launch] free, not launched:', out.payer, out.reason);
        return send(res, 502, { ok: false, status: 'not_launched', retry_same_request: true, message: 'The launch did not go through. Send this same request again to retry it.' });
      case 'uncertain':
        console.error('[launch] free, uncertain send:', out.payer, out.reason);
        return send(res, 502, { ok: false, status: 'uncertain', message: `The launch may or may not have been sent. It is not retried automatically, because a second send could launch a second token. Check ${cfg.siteUrl} for contact.` });
      default:
        return send(res, out.status ?? 500, { error: out.error ?? 'internal error' });
    }
  }

  const chainDeps = () => ({
    nowS: () => Math.floor(Date.now() / 1000),
    store,
    authorizationUsed: async () => null,
    plan: (payer, input) => chain.plan(payer, input),
    send: (payer, input, onSent) => chain.send(payer, input, onSent),
    receipt: (hash) => chain.receipt(hash),
  });

  async function freeLaunch(res, wallet, input, ip, body) {
    if (!cfg.free) return send(res, 403, { error: 'free launches are not open on this server. Send the request without `wallet` to pay with x402.' });
    // the wallet named as creator has to be the one that signed this exact launch
    const parsed = parseProof(body, Math.floor(Date.now() / 1000));
    if (!parsed.ok) return send(res, 400, { error: parsed.error });
    const { proof } = parsed;
    const message = launchMessage({ domain: cfg.signDomain, creator: wallet, name: input.name, symbol: input.symbol, nonce: proof.nonce, expires: proof.expires });
    let signed;
    try {
      signed = await chain.verifySignature(wallet, message, proof.signature);
    } catch (e) {
      console.error('[launch] signature could not be checked:', e?.shortMessage ?? e?.message);
      return send(res, 503, { error: 'the signature could not be checked right now. Nothing was launched. Send the same request again shortly.' });
    }
    if (signed !== true) return send(res, 401, { error: 'the signature is not this wallet signing this launch. Sign exactly the message below with the creator wallet.', message });
    const deps = {
      ...chainDeps(),
      limit(w, from) {
        if (store.countFor(w) > 0) return 'this wallet already used its launch here. One free launch per wallet.';
        if (store.count(DAY, (r) => r.free && r.ip === from) >= cfg.freePerIpDay) return 'the free launch limit for your connection is reached for today.';
        if (freeToday() >= cfg.freePerDay) return 'today\'s free launches are used up. Try again tomorrow, or launch from your own wallet.';
        return null;
      },
    };
    let out;
    try {
      out = await runFreeLaunch(deps, wallet, input, ip, proof);
    } catch (e) {
      console.error('[launch] internal error', e);
      return send(res, 500, { error: 'internal error. Send the same request again: a wallet never gets two launches.', retry_same_request: true });
    }
    return replyFree(res, { ...out, free: true });
  }

  async function launch(req, res) {
    if (!cfg.enabled) return send(res, 503, { error: 'launches are not enabled on this server yet' });
    const ip = req.headers['x-real-ip'] ?? req.socket.remoteAddress ?? '';
    if (limited(`ip:${ip}`, 60, 60 * 60_000)) return send(res, 429, { error: 'slow down: too many launch requests from this address. Nothing was charged.' });
    let body;
    try { body = await readJson(req); } catch (e) { return send(res, e.status ?? 400, { error: e.message }); }
    const parsed = parseBody(body);
    if (!parsed.ok) return send(res, 400, { error: parsed.error });
    if (body.wallet !== undefined && !req.headers['payment-signature']) {
      const wallet = cleanWallet(body.wallet);
      if (!wallet) return send(res, 400, { error: 'wallet is not a valid address' });
      return freeLaunch(res, wallet, parsed.input, String(ip), body);
    }

    const { authorizationIn, payKeyOf } = await import('./chain.js');
    const ctx = chain.context(req, body);
    const header = req.headers['payment-signature'];
    if (!header) {
      if (req.headers['x-payment']) return send(res, 400, { error: 'this endpoint speaks x402 v2: send the payment in the PAYMENT-SIGNATURE header' });
      let r;
      try { r = await chain.process(ctx); } catch (e) { console.error('[launch] x402 server unavailable:', e.message); return send(res, 503, { error: 'payments are unavailable right now. Nothing was charged. Try again shortly.' }); }
      return r.type === 'payment-error' ? send(res, r.response.status, r.response.body ?? {}, r.response.headers) : send(res, 500, { error: 'payment was not requested; nothing was charged' });
    }
    const auth = authorizationIn(header);
    if (!auth) return send(res, 400, { error: 'unreadable payment: pay with USDC on Base using the exact scheme (EIP-3009 authorization), as the PAYMENT-REQUIRED header describes' });

    let verified = null;
    const deps = {
      nowS: () => Math.floor(Date.now() / 1000),
      store,
      async verify() {
        const r = await chain.process(ctx);
        if (r.type === 'payment-error') return { ok: false, response: r.response };
        if (r.type !== 'payment-verified') return { ok: false, response: { status: 500, headers: {}, body: { error: 'payment was not requested; nothing was charged' } } };
        verified = r;
        return { ok: true, payer: auth.from };
      },
      limit(payer) {
        if (cfg.perWallet > 0 && store.countFor(payer) >= cfg.perWallet) return cfg.perWallet === 1 ? 'this wallet already used its launch here: one paid launch per wallet.' : `this wallet already used its ${cfg.perWallet} launches here.`;
        if (store.countSince(60 * 60_000, payer) >= cfg.perPayerHour) return `launch limit reached (${cfg.perPayerHour} an hour per wallet).`;
        if (store.countSince(24 * 60 * 60_000) >= cfg.perDay) return 'the daily launch limit of this service is reached. Try again tomorrow.';
        return null;
      },
      settle: () => chain.settle(verified, ctx),
      authorizationUsed: () => chain.authorizationUsed(auth),
      plan: (payer, input) => chain.plan(payer, input),
      send: (payer, input, onSent) => chain.send(payer, input, onSent),
      receipt: (hash) => chain.receipt(hash),
    };
    let out;
    try {
      out = await runPaidLaunch(deps, payKeyOf(auth), parsed.input, auth);
    } catch (e) {
      console.error('[launch] internal error', e);
      return send(res, 500, { error: 'internal error. Send the same request again with the same PAYMENT-SIGNATURE header: a payment is never charged twice.', retry_same_payment: true });
    }
    return reply(res, out);
  }

  return async (req, res) => {
    const path = new URL(req.url, 'http://x').pathname.replace(/\/$/, '');
    if (path !== ROUTE) return send(res, 404, { error: 'not_found' });
    try {
      if (req.method === 'GET') return send(res, 200, await status());
      if (req.method === 'POST') return await launch(req, res);
      return send(res, 405, { error: 'method_not_allowed' }, { allow: 'GET, POST' });
    } catch (e) {
      console.error('[launch] unhandled', e);
      return send(res, 500, { error: 'internal error' });
    }
  };
}

// started directly (through a symlink too), not imported by a test
const direct = (() => { try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (direct) {
  const cfg = readConfig();
  let chain = null;
  if (cfg.enabled) {
    const { createChain } = await import('./chain.js');
    chain = createChain(cfg);
    chain.init().catch((e) => console.error('[launch] x402 server did not start:', e.message));
    console.log(`[launch] relayer ${chain.relayer}, payments to ${chain.payTo}, ${cfg.priceUsd} USDC a launch, free launches ${cfg.free ? `on (${cfg.freePerDay} a day)` : 'off'}`);
  } else {
    console.log(`[launch] disabled, missing: ${cfg.missing.join(', ')}`);
  }
  createServer(createApp(cfg, chain, openStore(cfg.enabled ? cfg.dataFile : null))).listen(cfg.port, '127.0.0.1', () => console.log(`[launch] listening on 127.0.0.1:${cfg.port}`));
}
