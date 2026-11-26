# OTC NFT Swap — Escrow Contract (v1)

Atomic escrow swaps for the **Agent ID Hackathon** (Binance Wallet + BNB
Chain). This is the v1 contract: NFT↔NFT, NFT↔BNB and NFT↔ERC-20 swaps
on BNB Smart Chain. No frontend, no Agent ID integration, no mainnet
deploy — those come later.

## What it does

`contracts/SwapEscrow.sol` — one contract, no fees, no allowlist.

- **Any ERC-721 works** by pasting its contract address + token ID. The
  contract reads ownership on-chain; there is no collection registry and
  nothing is blocked from being traded. (The frontend will warn about
  unverified/copycat collections — that is a UI layer, not the contract.)
- **Maker creates an offer** locking their asset in escrow. **Taker
  accepts** by bringing the wanted asset. The contract swaps both sides
  atomically — either leg failing reverts the whole swap.
- **Maker can cancel** any time before acceptance and gets a full refund.
- **Offers expire after 24h** (`OFFER_TTL = 1 days`, a constant — change
  it before deploy if the window should differ). After expiry anyone can
  call `expireOffer()` and the maker is refunded. Expiry carries **no
  penalty** — an unaccepted offer just closes. There is no ghost/strike/
  reputation logic on-chain; completed swaps are readable from events only.
- **Gas-only.** There is no fee logic anywhere in the contract.

### Approvals — per-token only

- ERC-721: maker/taker calls `approve(escrow, tokenId)` for the one token
  being traded. Never `setApprovalForAll`.
- ERC-20: maker/taker calls `approve(escrow, amount)` for the exact amount.
- BNB: sent as `msg.value`, no approval involved.

### Safety

- `ReentrancyGuard` on every state-changing function, plus
  checks-effects-interactions (offer status is set to `Completed` /
  `Cancelled` / `Expired` **before** any token transfer or BNB send).
- The maker's asset is pulled into escrow at creation, so an accept can
  never fail on the maker side.
- BNB is sent with low-level `call` (not `transfer`) so smart-contract
  recipients work, and a failed send reverts the swap.
- ERC-20 transfers accept tokens that return no bool (some real tokens
  don't), via low-level calls with returndata checks.

## Project layout

```
contracts/
  SwapEscrow.sol          # the escrow contract
  mocks/
    MockERC721.sol        # test NFT (anyone can mint any id)
    MockERC20.sol         # test token (anyone can mint any amount)
    MaliciousTaker.sol    # reentrancy attacker, tests only
test/
  SwapEscrow.ts           # 29 tests (see below)
scripts/
  deploy.ts               # BSC testnet deploy
hardhat.config.ts         # Hardhat 3 + toolbox-mocha-ethers
```

## How to run

```bash
npm install
npx hardhat compile
npx hardhat test        # 29 tests, local Hardhat network
```

## How to deploy (BSC testnet only)

1. Copy `.env.example` to `.env` and put a **testnet-only** deployer key
   in `DEPLOYER_PRIVATE_KEY` (fresh throwaway account, funded from the
   [BSC testnet faucet](https://testnet.bnbchain.org/faucet-smart)).
   Never use a mainnet key or a key holding real funds.
2. Deploy:
   ```bash
   npx hardhat run scripts/deploy.ts --network bscTestnet
   ```
3. Optional — verify on BscScan testnet (needs `BSCSCAN_API_KEY`):
   ```bash
   npx hardhat verify --network bscTestnet <deployed-address>
   ```

**Do NOT deploy to mainnet from this setup.** Mainnet deploy is a
separate step with Swan's go-ahead, a reviewed address, and real gas.

## Tests

`npx hardhat test` — 29 tests, all passing:

| Area | Covered |
|---|---|
| Creation | NFT↔NFT, NFT→BNB, NFT→ERC20, BNB→NFT, ERC20→NFT; escrow holds the asset; expiry ≈ creation + 24h |
| Accept | Atomic execution for all five directions above; correct final ownership and balances |
| Expiry | Accept after expiry reverts; anyone can expire a stale offer; maker refunded, no penalty; maker can also cancel a stale offer |
| Cancel | Maker cancel refunds (NFT and BNB); non-maker cancel reverts; accept after cancel reverts |
| Failures | Identical assets, wrong BNB amount (both sides), zero-amount ERC20, missing approval, wrong NFT from taker (atomic — nothing moves), self-accept, double-accept, expire before expiry, unknown offer id |
| Reentrancy | Malicious taker tries to re-enter via the NFT callback and via BNB `receive()` — outer swap succeeds, every reentrant call fails |

## Decisions made

- **Hardhat 3** (not Foundry): the frontend will be TypeScript, so one
  stack for contracts + deploy scripts + tests. Note: the old
  `@nomicfoundation/hardhat-toolbox` v7 is a dead shim — this project uses
  `@nomicfoundation/hardhat-toolbox-mocha-ethers` v4, the real Hardhat 3
  toolbox. In Hardhat 3, test helpers live on the network connection
  (`connection.networkHelpers`), not as direct imports.
- **Solidity 0.8.28**, OpenZeppelin Contracts 5.6.
- **No on-chain completed-swap counter** — events only, per the design.
- **No fee, no reputation, no WL-spot flow** — all out of scope for v1.
  The WL-spot/Exaverse hybrid (optimistic escrow + dispute window) is v2.

## Open questions (need Swan)

- **Name** — still deferred until after the product is built.
  (AgentSwap is taken; SwapDesk / NoMiddle / DirectDeal were clear.)
- **Offer TTL** — 24h is the agreed default; confirm it feels right once
  the board UI exists (a shorter window may suit fast-moving deals).
- **Verified-collection warnings** — UI-side list; needs a source for
  "known" BSC collections and floor prices (decide with the frontend).
