// Checks signature verification against Base itself, with throwaway keys. Sends nothing.
import { createChain } from '../src/chain.js';
import { launchMessage } from '../src/config.js';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

const chain = createChain({ key: generatePrivateKey(), payTo: null, priceUsd: '0.05', maxGasEth: 0.0001, rpcUrl: process.env.RPC_URL || 'https://mainnet.base.org', siteUrl: 'https://openrattle.dev' });
const a = privateKeyToAccount(generatePrivateKey());
const b = privateKeyToAccount(generatePrivateKey());
const message = launchMessage({ domain: 'openrattle.dev', creator: a.address.toLowerCase(), name: 'Check', symbol: 'CHK', nonce: '0'.repeat(32), expires: Math.floor(Date.now() / 1000) + 300 });
const signature = await a.signMessage({ message });
const cases = {
  'own signature': [a.address, message, signature, true],
  'someone else as signer': [b.address, message, signature, false],
  'another message': [a.address, `${message}x`, signature, false],
  'garbage, smart wallet length': [a.address, message, `0x${'ab'.repeat(700)}`, false],
  // USDC is a contract without ERC-1271: a contract that cannot vouch for a signature is refused
  'a contract that is not a wallet': ['0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', message, signature, false],
};
let bad = 0;
for (const [name, [address, text, sig, want]] of Object.entries(cases)) {
  let got;
  try { got = await chain.verifySignature(address, text, sig); } catch (e) { got = `threw: ${e.shortMessage ?? e.message}`; }
  if (got !== want) bad += 1;
  console.log(got === want ? 'ok  ' : 'FAIL', name, '->', got);
}
process.exit(bad ? 1 : 0);
