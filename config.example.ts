// Copy this file to config.ts (which is not tracked by git) and adjust, or keep it
// elsewhere and pass it with --config <path> (then fix the import path below).
// Relative paths in here are relative to this file's directory.
import type { Config } from './src/types.ts';

const config: Config = {
  server: {
    // The TLS certificate is issued for this name (nil.criptolayer.net is the same
    // machine, but fails certificate verification).
    host: 'fulcrum.criptolayer.net',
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
};

export default config;
