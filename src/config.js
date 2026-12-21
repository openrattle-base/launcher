// Settings and request parsing for x402 pay-per-launch. Pure: no network, no key, tested in Node.
//
// One paid HTTP request launches a Clanker v5 token on Base. The payer signs a USDC authorization
// (EIP-3009) and needs no ETH; the relayer settles that payment and sends the launch. The payer is
// the token's creator and earns its rewards. OpenRattle's relayer keeps nothing of the token.

export const NETWORK = 'eip155:8453';
export const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
export const ROUTE = '/api/launch';
// exactly as Clanker shows it on the token's badge
export const INTERFACE = 'OpenRattle';
export const CHAIN_ID = 8453;
/** How long a signed launch request may live, in seconds. */
export const SIGN_TTL_S = 600;

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const KEY = /^0x[0-9a-fA-F]{64}$/;
const PRICE = /^\d{1,3}(\.\d{1,6})?$/;

/** Reads the environment. `{ enabled: false, missing }` until everything a launch needs is set. */
export function readConfig(env = process.env) {
  const get = (k) => env[k]?.trim() || '';
  const missing = [];
  if (get('LAUNCH_ENABLED') !== '1') missing.push('LAUNCH_ENABLED');
  const key = get('RELAYER_KEY');
  if (!KEY.test(key)) missing.push('RELAYER_KEY');
  const payTo = get('PAY_TO');
  if (payTo && !ADDRESS.test(payTo)) missing.push('PAY_TO');
  const priceUsd = get('LAUNCH_PRICE_USD') || '0.05';
  if (!PRICE.test(priceUsd) || Number(priceUsd) <= 0) missing.push('LAUNCH_PRICE_USD');
  const maxGasEth = Number(get('MAX_GAS_ETH') || '0.0001');
  if (!(maxGasEth > 0 && maxGasEth <= 0.01)) missing.push('MAX_GAS_ETH');
  const perPayerHour = Number(get('MAX_PER_PAYER_HOUR') || '5');
  const perDay = Number(get('MAX_PER_DAY') || '500');
  // paid launches one wallet may ever make through this service; 0 lifts the limit
  const perWallet = Number(get('MAX_PER_WALLET') || '1');
  // free launches: nobody pays, the relayer covers the gas. Off unless FREE_LAUNCH=1.
  const free = get('FREE_LAUNCH') === '1';
  const freePerDay = Number(get('FREE_PER_DAY') || '300');
  const freePerIpDay = Number(get('FREE_PER_IP_DAY') || '2');
  const common = {
    port: Number(get('PORT') || '3190'),
    rpcUrl: get('RPC_URL') || 'https://mainnet.base.org',
    siteUrl: (get('SITE_URL') || 'https://openrattle.dev').replace(/\/$/, ''),
    dataFile: get('DATA_FILE') || './data/payments.json',
  };
  // the domain written into the message a creator signs
  common.signDomain = get('SIGN_DOMAIN') || new URL(common.siteUrl).host;
  if (missing.length) return { enabled: false, missing, ...common };
  return { enabled: true, key, payTo: payTo || null, priceUsd, maxGasEth, perPayerHour, perDay, perWallet, free, freePerDay, freePerIpDay, ...common };
}

/** USDC has 6 decimals: "0.05" is 50000. */
export function priceAtomic(priceUsd) {
  const [whole, frac = ''] = String(priceUsd).split('.');
  return (BigInt(whole) * 1_000_000n + BigInt(frac.padEnd(6, '0').slice(0, 6))).toString();
}

/** The wallet a free launch names as creator: a plain address, lowercased. Null when it is not one. */
export function cleanWallet(v) {
  const text = String(v ?? '').trim();
  return ADDRESS.test(text) && !/^0x0{40}$/i.test(text) ? text.toLowerCase() : null;
}

const NONCE = /^[0-9a-f]{32}$/;
const SIGNATURE = /^0x(?:[0-9a-fA-F]{2}){1,8192}$/;

const lines = (domain, creator, name, symbol, nonce, expires) => [
  `${domain} wants you to confirm a free token launch on Base.`,
  '',
  'Signing is free. It sends no transaction, moves no funds and approves nothing.',
  '',
  `Creator: ${creator}`,
  `Name: ${name}`,
  `Ticker: ${symbol}`,
  `Chain ID: ${CHAIN_ID}`,
  `Nonce: ${nonce}`,
  `Expires: ${expires}`,
].join('\n');

/**
 * The text a creator signs (personal_sign) to prove the wallet is theirs. It names the site, the
 * chain, the creator, the token, a nonce that works once and the moment it stops being valid.
 * `creator` is the lowercase address, `expires` is in Unix seconds.
 */
export const launchMessage = ({ domain, creator, name, symbol, nonce, expires }) => lines(domain, creator, name, symbol, nonce, new Date(expires * 1000).toISOString());

/** The same text with placeholders, for the status answer. */
export const messageTemplate = (domain) => lines(domain, '<wallet, lowercase>', '<name>', '<SYMBOL>', '<nonce: 32 lowercase hex characters, new for each request>', '<expires as ISO 8601 UTC with milliseconds, for example 2027-01-01T00:10:00.000Z>');

/** The proof of ownership in a free launch request: `{ ok, proof }` or `{ ok: false, error }`. */
export function parseProof(body, nowS) {
  const signature = body?.signature;
  const nonce = body?.nonce;
  const expires = body?.expires;
  if (signature === undefined) return { ok: false, error: 'signature is required: the creator wallet signs the launch message. GET this address for the message format.' };
  if (typeof signature !== 'string' || !SIGNATURE.test(signature)) return { ok: false, error: 'signature must be a 0x hex string' };
  if (typeof nonce !== 'string' || !NONCE.test(nonce)) return { ok: false, error: 'nonce must be 32 lowercase hex characters' };
  if (!Number.isInteger(expires)) return { ok: false, error: 'expires must be a whole number of Unix seconds' };
  if (expires <= nowS) return { ok: false, error: 'this signature has expired. Sign the launch again.' };
  if (expires > nowS + SIGN_TTL_S + 120) return { ok: false, error: `expires is too far ahead: ${SIGN_TTL_S} seconds at most` };
  return { ok: true, proof: { signature, nonce, expires } };
}

export const cleanSymbol = (v) => String(v ?? '').replace(/[^a-z0-9]/gi, '').toUpperCase().slice(0, 10);

function httpsUrl(value, label) {
  const text = String(value ?? '').trim();
  if (!text) return '';
  if (text.length > 500) throw new Error(`${label} is too long`);
  let url;
  try { url = new URL(text); } catch { throw new Error(`${label} is not a valid link`); }
  if (url.protocol !== 'https:') throw new Error(`${label} must start with https://`);
  return url.toString();
}

/** Shape check of the request body. Returns `{ ok, input }` or `{ ok: false, error }`. */
export function parseBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, error: 'send a JSON object with at least name and symbol' };
  for (const k of ['name', 'symbol', 'description', 'link', 'image']) {
    if (body[k] !== undefined && body[k] !== null && typeof body[k] !== 'string') return { ok: false, error: `${k} must be a string` };
  }
  const name = String(body.name ?? '').trim();
  const symbol = cleanSymbol(body.symbol);
  if (!name) return { ok: false, error: 'name is required' };
  if (name.length > 64) return { ok: false, error: 'name is too long (64 characters at most)' };
  if (/[\u0000-\u001f\u007f\u2028\u2029]/.test(name)) return { ok: false, error: 'name must be one line of plain text' };
  if (!symbol) return { ok: false, error: 'symbol is required (letters and digits)' };
  try {
    const input = { name, symbol };
    const description = String(body.description ?? '').trim().slice(0, 500);
    const link = httpsUrl(body.link, 'link');
    const image = httpsUrl(body.image, 'image');
    if (description) input.description = description;
    if (link) input.link = link;
    if (image) input.image = image;
    return { ok: true, input };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

/**
 * The token Clanker's v5 SDK launches. `tokenAdmin` is the paying wallet, so it is the creator and,
 * by Clanker's default, receives all of the creator rewards. No creator buy: the relayer never trades.
 */
export function tokenFor(payer, input) {
  const token = { name: input.name, symbol: input.symbol, tokenAdmin: payer, context: { interface: INTERFACE, platform: INTERFACE } };
  if (input.image) token.image = input.image;
  const metadata = {};
  if (input.description) metadata.description = input.description;
  if (input.link) metadata.socialMediaUrls = [{ platform: 'website', url: input.link }];
  if (Object.keys(metadata).length) token.metadata = metadata;
  return token;
}

export const INPUT_SCHEMA = {
  type: 'object',
  properties: {
    name: { type: 'string', description: 'Token name, 64 characters at most' },
    symbol: { type: 'string', description: 'Ticker without $, letters and digits, 10 at most' },
    description: { type: 'string', description: '500 characters at most' },
    link: { type: 'string', description: 'https link to the project or its code' },
    image: { type: 'string', description: 'https link to the token image' },
  },
  required: ['name', 'symbol'],
};

/** What a free launch adds to the body. */
export const FREE_SCHEMA = {
  type: 'object',
  properties: {
    ...INPUT_SCHEMA.properties,
    wallet: { type: 'string', description: 'The creator wallet. It must be the signer' },
    signature: { type: 'string', description: 'personal_sign of the launch message by `wallet`. Smart wallets are accepted (ERC-1271, ERC-6492)' },
    nonce: { type: 'string', description: '32 lowercase hex characters, new for each request' },
    expires: { type: 'integer', description: `Unix seconds, ${SIGN_TTL_S} from now at most` },
  },
  required: ['name', 'symbol', 'wallet', 'signature', 'nonce', 'expires'],
};
