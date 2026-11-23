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
| `paryon-loan-changes.csv` | ParyonUSD loan changed by its owner: repaid in part or in full, collateral added or taken out |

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

- In `paryon-loan-changes.csv`, `loan_id` matches `loan_id` in `paryon-loan-creations.csv`.
  A row with `closed` = `true` is the full repayment; `collateral_before_bch` is what came
  back. `previous_event` is what happened to the loan in the transaction before this one:
  `borrow`, `manage` (an earlier row of this file) or `changeInterest` are harmless.
  Anything else (`payInterest`, `redeem`, ...) means others changed the loan in between;
  those changes are not in any file yet and a warning is printed.
- Changes to a loan that do not involve the wallet (interest taken from the collateral,
  redemptions, liquidation) are not found by the scan. A liquidated loan simply never
  gets a closing row.

## Development

```bash
npm test            # unit tests
npm run typecheck   # tsc --noEmit
```

To add a pattern, create a module in `src/patterns/` that exports a `Pattern` (see
`src/types.ts`) and add it to the list in `src/patterns/index.ts`. It gets its own CSV
file automatically. When dependencies change, run `npm install` and commit the updated
`package-lock.json`.
