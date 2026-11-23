# chainscanner

Scans the Bitcoin Cash chain for the transactions of a list of xpubs, matches each
transaction against a set of hardcoded patterns, and writes one CSV file per pattern.
It talks to an Electrum-protocol server such as Fulcrum.

Patterns so far:

| CSV | One row per |
|---|---|
| `pool-creations.csv` | liquidity pool created on Cauldron or Guanaco |
| `pool-withdrawals.csv` | liquidity pool withdrawn, with a reference to its creation |
| `paryon-loan-creations.csv` | ParyonUSD loan taken out |
| `paryon-loan-changes.csv` | change to a ParyonUSD loan, by its owner or by others, from creation to close |
| `paryon-redemptions.csv` | ParyonUSD redemption finished: PUSD redeemed against someone else's loan for BCH |
| `paryon-staking.csv` | ParyonUSD stability pool: PUSD staked, yield claimed, PUSD unstaked |

Exchanges whose contracts have the same structure share a pattern and a CSV file; the
`dex` column tells them apart.

## Requirements

Node.js 22.18+ or 23.6+ (the TypeScript sources are run directly, there is no build step).

## Install

```bash
npm ci
```

Use `npm ci`, not `npm install`: it installs exactly the versions in
`package-lock.json` and leaves that file untouched.

## Configure

1. Copy `config.example.ts` to `config.ts` and set your server.
2. Create `xpubs.csv` next to it:

   ```csv
   xpub,wallet_name,type
   xpub6...,mywallet,ec
   ```

   `type` selects how addresses are derived from the xpub. `ec` is an Electron Cash
   standard wallet (receive addresses at `0/i`, change at `1/i`, P2PKH).

`config.ts` and `xpubs.csv` in the repository root are ignored by git.

## Run

```bash
node src/cli.ts
```

Progress is printed to stderr. The CSV files are written to `out/` and rewritten in
full on every run. Raw transactions, block headers and the creation found for each
withdrawn pool are cached in `.cache/`, so later runs are much faster. The first run
after a wallet withdrew a heavily traded pool takes a while and fills the cache with
every trade of that pool (roughly 10 MB per 1000 trades). The cache can be deleted at
any time; it is rebuilt from the server.

### Config outside the repository

To keep the configuration somewhere else (for example when this repository is a
submodule of another one), pass the config file explicitly:

```bash
node path/to/chainscanner/src/cli.ts --config path/to/my_config/config.ts
```

Relative paths inside the config file (`xpubsFile`, `outDir`, `cacheDir`) are taken
relative to the config file's directory, so `xpubs.csv`, `out/` and `.cache/` end up
next to it by default. Adjust the type import at the top of the copied config file to
point at `chainscanner/src/types.ts`.

## CSV notes

- BCH amounts are decimal with 8 places; token amounts are raw base units.
- `tx_fee_bch` and `pools_in_tx` describe the whole transaction and repeat on every
  row of that transaction.
- In `pool-withdrawals.csv`, `creation_txid` + `creation_vout` match `txid` +
  `pool_vout` in `pool-creations.csv`. They are empty if the pool could not be
  traced back to a creation (a warning is printed).

- `paryon-loan-changes.csv` is the full history of each loan: `loan_id` matches
  `paryon-loan-creations.csv`, and every row continues where the previous row of that
  loan (or its creation) left off; `previous_txid` names that transaction. `event` is
  the loan function that ran:
  - `manage`: the owner repaid, added or took out collateral, or repaid everything
    (`closed` = `true`; `collateral_before_bch` is what came back).
  - `payInterest`: interest was taken from the collateral.
  - `redeem`: someone redeemed PUSD against the loan; debt and collateral both go down.
  - `startRedemption`, `swapInRedemption`, `swapOutRedemption`, `changeInterest`: change
    neither debt nor collateral.

  Only `manage` rows are transactions of the wallet. The other rows carry the txid and
  block of someone else's transaction and no fee. They are found by walking back from
  the owner's next `manage`, so they show up once the owner has touched the loan again.
  A liquidated loan is never touched again: it gets no rows after its last `manage`.

- In `paryon-redemptions.csv`, `txid` is the transaction that paid out the BCH and
  `start_txid` the earlier one in which the wallet gave the PUSD. `token_amount` =
  `redeemed_token_amount` + `returned_token_amount`; a cancelled redemption returns
  everything. A redemption that has been started but not finished has no row yet.

- `paryon-staking.csv` follows each stake through its receipt NFTs: `previous_txid` is the
  row the spent receipt came from. `event` is `stake` (the wallet pays `staked_after`
  PUSD), `claim` (the wallet is paid `bch` for a past epoch) or `unstake` (the wallet gets
  `returned_token_amount` PUSD and `bch` for the running epoch). When the pool used PUSD
  for liquidations, a `claim` lowers the stake (`staked_after` < `staked_before`) and an
  `unstake` returns less than `staked_before`; the BCH bought with it is part of `bch`.
  `bch` is the earnings alone, not the output they arrive in, which can include change.

## Development

```bash
npm test            # unit tests
npm run typecheck   # tsc --noEmit
```

To add a pattern, create a module in `src/patterns/` that exports a `Pattern` (see
`src/types.ts`) and add it to the list in `src/patterns/index.ts`. It gets its own CSV
file automatically. When dependencies change, run `npm install` and commit the updated
`package-lock.json`.
