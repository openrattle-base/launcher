// The wiring of a paid launch: the x402 resource server with its own facilitator, the relayer that
// settles the USDC payment and sends the launch, and the chain reads the flow asks for.
//
// The relayer is one wallet whose key lives only in this server's environment. It holds a little ETH
// for gas. It settles each payment itself (USDC transferWithAuthorization), so no outside
// facilitator or API key is involved, and it launches through Clanker's v5 SDK with the payer as
// `tokenAdmin`.
import { createHash } from 'node:crypto';
import { createPublicClient, createWalletClient, formatEther, http, isAddress, parseEther, publicActions } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { base } from 'viem/chains';
import { Clanker, SEND_UNCERTAIN } from 'clanker-sdk/v5';
import { x402Facilitator } from '@x402/core/facilitator';
import { x402ResourceServer } from '@x402/core/server';
import { decodePaymentSignatureHeader, x402HTTPResourceServer } from '@x402/core/http';
import { ExactEvmScheme as ExactEvmServer } from '@x402/evm/exact/server';
import { ExactEvmScheme as ExactEvmFacilitator } from '@x402/evm/exact/facilitator';
import { toFacilitatorEvmSigner } from '@x402/evm';
import { INPUT_SCHEMA, NETWORK, ROUTE, USDC, tokenFor } from './config.js';
import { Refused } from './flow.js';

const RECEIPT_TIMEOUT = 45_000;
const AUTH_STATE_ABI = [{ type: 'function', name: 'authorizationState', stateMutability: 'view', inputs: [{ name: 'authorizer', type: 'address' }, { name: 'nonce', type: 'bytes32' }], outputs: [{ type: 'bool' }] }];
const short = (e) => (e?.shortMessage ?? e?.message ?? String(e)).split('\n')[0].slice(0, 220);

/** The EIP-3009 authorization inside a PAYMENT-SIGNATURE header, or null when it is something else. */
export function authorizationIn(header) {
  try {
    const p = decodePaymentSignatureHeader(header);
    const a = p.payload?.authorization;
    const sig = p.payload?.signature;
    if (!a || typeof a.from !== 'string' || !isAddress(a.from) || !/^0x[0-9a-fA-F]{64}$/.test(String(a.nonce)) || !/^0x[0-9a-fA-F]+$/.test(String(sig))) return null;
    const validBefore = Number(a.validBefore);
    if (!Number.isFinite(validBefore) || validBefore <= 0) return null;
    return { from: a.from.toLowerCase(), nonce: a.nonce.toLowerCase(), validBefore, signature: sig.toLowerCase() };
  } catch {
    return null;
  }
}

/** One payment, one key: the same signed authorization always maps to the same row. */
export const payKeyOf = (a) => createHash('sha256').update(`${a.from}|${a.nonce}|${a.signature}`).digest('hex');

export function createChain(cfg) {
  const account = privateKeyToAccount(cfg.key);
  const relayer = account.address;
  const payTo = cfg.payTo ?? relayer;
  const transport = http(cfg.rpcUrl);
  const pub = createPublicClient({ chain: base, transport });
  const wallet = createWalletClient({ account, chain: base, transport });
  const both = wallet.extend(publicActions);
  const clanker = new Clanker({ wallet, publicClient: pub });

  const signer = toFacilitatorEvmSigner({
    address: relayer,
    getCode: (args) => both.getCode(args),
    readContract: (args) => both.readContract({ ...args, args: args.args ?? [] }),
    verifyTypedData: (args) => both.verifyTypedData(args),
    writeContract: (args) => both.writeContract({ ...args, args: args.args ?? [] }),
    sendTransaction: (args) => both.sendTransaction(args),
    waitForTransactionReceipt: (args) => both.waitForTransactionReceipt(args),
  }, { confirmationTimeoutMs: RECEIPT_TIMEOUT });
  const facilitator = new x402Facilitator().register(NETWORK, new ExactEvmFacilitator(signer));
  const core = new x402ResourceServer(facilitator).register(NETWORK, new ExactEvmServer());
  const server = new x402HTTPResourceServer(core, {
    [`POST ${ROUTE}`]: {
      accepts: { scheme: 'exact', network: NETWORK, payTo, price: `$${cfg.priceUsd}` },
      resource: `${cfg.siteUrl}${ROUTE}`,
      description: 'Launch a Clanker v5 token on Base with one paid request. The paying wallet is the creator and earns the creator rewards. No ETH, no account, no API key.',
      mimeType: 'application/json',
      unpaidResponseBody: () => ({
        contentType: 'application/json',
        body: { error: 'Payment required', price: `${cfg.priceUsd} USDC on Base`, pay_with: 'x402 (PAYMENT-REQUIRED header of this response)', body: INPUT_SCHEMA, docs: `${cfg.siteUrl}/ship` },
      }),
    },
  });
  let ready = null;
  const init = () => (ready ??= server.initialize().catch((e) => { ready = null; throw e; }));

  // one relayer account means one nonce sequence: its transactions go out one at a time
  let tail = Promise.resolve();
  const inOrder = (job) => {
    const run = tail.then(job, job);
    tail = run.catch(() => {});
    return run;
  };

  return {
    relayer,
    payTo,
    init,
    balance: () => pub.getBalance({ address: relayer }),

    /**
     * True when `signature` is `address` signing `message`. Plain wallets are checked by recovery,
     * smart wallets by asking Base: ERC-1271 for a deployed one, ERC-6492 for one not deployed yet.
     * Throws when Base cannot be reached, so an unverifiable signature is never taken as good.
     */
    verifySignature: (address, message, signature) => pub.verifyMessage({ address, message, signature }),

    /** Builds the request context the x402 server reads. */
    context(req, body) {
      const adapter = {
        getHeader: (n) => req.headers[n.toLowerCase()],
        getMethod: () => 'POST',
        getPath: () => ROUTE,
        getUrl: () => `${cfg.siteUrl}${ROUTE}`,
        getAcceptHeader: () => 'application/json',
        getUserAgent: () => req.headers['user-agent'] ?? '',
        getBody: () => body,
      };
      return { adapter, path: ROUTE, method: 'POST', paymentHeader: req.headers['payment-signature'] };
    },
    process: async (ctx) => { await init(); return server.processHTTPRequest(ctx); },

    async settle(verified, ctx) {
      const s = await inOrder(() => core.settlePayment(verified.paymentPayload, verified.paymentRequirements, verified.declaredExtensions, { request: ctx }));
      const headers = server.createSettlementHeaders(s);
      if (s.success) return { ok: true, tx: s.transaction, headers };
      const reason = s.errorReason || 'settlement failed';
      return { ok: false, pending: /pending/i.test(reason), response: { status: 402, headers, body: { error: `payment failed: ${reason}`, detail: s.errorMessage ?? null } } };
    },

    authorizationUsed: (auth) => pub.readContract({ address: USDC, abi: AUTH_STATE_ABI, functionName: 'authorizationState', args: [auth.from, auth.nonce] }).catch(() => null),

    /** Everything that can refuse a launch before any charge: relayer gas, Clanker's own checks, the gas cap. */
    async plan(payer, input) {
      let bal;
      try { bal = await pub.getBalance({ address: relayer }); } catch { throw new Refused('Base could not be reached right now. Nothing was charged.', 503); }
      const cap = parseEther(String(cfg.maxGasEth));
      if (bal < cap * 2n) {
        console.error(`[launch] relayer ${relayer} is low on gas: ${formatEther(bal)} ETH`);
        throw new Refused('Launches are paused for a moment (the relayer needs gas). Nothing was charged. Try again later.', 503);
      }
      let sim;
      try { sim = await clanker.deploySimulate(tokenFor(payer, input), account); } catch (e) { throw new Refused(`the launch would fail: ${short(e)}. Nothing was charged.`, 400); }
      if (sim.error) throw new Refused(`the launch would fail: ${short(sim.error)}. Nothing was charged.`, 400);
      try {
        const [gas, fees] = await Promise.all([pub.estimateContractGas({ ...sim.request, account }), pub.estimateFeesPerGas()]);
        // the base fee is what is paid; maxFeePerGas is only the ceiling a wallet offers
        const price = fees.maxFeePerGas ? (fees.maxFeePerGas + 1n) / 2n : fees.gasPrice ?? 0n;
        if (gas * price > cap) throw new Refused('Base gas is too high for a launch right now. Nothing was charged. Try again in a few minutes.', 503);
      } catch (e) {
        if (e instanceof Refused) throw e;
        throw new Refused(`the launch would fail: ${short(e)}. Nothing was charged.`, 400);
      }
    },

    /** Sends the launch. Throws when nothing was broadcast; `error.uncertain` marks a send that may have gone out. */
    send: (payer, input, onSent) => inOrder(async () => {
      const result = await clanker.deploy(tokenFor(payer, input));
      if (result.error) {
        const error = new Error(short(result.error));
        error.uncertain = result.error?.data?.rawName === SEND_UNCERTAIN;
        throw error;
      }
      const token = result.expectedAddress;
      try { onSent(result.txHash, token); } catch (e) { console.error('[launch] could not record sent launch', result.txHash, e); }
      const done = await result.waitForTransaction();
      if (!done.error) return { hash: result.txHash, token: done.address ?? token, status: 'success' };
      if (done.error?.data?.type === 'state') return { hash: result.txHash, token, status: 'reverted' };
      return { hash: result.txHash, token, status: 'timeout' };
    }),

    async receipt(hash) {
      try {
        const r = await pub.getTransactionReceipt({ hash });
        return r.status === 'success' ? 'success' : 'reverted';
      } catch { /* not mined, or not visible on this node yet */ }
      const known = await pub.getTransaction({ hash }).then(() => true, () => false);
      return known ? 'pending' : 'dropped';
    },
  };
}
