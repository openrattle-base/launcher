// Read-only check against Base with throwaway keys: nothing is funded, so nothing can be spent.
//   node scripts/live-check.mjs
import { createServer } from 'node:http';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { createPublicClient, createWalletClient, http } from 'viem';
import { base } from 'viem/chains';
import { Clanker } from 'clanker-sdk/v5';
import { x402Client, x402HTTPClient } from '@x402/core/client';
import { ExactEvmScheme } from '@x402/evm/exact/client';
import { readConfig, tokenFor } from '../src/config.js';
import { createChain } from '../src/chain.js';
import { createApp } from '../src/server.js';
import { openStore } from '../src/store.js';

const rpc = process.env.RPC_URL || 'https://mainnet.base.org';
const cfg = readConfig({ LAUNCH_ENABLED: '1', RELAYER_KEY: generatePrivateKey(), RPC_URL: rpc });
const chain = createChain(cfg);
const srv = createServer(createApp(cfg, chain, openStore(null))).listen(0, '127.0.0.1');
await new Promise((r) => srv.once('listening', r));
const url = `http://127.0.0.1:${srv.address().port}/api/launch`;
const body = JSON.stringify({ name: 'Live Check', symbol: 'LCHK', link: 'https://openrattle.dev/' });
const post = (headers = {}) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body });

console.log('1 status      ', JSON.stringify(await (await fetch(url)).json()).slice(0, 200));

const unpaid = await post();
const required = unpaid.headers.get('payment-required');
console.log('2 unpaid      ', unpaid.status, 'PAYMENT-REQUIRED header:', Boolean(required));

const payer = privateKeyToAccount(generatePrivateKey());
const client = new x402Client().register('eip155:*', new ExactEvmScheme(payer));
const httpClient = new x402HTTPClient(client);
const paymentRequired = httpClient.getPaymentRequiredResponse((n) => unpaid.headers.get(n), await unpaid.json());
const accept = paymentRequired.accepts[0];
console.log('  asks for    ', accept.amount, 'of', accept.asset, 'on', accept.network, 'to', accept.payTo);
const payload = await client.createPaymentPayload(paymentRequired);
const paid = await post(httpClient.encodePaymentSignatureHeader(payload));
console.log('3 empty wallet', paid.status, JSON.stringify(await paid.json()).slice(0, 260));

// Clanker's own simulation of a launch sent by one wallet for another creator
const account = privateKeyToAccount(generatePrivateKey());
const transport = http(rpc);
const clanker = new Clanker({ wallet: createWalletClient({ account, chain: base, transport }), publicClient: createPublicClient({ chain: base, transport }) });
const sim = await clanker.deploySimulate(tokenFor(payer.address, { name: 'Live Check', symbol: 'LCHK', link: 'https://openrattle.dev/' }), account);
if (sim.error) console.log('4 simulate    ', 'ERROR', sim.error.message?.split('\n')[0]);
else {
  const a = sim.request.args[0];
  console.log('4 simulate    ', 'ok, sender', account.address, 'creator', a.creator, 'fee slots', JSON.stringify(a.feeSlots), 'expected token', sim.expectedAddress);
  console.log('  creator is the payer:', a.creator.toLowerCase() === payer.address.toLowerCase(), '| every reward slot goes to the payer:', a.feeSlots.every((s) => s.recipient.toLowerCase() === payer.address.toLowerCase() && s.admin.toLowerCase() === payer.address.toLowerCase()));
}
srv.close();
