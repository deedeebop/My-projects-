#!/usr/bin/env node
// Pulls real NBA, NFL and Premier League data from ESPN's public feeds and
// writes one compact file per league into data/. No API key, no dependencies.
// The download logic lives in fetcher.js, which the app's Refresh button also uses.
//
//   npm run data                  # all leagues
//   npm run data -- nba epl       # just some
//
// Set SPORTSTAT_CACHE=/some/dir to cache raw responses between runs.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const { LEAGUES, build } = createRequire(import.meta.url)('../fetcher.js');
const CACHE = process.env.SPORTSTAT_CACHE || '';

const cacheFile = (url) => join(CACHE, createHash('sha1').update(url).digest('hex') + '.json');
const io = CACHE ? {
  cache: {
    get: async (url) => { try { return JSON.parse(await readFile(cacheFile(url), 'utf8')); } catch { return null; } },
    set: (url, json) => writeFile(cacheFile(url), JSON.stringify(json)),
  },
} : {};

const wanted = process.argv.slice(2).filter((k) => LEAGUES[k]);
if (CACHE) await mkdir(CACHE, { recursive: true });
await mkdir(join(ROOT, 'data'), { recursive: true });
for (const key of wanted.length ? wanted : Object.keys(LEAGUES)) {
  const data = await build(key, { io, log: (m) => console.log(m) });
  const body = `(globalThis.SPORTSTAT_DATA = globalThis.SPORTSTAT_DATA || {}).${key} = ${JSON.stringify(data)};\n`;
  await writeFile(join(ROOT, 'data', `${key}.js`), body);
  console.log(`  wrote data/${key}.js (${(body.length / 1e6).toFixed(2)} MB)`);
}
