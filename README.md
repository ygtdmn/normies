# Normies

Fully on-chain generative NFT collection — 10,000 unique 40x40 monochrome pixel art faces with encrypted pre-reveal
storage and on-chain SVG rendering.

A project by [Serc](https://x.com/serc1n). Smart contracts, mint site, and API server by
[Yigit Duman](https://x.com/yigitduman).

## Architecture

```
┌──────────────────┐    ┌──────────────────┐     ┌──────────────────┐
│  NormiesMinter   │--->│     Normies      │     │  NormiesStorage  │
│  NormiesMinterV2 │--->│   (ERC721C NFT)  │     │    (SSTORE2)     │
└──────────────────┘    └────────┬─────────┘     └────────┬─────────┘
        |                        |                        ^
        |                        | tokenURI()             |
        |                        v                        |
        │               ┌──────────────────┐              │
        │               │ NormiesRenderer  │──────────────┘
        │               │ V1 / V2 / V3     │  reads image + traits
        │               └────────┬─────────┘
        │                        │
        └────────────────────────┘
                writes image + traits
                to storage on mint

┌──────────────────┐
│  NormiesTraits   │  ← trait name library used by renderers
└──────────────────┘
```

## Contracts

### Normies.sol

Core ERC721C token contract with ERC-2981 royalties, modular renderer/storage references, and authorized minter access
control. Supports burn and owner-controlled metadata refresh signals.

### NormiesStorage.sol

Stores encrypted 200-byte monochrome bitmaps via SSTORE2 and packed `bytes8` trait data per token. Uses XOR encryption
with a keccak256-derived keystream — data remains encrypted on-chain until the owner sets the reveal hash. Once
revealed, reads automatically decrypt in-place.

### NormiesMinter.sol / NormiesMinterV2.sol

Signature-verified minting contracts. A backend server signs `(imageData, traits, minter, maxMints, deadline)` using
EIP-191, and the contract verifies the signature on-chain. Supports single and batch minting with per-wallet mint
limits. V2 adds delegate.xyz v1 registry support alongside v2 for cold wallet delegation.

### NormiesRenderer.sol / V2 / V3

On-chain SVG rendering pipeline that evolved across three versions:

- **V1** — Animated noise pre-reveal, static SVG post-reveal
- **V2** — Static noise pre-reveal, improved SVG rendering
- **V3** — Post-reveal only, RLE-optimized SVG via `DynamicBufferLib`, adds Pixel Count numeric trait, HTML canvas
  `animation_url` for pixel-perfect rendering

### NormiesTraits.sol

Pure library mapping trait indices to human-readable names across 8 categories: Type, Gender, Age, Hair Style, Facial
Feature, Eyes, Expression, and Accessory.

### Canvas (original)

- **NormiesCanvas.sol**: burn-to-edit orchestrator with commit-reveal burns, action points and pixel transforms.
  Paused since the Pixel Market cutover; its balances and delegations were copied into storage V2 once.
- **NormiesCanvasStorage.sol**: SSTORE2 storage for transform layer bitmaps. Storage V2 still reads it for any
  Normie without a V2 overlay.
- **NormiesRendererV4.sol**: Canvas-aware renderer with composited SVG and extra Canvas traits.

### Zombies and Legendary Canvas

- **NormiesZombie.sol**: Merkle-gated commit-reveal converter that turned 21 eligible Normies into bespoke Zombies.
  The campaign is complete and sealed.
- **NormiesZombieStorage.sol**: SSTORE2 storage for the zombie pool assets and conversion records.
- **NormiesLegendaryCanvas.sol**: owner-managed registry of Legendary Canvas artist traits.
- **NormiesRendererV5.sol**: V4-compatible renderer with zombie metadata and art.

### Canvas V2 and Pixel Market

Burned Normies become #PIXEL, which can sit on a Normie, in a wallet, or in a market listing.

- **NormiesCanvasStorageV2.sol**: overlay bitmaps of any grid size (40 to 80) plus the pixel accounting: wallet and
  per-Normie balances, ERC20-style allowances (with a kill switch), a short cooldown on newly arrived pixels, and the
  delegate copy. Only the canvas role can mint or burn #PIXEL.
- **NormiesCanvasV2.sol**: burns (commit-reveal, rewarded to a Normie or a wallet), painting, depositing and
  withdrawing pixels, canvas enlargement and blank canvas.
- **NormiesPixelMarket.sol**: sell-side order book, ETH priced per pixel, partial or all-or-none fills, optional
  expiry with a permissionless reclaim. The fee comes out of the seller's proceeds: half to the team, half to the
  revenue pool.
- **NormiesRendererV6.sol**: grid-size aware renderer with the Canvas Size and Blank Canvas traits.
- **NormiesRevenuePool.sol**: holds the holders' half of market fees and royalties and pays it in epochs: a posted
  Merkle root opens for claims 24 hours later, and can be cancelled until then.
- **NormiesRoyaltySplitter.sol**: the collection's royalty receiver; splits royalties between the revenue pool and
  the team.
- **NormiesTeamSplitter.sol**: an optional `team` for the royalty splitter; splits the team's half between two fixed
  payees (90% / 10% in `script/DeployTeamSplitter.s.sol`). No owner; anyone calls `release()`.
- **NormiesAccess.sol**: shared roles (Solady `OwnableRoles`): owner, GUARDIAN (pause and unpause, cancel an
  unopened epoch), CONFIG (bounded parameters) and POSTER (post epochs only).

### Arena

Normies pay #PIXEL to play numbered rounds; each round's pool goes to its winners. No rule depends on time: the
team (through the app's worker) starts and ends rounds by number. v3 (lazy charging, no line) replaces v2 (a ticket
line with admissions) through a one-off migration; design and runbook in `normies-arena/docs/ARENA-CONTRACTS-V3.md`
and `normies-arena/docs/ARENA-LAUNCH.md`.

- **NormiesArenaStorage.sol**: holds every Arena pixel and all state (each Normie's state, balance and agent link,
  rounds and their pools, skin purchases) and emits every Arena event. Balances are keyed by Normie id, so they follow
  the NFT. Charging is lazy: when a paid round starts, every active registered Normie whose balance covers the price plays
  and is charged at once; the others sit out until a top-up or a credit (a lower price alone does not bring them back). Withdrawals (holder or delegate, never paused) and
  `clear` for burned Normies (anyone) live here. Long-lived; the three contracts below are its authorized writers and
  can be replaced.
- **NormiesArena.sol**: rounds. `startRound`, `payout` and `endRound` (owner or operator; up to 300 entries per call,
  refunds credit the round's price, what is left rolls into the next round) and `cancel` (owner or guardian; refunds
  nobody, rolls the pool forward). Entry price and free rounds (1 and 2 free by default).
- **NormiesArenaQueue.sol**: joining (registers a Normie, no leave), top-ups, agent links, and sponsorship from the
  team's wallet.
- **NormiesArenaSkins.sol**: sells skins for #PIXEL paid straight to the treasury; the purchase is recorded
  against the Normie.
- **arena/ArenaAccess.sol**: shared base of the three logic contracts (owner, roles, pause).
- **arena/NormiesArenaMigrator.sol**: the one-off v2 to v3 move (balances, pools, registrations, agent links, skin
  purchase counts), locked after `finish`. Run with `script/arena-cutover.sh` (Safe batches, `DeployArena`,
  `MigrateArena`, checks); `script/arena-local.sh up` runs the same cutover on a local fork under the app.

## Ownership

Every Normies contract is owned by the Admin Safe
[`0xAF8e9BDcF6463EA1f50f8f70ECF13d85a092a1Aa`](https://etherscan.io/address/0xAF8e9BDcF6463EA1f50f8f70ECF13d85a092a1Aa)
(3-of-5, hardware wallets), and the deployer's Lifebuoy rescue access is locked on all of them. The Operations Safe
[`0x94afe25e744aEC9629cB67F63929fA4603898eB7`](https://etherscan.io/address/0x94afe25e744aEC9629cB67F63929fA4603898eB7)
(3-of-5, other signers) holds GUARDIAN and CONFIG on the Pixel Market contracts and can never grant roles or withdraw
ETH or #PIXEL. The revenue share job's key holds POSTER on the pool and nothing else.

`script/check-ownership.sh` reads the owner and the rescue lock of every contract in the
[table below](#deployed-contracts-ethereum-mainnet) from the chain and fails on any that differs.

## API Server

Off-chain API (`api-server/`) built with Hono + viem that reads token data directly from the Normies and NormiesStorage
contracts on Ethereum mainnet. Provides REST endpoints for individual token data:

- `GET /normie/:id/image.svg` — SVG render
- `GET /normie/:id/image.png` — PNG render (via resvg)
- `GET /normie/:id/traits` — decoded trait names (JSON)
- `GET /normie/:id/metadata` — full token metadata (JSON)
- `GET /normie/:id/pixels` — raw pixel string
- `GET /health` — health check

It also serves indexed data from the Ponder indexer in `api-server/indexer/`: canvas history, `/pixels/*` and
`/market/*` (Pixel Market), `/revshare/*`, `/zombies/*`, `/rarity/*`, `/agents/*` and `/arena/*` (Normies Arena:
status, rounds with their players, winners and refunds, registered Normies, per-Normie and per-holder state, activity,
skin purchases and records). The full list is served at `/docs` and `/llms.txt` (`api-server/src/content/`).

The Arena routes are off until both sides know the v3 storage contract: `ARENA_STORAGE_ADDRESS` for the API and
`PONDER_ARENA_V3_STORAGE_ADDRESS` (with `PONDER_ARENA_V3_START_BLOCK`) for the indexer. The v2 history is indexed
from `PONDER_ARENA_V2_STORAGE_ADDRESS` and `PONDER_ARENA_V2_START_BLOCK`.

Includes LRU caching, rate limiting, and fallback RPC support. See `api-server/.env.example` for configuration.

```bash
cd api-server
pnpm install
pnpm dev
```

## Deployed Contracts (Ethereum Mainnet)

| Contract               | Address                                      |
| ---------------------- | -------------------------------------------- |
| Normies                | `0x9Eb6E2025B64f340691e424b7fe7022fFDE12438` |
| NormiesStorage         | `0x1B976bAf51cF51F0e369C070d47FBc47A706e602` |
| NormiesRenderer        | `0xBe57fC4D0c729b8e8d33b638Dd441F57365e4c25` |
| NormiesRendererV2      | `0x7818f24d3239c945510e0a1a523dd9971812c6c0` |
| NormiesRendererV3      | `0x1af01b902256d77cf9499a14ef4e494897380b05` |
| NormiesMinter          | `0xC74994dD70FFb621CC514cE18a4F6F52124e296d` |
| NormiesMinterV2        | `0xc513272597d3022D77b3d7EEBA92cea5D7fb2808` |
| NormiesCanvasStorage   | `0xC255BE0983776BAB027a156681b6925cde47B2D1` |
| NormiesCanvas          | `0x64951d92e345C50381267380e2975f66810E869c` |
| NormiesRendererV4      | `0x8eC46Cc1f306652868a4dfbAAae87CBa2715A0eB` |
| NormiesZombie          | `0x18533ad55a54c3847Da06A48b51aD7DcB2551202` |
| NormiesZombieStorage   | `0xA331bD22C90D1DA096934Db8bc6b69F0e1491E26` |
| NormiesLegendaryCanvas | `0xfA55f6592522dA74224a67c7D3Fd1DF759c628e8` |
| NormiesRendererV5      | `0x7c726f02C5e840e1656b522A5C22caaf87C1C35C` |
| NormiesCanvasStorageV2 | `0x96F2DA32Bb9D429d59ac13dB469f4950cBe02084` |
| NormiesCanvasV2        | `0xF14f2852e1fD6A4108156054AF49B3915dc40E2e` |
| NormiesPixelMarket     | `0x86156A8d6e4B9925F7fEca527ea5D71B0deeDB64` |
| NormiesRendererV6      | `0xd6747533697878a6a3a29B5cCf815740BA23998D` |
| NormiesRevenuePool     | `0x481384812e79bf0d11FC0b1704af445D5F06813c` |
| NormiesRoyaltySplitter | `0xA68A225f62772E6158f2B5f8afC184AdB69c3282` |
| NormiesArenaStorage    | `0x235403069C8516369Eb36d29bb1a498a469Ab9f0` |
| NormiesArena           | `0x821D175F6b1B271bA3c62E63270157e6Ad48018B` |
| NormiesArenaQueue      | `0x5E7A4410375Ce710C04957aa9Ae33467ffD1f9d0` |
| NormiesArenaSkins      | `0x3F298B7b7d5300Aab34a22470b8d1d54b8b30A05` |
| NormiesArenaMigrator   | `0x16f8620B88cDee0EecF783735f00b7AEACD540Fd` |
| NormiesPixelGifts      | `0x0309407B7D56a99f32d4Ceb67e21bC1803b5aA8e` |

The Pixel Market stack was deployed at block 26,122,420 and went live on 5 October 2026. All six are verified on
Etherscan. The cutover runbook is [PixelMarketUpdate.md](PixelMarketUpdate.md); running the revenue share every month, and its
incidents, is [RevenueShareRunbook.md](RevenueShareRunbook.md).

The four Arena v3 contracts and the migrator were deployed at block 26,421,432 on 15 November 2026, are verified on
Etherscan and are owned by the Admin Safe. The retired v2 contracts (deployed at block 26,410,434; paused and empty since the cutover) are
NormiesArenaStorage `0x980D97E7B77Cd204707daedA6C9E51FbcAE84E1e`, NormiesArena
`0x6A80F157BFC981098132c344Ee4879f8E8CF1d22`, NormiesArenaQueue `0xEAB672382b3d717F84352C0A63ae264C6A31b903` and
NormiesArenaSkins `0xaF3060dBdb4E789163Babf4AFc3CE1ddAD82a0cB`.

## Security

The Canvas V2 / Pixel Market contracts (storage V2, Canvas V2, Pixel Market, revenue pool, royalty splitter) and
their deploy, migration and revenue share tooling were reviewed by Trislit Consulting LLC in October 2026, including
a fix review of every remediation. Read the public report:
[audits/2026-10-03-trislit-pixel-market.pdf](audits/2026-10-03-trislit-pixel-market.pdf).

## Development

### Prerequisites

- [Foundry](https://book.getfoundry.sh/getting-started/installation)
- [Bun](https://bun.sh)
- [pnpm](https://pnpm.io) (for api-server)

### Setup

```bash
bun install
```

### Build

```bash
forge build
```

### Test

```bash
forge test
```

### Lint

```bash
bun run lint
```

### Coverage

```bash
bun run test:coverage
```

## License

MIT
