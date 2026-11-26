// Copy this file to config.ts (which is not tracked by git) and adjust, or keep it
// elsewhere and pass it with --config <path> (then fix the import path below).
// Relative paths in here are relative to this file's directory.
import type { Config } from './src/types.ts';

const config: Config = {
  server: {
    // An Electrum-protocol server (e.g. Fulcrum) with CashTokens support. The server
    // sees every address of your wallets, so use your own if you have one.
    // Other public servers: fulcrum.jettscythe.xyz, fulcrum.aglauck.com,
    // fulcrum.criptolayer.net
    host: 'electrum.imaginary.cash',
    port: 50002,
    encrypted: true,
  },
  // CSV with columns: xpub,wallet_name,type
  xpubsFile: 'xpubs.csv',
  // One CSV per transaction pattern is written here.
  outDir: 'out',
  // Raw transactions and block headers are kept here between runs.
  cacheDir: '.cache',
  // Stop scanning a derivation chain after this many consecutive unused addresses.
  gapLimit: 20,
  // Number of requests in flight at once.
  concurrency: 8,
  // Only report what happened before this date (00:00 UTC), e.g. for a closed tax year.
  // Also possible with a time and offset ('2026-01-01T00:00:00+01:00'), or per run: --cutoff <date>.
  // cutoffDate: '2026-01-01',
};

export default config;
