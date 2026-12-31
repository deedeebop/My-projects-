const test = require('node:test');
const assert = require('node:assert/strict');
const F = require('../fetcher.js');

// Stubs fetch with canned ESPN responses keyed by a substring of the URL.
function stub(routes) {
  const seen = [];
  globalThis.fetch = async (url) => {
    seen.push(url);
    const hit = Object.keys(routes).find((k) => url.includes(k));
    if (!hit) return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => routes[hit] };
  };
  return seen;
}
const team = (id, abbr) => ({ team: { id, abbreviation: abbr, displayName: abbr, shortDisplayName: abbr, color: '000000' } });
const ev = (id, date, state, hs, as, detail = '') => ({
  id, date,
  competitions: [{
    neutralSite: false, venue: { fullName: 'Arena' },
    status: { type: { state, completed: state === 'post', shortDetail: detail } },
    competitors: [
      { homeAway: 'home', team: { id: '1', abbreviation: 'AAA' }, ...(hs == null ? {} : { score: { value: hs } }) },
      { homeAway: 'away', team: { id: '2', abbreviation: 'BBB' }, ...(as == null ? {} : { score: { value: as } }) },
    ],
  }],
});
const old = {
  league: 'nba', seasons: [2026, 2027], seasonLabels: {}, teams: [], extraTeams: {},
  games: [['g-old', '2026-01-01T00:00Z', 2026, '1', '2', 100, 90, 0]], upcoming: [], players: [], logKeys: [],
};

test('refresh keeps older seasons, adds new results, and fills live scores from the scoreboard', async () => {
  stub({
    '/teams?limit': { sports: [{ leagues: [{ teams: [team('1', 'AAA'), team('2', 'BBB')] }] }] },
    '/scoreboard': { events: [ev('g-live', '2026-12-31T00:00Z', 'in', 45, 48, 'Q2')] },
    '/schedule': { events: [ev('g-new', '2026-12-20T00:00Z', 'post', 110, 99), ev('g-live', '2026-12-31T00:00Z', 'in', null, null, 'Q2'), ev('g-next', '2027-01-02T00:00Z', 'pre')] },
    'byathlete': { athletes: [] },
  });
  const steps = [];
  const d = await F.refresh('nba', old, { onStep: (p) => steps.push(p) });
  assert.deepEqual(steps.filter((s) => s !== 'logs-progress'), ['games', 'players', 'logs']);
  assert.deepEqual(d.games.map((g) => g[0]), ['g-old', 'g-new']);
  assert.deepEqual(d.upcoming.map((g) => g[0]), ['g-next']);
  assert.deepEqual(d.live, [['g-live', '2026-12-31T00:00Z', '1', '2', 0, 45, 48, 'Q2']]);
});

test('a blocked or offline page fails fast with Unreachable', async () => {
  let calls = 0;
  globalThis.fetch = async () => { calls++; throw new TypeError('Failed to fetch'); };
  const t = Date.now();
  await assert.rejects(F.refresh('nba', old), F.Unreachable);
  assert.ok(Date.now() - t < 3000);
  assert.equal(calls, 2);
});
