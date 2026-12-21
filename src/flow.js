// The order of operations of a paid launch, with every side effect injected. Pure, tested in Node.
//
//   verify the payment (free)  ->  simulate the launch  ->  settle the payment  ->  send the launch
//
// Two rules decide the order. Nobody is charged for a launch that would not go through, so
// everything that can refuse a request happens before settlement. And nobody is charged twice or
// loses a payment: each payment is one row keyed by its signed payload, and a request that arrives
// with a payment already seen resumes from the row instead of paying again:
//
//   settling   the charge was started and its outcome never read: the USDC contract says whether
//              the authorization was used
//   paid       charged, launch not on chain: the stored launch is sent, without a charge
//   sent       launch broadcast, receipt not read yet
//   launched   done: the same answer is returned again
//   uncertain  the send itself failed in a way that may have launched: a person has to look
//
// A settled payment is public (its signature is in the settlement transaction), so a resumed
// request always launches what the payer first asked for; the body of the retry is not read.

export class Refused extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

const text = (e) => (e instanceof Error ? e.message : String(e)).split('\n')[0].slice(0, 300);
/** Seconds past validBefore before an unused authorization is called dead (clock skew). */
export const EXPIRY_SLACK_S = 90;

export async function runPaidLaunch(deps, payKey, input, auth) {
  const { store } = deps;
  const seen = store.get(payKey);
  if (seen) return resume(deps, seen);

  const v = await deps.verify();
  if (!v.ok) return { kind: 'payment', response: v.response };
  const payer = v.payer.toLowerCase();
  if (payer !== auth.from.toLowerCase()) return { kind: 'refused', status: 400, error: 'the payment was signed by a different wallet than it names' };

  const limit = deps.limit(payer);
  if (limit) return { kind: 'refused', status: 429, error: `${limit} Nothing was charged.` };
  const dup = store.recent(payer, input.name, input.symbol);
  if (dup) {
    if (dup.status !== 'launched') return { kind: 'refused', status: 409, error: `this wallet already has a payment open for ${input.name} ($${input.symbol}). Nothing was charged for this one. Send that earlier request again with its own PAYMENT-SIGNATURE header to finish it.` };
    return { kind: 'refused', status: 409, error: `this wallet already launched ${input.name} ($${input.symbol}) ${dup.minutes} min ago${dup.token ? `: ${dup.token}` : ''}. Nothing was charged. Change the name or ticker for a new token.` };
  }
  if (!store.insert({ payKey, payer, input, validBefore: auth.validBefore })) return { kind: 'refused', status: 409, error: 'this payment is already being processed. Send the same request again in a moment.' };

  try {
    await deps.plan(payer, input);
  } catch (e) {
    store.remove(payKey);
    return { kind: 'refused', status: e instanceof Refused ? e.status : 500, error: e instanceof Refused ? e.message : 'the launch could not be prepared. Nothing was charged.' };
  }

  let s;
  try {
    s = await deps.settle();
  } catch (e) {
    // the transfer may still land: keep the row so a retry asks the chain instead of paying again
    store.unlock(payKey);
    return { kind: 'settling', retryAfterS: 20, reason: text(e) };
  }
  if (!s.ok) {
    // "failed" is only believed once the token contract agrees the authorization is unused
    const used = await deps.authorizationUsed().catch(() => null);
    if (used === true) {
      store.setPaid(payKey, null);
      return launch(deps, { payKey, payer, input, settleTx: null }, {}, false);
    }
    if (used === null || s.pending) {
      store.unlock(payKey);
      return { kind: 'settling', retryAfterS: 20, reason: 'the payment has not settled yet' };
    }
    store.remove(payKey);
    return { kind: 'payment', response: s.response };
  }
  store.setPaid(payKey, s.tx);
  return launch(deps, { payKey, payer, input, settleTx: s.tx }, s.headers, false);
}

/**
 * A launch nobody pays for: the relayer covers the gas and the wallet that signed the request
 * becomes the creator. The caller has already checked the signature. The row is keyed by the
 * wallet, so a wallet gets one launch and a repeat of the same request picks up where the first one
 * stopped instead of launching again. `proof` is the signed request; its nonce starts one launch.
 */
export async function runFreeLaunch(deps, wallet, input, ip, proof = null) {
  const { store } = deps;
  const key = `free:${wallet}`;
  const seen = store.get(key);
  if (seen) {
    if (seen.input.symbol !== input.symbol || seen.input.name !== input.name) {
      return { kind: 'refused', status: 409, error: seen.status === 'launched'
        ? `this wallet already launched ${seen.input.name} ($${seen.input.symbol}) here${seen.token ? `: ${seen.token}` : ''}. One free launch per wallet.`
        : `this wallet has a launch of ${seen.input.name} ($${seen.input.symbol}) in progress. Send that same request again to finish it.` };
    }
    return { ...(await resume(deps, seen)), free: true };
  }
  const limit = deps.limit(wallet, ip);
  if (limit) return { kind: 'refused', status: 429, error: limit };
  if (proof && !store.useNonce(proof.nonce, proof.expires)) return { kind: 'refused', status: 409, error: 'this signature was already used. Sign the launch again.' };
  if (!store.insert({ payKey: key, payer: wallet, input, free: true, ip, ...(proof ? { proof } : {}) })) return { kind: 'refused', status: 409, error: 'this launch is already being processed. Send the same request again in a moment.' };
  store.setPaid(key, null); // nothing to settle: a restart mid-way resumes at the launch
  try {
    await deps.plan(wallet, input);
  } catch (e) {
    store.remove(key);
    return { kind: 'refused', status: e instanceof Refused ? e.status : 500, error: e instanceof Refused ? e.message.replace(' Nothing was charged.', '') : 'the launch could not be prepared.' };
  }
  return { ...(await launch(deps, { payKey: key, payer: wallet, input, settleTx: null }, {}, false)), free: true };
}

async function launch(deps, row, headers, replay) {
  const { store } = deps;
  let sent;
  try {
    sent = await deps.send(row.payer, row.input, (hash, token) => store.setSent(row.payKey, hash, token));
  } catch (e) {
    if (e?.uncertain) {
      store.setUncertain(row.payKey, text(e));
      return { kind: 'uncertain', payer: row.payer, settleTx: row.settleTx, reason: text(e) };
    }
    store.backToPaid(row.payKey, text(e));
    return { kind: 'paid', payer: row.payer, settleTx: row.settleTx, reason: text(e), headers };
  }
  if (sent.status === 'success') {
    store.setLaunched(row.payKey, sent.token, sent.hash);
    return { kind: 'launched', payer: row.payer, token: sent.token, launchTx: sent.hash, settleTx: row.settleTx, input: row.input, replay, headers };
  }
  if (sent.status === 'reverted') {
    store.backToPaid(row.payKey, `launch ${sent.hash} reverted`);
    return { kind: 'paid', payer: row.payer, settleTx: row.settleTx, reason: `launch ${sent.hash} reverted`, headers };
  }
  store.unlock(row.payKey);
  return { kind: 'pending', payer: row.payer, launchTx: sent.hash, settleTx: row.settleTx };
}

async function resume(deps, row) {
  const { store } = deps;
  if (row.status === 'launched') return { kind: 'launched', payer: row.payer, token: row.token, launchTx: row.launchTx, settleTx: row.settleTx, input: row.input, replay: true, headers: {} };
  if (row.status === 'uncertain') return { kind: 'uncertain', payer: row.payer, settleTx: row.settleTx, reason: row.error ?? '' };
  if (!store.lock(row.payKey)) return { kind: 'refused', status: 409, error: 'this payment is already being processed. Send the same request again in a moment.' };

  if (row.status === 'settling') {
    const used = await deps.authorizationUsed().catch(() => null);
    if (used === true) {
      store.setPaid(row.payKey, null);
      return launch(deps, row, {}, true);
    }
    if (used === false && deps.nowS() > row.validBefore + EXPIRY_SLACK_S) {
      store.remove(row.payKey);
      return { kind: 'expired' };
    }
    store.unlock(row.payKey);
    return { kind: 'settling', retryAfterS: 20, reason: 'the payment has not settled yet' };
  }
  if (row.status === 'sent') {
    const r = await deps.receipt(row.launchTx).catch(() => 'pending');
    if (r === 'success') {
      store.setLaunched(row.payKey, row.token, row.launchTx);
      return { kind: 'launched', payer: row.payer, token: row.token, launchTx: row.launchTx, settleTx: row.settleTx, input: row.input, replay: true, headers: {} };
    }
    if (r === 'pending') {
      store.unlock(row.payKey);
      return { kind: 'pending', payer: row.payer, launchTx: row.launchTx, settleTx: row.settleTx };
    }
    // reverted or dropped: the payment stands, the launch is sent again
    store.setPaid(row.payKey, row.settleTx);
  }
  try {
    await deps.plan(row.payer, row.input);
  } catch (e) {
    store.backToPaid(row.payKey, text(e));
    return { kind: 'paid', payer: row.payer, settleTx: row.settleTx, reason: text(e), headers: {} };
  }
  return launch(deps, row, {}, true);
}
