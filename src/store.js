// One row per payment, kept in a JSON file. A single process serves the launches, so a row is
// locked in memory and the file is rewritten whole on every change (write to a temp file, rename).
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export function openStore(file) {
  let rows = {};
  if (file) {
    try { rows = JSON.parse(readFileSync(file, 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  // nonces of signed launch requests, kept until they expire so none works twice
  const nonceFile = file ? `${file}.nonces` : null;
  let nonces = {};
  if (nonceFile) {
    try { nonces = JSON.parse(readFileSync(nonceFile, 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  const held = new Set();
  const save = () => {
    if (!file) return;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(`${file}.tmp`, JSON.stringify(rows));
    renameSync(`${file}.tmp`, file);
  };
  const patch = (payKey, change) => { rows[payKey] = { ...rows[payKey], ...change, updatedAt: Date.now() }; save(); };

  return {
    get: (payKey) => (rows[payKey] ? { ...rows[payKey] } : null),
    /** New row in "settling", held by this request. False when the payment already has a row. */
    insert(row) {
      if (rows[row.payKey]) return false;
      rows[row.payKey] = { ...row, status: 'settling', settleTx: null, launchTx: null, token: null, createdAt: Date.now(), updatedAt: Date.now() };
      held.add(row.payKey);
      save();
      return true;
    },
    /** Marks a nonce as used. False when it was used before. */
    useNonce(nonce, expiresS) {
      const now = Math.floor(Date.now() / 1000);
      for (const [k, until] of Object.entries(nonces)) if (until < now - 600) delete nonces[k];
      if (nonces[nonce] !== undefined) return false;
      nonces[nonce] = expiresS;
      if (nonceFile) {
        mkdirSync(dirname(nonceFile), { recursive: true });
        writeFileSync(`${nonceFile}.tmp`, JSON.stringify(nonces));
        renameSync(`${nonceFile}.tmp`, nonceFile);
      }
      return true;
    },
    remove(payKey) { delete rows[payKey]; held.delete(payKey); save(); },
    lock(payKey) { if (held.has(payKey)) return false; held.add(payKey); return true; },
    unlock(payKey) { held.delete(payKey); },
    setPaid(payKey, settleTx) { patch(payKey, { status: 'paid', settleTx: settleTx ?? rows[payKey]?.settleTx ?? null }); },
    setSent(payKey, launchTx, token) { patch(payKey, { status: 'sent', launchTx, token }); },
    setUncertain(payKey, error) { patch(payKey, { status: 'uncertain', error }); held.delete(payKey); },
    backToPaid(payKey, error) { patch(payKey, { status: 'paid', launchTx: null, error }); held.delete(payKey); },
    setLaunched(payKey, token, launchTx) { patch(payKey, { status: 'launched', token, launchTx }); held.delete(payKey); },
    /** The same name or ticker this payer launched, or has a payment open for, in the last 30 minutes. */
    recent(payer, name, symbol) {
      const since = Date.now() - 30 * 60_000;
      const hit = Object.values(rows).find((r) => r.payer === payer && r.createdAt >= since && (r.input.name.toLowerCase() === name.toLowerCase() || r.input.symbol === symbol));
      return hit ? { token: hit.token, status: hit.status, minutes: Math.max(1, Math.round((Date.now() - hit.createdAt) / 60_000)) } : null;
    },
    /** Every payment this payer ever started that is still on record (paid, open or launched). */
    countFor(payer) { return Object.values(rows).filter((r) => r.payer === payer).length; },
    /** Rows started since `ms` ago that pass `test`. */
    count(ms, test) {
      const since = Date.now() - ms;
      return Object.values(rows).filter((r) => r.createdAt >= since && test(r)).length;
    },
    /** Payments started since `ms` ago, by one payer or by everyone. */
    countSince(ms, payer) {
      const since = Date.now() - ms;
      return Object.values(rows).filter((r) => r.createdAt >= since && (!payer || r.payer === payer)).length;
    },
  };
}
