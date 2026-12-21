# OpenRattle launcher

x402 pay-per-launch. One paid HTTP request launches a [Clanker](https://clanker.world) v5 token on Base.
The payer signs a USDC authorization (EIP-3009) and needs no ETH. A relayer settles that payment and
sends the launch, with the payer as the token's creator (`tokenAdmin`), so the creator rewards go to
the payer. The relayer keeps no part of the token and never trades.

Independent community project. Not affiliated with or endorsed by Anthropic, Base or Clanker.

## The request

```
GET  /api/launch    price, network, whether launches are open
POST /api/launch    { "name": "...", "symbol": "...", "description": "...", "link": "https://...", "image": "https://..." }
```

Without a payment the POST answers `402` with a `PAYMENT-REQUIRED` header (x402 v2). Any x402 client
can pay it; send the same request again with the `PAYMENT-SIGNATURE` header and the answer carries
the token address.

## Order of operations

verify the payment (free), simulate the launch, settle the payment, send the launch.

- Nobody is charged for a launch that would not go through: bad input, limits, an empty relayer and a
  launch Clanker would reject are all refused before settlement.
- Nobody is charged twice: each payment is one row keyed by its signed payload. A request that
  arrives with a payment already seen resumes from that row. Answers that say
  `retry_same_payment` mean exactly that: send the same request with the same header.

The logic is in `src/flow.js` and is tested without a network (`npm test`).
`node scripts/live-check.mjs` runs the real x402 exchange and Clanker's simulation against Base with
throwaway, unfunded keys, so it cannot spend anything.

## Running it

| Variable | Meaning |
| - | - |
| `LAUNCH_ENABLED` | `1` to open launches |
| `RELAYER_KEY` | Private key of the relayer wallet. It needs a little ETH on Base for gas |
| `PAY_TO` | Where the USDC lands. Defaults to the relayer |
| `LAUNCH_PRICE_USD` | Price of one launch in USDC. Default `0.05` |
| `MAX_GAS_ETH` | A launch is refused, before any charge, when its gas would cost more. Default `0.0001` |
| `FREE_LAUNCH` | `1` opens free launches: a request with `wallet` in the body launches for nothing, the relayer pays the gas and `wallet` becomes the creator. One per wallet |
| `FREE_PER_DAY`, `FREE_PER_IP_DAY` | Free launch limits. Defaults `300` a day in total and `2` a day per connection |
| `MAX_PER_WALLET` | Paid launches one wallet may ever make. Default `1`; `0` lifts the limit |
| `MAX_PER_PAYER_HOUR`, `MAX_PER_DAY` | Limits. Defaults `5` and `500` |
| `RPC_URL`, `PORT`, `DATA_FILE`, `SITE_URL` | Base RPC, port, payment file, public address |

`bash deploy/ship.sh root@host ~/.ssh/key` installs it as a systemd service. The first run creates the
relayer wallet on the server; the key never leaves it.

The relayer settles payments itself (USDC `transferWithAuthorization`), so no outside facilitator or
API key is involved.
