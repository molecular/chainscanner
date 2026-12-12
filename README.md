# chainscanner

<p align="center"><img src="assets/flyer.png" alt="ChainScanner: BCH blockchain + your xpubs = CSV files" width="720"></p>

Scans the Bitcoin Cash chain for the transactions of a list of xpubs, matches each
transaction against a set of hardcoded patterns, and writes one CSV file per pattern.
It talks to an Electrum-protocol server such as Fulcrum.

Patterns so far:

| CSV | One row per |
|---|---|
| `pool-creations.csv` | liquidity pool created on Cauldron or Guanaco |
| `pool-withdrawals.csv` | liquidity pool withdrawn, with a reference to its creation |
| `swaps.csv` | token whose balance changed in a swap against Cauldron or Guanaco pools |
| `paryon-loan-creations.csv` | ParyonUSD loan taken out |
| `paryon-loan-changes.csv` | change to a ParyonUSD loan, by its owner or by others, from creation to close |
| `paryon-redemptions.csv` | ParyonUSD redemption of someone else's loan: started (PUSD locked), finished (BCH paid out) |
| `paryon-staking.csv` | ParyonUSD stability pool: PUSD staked, yield claimed, PUSD unstaked |
| `moria-loans.csv` | event of a Moria (MUSD) loan of a scanned wallet, from borrowing to its end |
| `moria-redemptions.csv` | someone else's Moria loan redeemed or liquidated by a scanned wallet |
| `anyhedge.csv` | AnyHedge contract (v0.10 to v0.12) funded by or settled to a scanned wallet |
| `tapswap.csv` | TapSwap offer created, cancelled or taken |
| `fundme.csv` | FundMe.cash pledge made or refunded |
| `bchguru.csv` | BCH Guru event prediction: offer made, refunded, matched, paid out |
| `cashfusion.csv` | CashFusion transaction a scanned wallet took part in |
| `cashshuffle.csv` | CashShuffle transaction a scanned wallet took part in |
| `flipstarter.csv` | Flipstarter campaign payout a scanned wallet pledged to |
| `nft-mints.csv` | NFT bought from a collection's minting contract |
| `bch-transfers.csv` | wallet whose BCH balance changed in a plain transfer |
| `token-transfers.csv` | wallet and token in a plain CashToken transfer |
| `token-genesis.csv` | token category created by a scanned wallet |
| `token-issuance.csv` | tokens issued from, or removed from, a reserved supply by its owner |
| `unaccounted.csv` | transaction that none of the above accounts for |
| `block-order.csv` | transaction that comes after another wallet transaction of the same block |
| `wallet-history.csv` | transaction and wallet: every confirmed transaction of every scanned wallet |
| `wallet-addresses.csv` | address of a scanned wallet that was used, in its three forms |

Exchanges whose contracts have the same structure share a pattern and a CSV file; the
`dex` column tells them apart.

Every transaction of the scanned wallets ends up in at least one file. The specific
patterns come first. A transaction none of them recognises is reported as a plain
transfer if it is one: either paid for entirely by scanned wallets, with no existing
tokens created or destroyed, or not paid for by them at all. Everything else is listed in
`unaccounted.csv` with the reason. `block-order.csv`, `wallet-history.csv` and
`wallet-addresses.csv` are side information and account for nothing.

The CSV files say what happened on chain. They contain no prices and no tax treatment;
that is the job of the accounting software that reads them.

## Caveats

- **Check the output yourself.** The patterns are written from what the contracts and
  wallets were seen to do on chain, and they have only been tried on a few wallets. A
  pattern can miss a transaction, read an amount wrong or take one thing for another.
  Compare the CSV files with what your wallets show before you rely on them, for taxes
  or anything else. There is no warranty (see [LICENSE](LICENSE)).
- **The CSV files are still changing.** Files, columns and their meaning can change from
  one version to the next without notice, and new patterns move transactions out of
  `bch-transfers.csv`, `token-transfers.csv` and `unaccounted.csv` into files of their
  own. If you read the files with your own software, pin a commit and read the changes
  before you update.

## Privacy

The scanner asks the server for the history of every address of your wallets, so the
server operator can link all of them to each other and to your IP address. Use your own
server if you have one. The xpubs themselves never leave your machine. The CSV files
and the cache contain your whole wallet history; keep them as private as the wallets.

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

   `electrum_old` is a wallet from before BIP32 ("classic" in Electron Cash): the `xpub`
   column holds its master public key, 128 hex characters.

   A wallet without an xpub (imported addresses or keys) is listed address by address:
   type `address`, with the address in the `xpub` column (CashAddress with or without
   the `bitcoincash:` prefix, or a legacy address). Rows with the same `wallet_name`
   form one wallet:

   ```csv
   bitcoincash:qq...,oldwallet,address
   bitcoincash:qr...,oldwallet,address
   ```

   An optional column `gap_limit` raises the gap limit for one wallet, e.g. for a wallet
   that hands out many addresses that are never paid. Leave it empty for the `gapLimit`
   of the config; a value below that one has no effect.

   An optional column `frozen` marks a wallet that is not in use any more (`true`; empty
   or `false` otherwise). Its addresses and their transaction lists are kept in the cache
   after one scan and not asked from the server again, which saves most of the time a
   wallet with many addresses takes. Its transactions are still reported in full. What
   arrives at a frozen wallet later is not seen until you scan with `--refresh-frozen`,
   which asks the server about every wallet and keeps the new answers. Do that now and
   then, and before you rely on the output for a closed period.

   ```csv
   xpub,wallet_name,type,gap_limit,frozen
   xpub6...,mywallet,ec,,
   xpub6...,shop,ec,100,
   xpub6...,old,ec,,true
   ```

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

### Cutoff date

To report only what happened before a date, for example for a closed tax year:

```bash
node src/cli.ts --cutoff 2026-01-01
```

or set `cutoffDate` in the config file (the option wins). A date means 00:00 UTC;
for another moment give a time with an offset, e.g. `2026-01-01T00:00:00+01:00`.

- Transactions in blocks with a timestamp before the cutoff are scanned; later ones
  and unconfirmed ones are left out. Rows about what others did to a contract later
  are left out too.
- Every CSV is still written. A pattern with nothing before the cutoff gets a file
  with only the header line.
- The rows are the same as the rows before that date in a full scan. So a row can
  name a later transaction, e.g. `settlement_txid` in `anyhedge.csv` or `payout_txid`
  in `bchguru.csv`, and what is still open at the cutoff simply has no closing row.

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
  - `liquidate`: the loan was liquidated; the collateral is gone (`closed` = `true`).

  Only `manage` rows are transactions of the wallet. The other rows carry the txid and
  block of someone else's transaction and no fee. The history is complete up to the
  time of the scan: what others did to a loan since its owner last touched it is listed
  too (those rows are at the end of the file), and a loan ended by others, through
  liquidation or by redeeming all of it, gets a closing row with debt and collateral at
  zero. Anything the owner gets back from such an ending is a plain receive.

- `paryon-redemptions.csv` has two rows per redemption: `start` (the wallet locks
  `token_amount` PUSD) and `finish` (the wallet is paid `bch`), linked by `start_txid`.
  On the `finish` row, `token_amount` = `redeemed_token_amount` +
  `returned_token_amount`; a cancelled redemption returns everything.
- `paryon-staking.csv` follows each stake through its receipt NFTs: `previous_txid` is the
  row the spent receipt came from. `event` is `stake` (the wallet pays `staked_after`
  PUSD), `claim` (the wallet is paid `bch` for a past epoch) or `unstake` (the wallet gets
  `returned_token_amount` PUSD and `bch` for the running epoch). When the pool used PUSD
  for liquidations, a `claim` lowers the stake (`staked_after` < `staked_before`) and an
  `unstake` returns less than `staked_before`; the BCH bought with it is part of `bch`.
  `bch` is the earnings alone, not the output they arrive in, which can include change.

- `moria-loans.csv` covers Moria v0 (December 2024 to February 2025) and v1 (since May
  2025), told apart by `version` and the MUSD `token_category`. `loan_id` is the
  transaction that created the loan and links its rows. `event` is `borrow`,
  `add_collateral`, `refinance` (v1) or `repay` for what the wallet did, and `redeem` (v1),
  `sunset_redeem` (v0) or `liquidate` for what others did to the loan, which closes it:
  in a redemption someone pays the debt and takes collateral worth that much at the
  oracle's price, the rest (`remainder_bch`) is left for the borrower; in a liquidation
  all of the collateral is gone. v0 pays the rest to the borrower's address in the same
  transaction; v1 keeps it for the holder of the loan's key NFT, and a `claim` row shows
  the wallet collecting it. `principal_` is the debt without interest in MUSD base
  units (1 MUSD = 100), `interest_bp` the yearly rate in basis points and
  `interest_token_amount` the MUSD interest charged in that transaction (v1). `bch_delta`,
  `token_delta` (MUSD) and `tx_fee_bch` are the wallets' balance changes in the whole
  transaction: they repeat when a transaction has several rows (several claims) and are
  empty on rows for what others did, which are found by following the loan and come at
  the end of the file. An `update` row is the wallet having the protocol take over the
  oracle's latest price; it costs fees and involves no loan.

- `moria-redemptions.csv` has a row when a wallet ends someone's loan the way anyone can,
  which trades MUSD for BCH: `redeem` / `sunset_redeem` (pay the debt, get collateral
  worth that much at the oracle's price) or `liquidate` (the collateral no longer
  covered the debt with the required margin: pay the debt, get all of it). `principal`
  and `interest_token_amount` are the MUSD paid, `collateral_bch` what the loan held,
  `remainder_bch` what went to the borrower; the wallet's result is in `bch_delta` and
  `token_delta`. Whether a `repayLoan` was the borrower's repayment or a liquidation is
  decided as the contract decides it: by the key NFT (v1) or by whether the collateral
  covered the debt at the oracle's price (110 % in v0, 120 % in v1).

- `cashfusion.csv` has one row per CashFusion transaction (recognised by its `FUZ`
  marker output): the wallet put `wallet_inputs` coins worth `bch_in` in and got
  `wallet_outputs` coins worth `bch_out` back, a transfer to itself. `bch_delta` is the
  difference, the wallet's share of the fee; `tx_fee_bch` is the fee of the whole
  transaction, shared by all participants.

- `swaps.csv`: `token_amount` is the change of the wallet's balance of that token.
  `bch_delta` (the wallet's BCH balance change, fee included), `tx_fee_bch`, `pools` and
  `tokens_in_tx` describe the whole transaction and repeat on each of its rows. A swap
  that only moves BCH through pools has one row without token. A purchase of OLA through Olando's
  issuance fund is a swap as well, with `cauldron+olando` in `dex`; the wallet gets 95 % of
  the tokens that left the pools, the rest and the newly issued tokens go to the council.
- `bch-transfers.csv` / `token-transfers.csv`: one row per wallet (and token). `bch_delta`
  includes the fee; `tx_fee_bch` is set on the rows of wallets that paid for the
  transaction. A token transfer also has a BCH row for the BCH that travels with the
  tokens. `internal` is `true` when nothing went to anyone else (between own addresses
  or scanned wallets); then both sides have a row. A transaction that changes no balance
  at all (coins moved between own addresses without a fee) has a row with a `bch_delta`
  of 0 for each wallet that paid. `counterparty_addresses` lists up to
  10 addresses of the other side.

- `token-genesis.csv`: one row per category created. `token_amount` / `nft_count` are what
  was created, the `wallet_` columns what the scanned wallets hold of it afterwards,
  `other_addresses` where the rest went, `bcmr_uri` the metadata location if announced.
  The transaction's BCH is in `bch-transfers.csv`, other tokens it moves in
  `token-transfers.csv`; the new tokens themselves are not in `token-transfers.csv`.

- `anyhedge.csv` has a `settlement` row when a contract pays out to a scanned wallet and a
  `funding` row when a wallet paid into the contract itself; both name `funding_txid`
  and `settlement_txid`. `bch_delta` is the wallets' balance change in that transaction,
  `side` is `short` or `long`, `settlement_type` is `maturation`, `liquidation` or
  `mutual`. A contract is recognised by its code when it is spent, so the funding row
  appears only after settlement; until then the funding is in `unaccounted.csv`. If the
  wallet paid a service that funds the contract on its behalf, that payment is a plain
  transfer and there is no funding row. v0.10 contracts (2020/21) count in block heights,
  so their `maturity_timestamp` is empty. Contracts older than v0.10 are not recognised;
  their payouts show up as plain receives.

- `tapswap.csv` covers TapSwap offers (announced with an `MPSW` OP_RETURN): the maker
  locks BCH or tokens in a contract and anyone can take them by paying the maker's price
  plus a marketplace fee. `event` is `create`, `cancel` or `take`; `role` is the side of
  the scanned wallets (`maker`, `taker`). Only `take` changes ownership: the taker gets
  `offered_*` and pays `wanted_*` to the maker plus `platform_fee_bch` to the
  marketplace. `offer_txid` is the transaction that created the offer. `bch_delta` is the
  wallets' balance change in the transaction. One contract (id `3d400caf`) is known;
  an announcement of another is reported as a warning.

- `nft-mints.csv` has one row per NFT purchase from a minting contract (a contract that
  holds a collection's minting NFT and creates a new NFT for whoever pays the price).
  `nft_commitments` identifies the NFTs received, `contract_bch_delta` is the price paid
  into the contract, `bch_delta` the wallets' balance change including fee and the BCH
  sitting on the NFT output. The contract is recognised by its code; one such contract
  is known. Other contracts that hand out an NFT for a payment are not assumed to be
  purchases.

- `fundme.csv` has a `pledge` row when a wallet pays into a FundMe.cash campaign (and gets
  a receipt NFT) and a `refund` row when it hands the receipt in and gets the pledge
  back; `campaign_id` and `pledge_id` link the two, `bch` is the pledged amount. A pledge
  without a refund row is either still refundable or the campaign has paid out to its
  owner; that payout does not involve the pledger and is not reported.

- `bchguru.csv` covers BCH Guru event predictions. `offer_id` links the rows of one bet:
  `offer` (tokens put on offer), `refund` (they come back unmatched), `match` (part or all
  of the offer becomes a stake in a pot; `returned_token_amount` came back unmatched) and
  `payout` (winnings received). A `match` row also says how the bet ended once it is
  decided: `payout_txid`, `payout_token_amount` (0 for a lost bet) and `payout_timestamp`,
  the block time of the payout. Lost bets have no `payout` row, and matches that leave
  the rest on offer do not involve the wallet at all; those `match` rows are found by
  following the offer and carry the txid, height and time of the match itself.

- `token-issuance.csv` has one row when a wallet that holds a token's authority NFT takes
  tokens out of the token's reserved supply (a contract holding the supply). The
  `issued_` columns are what left the supply, the `wallet_` columns how much of that
  went to scanned wallets, `burned_token_amount` what was destroyed, and
  `supply_token_amount` what the contract holds afterwards.

- `cashshuffle.csv`: a CashShuffle transaction carries no marker, it is recognised by its
  shape: at least three players with one coin each, all at plain addresses; every player
  gets the same amount back, the smallest coin minus 270 satoshis of fee, and the rest of
  their coin as change (missing where it would be too small). `players` is the number of
  coins, `shuffled_bch` the amount each got back. `wallet_inputs` / `bch_in` and
  `wallet_outputs` / `bch_out` are the scanned wallets' coins going in and coming back,
  `bch_delta` the difference: their share of the fee.

- `flipstarter.csv`: the payout transaction of a campaign that reached its goal. It is
  recognised by how its inputs are signed: every one commits to the outputs but leaves
  the other inputs open ("anyone can pay"), which is how Flipstarter pledges are made.
  Other assurance contracts built the same way are listed here too; a transaction that
  one of the contract patterns above recognises (AnyHedge funding is signed like this)
  is left to that pattern. `pledges` is the
  number of coins in the transaction, `raised_bch` what the recipients got,
  `wallet_pledges` / `pledged_bch` the coins of scanned wallets among them. Only
  campaigns a scanned wallet pledged to are listed, not ones it only received from, and
  a pledge that was never collected leaves no trace on chain.

- `block-order.csv`: all transactions of a block have the block's timestamp, so the
  timestamp does not say which came first, e.g. a withdrawal and the transaction that
  spends what it paid out. Where one wallet transaction spends an output of another in
  the same block, the later one is listed: `step` is its position in the longest such
  chain (the first transaction is step 0 and not listed), and `delta_seconds` is an
  offset to add to the block time so that sorting by time gives the real order. It is
  10 seconds per step, or fewer where the next block with wallet transactions follows
  so soon that the offsets would reach it. Transactions of the same block that do not
  build on each other keep the block time.

- `wallet-history.csv`: what a wallet's own transaction list shows, for every scanned
  wallet: one row per confirmed transaction and wallet, also when the wallet's BCH
  balance did not change (`bch_delta` 0, e.g. a token transfer paid for by someone
  else). `bch_delta` is the wallet's own BCH balance change; a payment includes the
  fee. A transaction between two scanned wallets has a row for each. `tx_fee_bch` is
  the fee of the whole transaction, whoever paid it. `owns_all_inputs` is `true` when
  the wallet owns every input: only then is it certain that this wallet paid the fee,
  and paid it alone. For a transaction with inputs of several owners the chain does not
  say who paid; that depends on the protocol (in a CashFusion each player's loss is its
  share, in a swap the wallet pays everything, a crowdfunding pledge pays nothing). The
  wallet's share is never more than what it lost (`-bch_delta`). `received_at` lists
  the wallet's addresses the transaction pays to, in output order, separated by a
  space. Tokens are not listed here.

- `wallet-addresses.csv`: every address of the scanned wallets that a confirmed
  transaction pays to or spends from, one row each: the wallet, `chain` (0 receiving,
  1 change) and `index` of the address in it, the `address` as CashAddress, as
  `token_address` (the token-aware CashAddress, starting with `z`) and as
  `legacy_address` (base58, the form from before CashAddress). Wallet software often
  stores labels and notes under the legacy form; this file translates.

## Development

```bash
npm test            # unit tests
npm run typecheck   # tsc --noEmit
```

To add a pattern, create a module in `src/patterns/` that exports a `Pattern` (see
`src/types.ts`) and add it to the list in `src/patterns/index.ts`. It gets its own CSV
file automatically, and the transactions it matches leave `unaccounted.csv`. A pattern
with `observer: true` sees every transaction and its rows account for nothing. When dependencies change, run `npm install` and commit the updated
`package-lock.json`.

## Support

Questions, problems and wishes for new patterns: Telegram group
[t.me/chainscanner_bch](https://t.me/chainscanner_bch).

## Feedback

Reports of anything the scanner gets wrong are very welcome, they are how the patterns
get better:

- a [GitHub issue](https://github.com/molecular/chainscanner/issues) for a wrong or
  missing row, a transaction that ends up in `unaccounted.csv` and should not, or a
  crash. The txid and what you expected are usually enough.
- the Telegram group above for questions and for anything you would rather not post in
  public.

A txid is public, but posting it links it to you. Leave out your xpubs, addresses and CSV
files; if a case cannot be shown without them, ask in the Telegram group first.

## Contributing

Pull requests are welcome, for new patterns in particular. See [Development](#development)
for how a pattern is added. Two things to keep in mind:

- tests use made-up transactions, or transactions of the contract's own public history;
  no data of real wallets goes into the repository
- a pattern should recognise its transactions strictly (by the contract's bytecode, a
  marker, or an exact shape) and leave everything else alone: a transaction that is
  listed as unaccounted is better than one that is accounted for wrongly

For anything larger than a pattern, open an issue first so we can agree on the direction.

## License

MIT, see [LICENSE](LICENSE).
