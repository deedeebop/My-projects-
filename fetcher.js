// Downloads and shapes NBA, NFL and Premier League data from ESPN's public feeds.
// Shared by the refresh script (Node 22+) and the app's Refresh button (browser).
// ESPN sends `Access-Control-Allow-Origin: *`, so browsers may call it directly.
(function (root) {
  'use strict';

  const SITE = 'https://site.api.espn.com/apis/site/v2/sports';
  const WEB = 'https://site.web.api.espn.com/apis/common/v3/sports';

  // ESPN labels a season by the year it ends for the NBA and by the year it
  // starts for the NFL and the Premier League.
  const LEAGUES = {
    nba: {
      name: 'NBA', path: 'basketball/nba', seasons: [2025, 2026, 2027],
      label: (y) => `${y - 1}-${String(y).slice(2)}`,
      logKeys: ['min', 'pts', 'reb', 'ast', 'stl', 'blk', 'tpm', 'to'],
    },
    nfl: {
      name: 'NFL', path: 'football/nfl', seasons: [2024, 2025, 2026],
      label: (y) => `${y}`,
      logKeys: ['passYds', 'passTD', 'int', 'rushAtt', 'rushYds', 'rushTD', 'rec', 'tgt', 'recYds', 'recTD'],
    },
    epl: {
      name: 'Premier League', path: 'soccer/eng.1', seasons: [2024, 2025, 2026],
      label: (y) => `${y}-${String(y + 1).slice(2)}`,
      logKeys: ['goals', 'assists', 'shots', 'sog', 'yc'],
    },
  };

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const num = (v) => {
    if (v == null) return 0;
    const n = Number(String(v).replace(/,/g, ''));
    return Number.isFinite(n) ? n : 0;
  };
  const round = (n, d = 1) => Math.round(n * 10 ** d) / 10 ** d;

  // A network failure that never reached ESPN (offline, or blocked by the page's sandbox).
  class Unreachable extends Error {}

  // io: { cache?: { get(url), set(url, json) } }
  function client(io = {}) {
    async function getJSON(url, { optional = false } = {}) {
      if (io.cache) { const hit = await io.cache.get(url); if (hit) return hit; }
      let lastErr;
      for (let attempt = 0; attempt < 4; attempt++) {
        let res;
        try {
          res = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(45000) });
        } catch (err) {
          lastErr = new Unreachable(err.message || 'network error');
          if (attempt >= 1) break; // blocked or offline: retrying longer only delays the message
          await sleep(500);
          continue;
        }
        if (res.status === 404 || res.status === 400) {
          if (optional) return null;
          lastErr = new Error(`HTTP ${res.status}`);
          break;
        }
        if (!res.ok) { lastErr = new Error(`HTTP ${res.status}`); await sleep(500 * 2 ** attempt); continue; }
        const json = await res.json();
        if (io.cache) await io.cache.set(url, json);
        return json;
      }
      if (optional && !(lastErr instanceof Unreachable)) return null;
      lastErr.message = `${url}: ${lastErr.message}`;
      throw lastErr;
    }
    return getJSON;
  }

  async function pool(items, size, fn) {
    const out = new Array(items.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i], i);
      }
    }));
    return out;
  }

  // ---------- teams and games ----------

  async function fetchTeams(get, cfg) {
    const j = await get(`${SITE}/${cfg.path}/teams?limit=100`);
    return j.sports[0].leagues[0].teams.map(({ team: t }) => ({
      id: t.id, abbr: t.abbreviation, name: t.displayName, short: t.shortDisplayName || t.name,
      color: t.color || '555555', alt: t.alternateColor || 'ffffff',
    }));
  }

  // Parses one ESPN event into a finished game, an upcoming game or a live game.
  function parseEvent(ev, season) {
    const c = ev.competitions?.[0];
    if (!c) return null;
    const home = c.competitors.find((x) => x.homeAway === 'home');
    const away = c.competitors.find((x) => x.homeAway === 'away');
    if (!home || !away) return null;
    // Team schedules omit the score while a game is in progress (null); the scoreboard has it.
    const score = (s) => (s == null ? null : num(s?.value ?? s));
    const neutral = c.neutralSite ? 1 : 0;
    const st = c.status?.type || {};
    if (st.completed && home.score != null && away.score != null) {
      return { kind: 'done', home, away, row: [ev.id, ev.date, season, home.team.id, away.team.id, score(home.score), score(away.score), neutral], venue: c.venue?.fullName };
    }
    if (st.state === 'in') {
      return { kind: 'live', home, away, row: [ev.id, ev.date, home.team.id, away.team.id, neutral, score(home.score), score(away.score), c.status?.type?.shortDetail || 'Live'] };
    }
    if (st.state === 'pre') return { kind: 'pre', home, away, row: [ev.id, ev.date, home.team.id, away.team.id, neutral, c.venue?.fullName || ''] };
    return null;
  }

  async function fetchGames(get, cfg, teams, seasons) {
    const done = new Map(), upcoming = new Map(), live = new Map();
    const extraTeams = {}, venues = {};
    const known = new Set(teams.map((t) => t.id));
    const current = cfg.seasons[cfg.seasons.length - 1];
    const jobs = [];
    for (const season of seasons) for (const t of teams) jobs.push({ season, t });
    // Soccer keeps results and fixtures in separate feeds.
    if (cfg.path.startsWith('soccer') && seasons.includes(current)) for (const t of teams) jobs.push({ season: current, t, fixture: true });

    await pool(jobs, 8, async ({ season, t, fixture }) => {
      const j = await get(`${SITE}/${cfg.path}/teams/${t.id}/schedule?season=${season}${fixture ? '&fixture=true' : ''}`, { optional: true });
      for (const ev of j?.events || []) {
        const e = parseEvent(ev, season);
        if (!e) continue;
        for (const side of [e.home, e.away]) {
          if (!known.has(side.team.id)) extraTeams[side.team.id] = { abbr: side.team.abbreviation, name: side.team.displayName };
        }
        if (e.kind === 'done') {
          done.set(ev.id, e.row);
          if (!e.row[7] && e.venue && season === current) venues[e.row[3]] = e.venue;
        } else if (season === current) (e.kind === 'live' ? live : upcoming).set(ev.id, e.row);
      }
    });
    const byDate = (a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0);
    return {
      games: [...done.values()].sort(byDate),
      upcoming: [...upcoming.values()].filter((g) => !done.has(g[0]) && !live.has(g[0])).sort(byDate),
      live: [...live.values()].filter((g) => !done.has(g[0])).sort(byDate),
      extraTeams, venues,
    };
  }

  // ---------- player season stats ----------

  async function fetchByAthlete(get, cfg, season, extra = '') {
    const rows = [];
    let cats = null;
    for (let page = 1; page < 40; page++) {
      const j = await get(`${WEB}/${cfg.path}/statistics/byathlete?season=${season}&seasontype=2&limit=200&page=${page}${extra}`, { optional: true });
      if (!j?.athletes?.length) break;
      cats = j.categories;
      rows.push(...j.athletes);
      if (page >= (j.pagination?.pages || 1)) break;
    }
    return rows.map((r) => {
      const stats = {};
      for (const cat of r.categories || []) {
        const def = cats.find((c) => c.name === cat.name);
        // First category wins: passing 'interceptions' must not be overwritten by the defensive one.
        def?.names.forEach((n, i) => { if (!(n in stats)) stats[n] = num(cat.totals?.[i]); });
      }
      const a = r.athlete;
      return {
        id: a.id, name: a.displayName, pos: a.position?.abbreviation || '', age: a.age || null,
        teamId: a.teamId || a.teams?.[a.teams.length - 1]?.id || null, stats,
      };
    });
  }

  const SEASON_SHAPE = {
    nba: (s) => ({
      gp: s.gamesPlayed, min: s.avgMinutes, pts: s.avgPoints, reb: s.avgRebounds, ast: s.avgAssists,
      stl: s.avgSteals, blk: s.avgBlocks, tpm: s.avgThreePointFieldGoalsMade, to: s.avgTurnovers,
      fgp: s.fieldGoalPct, tpp: s.threePointFieldGoalPct, ftp: s.freeThrowPct,
    }),
    nfl: (s) => ({
      gp: s.gamesPlayed, cmp: s.completions, att: s.passingAttempts, passYds: s.passingYards,
      passTD: s.passingTouchdowns, int: s.interceptions, rushAtt: s.rushingAttempts, rushYds: s.rushingYards,
      rushTD: s.rushingTouchdowns, rec: s.receptions, tgt: s.receivingTargets, recYds: s.receivingYards,
      recTD: s.receivingTouchdowns,
    }),
  };

  // One season of players for a league: Map id -> { id, name, pos, age, teamId, season }.
  async function fetchSeasonPlayers(get, key, cfg, teams, season) {
    const byId = new Map();
    if (key === 'nba') {
      for (const p of await fetchByAthlete(get, cfg, season)) byId.set(p.id, { ...p, season: SEASON_SHAPE.nba(p.stats) });
    } else if (key === 'nfl') {
      const cats = ['offense:passing', 'offense:rushing', 'offense:receiving'];
      const lists = await Promise.all(cats.map((c) => fetchByAthlete(get, cfg, season, `&category=${encodeURIComponent(c)}`)));
      for (const list of lists) for (const p of list) {
        if (byId.has(p.id) || !['QB', 'RB', 'WR', 'TE', 'FB'].includes(p.pos)) continue;
        byId.set(p.id, { ...p, season: SEASON_SHAPE.nfl(p.stats) });
      }
    } else {
      await pool(teams, 6, async (t) => {
        const j = await get(`${SITE}/${cfg.path}/teams/${t.id}/roster?season=${season}`, { optional: true });
        for (const a of j?.athletes || []) {
          const s = {};
          for (const cat of a.statistics?.splits?.categories || []) for (const st of cat.stats) s[st.name] = num(st.value);
          byId.set(a.id, {
            id: a.id, name: a.displayName, pos: a.position?.abbreviation || '', age: a.age || null, teamId: t.id,
            season: {
              gp: s.appearances || 0, subs: s.subIns || 0, goals: s.totalGoals || 0, assists: s.goalAssists || 0,
              shots: s.totalShots || 0, sog: s.shotsOnTarget || 0, yc: s.yellowCards || 0, rc: s.redCards || 0,
              fouls: s.foulsCommitted || 0, saves: s.saves || 0, conceded: s.goalsConceded || 0,
            },
          });
        }
      });
    }
    for (const p of byId.values()) for (const k in p.season) p.season[k] = round(p.season[k] || 0, 1);
    return byId;
  }

  // ---------- player game logs ----------

  const made = (v) => num(String(v ?? '').split('-')[0]);
  const LOG_PARSERS = {
    nba: (get) => [num(get('minutes')), num(get('points')), num(get('totalRebounds')), num(get('assists')), num(get('steals')),
      num(get('blocks')), made(get('threePointFieldGoalsMade-threePointFieldGoalsAttempted')), num(get('turnovers'))],
    nfl: (get) => ['passingYards', 'passingTouchdowns', 'interceptions', 'rushingAttempts', 'rushingYards', 'rushingTouchdowns',
      'receptions', 'receivingTargets', 'receivingYards', 'receivingTouchdowns'].map((k) => num(get(k))),
    epl: (get) => ['totalGoals', 'goalAssists', 'totalShots', 'shotsOnTarget', 'yellowCards'].map((k) => num(get(k))),
  };

  async function fetchLog(get, key, cfg, playerId, season) {
    // For soccer, naming the current season returns European cup games instead of league games, so leave it off.
    const q = key === 'epl' && season === cfg.seasons[cfg.seasons.length - 1] ? '' : `?season=${season}`;
    const j = await get(`${WEB}/${cfg.path}/athletes/${playerId}/gamelog${q}`, { optional: true });
    if (!j?.seasonTypes || !j.names) return [];
    const idx = Object.fromEntries(j.names.map((n, i) => [n, i]));
    const wanted = key === 'epl' ? /premier league/i : /regular season/i;
    const rows = [];
    for (const st of j.seasonTypes) {
      if (!wanted.test(st.displayName || '')) continue;
      for (const cat of st.categories || []) {
        if (cat.type !== 'event') continue;
        for (const e of cat.events || []) {
          const meta = j.events?.[e.eventId];
          if (!meta?.opponent?.id) continue;
          const g = (name) => e.stats[idx[name]];
          rows.push([meta.gameDate.slice(0, 10), meta.opponent.id, meta.atVs === 'vs' ? 1 : 0, ...LOG_PARSERS[key](g)]);
        }
      }
    }
    return rows;
  }

  // Fetch logs for many players; returns Map id -> rows. progress(doneCount, total).
  async function fetchLogs(get, key, cfg, jobs, progress, size = 10) {
    const out = new Map();
    let done = 0, failed = 0;
    await pool(jobs, size, async ({ id, season }) => {
      try {
        const rows = await fetchLog(get, key, cfg, id, season);
        if (!out.has(id)) out.set(id, []);
        out.get(id).push(...rows);
      } catch (err) {
        if (err instanceof Unreachable) throw err;
        failed++;
      }
      progress?.(++done, jobs.length);
    });
    for (const rows of out.values()) rows.sort((a, b) => (a[0] < b[0] ? -1 : 1));
    return { logs: out, failed };
  }

  // Fill in live scores from the scoreboard, which the team schedules leave out.
  async function withLiveScores(key, g, season) {
    if (!g.live.length) return g;
    try {
      const s = await liveScores(key, season);
      const byId = new Map(s.live.map((r) => [r[0], r]));
      return { ...g, live: g.live.map((r) => byId.get(r[0]) || r) };
    } catch { return g; }
  }

  // ---------- full build (refresh script) ----------

  async function build(key, { io, log = () => {} } = {}) {
    const get = client(io), cfg = LEAGUES[key];
    const cur = cfg.seasons[cfg.seasons.length - 1], prevSeason = cfg.seasons[cfg.seasons.length - 2];
    log(`${cfg.name}: teams and results`);
    const teams = await fetchTeams(get, cfg);
    const g = await withLiveScores(key, await fetchGames(get, cfg, teams, cfg.seasons), cur);
    for (const t of teams) t.venue = g.venues[t.id] || '';
    log(`  ${teams.length} teams, ${g.games.length} finished games, ${g.upcoming.length} upcoming`);

    log(`${cfg.name}: players`);
    const [curP, prevP] = await Promise.all([fetchSeasonPlayers(get, key, cfg, teams, cur), fetchSeasonPlayers(get, key, cfg, teams, prevSeason)]);
    const known = new Set(teams.map((t) => t.id));
    const players = [...curP.values()].filter((p) => known.has(p.teamId)).map((p) => ({
      id: p.id, name: p.name, pos: p.pos, age: p.age, teamId: p.teamId, cur: p.season, prev: prevP.get(p.id)?.season || null,
    }));
    const jobs = [];
    for (const p of players) {
      if (p.cur?.gp > 0) jobs.push({ id: p.id, season: cur });
      if (p.prev?.gp > 0) jobs.push({ id: p.id, season: prevSeason });
    }
    const { logs, failed } = await fetchLogs(get, key, cfg, jobs);
    if (failed) log(`  ${failed} game logs could not be loaded`);
    for (const p of players) p.log = logs.get(p.id) || [];
    log(`  ${players.length} players, ${players.reduce((n, p) => n + p.log.length, 0)} game-log rows`);

    return {
      league: key, name: cfg.name, fetchedAt: new Date().toISOString(), source: 'ESPN public feeds',
      seasons: cfg.seasons, seasonLabels: Object.fromEntries(cfg.seasons.map((y) => [y, cfg.label(y)])),
      teams, extraTeams: g.extraTeams, games: g.games, upcoming: g.upcoming, live: g.live, logKeys: cfg.logKeys, players,
    };
  }

  // ---------- quick refresh (browser) ----------
  // Re-downloads only the current season and keeps older seasons from `old`.
  // onStep(phase, data, info) is called after each phase with a complete, usable data object:
  //   'games'   – results, schedule and live scores
  //   'players' – season stats
  //   'logs'    – game logs (info: { done, total } while running)
  async function refresh(key, old, { onStep = () => {}, io } = {}) {
    const get = client(io), cfg = LEAGUES[key];
    const cur = old.seasons[old.seasons.length - 1];
    const cfgNow = { ...cfg, seasons: old.seasons };

    const teams = await fetchTeams(get, cfgNow);
    const oldVenue = Object.fromEntries(old.teams.map((t) => [t.id, t.venue]));
    const g = await withLiveScores(key, await fetchGames(get, cfgNow, teams, [cur]), cur);
    for (const t of teams) t.venue = g.venues[t.id] || oldVenue[t.id] || '';
    let data = {
      ...old, fetchedAt: new Date().toISOString(), teams,
      extraTeams: { ...old.extraTeams, ...g.extraTeams },
      games: old.games.filter((x) => x[2] !== cur).concat(g.games),
      upcoming: g.upcoming, live: g.live,
    };
    onStep('games', data);

    const curP = await fetchSeasonPlayers(get, key, cfgNow, teams, cur);
    const oldById = new Map(old.players.map((p) => [p.id, p]));
    const known = new Set(teams.map((t) => t.id));
    const players = [...curP.values()].filter((p) => known.has(p.teamId)).map((p) => {
      const o = oldById.get(p.id);
      return { id: p.id, name: p.name, pos: p.pos, age: p.age ?? o?.age ?? null, teamId: p.teamId, cur: p.season, prev: o?.prev || null, log: o?.log || [] };
    });
    data = { ...data, players };
    onStep('players', data);

    const seasonStart = (data.games.find((x) => x[2] === cur) || [0, '9999'])[1].slice(0, 10);
    const jobs = players.filter((p) => p.cur?.gp > 0).map((p) => ({ id: p.id, season: cur }));
    const { logs } = await fetchLogs(get, key, cfgNow, jobs, (done, total) => onStep('logs-progress', data, { done, total }), 12);
    data = {
      ...data,
      players: players.map((p) => (logs.has(p.id) ? { ...p, log: p.log.filter((r) => r[0] < seasonStart).concat(logs.get(p.id)) } : p)),
    };
    onStep('logs', data);
    return data;
  }

  // Live scores only: one request. Returns { live, finished } rows in the same shapes as above.
  async function liveScores(key, season) {
    const get = client(), cfg = LEAGUES[key];
    const j = await get(`${SITE}/${cfg.path}/scoreboard`);
    const live = [], finished = [], upcoming = [];
    for (const ev of j.events || []) {
      const e = parseEvent(ev, season);
      if (!e) continue;
      (e.kind === 'live' ? live : e.kind === 'done' ? finished : upcoming).push(e.row);
    }
    return { live, finished, upcoming };
  }

  const api = { LEAGUES, build, refresh, liveScores, Unreachable };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.SportFetcher = api;
})(typeof window !== 'undefined' ? window : globalThis);
