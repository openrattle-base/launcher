import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Refused, runPaidLaunch } from '../src/flow.js';
import { openStore } from '../src/store.js';
import { parseBody, priceAtomic, readConfig, tokenFor } from '../src/config.js';

const PAYER = '0x00000000000000000000000000000000000000aa';
const INPUT = { name: 'Tip Jar', symbol: 'TIP' };
const AUTH = { from: PAYER, validBefore: 2_000_000_000 };

function world(over = {}) {
  const calls = [];
  const store = openStore(null);
  const deps = {
    nowS: () => 1_900_000_000,
    store,
    verify: async () => { calls.push('verify'); return { ok: true, payer: PAYER }; },
    limit: () => null,
    plan: async () => { calls.push('plan'); },
    settle: async () => { calls.push('settle'); return { ok: true, tx: '0xsettle', headers: { 'payment-response': 'x' } }; },
    authorizationUsed: async () => false,
    send: async (payer, input, onSent) => { calls.push('send'); onSent('0xlaunch', '0xtoken'); return { hash: '0xlaunch', token: '0xtoken', status: 'success' }; },
    receipt: async () => 'success',
    ...over,
  };
  return { deps, store, calls };
}

test('a good payment is verified, simulated, charged and launched, in that order', async () => {
  const w = world();
  const out = await runPaidLaunch(w.deps, 'k1', INPUT, AUTH);
  assert.deepEqual(w.calls, ['verify', 'plan', 'settle', 'send']);
  assert.equal(out.kind, 'launched');
  assert.equal(out.token, '0xtoken');
  assert.equal(out.payer, PAYER);
  assert.equal(w.store.get('k1').status, 'launched');
});

test('a launch that would fail is refused before any charge', async () => {
  const w = world({ plan: async () => { throw new Refused('the launch would fail. Nothing was charged.', 400); } });
  const out = await runPaidLaunch(w.deps, 'k1', INPUT, AUTH);
  assert.equal(out.kind, 'refused');
  assert.equal(out.status, 400);
  assert.ok(!w.calls.includes('settle'));
  assert.equal(w.store.get('k1'), null);
});

test('a rejected payment never reaches the launch', async () => {
  const w = world({ verify: async () => ({ ok: false, response: { status: 402, headers: {}, body: {} } }) });
  const out = await runPaidLaunch(w.deps, 'k1', INPUT, AUTH);
  assert.equal(out.kind, 'payment');
  assert.deepEqual(w.calls, []);
});

test('the same payment sent twice returns the same token and charges once', async () => {
  const w = world();
  await runPaidLaunch(w.deps, 'k1', INPUT, AUTH);
  const again = await runPaidLaunch(w.deps, 'k1', { name: 'Other', symbol: 'OTH' }, AUTH);
  assert.equal(again.kind, 'launched');
  assert.equal(again.replay, true);
  assert.equal(again.input.name, 'Tip Jar');
  assert.equal(w.calls.filter((c) => c === 'settle').length, 1);
  assert.equal(w.calls.filter((c) => c === 'send').length, 1);
});

test('charged but not launched: the retry launches without a second charge', async () => {
  let fail = true;
  const w = world({ send: async (p, i, onSent) => { if (fail) { fail = false; throw new Error('rpc down'); } onSent('0xl2', '0xt2'); return { hash: '0xl2', token: '0xt2', status: 'success' }; } });
  const first = await runPaidLaunch(w.deps, 'k1', INPUT, AUTH);
  assert.equal(first.kind, 'paid');
  assert.equal(w.store.get('k1').status, 'paid');
  const second = await runPaidLaunch(w.deps, 'k1', INPUT, AUTH);
  assert.equal(second.kind, 'launched');
  assert.equal(second.token, '0xt2');
  assert.equal(w.calls.filter((c) => c === 'settle').length, 1);
});

test('a reverted launch keeps the payment and is sent again on retry', async () => {
  let n = 0;
  const w = world({ send: async (p, i, onSent) => { n += 1; onSent(`0xl${n}`, '0xt'); return { hash: `0xl${n}`, token: '0xt', status: n === 1 ? 'reverted' : 'success' }; } });
  assert.equal((await runPaidLaunch(w.deps, 'k1', INPUT, AUTH)).kind, 'paid');
  const second = await runPaidLaunch(w.deps, 'k1', INPUT, AUTH);
  assert.equal(second.kind, 'launched');
  assert.equal(second.launchTx, '0xl2');
});

test('an uncertain send is never retried automatically', async () => {
  const w = world({ send: async () => { throw Object.assign(new Error('send failed'), { uncertain: true }); } });
  assert.equal((await runPaidLaunch(w.deps, 'k1', INPUT, AUTH)).kind, 'uncertain');
  assert.equal((await runPaidLaunch(w.deps, 'k1', INPUT, AUTH)).kind, 'uncertain');
  assert.equal(w.calls.filter((c) => c === 'send').length, 0);
});

test('a launch still unconfirmed answers pending, then launched once the receipt is in', async () => {
  let receipt = 'pending';
  const w = world({ send: async (p, i, onSent) => { onSent('0xl', '0xt'); return { hash: '0xl', token: '0xt', status: 'timeout' }; }, receipt: async () => receipt });
  assert.equal((await runPaidLaunch(w.deps, 'k1', INPUT, AUTH)).kind, 'pending');
  assert.equal((await runPaidLaunch(w.deps, 'k1', INPUT, AUTH)).kind, 'pending');
  receipt = 'success';
  const done = await runPaidLaunch(w.deps, 'k1', INPUT, AUTH);
  assert.equal(done.kind, 'launched');
  assert.equal(done.token, '0xt');
});

test('settlement with an unknown outcome is resolved by the USDC contract, not by paying again', async () => {
  let used = null;
  const w = world({ settle: async () => { throw new Error('timeout'); }, authorizationUsed: async () => used });
  assert.equal((await runPaidLaunch(w.deps, 'k1', INPUT, AUTH)).kind, 'settling');
  assert.equal((await runPaidLaunch(w.deps, 'k1', INPUT, AUTH)).kind, 'settling');
  used = true;
  const done = await runPaidLaunch(w.deps, 'k1', INPUT, AUTH);
  assert.equal(done.kind, 'launched');
});

test('a failed settlement whose authorization is unused drops the row and reports the payment error', async () => {
  const w = world({ settle: async () => ({ ok: false, pending: false, response: { status: 402, headers: {}, body: { error: 'insufficient funds' } } }) });
  const out = await runPaidLaunch(w.deps, 'k1', INPUT, AUTH);
  assert.equal(out.kind, 'payment');
  assert.equal(w.store.get('k1'), null);
  assert.ok(!w.calls.includes('send'));
});

test('an unused authorization past its deadline is reported as expired', async () => {
  const w = world({ settle: async () => { throw new Error('timeout'); }, nowS: () => 2_000_000_200 });
  await runPaidLaunch(w.deps, 'k1', INPUT, AUTH);
  assert.equal((await runPaidLaunch(w.deps, 'k1', INPUT, AUTH)).kind, 'expired');
});

test('the same wallet cannot launch the same ticker twice within half an hour', async () => {
  const w = world();
  await runPaidLaunch(w.deps, 'k1', INPUT, AUTH);
  const out = await runPaidLaunch(w.deps, 'k2', { name: 'Tip Jar Two', symbol: 'TIP' }, AUTH);
  assert.equal(out.kind, 'refused');
  assert.equal(out.status, 409);
  assert.equal(w.calls.filter((c) => c === 'settle').length, 1);
});

test('limits refuse before any charge', async () => {
  const w = world({ limit: () => 'launch limit reached (5 an hour per wallet).' });
  const out = await runPaidLaunch(w.deps, 'k1', INPUT, AUTH);
  assert.equal(out.status, 429);
  assert.ok(!w.calls.includes('settle'));
});

test('a payment signed by another wallet than it names is refused', async () => {
  const w = world({ verify: async () => ({ ok: true, payer: '0x00000000000000000000000000000000000000bb' }) });
  assert.equal((await runPaidLaunch(w.deps, 'k1', INPUT, AUTH)).kind, 'refused');
});

test('config: off until the key and the switch are set', () => {
  assert.equal(readConfig({}).enabled, false);
  assert.deepEqual(readConfig({ LAUNCH_ENABLED: '1' }).missing, ['RELAYER_KEY']);
  const cfg = readConfig({ LAUNCH_ENABLED: '1', RELAYER_KEY: `0x${'1'.repeat(64)}` });
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.priceUsd, '0.05');
  assert.equal(priceAtomic('0.05'), '50000');
  assert.equal(priceAtomic('1'), '1000000');
});

test('body: name and symbol required, links must be https, ticker cleaned', () => {
  assert.equal(parseBody(null).ok, false);
  assert.equal(parseBody({ name: 'x' }).ok, false);
  assert.equal(parseBody({ name: 'x', symbol: 'y', link: 'http://a.b' }).ok, false);
  assert.equal(parseBody({ name: 'x', symbol: 5 }).ok, false);
  assert.deepEqual(parseBody({ name: ' Tip Jar ', symbol: '$tip!', link: 'https://a.b/c' }).input, { name: 'Tip Jar', symbol: 'TIP', link: 'https://a.b/c' });
});

test('token: the payer is the token admin and the launch is tagged with the openrattle interface', () => {
  const t = tokenFor(PAYER, { name: 'Tip Jar', symbol: 'TIP', link: 'https://a.b/', description: 'd' });
  assert.equal(t.tokenAdmin, PAYER);
  assert.deepEqual(t.context, { interface: 'openrattle', platform: 'openrattle' });
  assert.deepEqual(t.metadata, { description: 'd', socialMediaUrls: [{ platform: 'website', url: 'https://a.b/' }] });
  assert.equal(t.devBuy, undefined);
});

test('a wallet stays on record after its launch, a removed payment does not count', () => {
  const store = openStore(null);
  store.insert({ payKey: 'a', payer: '0xabc', input: { name: 'A', symbol: 'A' } });
  store.setLaunched('a', '0xt', '0xh');
  store.insert({ payKey: 'b', payer: '0xdef', input: { name: 'B', symbol: 'B' } });
  store.remove('b');
  assert.equal(store.countFor('0xabc'), 1);
  assert.equal(store.countFor('0xdef'), 0);
  assert.equal(readConfig({ LAUNCH_ENABLED: '1', RELAYER_KEY: `0x${'1'.repeat(64)}` }).perWallet, 1);
});

// free launches
const { runFreeLaunch } = await import('../src/flow.js');
const { createApp } = await import('../src/server.js');
const { cleanWallet } = await import('../src/config.js');

test('a free launch never verifies or settles a payment, and the wallet becomes the creator', async () => {
  const w = world();
  const out = await runFreeLaunch(w.deps, PAYER, INPUT, '1.1.1.1');
  assert.deepEqual(w.calls, ['plan', 'send']);
  assert.equal(out.kind, 'launched');
  assert.equal(out.payer, PAYER);
  assert.equal(out.free, true);
});

test('the same free request again returns the same token and sends nothing more', async () => {
  const w = world();
  await runFreeLaunch(w.deps, PAYER, INPUT, '1.1.1.1');
  const again = await runFreeLaunch(w.deps, PAYER, INPUT, '1.1.1.1');
  assert.equal(again.kind, 'launched');
  assert.equal(again.replay, true);
  assert.deepEqual(w.calls, ['plan', 'send']);
});

test('a wallet that launched cannot launch a second token for free', async () => {
  const w = world();
  await runFreeLaunch(w.deps, PAYER, INPUT, '1.1.1.1');
  const other = await runFreeLaunch(w.deps, PAYER, { name: 'Other', symbol: 'OTH' }, '1.1.1.1');
  assert.equal(other.kind, 'refused');
  assert.equal(other.status, 409);
  assert.deepEqual(w.calls, ['plan', 'send']);
});

test('a free launch that would fail leaves no record, so the wallet can try again', async () => {
  const w = world({ plan: async () => { throw new Refused('the launch would fail: x. Nothing was charged.', 400); } });
  const out = await runFreeLaunch(w.deps, PAYER, INPUT, '1.1.1.1');
  assert.equal(out.kind, 'refused');
  assert.ok(!out.error.includes('charged'));
  assert.equal(w.store.get(`free:${PAYER}`), null);
});

test('a free launch whose send failed is retried by the same request', async () => {
  let fail = true;
  const w = world({ send: async (p, i, onSent) => { if (fail) { fail = false; throw new Error('rpc down'); } onSent('0xl', '0xt'); return { hash: '0xl', token: '0xt', status: 'success' }; } });
  const first = await runFreeLaunch(w.deps, PAYER, INPUT, '1.1.1.1');
  assert.equal(first.kind, 'paid');
  const second = await runFreeLaunch(w.deps, PAYER, INPUT, '1.1.1.1');
  assert.equal(second.kind, 'launched');
});

function http(app, body, headers = {}) {
  return new Promise((resolve) => {
    const req = { method: 'POST', url: '/api/launch', headers: { 'x-real-ip': '9.9.9.9', ...headers }, socket: {}, on(ev, fn) { if (ev === 'data') fn(Buffer.from(JSON.stringify(body))); if (ev === 'end') fn(); return this; } };
    const res = { writeHead(status) { this.status = status; }, end(text) { resolve({ status: this.status, body: JSON.parse(text) }); } };
    app(req, res);
  });
}
const fakeChain = (sent) => ({
  relayer: '0xrelayer', payTo: '0xrelayer', balance: async () => 10n ** 18n, context: () => ({}),
  plan: async () => {},
  send: async (payer, input, onSent) => { sent.push(payer); onSent('0xl', '0xt'); return { hash: '0xl', token: `0xtoken${sent.length}`, status: 'success' }; },
  receipt: async () => 'success',
});
const CFG = { enabled: true, free: true, freePerDay: 3, freePerIpDay: 2, perWallet: 1, perPayerHour: 5, perDay: 500, priceUsd: '0.05', maxGasEth: 0.0001, siteUrl: 'https://x' };
const W = (n) => `0x${String(n).padStart(40, '0')}`;

test('over HTTP: free launch works, then the per-connection and per-wallet limits hold', async () => {
  const sent = [];
  const app = createApp(CFG, fakeChain(sent), openStore(null));
  const a = await http(app, { ...INPUT, wallet: W(1) });
  assert.equal(a.status, 200);
  assert.equal(a.body.creator, W(1));
  assert.equal(a.body.payment, undefined);
  const sameWallet = await http(app, { name: 'B', symbol: 'BBB', wallet: W(1) });
  assert.equal(sameWallet.status, 409);
  assert.equal((await http(app, { name: 'C', symbol: 'CCC', wallet: W(2) })).status, 200);
  const thirdFromSameIp = await http(app, { name: 'D', symbol: 'DDD', wallet: W(3) });
  assert.equal(thirdFromSameIp.status, 429);
  assert.equal(sent.length, 2);
  assert.equal((await http(app, { name: 'E', symbol: 'EEE', wallet: 'nope' })).status, 400);
});

test('over HTTP: the daily free cap stops launches from new connections too', async () => {
  const sent = [];
  const app = createApp({ ...CFG, freePerDay: 1 }, fakeChain(sent), openStore(null));
  assert.equal((await http(app, { ...INPUT, wallet: W(1) }, { 'x-real-ip': '1.1.1.1' })).status, 200);
  assert.equal((await http(app, { name: 'B', symbol: 'BBB', wallet: W(2) }, { 'x-real-ip': '2.2.2.2' })).status, 429);
  assert.equal(sent.length, 1);
});

test('over HTTP: with free launches off, a wallet in the body is refused and nothing is sent', async () => {
  const sent = [];
  const app = createApp({ ...CFG, free: false }, fakeChain(sent), openStore(null));
  assert.equal((await http(app, { ...INPUT, wallet: W(1) })).status, 403);
  assert.equal(sent.length, 0);
});

test('cleanWallet takes an address and nothing else', () => {
  assert.equal(cleanWallet('0x5AD0012fBaC1803EA140651258AA743bbCF1c87D'), '0x5ad0012fbac1803ea140651258aa743bbcf1c87d');
  assert.equal(cleanWallet(`0x${'0'.repeat(40)}`), null);
  assert.equal(cleanWallet('vitalik.eth'), null);
});
