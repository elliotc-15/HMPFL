/* ===========================================================
   HMPFL — App logic
   - Renders historical data (from data.js, sourced from league spreadsheet)
   - Fetches live data from Sleeper's public API client-side
   =========================================================== */

const SLEEPER_API = 'https://api.sleeper.app/v1';

// ---------- Utilities ----------
function el(tag, attrs = {}, children = []) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v;
    else if (k === 'html') e.innerHTML = v;
    else e.setAttribute(k, v);
  }
  (Array.isArray(children) ? children : [children]).forEach(c => {
    if (c === null || c === undefined) return;
    e.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
  });
  return e;
}
function fmt(n, d = 1) {
  if (n === null || n === undefined || isNaN(n)) return '—';
  return Number(n).toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d });
}
function ordinal(n) {
  const v = n % 100;
  return n + (['th', 'st', 'nd', 'rd'][(v - 20) % 10] || ['th', 'st', 'nd', 'rd'][v] || 'th');
}
function fmtInt(n) {
  if (n === null || n === undefined || isNaN(n)) return '—';
  return Math.round(n);
}
async function sleeperFetch(path) {
  const res = await fetch(`${SLEEPER_API}${path}`);
  if (!res.ok) throw new Error(`Sleeper API error ${res.status} on ${path}`);
  return res.json();
}
// NFL's /state/nfl endpoint keeps counting "week" through the preseason,
// so a raw week number is meaningless without checking season_type first —
// otherwise preseason week 3 reads as if the real Week 3 had already happened.
function isRegularSeasonLive(state) {
  return !!state && state.season_type === 'regular';
}
// Sleeper's full player directory (~5MB, rarely changes) — only fetched
// once per page session, the first time something needs to resolve a
// player_id from matchup data into a human-readable name.
let playerDirectoryPromise = null;
function getPlayerDirectory() {
  if (!playerDirectoryPromise) playerDirectoryPromise = sleeperFetch('/players/nfl').catch(() => ({}));
  return playerDirectoryPromise;
}
// An honor icon with a tooltip: hover shows it on desktop; tapping toggles
// it on mobile (title alone doesn't reliably show on tap). Tapping anywhere
// else closes any open tooltip.
function honorBadge(emoji, label) {
  const badge = el('span', { class: 'honor-badge', title: label, tabindex: '0' }, [
    emoji, el('span', { class: 'honor-tip' }, label),
  ]);
  badge.addEventListener('click', (e) => {
    e.stopPropagation();
    document.querySelectorAll('.honor-badge.show-tip').forEach(b => { if (b !== badge) b.classList.remove('show-tip'); });
    badge.classList.toggle('show-tip');
  });
  return badge;
}
document.addEventListener('click', () => {
  document.querySelectorAll('.honor-badge.show-tip').forEach(b => b.classList.remove('show-tip'));
});
function playerLabel(dir, pid) {
  const p = dir && dir[pid];
  if (!p) return pid;
  const name = `${p.first_name || ''} ${p.last_name || ''}`.trim() || pid;
  return p.position ? `${name} (${p.position})` : name;
}

// Sleeper has no built-in win-probability figure, and there's no reliable
// way from matchup data alone to tell "player hasn't played yet" apart from
// "player played and scored zero" — so instead of pretending to model
// remaining roster spots, this estimates win probability from the current
// score margin against this league's own historical week-to-week scoring
// spread (std dev of every recorded weekly score), via a logistic
// approximation of the normal CDF for the difference of two such scores.
let scoreStdDevPromise = null;
function getScoreStdDev() {
  if (scoreStdDevPromise) return scoreStdDevPromise;
  scoreStdDevPromise = (async () => {
    try {
      const seasons = await loadSleeperHistory();
      const scores = [];
      for (const season of seasons) {
        const matchups = await loadMatchupsForSeason(season, 17);
        matchups.forEach(week => {
          (week || []).forEach(entry => {
            if (typeof entry.points === 'number' && entry.points > 0) scores.push(entry.points);
          });
        });
      }
      if (scores.length < 10) return 35;
      const mean = scores.reduce((a, b) => a + b, 0) / scores.length;
      const variance = scores.reduce((a, b) => a + (b - mean) ** 2, 0) / scores.length;
      return Math.sqrt(variance) || 35;
    } catch (e) { return 35; }
  })();
  return scoreStdDevPromise;
}
function estimateWinProb(myPoints, theirPoints, stdDev) {
  const margin = myPoints - theirPoints;
  const z = margin / ((stdDev || 35) * Math.SQRT2);
  return 1 / (1 + Math.exp(-1.702 * z));
}

// ---------- Sleeper history walker ----------
// Walks previous_league_id chain to gather all Sleeper-era seasons for this league.
// Cache the in-flight PROMISE, not just the resolved value: several places on
// page load (the header badge, Home's own render) call this concurrently, and
// caching only the final value let concurrent callers race into duplicate
// independent fetches instead of sharing one — which could leave one caller
// seeing an incomplete/stale result if its own duplicate fetch hit a hiccup.
let sleeperHistoryPromise = null;
function loadSleeperHistory() {
  if (sleeperHistoryPromise) return sleeperHistoryPromise;
  sleeperHistoryPromise = (async () => {
    const seasons = [];
    let currentId = SLEEPER_LEAGUE_ID;
    let hops = 0;
    while (currentId && hops < 8) {
      hops++;
      let league;
      try {
        league = await sleeperFetch(`/league/${currentId}`);
      } catch (e) {
        break;
      }
      if (!league || !league.league_id) break;
      const [users, rosters] = await Promise.all([
        sleeperFetch(`/league/${currentId}/users`).catch(() => []),
        sleeperFetch(`/league/${currentId}/rosters`).catch(() => []),
      ]);
      let draft = null, picks = [];
      if (league.draft_id) {
        draft = await sleeperFetch(`/draft/${league.draft_id}`).catch(() => null);
        picks = await sleeperFetch(`/draft/${league.draft_id}/picks`).catch(() => []);
      }
      seasons.push({ league, users, rosters, draft, picks, matchups: null });
      currentId = league.previous_league_id || null;
    }
    seasons.sort((a, b) => Number(a.league.season) - Number(b.league.season));
    return seasons;
  })();
  sleeperHistoryPromise.catch(() => { sleeperHistoryPromise = null; });
  return sleeperHistoryPromise;
}

async function loadMatchupsForSeason(seasonObj, maxWeek = 17) {
  if (seasonObj.matchups) return seasonObj.matchups;
  const weeks = [];
  for (let w = 1; w <= maxWeek; w++) weeks.push(w);
  const results = await Promise.all(
    weeks.map(w => sleeperFetch(`/league/${seasonObj.league.league_id}/matchups/${w}`).catch(() => []))
  );
  seasonObj.matchups = results; // index 0 = week 1
  return results;
}

// For every player who appeared in any lineup that season: total fantasy
// points scored (per this league's own scoring, straight from Sleeper's
// matchup data), how many weeks they started, and how many of those starts
// were in a game their team won.
let playerSeasonStatsCache = new WeakMap();
function buildPlayerSeasonStats(season) {
  if (playerSeasonStatsCache.has(season)) return playerSeasonStatsCache.get(season);
  const promise = (async () => {
    const matchups = await loadMatchupsForSeason(season, 17);
    const stats = {};
    const touch = (pid) => (stats[pid] = stats[pid] || { points: 0, starts: 0, startsInWins: 0, pointsInWins: 0 });
    matchups.forEach(week => {
      if (!week || !week.length) return;
      const byMatch = {};
      week.forEach(entry => {
        if (entry.matchup_id === null || entry.matchup_id === undefined) return;
        (byMatch[entry.matchup_id] = byMatch[entry.matchup_id] || []).push(entry);
      });
      week.forEach(entry => {
        const pair = byMatch[entry.matchup_id] || [];
        const opp = pair.find(e => e !== entry);
        const won = !!opp && entry.points > opp.points;
        const playerPoints = entry.players_points || {};
        Object.entries(playerPoints).forEach(([pid, pts]) => {
          touch(pid).points += pts || 0;
        });
        (entry.starters || []).forEach(pid => {
          if (!pid || pid === '0') return;
          const s = touch(pid);
          s.starts += 1;
          if (won) { s.startsInWins += 1; s.pointsInWins += playerPoints[pid] || 0; }
        });
      });
    });
    return stats;
  })();
  playerSeasonStatsCache.set(season, promise);
  return promise;
}

function userDisplayName(u) {
  return (u.metadata && u.metadata.team_name) || u.display_name || u.username || 'Unknown';
}
function rosterOwnerName(rosterId, season) {
  const roster = season.rosters.find(r => r.roster_id === rosterId);
  if (!roster) return `Roster ${rosterId}`;
  const user = season.users.find(u => u.user_id === roster.owner_id);
  return user ? userDisplayName(user) : `Roster ${rosterId}`;
}

// ---------- MANAGER NAME MAPPING ----------
// Maps a spreadsheet owner's name (e.g. "Elliot") to the Sleeper account(s)
// (user_id) they've played under, so Sleeper-era data folds into the same
// career totals rather than showing up as a separate "person" every time
// they rename their team. Keyed by user_id rather than by team name: team
// names on Sleeper have turned out to carry trailing spaces, curly quotes,
// accents, emoji, and outright renames season to season, none of which
// match reliably as strings — user_id is the one thing that stays constant.
// Confirmed 2026-08-25 by cross-referencing every season's /users response.
// Past players who left before the Sleeper switch (Clarence, Callum, Pete,
// Midge) never had a Sleeper account and are intentionally omitted.
const MANAGER_MAP = {
  "Elliot": ["618046678523531264"],
  "Josh": ["923567366510911488"],
  "Matthew": ["693943510151290880"],
  "Ashley": ["708737121145389056"],
  "James": ["923537333666795520"],
  "Joe": ["919662314662539264"],
  "Mike": ["925780460888764416"],
  "Carter": ["328857076459646976"],
  "Dylan": ["756155959528845312"],
  "Morgan": ["693949884637736960"],
  "Jack": ["705466277090631680"],
  "Rhys": ["705451239244091392"],
};
const USER_ID_TO_CANONICAL = {};
for (const [canonical, ids] of Object.entries(MANAGER_MAP)) {
  ids.forEach(id => { USER_ID_TO_CANONICAL[id] = canonical; });
}
// Prefer the stable user_id behind a roster; only unmapped Sleeper accounts
// (not yet added to MANAGER_MAP) fall back to their raw team/display name.
function canonicalOwnerNameForRoster(rosterId, season) {
  const roster = season.rosters.find(r => r.roster_id === rosterId);
  const ownerId = roster && roster.owner_id;
  if (ownerId && USER_ID_TO_CANONICAL[ownerId]) return USER_ID_TO_CANONICAL[ownerId];
  return rosterOwnerName(rosterId, season);
}

// ---------- LIVE SEASON MERGE ----------
// Any Sleeper season not yet in the spreadsheet-derived SEASON_DATA (e.g. a
// just-finished season, or the season currently in progress) gets computed
// live from Sleeper and merged in, so the Home / Seasons / Fame / Inmates
// tabs all pick it up automatically. Loops every Sleeper season rather than
// just the latest, since more than one season can be missing at once (a
// completed-but-unmerged season plus the new one already under way).
// Cache the in-flight PROMISE (see loadSleeperHistory) — concurrent callers
// share one run instead of racing independent duplicate merges.
// Per-season extras that the spreadsheet years don't have: the playoff final
// while it's still being played, and the week the playoffs start.
const SEASON_META = {};
let liveMergePromise = null;
function ensureLiveSeasonMerged() {
  if (liveMergePromise) return liveMergePromise;
  liveMergePromise = (async () => {
    const seasons = await loadSleeperHistory();
    for (const season of seasons) {
      const yr = String(season.league.season);
      if (SEASON_DATA[yr] && Object.keys(SEASON_DATA[yr]).length) continue;

      // Fill in everything the spreadsheet seasons record, so later Sleeper
      // seasons count fully in All-Time, Inmates and Fame & Shame:
      // record, points, regular-season title, scoring title, playoff
      // appearance and playoff W-L, champion, and final finishing position.
      const entries = {};
      const nameOf = rid => canonicalOwnerNameForRoster(rid, season);
      const standings = season.rosters.map(r => {
        const s = r.settings || {};
        return {
          rid: r.roster_id, name: nameOf(r.roster_id),
          wins: s.wins || 0, losses: s.losses || 0,
          pf: (s.fpts || 0) + (s.fpts_decimal || 0) / 100,
          pa: (s.fpts_against || 0) + (s.fpts_against_decimal || 0) / 100,
        };
      }).sort((a, b) => b.wins - a.wins || b.pf - a.pf);
      const topPf = Math.max(...standings.map(s => s.pf));
      const gamesPlayed = standings.some(s => s.wins + s.losses > 0);

      standings.forEach((s, i) => {
        entries[s.name] = {
          wins: s.wins, losses: s.losses, pf: s.pf, pa: s.pa,
          league_winner: gamesPlayed && i === 0, // best regular-season record
          scoring_title: gamesPlayed && s.pf === topPf,
          overall_winner: false, playoff_app: false,
          playoff_wins: null, playoff_losses: null,
          finish: null,
        };
      });

      const meta = SEASON_META[yr] = { playoffWeekStart: (season.league.settings || {}).playoff_week_start || 15, finalPending: null };
      try {
        const bracket = await sleeperFetch(`/league/${season.league.league_id}/winners_bracket`);
        (bracket || []).forEach(m => {
          [m.t1, m.t2].forEach(rid => {
            if (!rid) return;
            const e = entries[nameOf(rid)];
            if (!e) return;
            e.playoff_app = true;
            if (e.playoff_wins === null) { e.playoff_wins = 0; e.playoff_losses = 0; }
            if (m.w === rid) e.playoff_wins++;
            else if (m.l === rid) e.playoff_losses++;
          });
          if (m.p === 1) {
            if (m.w && entries[nameOf(m.w)]) entries[nameOf(m.w)].overall_winner = true;
            else if (m.t1 && m.t2) meta.finalPending = { a: nameOf(m.t1), b: nameOf(m.t2), week: meta.playoffWeekStart + m.r - 1 };
          }
        });
        // Final positions only once the championship is decided: placement
        // games (`p`) settle 1st-6th, everyone else follows in regular-season
        // order. Until then the table stays in standings order.
        if ((bracket || []).some(m => m.p === 1 && m.w)) {
          (bracket || []).forEach(m => {
            if (!m.p || !m.w || !m.l) return;
            if (entries[nameOf(m.w)]) entries[nameOf(m.w)].finish = m.p;
            if (entries[nameOf(m.l)]) entries[nameOf(m.l)].finish = m.p + 1;
          });
          let next = Math.max(0, ...Object.values(entries).map(e => e.finish || 0)) + 1;
          standings.forEach(s => { if (!entries[s.name].finish) entries[s.name].finish = next++; });
        }
      } catch (e) { /* bracket may not exist yet if season is in progress */ }

      SEASON_DATA[yr] = entries;
    }
  })();
  liveMergePromise.catch(() => { liveMergePromise = null; });
  return liveMergePromise;
}

// ---------- TAB ROUTING ----------
const renderedTabs = new Set();
function activateTab(name) {
  document.querySelectorAll('.overlay-btn').forEach(b => b.classList.toggle('active', b.dataset.tab === name));
  document.querySelectorAll('.tab-content').forEach(s => s.classList.toggle('active', s.id === `tab-${name}`));
  if (name !== 'live' && liveScoresInterval) { clearInterval(liveScoresInterval); liveScoresInterval = null; }
  if (!renderedTabs.has(name)) {
    renderedTabs.add(name);
    renderers[name] && renderers[name]();
  }
}
document.getElementById('tabNav').addEventListener('click', (e) => {
  const btn = e.target.closest('.overlay-btn');
  if (!btn) return;
  activateTab(btn.dataset.tab);
  closeMenu();
});

// ---------- HAMBURGER MENU ----------
const menuToggle = document.getElementById('menuToggle');
const menuClose = document.getElementById('menuClose');
const tabOverlay = document.getElementById('tabOverlay');
function openMenu() {
  tabOverlay.classList.add('open');
  tabOverlay.setAttribute('aria-hidden', 'false');
  menuToggle.setAttribute('aria-expanded', 'true');
}
function closeMenu() {
  tabOverlay.classList.remove('open');
  tabOverlay.setAttribute('aria-hidden', 'true');
  menuToggle.setAttribute('aria-expanded', 'false');
}
menuToggle.addEventListener('click', openMenu);
menuClose.addEventListener('click', closeMenu);
tabOverlay.addEventListener('click', (e) => { if (e.target === tabOverlay) closeMenu(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMenu(); });

// ---------- LOGO = HOME BUTTON ----------
const homeLogoBtn = document.getElementById('homeLogoBtn');
function goHome() {
  activateTab('home');
  closeMenu();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}
homeLogoBtn.addEventListener('click', goHome);
homeLogoBtn.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); goHome(); } });

// ---------- SORTABLE TABLE HELPER ----------
function makeSortable(table) {
  const ths = table.querySelectorAll('th[data-key]');
  ths.forEach(th => {
    th.addEventListener('click', () => {
      const key = th.dataset.key;
      const type = th.dataset.type || 'num';
      const tbody = table.querySelector('tbody');
      const rows = Array.from(tbody.querySelectorAll('tr'));
      const dir = th.dataset.dir === 'asc' ? 'desc' : 'asc';
      ths.forEach(t => delete t.dataset.dir);
      th.dataset.dir = dir;
      rows.sort((a, b) => {
        let va = a.dataset[key], vb = b.dataset[key];
        if (type === 'num') { va = parseFloat(va) || 0; vb = parseFloat(vb) || 0; }
        if (va < vb) return dir === 'asc' ? -1 : 1;
        if (va > vb) return dir === 'asc' ? 1 : -1;
        return 0;
      });
      rows.forEach(r => tbody.appendChild(r));
    });
  });
}

// ===========================================================
// TAB 1: HOME
// ===========================================================
const HOME_BLURB = 'Est. 2014, His Majesty’s Prison Fantasy League has processed sixteen inmates through more than a decade of fantasy football, waiver-wire heists, trade-deadline plea bargains, and one unforgivable last-place sentence handed down every single year. Started on NFL.com, transferred to Sleeper in the 2023 intake. Welcome to the block. Nobody gets out clean.';

async function renderHome() {
  const root = document.getElementById('tab-home');
  root.appendChild(el('div', { id: 'champWeekHolder' }));
  root.appendChild(el('div', { class: 'panel', 'data-file-no': 'FILE 01' }, [
    el('h2', { class: 'section-title' }, 'Booking Report'),
    el('p', { class: 'recap-prose', style: 'font-size:14px;' }, HOME_BLURB),
  ]));

  root.appendChild(el('div', { class: 'panel', 'data-file-no': 'FILE 01A' }, [
    el('h2', { class: 'section-title' }, 'League at a Glance'),
    el('div', { class: 'stat-grid' }, [
      statCard(alltimeTotalSeasons(), 'Seasons Served', true, 'seasonsServedVal'),
      statCard(ALLTIME.length, 'Inmates Booked'),
      statCard('—', 'Reigning Champion', true, 'reigningChampionVal'),
      statCard('—', 'This Week’s Top Scorer', true, 'topScorerVal'),
    ]),
  ]));

  root.appendChild(el('div', { class: 'panel', 'data-file-no': 'FILE 01B' }, [
    el('h2', { class: 'section-title' }, 'Current Standings'),
    el('p', { class: 'section-desc' }, 'Live from Sleeper — pulled fresh every time this page loads.'),
    el('div', { id: 'homeStatus' }, el('div', { class: 'status-msg' }, ['Contacting the warden\u2019s office', el('span', { class: 'blink' }, '...')])),
  ]));

  root.appendChild(el('div', { class: 'panel', 'data-file-no': 'FILE 01C' }, [
    el('h2', { class: 'section-title' }, 'This Week’s Matchups'),
    el('div', { id: 'homeMatchups' }, el('div', { class: 'status-msg' }, ['Checking the visitation schedule', el('span', { class: 'blink' }, '...')])),
  ]));

  try {
    await ensureLiveSeasonMerged();
    const champVal = document.getElementById('reigningChampionVal');
    if (champVal) champVal.textContent = reigningChampion();
    const seasonsVal = document.getElementById('seasonsServedVal');
    if (seasonsVal) seasonsVal.textContent = liveAlltimeTotalSeasons(await getLiveAlltime());
    const seasons = await loadSleeperHistory();
    const latest = seasons[seasons.length - 1];
    renderHomeStandings(latest);
    renderChampionshipWeek(latest).catch(() => { /* the hype card is a bonus; Home works without it */ });
    await renderHomeMatchups(latest);
  } catch (e) {
    document.getElementById('homeStatus').innerHTML = '';
    document.getElementById('homeStatus').appendChild(
      el('div', { class: 'status-msg error' }, 'Could not reach Sleeper right now. The cell doors are jammed — try refreshing.')
    );
  }
}
// ===========================================================
// CHAMPIONSHIP WEEK — a fight card at the top of Home whenever the current
// season's final is set. Before kick-off it's a tale of the tape; once the
// final week starts it becomes a live scoreboard (refreshing every minute
// while Home is open); once Sleeper settles it, a champion's banner.
// ===========================================================
let champWeekTimer = null;
async function renderChampionshipWeek(latest) {
  const holder = document.getElementById('champWeekHolder');
  if (!holder || !latest) return;
  const lid = latest.league.league_id;
  const pws = (latest.league.settings || {}).playoff_week_start || 15;
  const [bracket, state] = await Promise.all([sleeperFetch(`/league/${lid}/winners_bracket`), sleeperFetch('/state/nfl')]);
  const final = (bracket || []).find(m => m.p === 1 && m.t1 && m.t2);
  if (!final) return;
  // Only for the season in play: once next season starts, the card goes away.
  if (String(state.season) !== String(latest.league.season) && !final.w) return;
  const finalWeek = pws + final.r - 1;
  const nameOf = rid => canonicalOwnerNameForRoster(rid, latest);
  const ids = [final.t1, final.t2];
  const names = ids.map(nameOf);

  // --- tale of the tape ---
  const standings = latest.rosters.map(r => ({ rid: r.roster_id, w: r.settings.wins || 0, l: r.settings.losses || 0,
    pf: (r.settings.fpts || 0) + (r.settings.fpts_decimal || 0) / 100 })).sort((a, b) => b.w - a.w || b.pf - a.pf);
  const seed = rid => standings.findIndex(x => x.rid === rid) + 1;
  const rec = rid => standings.find(x => x.rid === rid);
  const regWeeks = await Promise.all(Array.from({ length: pws - 1 }, (_, i) => sleeperFetch(`/league/${lid}/matchups/${i + 1}`).catch(() => [])));
  const playoffWeeks = await Promise.all(Array.from({ length: final.r - 1 }, (_, i) => sleeperFetch(`/league/${lid}/matchups/${pws + i}`).catch(() => [])));
  const ptsIn = (week, rid) => { const e = (week || []).find(x => x.roster_id === rid); return e ? e.points || 0 : 0; };
  const form = rid => regWeeks.slice(-4).map(w => ptsIn(w, rid));
  const best = rid => Math.max(...regWeeks.map(w => ptsIn(w, rid)));
  // Season meetings between the two finalists.
  const meetings = [];
  regWeeks.forEach((w, i) => {
    const a = (w || []).find(x => x.roster_id === ids[0]), b = (w || []).find(x => x.roster_id === ids[1]);
    if (a && b && a.matchup_id != null && a.matchup_id === b.matchup_id) meetings.push({ week: i + 1, a: a.points, b: b.points });
  });
  // Road to the final.
  const road = rid => (bracket || []).filter(m => m.r < final.r && (m.t1 === rid || m.t2 === rid)).map(m => {
    const opp = m.t1 === rid ? m.t2 : m.t1;
    return `${m.r === final.r - 1 ? 'Semi-final' : m.r === 1 ? 'Quarter-final' : 'Round ' + m.r}: beat ${nameOf(opp)} ${fmt(ptsIn(playoffWeeks[m.r - 1], rid))}–${fmt(ptsIn(playoffWeeks[m.r - 1], opp))}`;
  });
  const hadBye = rid => !(bracket || []).some(m => m.r === 1 && (m.t1 === rid || m.t2 === rid));
  // Star players: most started points in the regular season.
  const dir = await getPlayerDirectory();
  const stars = rid => {
    const tot = {};
    regWeeks.forEach(w => { const e = (w || []).find(x => x.roster_id === rid); if (!e) return;
      (e.starters || []).forEach(pid => { const v = (e.players_points || {})[pid]; if (typeof v === 'number') tot[pid] = (tot[pid] || 0) + v; }); });
    return Object.entries(tot).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([pid, v]) => `${playerLabel(dir, pid)} · ${fmt(v, 0)}`);
  };
  let allTime = null;
  try { const h = await buildH2HRecords(); allTime = h.record[[...names].sort().join('|')] || null; } catch (e) { /* optional */ }
  const liveAll = await getLiveAlltime().catch(() => []);
  const titles = n => (liveAll.find(o => o.owner === n) || {}).overall_winner || 0;

  const side = i => {
    const rid = ids[i], r = rec(rid);
    return { name: names[i], seed: seed(rid), rec: `${r.w}-${r.l}`, pf: r.pf, ppg: r.pf / Math.max(1, r.w + r.l), best: best(rid),
      form: form(rid), road: hadBye(rid) ? ['Quarter-final: bye (top-two seed)', ...road(rid)] : road(rid), stars: stars(rid), titles: titles(names[i]),
      h2h: allTime ? (allTime[names[i]] || 0) : 0 };
  };
  const A = side(0), B = side(1);
  const seasonSeries = meetings.length ? `${meetings.filter(m => m.a > m.b).length}-${meetings.filter(m => m.b > m.a).length}` : '—';

  // Hype lines built from the facts.
  const lines = [];
  const chasers = [A, B].filter(x => !x.titles);
  if (chasers.length === 2) lines.push(`Someone lifts the trophy for the first time — neither finalist has won it before.`);
  else if (chasers.length === 1) {
    const vet = [A, B].find(x => x.titles);
    lines.push(`${chasers[0].name} is chasing a first-ever title; ${vet.name} already has ${vet.titles} on the cell wall.`);
  } else lines.push(`Two former champions: ${A.name} (${A.titles}) and ${B.name} (${B.titles}). Somebody's adding to the collection.`);
  if (meetings.length) lines.push(`They met ${meetings.length === 1 ? 'once' : meetings.length + ' times'} this season — ${meetings.map(m => `Week ${m.week}: ${m.a > m.b ? A.name : B.name} ${fmt(Math.max(m.a, m.b))}–${fmt(Math.min(m.a, m.b))}`).join(', ')}.`);
  if (allTime && allTime.meetings) {
    const [lead, trail] = A.h2h >= B.h2h ? [A, B] : [B, A];
    if (trail.h2h === 0 && lead.h2h >= 2) lines.push(`${trail.name} has never beaten ${lead.name} on Sleeper — ${lead.h2h} meetings, ${lead.h2h} defeats. There's no better time to break the streak.`);
    else lines.push(`Sleeper-era series: ${A.name} ${A.h2h}–${B.h2h} ${B.name} across ${allTime.meetings} meetings.`);
  }
  if (A.seed === 1 || B.seed === 1) lines.push(`The #${Math.min(A.seed, B.seed)} seed vs the #${Math.max(A.seed, B.seed)} seed — the regular season's best two have made it all the way.`);

  const tapeRow = (label, a, b, cmp) => {
    const winA = cmp === 'hi' ? a.v > b.v : cmp === 'lo' ? a.v < b.v : false;
    const winB = cmp === 'hi' ? b.v > a.v : cmp === 'lo' ? b.v < a.v : false;
    return el('div', { class: 'tape-row' }, [
      el('div', { class: 'tape-val' + (winA ? ' edge' : '') }, a.t),
      el('div', { class: 'tape-lbl' }, label),
      el('div', { class: 'tape-val right' + (winB ? ' edge' : '') }, b.t),
    ]);
  };

  // Live / final scores for the championship week.
  const finalScores = async () => {
    const wk = await sleeperFetch(`/league/${lid}/matchups/${finalWeek}`).catch(() => []);
    return [ptsIn(wk, ids[0]), ptsIn(wk, ids[1])];
  };
  const stdDev = await getScoreStdDev().catch(() => 35);

  function draw(scores) {
    const [pa, pb] = scores;
    const started = pa + pb > 0;
    holder.innerHTML = '';
    const settled = !!final.w;
    const champ = settled ? nameOf(final.w) : null;
    const card = el('div', { class: 'panel champ-card', 'data-file-no': `FINAL · WEEK ${finalWeek}` });
    card.appendChild(el('div', { class: 'champ-kicker' }, settled ? `${latest.league.season} Champion` : started ? '🔴 Live · Championship Week' : `🏆 Championship Week · ${latest.league.season}`));
    if (settled) {
      card.appendChild(el('div', { class: 'champ-crowned' }, `🏆 ${champ}`));
      card.appendChild(el('p', { class: 'champ-sub' }, `${champ} beat ${champ === A.name ? B.name : A.name} ${fmt(Math.max(pa, pb))}–${fmt(Math.min(pa, pb))} to take the ${latest.league.season} title.`));
    }
    card.appendChild(el('div', { class: 'champ-fight' }, [
      el('div', { class: 'champ-side' }, [el('div', { class: 'champ-seed' }, `#${A.seed} seed`), el('div', { class: 'champ-name' }, A.name), el('div', { class: 'champ-rec' }, A.rec),
        started || settled ? el('div', { class: 'champ-score' }, fmt(pa)) : null]),
      el('div', { class: 'champ-vs' }, 'VS'),
      el('div', { class: 'champ-side' }, [el('div', { class: 'champ-seed' }, `#${B.seed} seed`), el('div', { class: 'champ-name' }, B.name), el('div', { class: 'champ-rec' }, B.rec),
        started || settled ? el('div', { class: 'champ-score' }, fmt(pb)) : null]),
    ]));
    if (started && !settled) {
      const pA = estimateWinProb(pa, pb, stdDev);
      card.appendChild(winProbBar(Math.round(pA * 100), 100 - Math.round(pA * 100)));
    }
    if (!settled) card.appendChild(el('div', { class: 'champ-hype' }, lines.map(l => el('p', {}, l))));
    card.appendChild(el('h3', { class: 'champ-h' }, 'Tale of the Tape'));
    card.appendChild(el('div', { class: 'tape' }, [
      tapeRow('Regular season', { t: A.rec, v: A.seed }, { t: B.rec, v: B.seed }, 'lo'),
      tapeRow('Points for', { t: fmt(A.pf, 0), v: A.pf }, { t: fmt(B.pf, 0), v: B.pf }, 'hi'),
      tapeRow('Points / week', { t: fmt(A.ppg), v: A.ppg }, { t: fmt(B.ppg), v: B.ppg }, 'hi'),
      tapeRow('Best week', { t: fmt(A.best), v: A.best }, { t: fmt(B.best), v: B.best }, 'hi'),
      tapeRow('Last 4 weeks', { t: A.form.map(x => fmt(x, 0)).join(' · '), v: 0 }, { t: B.form.map(x => fmt(x, 0)).join(' · '), v: 0 }),
      tapeRow('H2H this season', { t: seasonSeries.split('-')[0] || '—', v: 0 }, { t: seasonSeries.split('-')[1] || '—', v: 0 }),
      tapeRow('All-time H2H', { t: String(A.h2h), v: A.h2h }, { t: String(B.h2h), v: B.h2h }, allTime ? 'hi' : null),
      tapeRow('Career titles', { t: String(A.titles), v: A.titles }, { t: String(B.titles), v: B.titles }, 'hi'),
    ]));
    card.appendChild(el('div', { class: 'champ-cols' }, [A, B].map(x => el('div', { class: 'champ-col' }, [
      el('h3', { class: 'champ-h' }, `${x.name}'s road to the final`),
      ...x.road.map(r => el('div', { class: 'champ-li' }, r)),
      el('h3', { class: 'champ-h' }, 'Star power'),
      ...x.stars.map(r => el('div', { class: 'champ-li' }, r)),
    ]))));
    holder.appendChild(card);
  }

  let scores = await finalScores();
  draw(scores);
  clearInterval(champWeekTimer);
  if (!final.w && Number(state.week) >= finalWeek) {
    champWeekTimer = setInterval(async () => {
      if (!document.getElementById('tab-home').classList.contains('active')) return;
      scores = await finalScores();
      draw(scores);
    }, 60000);
  }
}
function statCard(val, lbl, isText, id) {
  const valDiv = el('div', { class: 'val' }, String(val));
  if (id) valDiv.id = id;
  return el('div', { class: 'stat-card' }, [valDiv, el('div', { class: 'lbl' }, lbl)]);
}
function reigningChampion() {
  const years = Object.keys(SEASON_DATA).filter(y => Object.keys(SEASON_DATA[y]).length).sort((a, b) => b - a);
  for (const y of years) {
    const champ = Object.entries(SEASON_DATA[y]).find(([, s]) => s.overall_winner);
    if (champ) return `${champ[0]} (${y})`;
  }
  return '—';
}
async function renderHomeMatchups(latest) {
  const holder = document.getElementById('homeMatchups');
  if (!latest) { holder.innerHTML = ''; holder.appendChild(el('div', { class: 'status-msg' }, 'No active season found.')); return; }
  try {
    const state = await sleeperFetch('/state/nfl');
    holder.innerHTML = '';
    if (!isRegularSeasonLive(state)) {
      holder.appendChild(el('p', { class: 'section-desc' }, `${latest.league.season} season`));
      holder.appendChild(el('div', { class: 'status-msg' }, 'Preseason — matchups begin once Week 1 kicks off.'));
      updateTopScorer(null);
      return;
    }
    const week = state.week || 1;
    const matchups = await sleeperFetch(`/league/${latest.league.league_id}/matchups/${week}`);
    const byMatch = {};
    (matchups || []).forEach(entry => {
      if (entry.matchup_id === null || entry.matchup_id === undefined) return;
      (byMatch[entry.matchup_id] = byMatch[entry.matchup_id] || []).push(entry);
    });
    const pairs = Object.values(byMatch).filter(p => p.length === 2);
    // In playoff weeks, label each game from the brackets so the final and
    // placement games stand out from the consolation games.
    const pws = (latest.league.settings || {}).playoff_week_start || 15;
    const gameLabel = {};
    if (week >= pws) {
      const round = week - pws + 1;
      const [wb, lb] = await Promise.all([
        sleeperFetch(`/league/${latest.league.league_id}/winners_bracket`).catch(() => []),
        sleeperFetch(`/league/${latest.league.league_id}/losers_bracket`).catch(() => []),
      ]);
      (wb || []).filter(m => m.r === round && m.t1 && m.t2).forEach(m => {
        gameLabel[`${m.t1}-${m.t2}`] = gameLabel[`${m.t2}-${m.t1}`] =
          m.p === 1 ? '🏆 Championship' : m.p === 3 ? '3rd Place Game' : m.p === 5 ? '5th Place Game' : 'Playoffs';
      });
      (lb || []).filter(m => m.r === round && m.t1 && m.t2).forEach(m => {
        gameLabel[`${m.t1}-${m.t2}`] = gameLabel[`${m.t2}-${m.t1}`] = 'Consolation';
      });
    }
    holder.appendChild(el('p', { class: 'section-desc' }, `Week ${week} · ${latest.league.season}${week >= pws ? ' · Playoffs' : ''}`));
    if (!pairs.length) {
      holder.appendChild(el('div', { class: 'status-msg' }, 'No matchups found for the current week yet.'));
      updateTopScorer(null);
      return;
    }
    let top = null;
    const grid = el('div', { class: 'mug-grid' });
    const rank = l => ({ '🏆 Championship': 0, '3rd Place Game': 1, '5th Place Game': 2, 'Playoffs': 3, 'Consolation': 4 })[l] ?? 5;
    pairs.sort((x, y) => rank(gameLabel[`${x[0].roster_id}-${x[1].roster_id}`]) - rank(gameLabel[`${y[0].roster_id}-${y[1].roster_id}`]));
    pairs.forEach(([a, b]) => {
      const nameA = canonicalOwnerNameForRoster(a.roster_id, latest);
      const nameB = canonicalOwnerNameForRoster(b.roster_id, latest);
      const ptsA = a.points || 0, ptsB = b.points || 0;
      if (ptsA > 0 && (!top || ptsA > top.pts)) top = { name: nameA, pts: ptsA };
      if (ptsB > 0 && (!top || ptsB > top.pts)) top = { name: nameB, pts: ptsB };
      const leading = ptsA > ptsB ? nameA : (ptsB > ptsA ? nameB : null);
      const label = gameLabel[`${a.roster_id}-${b.roster_id}`];
      grid.appendChild(el('div', { class: 'mug-card', style: 'cursor:default' }, [
        el('div', { style: 'padding:16px;' }, [
          label ? el('div', { style: 'font-family:IBM Plex Mono,monospace;font-size:10px;letter-spacing:1px;text-transform:uppercase;color:var(--jumpsuit-bright);margin-bottom:8px;' }, label) : null,
          matchupRow(nameA, ptsA.toFixed(2), leading === nameA),
          el('div', { style: 'text-align:center;color:var(--brass);font-family:IBM Plex Mono,monospace;font-size:10px;margin:6px 0;' }, 'VS'),
          matchupRow(nameB, ptsB.toFixed(2), leading === nameB),
        ]),
      ]));
    });
    holder.appendChild(grid);
    updateTopScorer(top);
  } catch (e) {
    holder.innerHTML = '';
    holder.appendChild(el('div', { class: 'status-msg error' }, 'Could not load this week’s matchups.'));
    updateTopScorer(null);
  }
}
function updateTopScorer(top) {
  const valDiv = document.getElementById('topScorerVal');
  if (!valDiv) return;
  valDiv.textContent = top ? `${top.name} (${fmt(top.pts)})` : '—';
}
function alltimeTotalSeasons() {
  return Math.max(...ALLTIME.map(o => o.seasons || 0));
}
// data.js's spreadsheet-derived ALLTIME career table covers seasons through
// this year only — it isn't re-exported every year. Any later Sleeper
// season needs folding in live, or career totals (wins, championships,
// points) quietly go stale the moment someone wins it. Caught 2026-08-25:
// Rhys's 2025 championship wasn't reflected in All-Time/Inmates totals.
const ALLTIME_STATIC_THROUGH_YEAR = 2024;
let liveAlltimePromise = null;
function getLiveAlltime() {
  if (liveAlltimePromise) return liveAlltimePromise;
  liveAlltimePromise = (async () => {
    try { await ensureLiveSeasonMerged(); } catch (e) { /* fall back to static-only totals */ }
    const byOwner = {};
    ALLTIME.forEach(o => { byOwner[o.owner] = { ...o }; });
    Object.entries(SEASON_DATA).forEach(([year, data]) => {
      if (Number(year) <= ALLTIME_STATIC_THROUGH_YEAR) return;
      Object.entries(data).forEach(([owner, s]) => {
        if ((s.wins || 0) + (s.losses || 0) === 0) return; // in-progress/no-games season
        const o = byOwner[owner] = byOwner[owner] || {
          owner, seasons: 0, wins: 0, losses: 0, scoring_titles: 0,
          league_winner: 0, overall_winner: 0, pf: 0, pa: 0, playoff_wins: 0, playoff_losses: 0,
        };
        o.seasons = (o.seasons || 0) + 1;
        o.wins = (o.wins || 0) + (s.wins || 0);
        o.losses = (o.losses || 0) + (s.losses || 0);
        o.pf = (o.pf || 0) + (s.pf || 0);
        o.pa = (o.pa || 0) + (s.pa || 0);
        if (s.overall_winner) o.overall_winner = (o.overall_winner || 0) + 1;
        if (s.league_winner) o.league_winner = (o.league_winner || 0) + 1;
        if (s.scoring_title) o.scoring_titles = (o.scoring_titles || 0) + 1;
        if (s.playoff_app) o.playoff_apps = (o.playoff_apps || 0) + 1;
        if (typeof s.playoff_wins === 'number') o.playoff_wins = (o.playoff_wins || 0) + s.playoff_wins;
        if (typeof s.playoff_losses === 'number') o.playoff_losses = (o.playoff_losses || 0) + s.playoff_losses;
      });
    });
    return Object.values(byOwner);
  })();
  liveAlltimePromise.catch(() => { liveAlltimePromise = null; });
  return liveAlltimePromise;
}
function liveAlltimeTotalSeasons(liveAlltime) {
  return Math.max(...liveAlltime.map(o => o.seasons || 0));
}
function renderHomeStandings(season) {
  const status = document.getElementById('homeStatus');
  status.innerHTML = '';
  if (!season) {
    status.appendChild(el('div', { class: 'status-msg' }, 'No Sleeper season found yet for this league ID.'));
    return;
  }
  const rows = season.rosters
    .map(r => {
      const user = season.users.find(u => u.user_id === r.owner_id);
      const name = user ? userDisplayName(user) : `Roster ${r.roster_id}`;
      const s = r.settings || {};
      return { name, wins: s.wins || 0, losses: s.losses || 0, ties: s.ties || 0, fpts: (s.fpts || 0) + (s.fpts_decimal || 0) / 100, fpa: (s.fpts_against || 0) + (s.fpts_against_decimal || 0) / 100 };
    })
    .sort((a, b) => b.wins - a.wins || b.fpts - a.fpts);

  const table = el('div', { class: 'table-wrap' }, el('table', {}, [
    el('thead', {}, el('tr', {}, [
      el('th', {}, 'Cellmate'), el('th', {}, 'W'), el('th', {}, 'L'), el('th', {}, 'T'), el('th', {}, 'PF'), el('th', {}, 'PA')
    ])),
    el('tbody', {}, rows.map((r, i) => el('tr', {}, [
      el('td', { class: 'owner-cell' }, `${i + 1}. ${r.name}`),
      el('td', {}, String(r.wins)), el('td', {}, String(r.losses)), el('td', {}, String(r.ties)),
      el('td', { class: 'num-cell' }, fmt(r.fpts)), el('td', { class: 'num-cell' }, fmt(r.fpa)),
    ]))),
  ]));
  status.appendChild(el('p', { class: 'section-desc' }, `Season ${season.league.season} · League: ${season.league.name}`));
  status.appendChild(table);
}

// ===========================================================
// TAB 2: ALL-TIME LEADERBOARD
// ===========================================================
async function renderAlltime() {
  const root = document.getElementById('tab-alltime');
  const loadingMsg = el('div', { class: 'status-msg' }, ['Pulling every case file', el('span', { class: 'blink' }, '...')]);
  root.appendChild(loadingMsg);
  const liveAlltime = await getLiveAlltime();
  root.removeChild(loadingMsg);
  const rows = [...liveAlltime].sort((a, b) => b.wins - a.wins);
  const table = el('table', {}, [
    el('thead', {}, el('tr', {}, [
      th('Inmate', 'owner', 'str'), th('Seasons', 'seasons'), th('W', 'wins'), th('L', 'losses'),
      th('Win %', 'winpct'), th('Championships', 'overall_winner'),
      th('Scoring Titles', 'scoring_titles'), th('PF', 'pf'), th('PA', 'pa'), th('Playoff W-L', 'playoff_wins'),
    ])),
    el('tbody', {}, rows.map(o => {
      const winpct = o.wins / (o.wins + o.losses) || 0;
      const ownerLink = el('span', { class: 'owner-link' }, o.owner);
      ownerLink.addEventListener('click', () => { activateTab('teams'); renderTeamDetail(o.owner); });
      const tr = el('tr', {}, [
        el('td', { class: 'owner-cell' }, ownerLink),
        el('td', { class: 'num-cell' }, fmtInt(o.seasons)),
        el('td', { class: 'num-cell' }, fmtInt(o.wins)),
        el('td', { class: 'num-cell' }, fmtInt(o.losses)),
        el('td', { class: 'num-cell' }, (winpct * 100).toFixed(1) + '%'),
        el('td', { class: 'num-cell' }, o.overall_winner ? el('span', { class: 'pill pill-gold' }, `🏆 ${o.overall_winner}`) : '0'),
        el('td', { class: 'num-cell' }, fmtInt(o.scoring_titles)),
        el('td', { class: 'num-cell' }, fmt(o.pf, 0)),
        el('td', { class: 'num-cell' }, fmt(o.pa, 0)),
        el('td', { class: 'num-cell' }, `${fmtInt(o.playoff_wins)}-${fmtInt(o.playoff_losses)}`),
      ]);
      tr.dataset.owner = o.owner; tr.dataset.seasons = o.seasons; tr.dataset.wins = o.wins; tr.dataset.losses = o.losses;
      tr.dataset.winpct = winpct; tr.dataset.overall_winner = o.overall_winner;
      tr.dataset.scoring_titles = o.scoring_titles; tr.dataset.pf = o.pf; tr.dataset.pa = o.pa; tr.dataset.playoff_wins = o.playoff_wins;
      return tr;
    })),
  ]);
  root.appendChild(el('div', { class: 'panel', 'data-file-no': 'FILE 02' }, [
    el('h2', { class: 'section-title' }, 'All-Time Leaderboard'),
    el('p', { class: 'section-desc' }, `Career records across all ${liveAlltimeTotalSeasons(liveAlltime)} seasons of the league\u2019s history. Click a column header to sort.`),
    el('div', { class: 'table-wrap' }, table),
  ]));
  makeSortable(table);
  root.appendChild(renderPlayoffAppearances(liveAlltime));
}

// Playoff appearances per inmate: how often, which years, and the current
// run. A season counts as an appearance when the inmate has a playoff record
// for it (spreadsheet years) or appears in Sleeper's winners bracket.
function renderPlayoffAppearances(liveAlltime) {
  const years = Object.keys(SEASON_DATA).filter(y => Object.keys(SEASON_DATA[y]).length).sort();
  const rows = liveAlltime.map(o => {
    const played = years.filter(y => SEASON_DATA[y][o.owner] && (SEASON_DATA[y][o.owner].wins || 0) + (SEASON_DATA[y][o.owner].losses || 0) > 0);
    const made = played.filter(y => typeof SEASON_DATA[y][o.owner].playoff_wins === 'number');
    // Current run, counted back from the inmate's most recent season.
    let run = 0;
    const madeLast = played.length && made.includes(played[played.length - 1]);
    for (let i = played.length - 1; i >= 0 && made.includes(played[i]) === madeLast; i--) run++;
    return { owner: o.owner, apps: made.length, seasons: played.length, rate: played.length ? made.length / played.length : 0,
      made, playedSet: new Set(played), madeLast, run, pw: o.playoff_wins || 0, pl: o.playoff_losses || 0, titles: o.overall_winner || 0,
      active: played.includes(years[years.length - 1]) };
  }).filter(r => r.seasons > 0).sort((a, b) => b.apps - a.apps || b.rate - a.rate || a.owner.localeCompare(b.owner));

  const table = el('table', {}, [
    el('thead', {}, el('tr', {}, [
      th('Inmate', 'owner', 'str'), th('Apps', 'apps'), th('Seasons', 'seasons'), th('Rate', 'rate'),
      th('Playoff W-L', 'pw'), th('Titles', 'titles'), th('Current Run', 'run'), el('th', {}, 'Years Made'),
    ])),
    el('tbody', {}, rows.map(r => {
      const tr = el('tr', {}, [
        el('td', { class: 'owner-cell' }, r.owner),
        el('td', { class: 'num-cell' }, el('strong', {}, String(r.apps))),
        el('td', { class: 'num-cell' }, r.seasons),
        el('td', { class: 'num-cell' }, el('div', { class: 'rate-cell' }, [
          el('div', { class: 'rate-bar' }, el('div', { style: `width:${Math.round(r.rate * 100)}%;` })),
          el('span', { style: 'min-width:34px;text-align:right;' }, `${Math.round(r.rate * 100)}%`),
        ])),
        el('td', { class: 'num-cell' }, `${r.pw}-${r.pl}`),
        el('td', { class: 'num-cell' }, r.titles ? `🏆 ${r.titles}` : '0'),
        el('td', { style: `white-space:nowrap;color:${r.madeLast ? '#6fd49b' : 'var(--rust-bright)'};` },
          r.active ? (r.madeLast ? `Made last ${r.run}` : `Missed last ${r.run}`) : el('span', { style: 'color:var(--paper-dim);' }, 'Released')),
        el('td', {}, el('div', { class: 'year-chips' }, years.map(y => el('span', {
          class: 'year-chip' + (r.made.includes(y) ? ' made' : r.playedSet.has(y) ? '' : ' absent'),
          title: r.made.includes(y) ? `${y}: made the playoffs` : r.playedSet.has(y) ? `${y}: missed` : `${y}: not in the league`,
        }, `'${y.slice(2)}`)))),
      ]);
      Object.assign(tr.dataset, { owner: r.owner, apps: r.apps, seasons: r.seasons, rate: r.rate, pw: r.pw, titles: r.titles, run: r.madeLast ? r.run : -r.run });
      return tr;
    })),
  ]);
  makeSortable(table);
  return el('div', { class: 'panel', 'data-file-no': 'FILE 02B' }, [
    el('h2', { class: 'section-title' }, 'Playoff Appearances'),
    el('p', { class: 'section-desc' }, 'How many times each inmate has made the playoffs, as a share of the seasons they played. Lit-up years are playoff seasons; dimmed years are seasons they weren’t in the league. Current Run counts back from their latest season. Click a column header to sort.'),
    el('div', { class: 'table-wrap' }, table),
  ]);
}
function th(label, key, type) {
  const t = el('th', { 'data-key': key }, label);
  if (type) t.dataset.type = type;
  return t;
}

// ===========================================================
// TAB 3: SEASON BY SEASON
// ===========================================================
async function renderSeasons() {
  const root = document.getElementById('tab-seasons');
  const loadingMsg = el('div', { class: 'status-msg' }, ['Pulling the latest intake records', el('span', { class: 'blink' }, '...')]);
  root.appendChild(loadingMsg);
  let sleeperSeasons = [];
  try {
    await ensureLiveSeasonMerged();
    sleeperSeasons = await loadSleeperHistory();
  } catch (e) { /* fall back to spreadsheet-only years */ }
  root.removeChild(loadingMsg);
  const sleeperByYear = {};
  sleeperSeasons.forEach(s => { sleeperByYear[String(s.league.season)] = s; });

  const years = Object.keys(SEASON_DATA).filter(y => Object.keys(SEASON_DATA[y]).length).sort((a, b) => b - a);
  const panel = el('div', { class: 'panel', 'data-file-no': 'FILE 03' }, [
    el('h2', { class: 'section-title' }, 'Season-by-Season History'),
    el('p', { class: 'section-desc' }, 'Pick a season to view full standings, playoff results, weekly scores, and highlights for that year.'),
  ]);
  const select = el('select', { id: 'seasonSelect' }, years.map(y => el('option', { value: y }, y)));
  panel.appendChild(el('div', { class: 'control-row' }, [el('label', {}, 'Season:'), select]));
  const tableHolder = el('div', { id: 'seasonTableHolder' });
  panel.appendChild(tableHolder);
  const highlightsHolder = el('div', { id: 'seasonHighlightsHolder' });
  panel.appendChild(highlightsHolder);
  const playoffHolder = el('div', { id: 'seasonPlayoffHolder' });
  panel.appendChild(playoffHolder);
  const weeklyHolder = el('div', { id: 'seasonWeeklyHolder' });
  panel.appendChild(weeklyHolder);
  root.appendChild(panel);
  const deepDiveHolder = el('div', { class: 'panel', id: 'seasonDeepDiveHolder', 'data-file-no': 'FILE 03B' });
  root.appendChild(deepDiveHolder);

  function renderYear(y) {
    renderSeasonHighlights(y, sleeperByYear[y], highlightsHolder);
    renderSeasonPlayoffs(sleeperByYear[y], playoffHolder);
    renderSeasonWeekly(sleeperByYear[y], weeklyHolder);
    renderSeasonDeepDive(y, sleeperByYear[y], deepDiveHolder);
    tableHolder.innerHTML = '';
    const data = SEASON_DATA[y] || {};
    const rows = Object.entries(data).map(([owner, s]) => ({ owner, ...s }))
      .sort((a, b) => (b.wins || 0) - (a.wins || 0) || (b.pf || 0) - (a.pf || 0));
    // Sleeper seasons know everyone's final position once the playoffs end.
    const hasFinish = rows.some(r => r.finish);
    if (hasFinish) rows.sort((a, b) => (a.finish || 99) - (b.finish || 99));
    const table = el('table', {}, [
      el('thead', {}, el('tr', {}, [...(hasFinish ? ['Finish'] : []), 'Inmate', 'W', 'L', 'PF', 'PA', 'Playoffs', 'Honors'].map(h => el('th', {}, h)))),
      el('tbody', {}, rows.map(r => {
        const honors = [];
        if (r.overall_winner) honors.push(el('span', { class: 'pill pill-gold' }, '🏆 Champion'));
        if (r.league_winner) honors.push(el('span', { class: 'pill pill-gold' }, '📋 Reg. Season #1'));
        if (r.scoring_title) honors.push(el('span', { class: 'pill pill-gold' }, '📈 Top Scorer'));
        return el('tr', {}, [
          ...(hasFinish ? [el('td', {}, r.finish ? ordinal(r.finish) : '—')] : []),
          el('td', { class: 'owner-cell' }, r.owner),
          el('td', {}, fmtInt(r.wins)), el('td', {}, fmtInt(r.losses)),
          el('td', { class: 'num-cell' }, fmt(r.pf)), el('td', { class: 'num-cell' }, fmt(r.pa)),
          el('td', {}, (r.playoff_wins || r.playoff_losses) ? `${fmtInt(r.playoff_wins)}-${fmtInt(r.playoff_losses)}` : '—'),
          el('td', {}, honors.length ? honors : '—'),
        ]);
      })),
    ]);
    tableHolder.appendChild(el('div', { class: 'table-wrap' }, table));
  }
  select.addEventListener('change', () => renderYear(select.value));
  renderYear(years[0]);
}

async function renderSeasonHighlights(year, sleeperSeason, holder) {
  holder.innerHTML = '';
  holder.appendChild(el('h2', { class: 'section-title', style: 'font-size:16px;margin-top:20px' }, 'Season Highlights'));
  const data = SEASON_DATA[year] || {};
  const entries = Object.entries(data);
  const champ = entries.find(([, s]) => s.overall_winner);
  const scorer = entries.find(([, s]) => s.scoring_title);
  const spoon = [...entries].sort((a, b) => (a[1].wins || 0) - (b[1].wins || 0) || (a[1].pf || 0) - (b[1].pf || 0))[0];
  const pending = (SEASON_META[year] || {}).finalPending;
  holder.appendChild(el('div', { class: 'stat-grid' }, [
    champ ? statCard(champ[0], 'Champion', true)
      : pending ? statCard(`${pending.a} v ${pending.b}`, `Championship — Week ${pending.week}, in progress`, true)
      : statCard('—', 'Champion', true),
    statCard(scorer ? scorer[0] : '—', 'Scoring Leader', true),
    statCard(spoon ? spoon[0] : '—', 'Wooden Spoon', true),
  ]));

  if (!sleeperSeason) {
    holder.appendChild(el('p', { class: 'section-desc' }, 'Week-by-week highlights (biggest blowout, closest game, top individual score) are only available for Sleeper-era seasons (2023 onward).'));
    return;
  }
  const loading = el('div', { class: 'status-msg' }, ['Digging through the week-by-week box scores', el('span', { class: 'blink' }, '...')]);
  holder.appendChild(loading);
  try {
    const matchups = await loadMatchupsForSeason(sleeperSeason, 17);
    let biggestBlowout = null, closestGame = null, topScore = null;
    matchups.forEach((week, wi) => {
      if (!week || !week.length) return;
      const byMatch = {};
      week.forEach(entry => {
        if (entry.matchup_id === null || entry.matchup_id === undefined) return;
        (byMatch[entry.matchup_id] = byMatch[entry.matchup_id] || []).push(entry);
        if (typeof entry.points === 'number' && entry.points > 0 && (!topScore || entry.points > topScore.points)) {
          topScore = { points: entry.points, owner: canonicalOwnerNameForRoster(entry.roster_id, sleeperSeason), week: wi + 1 };
        }
      });
      Object.values(byMatch).forEach(pair => {
        if (pair.length !== 2) return;
        const [a, b] = pair;
        if (typeof a.points !== 'number' || typeof b.points !== 'number' || (a.points === 0 && b.points === 0)) return;
        const margin = Math.abs(a.points - b.points);
        const winner = a.points > b.points ? a : b;
        const loser = a.points > b.points ? b : a;
        const detail = {
          margin, week: wi + 1,
          winnerName: canonicalOwnerNameForRoster(winner.roster_id, sleeperSeason), winnerPts: winner.points,
          loserName: canonicalOwnerNameForRoster(loser.roster_id, sleeperSeason), loserPts: loser.points,
        };
        if (!biggestBlowout || margin > biggestBlowout.margin) biggestBlowout = detail;
        if (!closestGame || margin < closestGame.margin) closestGame = detail;
      });
    });
    holder.removeChild(loading);
    const weekCards = [];
    if (topScore) weekCards.push(statCard(`${topScore.owner} (${fmt(topScore.points)})`, `Top Score — Wk ${topScore.week}`, true));
    if (biggestBlowout) weekCards.push(statCard(`${biggestBlowout.winnerName} d. ${biggestBlowout.loserName}`, `Biggest Blowout — Wk ${biggestBlowout.week} (+${fmt(biggestBlowout.margin)})`, true));
    if (closestGame) weekCards.push(statCard(`${closestGame.winnerName} d. ${closestGame.loserName}`, `Closest Game — Wk ${closestGame.week} (+${fmt(closestGame.margin)})`, true));
    if (weekCards.length) holder.appendChild(el('div', { class: 'stat-grid' }, weekCards));
  } catch (e) {
    holder.removeChild(loading);
    holder.appendChild(el('div', { class: 'status-msg error' }, 'Could not load week-by-week highlights right now.'));
  }
}

async function renderSeasonPlayoffs(sleeperSeason, holder) {
  holder.innerHTML = '';
  holder.appendChild(el('h2', { class: 'section-title', style: 'font-size:16px;margin-top:24px' }, 'Playoff Results'));
  if (!sleeperSeason) {
    holder.appendChild(el('p', { class: 'section-desc' }, 'Detailed playoff bracket results are only available for Sleeper-era seasons (2023 onward) — see the Playoffs column above for earlier years.'));
    return;
  }
  const loading = el('div', { class: 'status-msg' }, ['Pulling the bracket', el('span', { class: 'blink' }, '...')]);
  holder.appendChild(loading);
  try {
    const [bracket, matchups] = await Promise.all([
      sleeperFetch(`/league/${sleeperSeason.league.league_id}/winners_bracket`),
      loadMatchupsForSeason(sleeperSeason, 17),
    ]);
    holder.removeChild(loading);
    const matches = (bracket || []).filter(m => m.t1 && m.t2).sort((a, b) => a.r - b.r || a.m - b.m);
    if (!matches.length) {
      holder.appendChild(el('div', { class: 'status-msg' }, 'No playoff bracket found yet for this season.'));
      return;
    }
    const pws = (sleeperSeason.league.settings || {}).playoff_week_start || 15;
    const lastRound = Math.max(...matches.map(m => m.r));
    // Each bracket round is one NFL week, starting at the playoff start week.
    const scoreOf = (rid, r) => {
      const week = matchups[pws + r - 2] || [];
      const e = week.find(x => x.roster_id === rid);
      return e && typeof e.points === 'number' ? e.points : null;
    };
    // Sleeper groups the championship and placement games under the same
    // bracket round, so label matches by their placement (`p`) where set.
    const labelOf = m => m.p === 1 ? 'Championship' : m.p === 3 ? '3rd Place Game' : m.p === 5 ? '5th Place Game'
      : m.r === lastRound - 1 ? 'Semi-Finals' : m.r === 1 ? 'Quarter-Finals' : `Round ${m.r}`;
    const rank = label => ({ 'Quarter-Finals': 1, 'Semi-Finals': 2, '5th Place Game': 3, '3rd Place Game': 4, 'Championship': 5 })[label] || 0;
    const byGroup = {};
    matches.forEach(m => { (byGroup[labelOf(m)] = byGroup[labelOf(m)] || []).push(m); });
    Object.keys(byGroup).sort((a, b) => rank(a) - rank(b)).forEach(label => {
      const isFinal = label === 'Championship';
      holder.appendChild(el('h2', { class: 'section-title', style: 'font-size:13px;margin-top:14px;color:var(--brass)' }, `${label} · Week ${pws + byGroup[label][0].r - 1}`));
      holder.appendChild(el('div', { class: 'era-list' }, byGroup[label].map(m => {
        const t1 = canonicalOwnerNameForRoster(m.t1, sleeperSeason);
        const t2 = canonicalOwnerNameForRoster(m.t2, sleeperSeason);
        const p1 = scoreOf(m.t1, m.r), p2 = scoreOf(m.t2, m.r);
        const played = (p1 || 0) + (p2 || 0) > 0;
        const winner = m.w ? canonicalOwnerNameForRoster(m.w, sleeperSeason) : null;
        const score = played ? `${fmt(p1)} – ${fmt(p2)}` : '';
        const status = winner ? `${winner} won${isFinal ? ' 🏆' : ''}` : played ? 'In progress' : 'Still to play';
        return el('div', { class: 'era-row' + (isFinal ? ' champion-row' : '') }, [
          el('span', { class: 'who' }, `${t1} vs ${t2}`),
          el('span', { class: 'rec' }, score ? `${score} · ${status}` : status),
        ]);
      })));
    });
  } catch (e) {
    holder.removeChild(loading);
    holder.appendChild(el('div', { class: 'status-msg error' }, 'Could not load the playoff bracket right now.'));
  }
}

// ---------- SEASON DEEP DIVE (Sleeper seasons) ----------
// Players and matches for one season, built from Sleeper's weekly matchup
// data. Regular-season weeks only, so every inmate is measured over the same
// number of games (playoff weeks have byes and fewer teams).
async function renderSeasonDeepDive(year, sleeperSeason, holder) {
  holder.innerHTML = '';
  holder.appendChild(el('h2', { class: 'section-title' }, `${year} Season Deep Dive`));
  if (!sleeperSeason) {
    holder.appendChild(el('p', { class: 'section-desc' }, 'Player-level and match-level detail is only available for Sleeper-era seasons (2023 onward).'));
    return;
  }
  const loading = el('div', { class: 'status-msg' }, ['Running the season through forensics', el('span', { class: 'blink' }, '...')]);
  holder.appendChild(loading);
  try {
    const [matchups, dir] = await Promise.all([loadMatchupsForSeason(sleeperSeason, 17), getPlayerDirectory()]);
    const pws = (sleeperSeason.league.settings || {}).playoff_week_start || 15;
    const nameOf = rid => canonicalOwnerNameForRoster(rid, sleeperSeason);
    const team = {};        // owner -> weekly scores, results, bench, players
    const players = {};     // pid -> started points league-wide
    const playerWeeks = [];
    const games = [];
    let weeksPlayed = 0;
    const T = owner => (team[owner] = team[owner] || { owner, weeks: [], wins: 0, losses: 0, apW: 0, apL: 0, bench: 0, started: {} });

    for (let wi = 0; wi < Math.min(pws - 1, matchups.length); wi++) {
      const week = matchups[wi] || [];
      const scored = week.filter(e => typeof e.points === 'number' && e.matchup_id != null);
      if (!scored.some(e => e.points > 0)) continue;
      weeksPlayed++;
      // All-play: how each team would have done against every other team that week.
      scored.forEach(e => {
        const t = T(nameOf(e.roster_id));
        scored.forEach(o => { if (o !== e) { if (e.points > o.points) t.apW++; else if (e.points < o.points) t.apL++; } });
      });
      const byMatch = {};
      scored.forEach(e => { (byMatch[e.matchup_id] = byMatch[e.matchup_id] || []).push(e); });
      Object.values(byMatch).forEach(pair => {
        if (pair.length !== 2) return;
        const [a, b] = pair;
        games.push({ week: wi + 1, a: nameOf(a.roster_id), pa: a.points, b: nameOf(b.roster_id), pb: b.points, margin: Math.abs(a.points - b.points) });
        [[a, b], [b, a]].forEach(([mine, theirs]) => {
          const t = T(nameOf(mine.roster_id));
          t.weeks.push(mine.points);
          if (mine.points > theirs.points) t.wins++; else if (mine.points < theirs.points) t.losses++;
        });
      });
      scored.forEach(e => {
        const owner = nameOf(e.roster_id);
        const t = T(owner);
        const pts = e.players_points || {};
        const starters = new Set((e.starters || []).filter(pid => pid && pid !== '0'));
        Object.entries(pts).forEach(([pid, v]) => {
          if (typeof v !== 'number') return;
          if (starters.has(pid)) {
            const pl = players[pid] = players[pid] || { pid, points: 0, starts: 0, byOwner: {} };
            pl.points += v; pl.starts++;
            pl.byOwner[owner] = (pl.byOwner[owner] || 0) + v;
            t.started[pid] = (t.started[pid] || 0) + v;
            playerWeeks.push({ pid, points: v, owner, week: wi + 1 });
          } else {
            t.bench += v;
          }
        });
      });
    }
    holder.removeChild(loading);
    if (!weeksPlayed) {
      holder.appendChild(el('div', { class: 'status-msg' }, 'No regular-season games recorded yet for this season.'));
      return;
    }

    const plName = pid => playerLabel(dir, pid);
    const plTeam = pid => (dir[pid] && dir[pid].team) || '';
    const mainOwner = pl => Object.entries(pl.byOwner).sort((x, y) => y[1] - x[1])[0][0];
    const teams = Object.values(team).map(t => {
      const n = t.weeks.length || 1;
      const avg = t.weeks.reduce((x, y) => x + y, 0) / n;
      const sd = Math.sqrt(t.weeks.reduce((x, y) => x + (y - avg) ** 2, 0) / n);
      const apGames = t.apW + t.apL || 1;
      const expectedWins = (t.apW / apGames) * t.weeks.length;
      const mvp = Object.entries(t.started).sort((x, y) => y[1] - x[1])[0];
      const total = Object.values(t.started).reduce((x, y) => x + y, 0) || 1;
      return { ...t, avg, sd, high: Math.max(...t.weeks), low: Math.min(...t.weeks), luck: t.wins - expectedWins,
        mvp: mvp ? { pid: mvp[0], points: mvp[1], share: mvp[1] / total } : null };
    });
    const topPlayers = Object.values(players).sort((x, y) => y.points - x.points).slice(0, 10);
    const pots = topPlayers[0];
    const bestWeek = teams.map(t => ({ owner: t.owner, pts: t.high })).sort((x, y) => y.pts - x.pts)[0];
    const bench = [...teams].sort((x, y) => y.bench - x.bench)[0];
    const steady = [...teams].sort((x, y) => x.sd - y.sd)[0];
    const lucky = [...teams].sort((x, y) => y.luck - x.luck)[0];
    const unlucky = [...teams].sort((x, y) => x.luck - y.luck)[0];

    holder.appendChild(el('p', { class: 'section-desc' }, `Regular season only (weeks 1–${weeksPlayed}). Player points are the points they scored while in an inmate's starting lineup, using this league's scoring.`));
    holder.appendChild(el('div', { class: 'stat-grid' }, [
      statCard(pots ? plName(pots.pid) : '—', pots ? `Player of the Season — ${fmt(pots.points)} pts for ${mainOwner(pots)}` : 'Player of the Season', true),
      statCard(`${bestWeek.owner} (${fmt(bestWeek.pts)})`, 'Highest Team Score', true),
      statCard(`${bench.owner} (${fmt(bench.bench, 0)})`, 'Bench Warrant — Most Points Left on the Bench', true),
      statCard(steady.owner, `Most Consistent — ±${fmt(steady.sd)} a week`, true),
      statCard(`${lucky.owner} (${lucky.luck >= 0 ? '+' : ''}${fmt(lucky.luck)})`, 'Luckiest — Wins Above All-Play', true),
      statCard(`${unlucky.owner} (${fmt(unlucky.luck)})`, 'Unluckiest — Wins Below All-Play', true),
    ]));

    // Inmate report card
    const rc = el('table', {}, [
      el('thead', {}, el('tr', {}, [
        th('Inmate', 'owner', 'str'), th('Record', 'wins'), th('Pts/Wk', 'avg'), th('High', 'high'), th('Low', 'low'),
        th('All-Play', 'apw'), th('Luck', 'luck'), th('Bench Pts', 'bench'), th('MVP', 'mvp', 'str'),
      ])),
      el('tbody', {}, teams.sort((x, y) => y.wins - x.wins || y.avg - x.avg).map(t => {
        const tr = el('tr', {}, [
          el('td', { class: 'owner-cell' }, t.owner),
          el('td', { class: 'num-cell' }, `${t.wins}-${t.losses}`),
          el('td', { class: 'num-cell' }, fmt(t.avg)),
          el('td', { class: 'num-cell' }, fmt(t.high)),
          el('td', { class: 'num-cell' }, fmt(t.low)),
          el('td', { class: 'num-cell' }, `${t.apW}-${t.apL}`),
          el('td', { class: 'num-cell', style: `color:${t.luck >= 0 ? '#6fd49b' : 'var(--rust-bright)'};` }, `${t.luck >= 0 ? '+' : ''}${fmt(t.luck)}`),
          el('td', { class: 'num-cell' }, fmt(t.bench, 0)),
          el('td', { style: 'white-space:nowrap;' }, t.mvp ? `${plName(t.mvp.pid)} · ${fmt(t.mvp.points, 0)} (${Math.round(t.mvp.share * 100)}%)` : '—'),
        ]);
        Object.assign(tr.dataset, { owner: t.owner, wins: t.wins, avg: t.avg, high: t.high, low: t.low, apw: t.apW, luck: t.luck, bench: t.bench, mvp: t.mvp ? plName(t.mvp.pid) : '' });
        return tr;
      })),
    ]);
    makeSortable(rc);
    holder.appendChild(el('h2', { class: 'section-title', style: 'font-size:15px;margin-top:20px;color:var(--brass)' }, 'Inmate Report Card'));
    holder.appendChild(el('p', { class: 'section-desc' }, 'All-Play is the record each inmate would have if they played every other team every week; Luck is actual wins minus the wins that record predicts. MVP is the player who scored the most for them, with his share of their starting points. Click a column to sort.'));
    holder.appendChild(el('div', { class: 'table-wrap' }, rc));

    // Top players
    holder.appendChild(el('h2', { class: 'section-title', style: 'font-size:15px;margin-top:20px;color:var(--brass)' }, 'Top 10 Players'));
    holder.appendChild(el('div', { class: 'table-wrap' }, el('table', {}, [
      el('thead', {}, el('tr', {}, ['#', 'Player', 'NFL', 'Inmate', 'Starts', 'Points', 'Per Start'].map(h => el('th', {}, h)))),
      el('tbody', {}, topPlayers.map((pl, i) => el('tr', {}, [
        el('td', {}, i + 1), el('td', { class: 'owner-cell' }, plName(pl.pid)), el('td', {}, plTeam(pl.pid)),
        el('td', {}, Object.keys(pl.byOwner).length > 1 ? `${mainOwner(pl)} +${Object.keys(pl.byOwner).length - 1}` : mainOwner(pl)),
        el('td', { class: 'num-cell' }, pl.starts), el('td', { class: 'num-cell' }, fmt(pl.points)), el('td', { class: 'num-cell' }, fmt(pl.points / pl.starts)),
      ]))),
    ])));

    // Best single-player weeks
    holder.appendChild(el('h2', { class: 'section-title', style: 'font-size:15px;margin-top:20px;color:var(--brass)' }, 'Best Single-Player Weeks'));
    holder.appendChild(el('div', { class: 'era-list' }, playerWeeks.sort((x, y) => y.points - x.points).slice(0, 5).map(pw => el('div', { class: 'era-row' }, [
      el('span', { class: 'yr' }, `Wk ${pw.week}`), el('span', { class: 'who' }, `${plName(pw.pid)} — ${pw.owner}`), el('span', { class: 'rec' }, `${fmt(pw.points)} pts`),
    ]))));

    // Matches
    const gameRow = (g, shame) => {
      const [w, wp, l, lp] = g.pa >= g.pb ? [g.a, g.pa, g.b, g.pb] : [g.b, g.pb, g.a, g.pa];
      return el('div', { class: 'era-row' + (shame ? ' shame' : '') }, [
        el('span', { class: 'yr' }, `Wk ${g.week}`), el('span', { class: 'who' }, `${w} d. ${l}`), el('span', { class: 'rec' }, `${fmt(wp)}–${fmt(lp)} (${fmt(g.margin)})`),
      ]);
    };
    holder.appendChild(el('h2', { class: 'section-title', style: 'font-size:15px;margin-top:20px;color:var(--brass)' }, 'Biggest Blowouts'));
    holder.appendChild(el('div', { class: 'era-list' }, [...games].sort((x, y) => y.margin - x.margin).slice(0, 3).map(g => gameRow(g, true))));
    holder.appendChild(el('h2', { class: 'section-title', style: 'font-size:15px;margin-top:20px;color:var(--brass)' }, 'Closest Games'));
    holder.appendChild(el('div', { class: 'era-list' }, [...games].sort((x, y) => x.margin - y.margin).slice(0, 3).map(g => gameRow(g))));
    holder.appendChild(el('h2', { class: 'section-title', style: 'font-size:15px;margin-top:20px;color:var(--brass)' }, 'Highest-Scoring Games'));
    holder.appendChild(el('div', { class: 'era-list' }, [...games].sort((x, y) => (y.pa + y.pb) - (x.pa + x.pb)).slice(0, 3).map(g => {
      const row = gameRow(g);
      row.lastChild.textContent = `${fmt(Math.max(g.pa, g.pb))}–${fmt(Math.min(g.pa, g.pb))} (${fmt(g.pa + g.pb)} combined)`;
      return row;
    })));
  } catch (e) {
    if (loading.parentNode) holder.removeChild(loading);
    holder.appendChild(el('div', { class: 'status-msg error' }, 'Could not build the deep dive right now.'));
  }
}

async function renderSeasonWeekly(sleeperSeason, holder) {
  holder.innerHTML = '';
  holder.appendChild(el('h2', { class: 'section-title', style: 'font-size:16px;margin-top:24px' }, 'Weekly Matchup Scores'));
  if (!sleeperSeason) {
    holder.appendChild(el('p', { class: 'section-desc' }, 'Week-by-week matchup scores are only available for Sleeper-era seasons (2023 onward) — earlier seasons were tracked at final-standings level only.'));
    return;
  }
  const loading = el('div', { class: 'status-msg' }, ['Pulling the box scores', el('span', { class: 'blink' }, '...')]);
  holder.appendChild(loading);
  try {
    const matchups = await loadMatchupsForSeason(sleeperSeason, 17);
    holder.removeChild(loading);
    const weeksWithData = [];
    matchups.forEach((week, wi) => { if (week && week.some(e => typeof e.points === 'number' && e.points > 0)) weeksWithData.push(wi + 1); });
    if (!weeksWithData.length) {
      holder.appendChild(el('div', { class: 'status-msg' }, 'No weekly scores recorded yet for this season.'));
      return;
    }
    const weekSelect = el('select', {}, weeksWithData.map(w => el('option', { value: w }, `Week ${w}`)));
    holder.appendChild(el('div', { class: 'control-row' }, [el('label', {}, 'Week:'), weekSelect]));
    const weekTableHolder = el('div');
    holder.appendChild(weekTableHolder);

    function renderWeek(w) {
      weekTableHolder.innerHTML = '';
      const week = matchups[Number(w) - 1] || [];
      const byMatch = {};
      week.forEach(entry => {
        if (entry.matchup_id === null || entry.matchup_id === undefined) return;
        (byMatch[entry.matchup_id] = byMatch[entry.matchup_id] || []).push(entry);
      });
      const pairs = Object.values(byMatch).filter(p => p.length === 2).map(([a, b]) => ({
        nameA: canonicalOwnerNameForRoster(a.roster_id, sleeperSeason), ptsA: a.points || 0,
        nameB: canonicalOwnerNameForRoster(b.roster_id, sleeperSeason), ptsB: b.points || 0,
      }));
      const grid = el('div', { class: 'mug-grid' }, pairs.map(p => el('div', { class: 'mug-card', style: 'cursor:default' }, [
        el('div', { style: 'padding:16px;' }, [
          matchupRow(p.nameA, fmt(p.ptsA), p.ptsA > p.ptsB),
          el('div', { style: 'text-align:center;color:var(--brass);font-family:IBM Plex Mono,monospace;font-size:10px;margin:6px 0;' }, 'VS'),
          matchupRow(p.nameB, fmt(p.ptsB), p.ptsB > p.ptsA),
        ]),
      ])));
      weekTableHolder.appendChild(grid);
    }
    weekSelect.addEventListener('change', () => renderWeek(weekSelect.value));
    weekSelect.value = String(weeksWithData[weeksWithData.length - 1]);
    renderWeek(weekSelect.value);
  } catch (e) {
    holder.removeChild(loading);
    holder.appendChild(el('div', { class: 'status-msg error' }, 'Could not load weekly scores right now.'));
  }
}

// ===========================================================
// TAB 4: HALL OF FAME / WALL OF SHAME
// ===========================================================
// Playful, obviously-fictional "sentences" for the Wall of Shame — not real
// league punishments. The actual house rules belong in the Rules tab once
// the league constitution text is supplied (see project memory); this is
// just flavor text, picked deterministically per year/owner so it doesn't
// change on every render.
const WOODEN_SPOON_SENTENCES = [
  'naming the group chat for the year',
  'buying the wings for Week 1 next season',
  'mandatory victory lap in last year’s jersey',
  'commissioner’s personal assistant for a week',
  'writing next year’s season preview',
  'last waiver priority AND first trash-talk target',
  'a full year of "how’s the weather down there?"',
];
function woodenSpoonSentence(year, owner) {
  const hash = String(year).split('').reduce((h, c) => h + c.charCodeAt(0), 0) + owner.length;
  return WOODEN_SPOON_SENTENCES[hash % WOODEN_SPOON_SENTENCES.length];
}

async function computeFameExtras(seasons) {
  let mostPointsInLoss = null, biggestBust = null, worstChampLossMargin = null;
  for (const season of seasons) {
    const matchups = await loadMatchupsForSeason(season, 17).catch(() => []);
    matchups.forEach((week, wi) => {
      if (!week || !week.length) return;
      const byMatch = {};
      week.forEach(entry => {
        if (entry.matchup_id === null || entry.matchup_id === undefined) return;
        (byMatch[entry.matchup_id] = byMatch[entry.matchup_id] || []).push(entry);
      });
      Object.values(byMatch).forEach(pair => {
        if (pair.length !== 2) return;
        const [a, b] = pair;
        if (typeof a.points !== 'number' || typeof b.points !== 'number') return;
        const loser = a.points < b.points ? a : (b.points < a.points ? b : null);
        if (!loser || loser.points === 0) return;
        if (!mostPointsInLoss || loser.points > mostPointsInLoss.points) {
          mostPointsInLoss = { owner: canonicalOwnerNameForRoster(loser.roster_id, season), points: loser.points, week: wi + 1, season: season.league.season };
        }
      });
    });

    if (season.draft && season.picks && season.picks.length) {
      const stats = await buildPlayerSeasonStats(season).catch(() => ({}));
      season.picks.filter(p => p.round === 1).forEach(p => {
        const s = stats[p.player_id];
        const points = s ? s.points : 0;
        if (!biggestBust || points < biggestBust.points) {
          const playerName = p.metadata ? `${p.metadata.first_name || ''} ${p.metadata.last_name || ''}`.trim() : p.player_id;
          biggestBust = {
            player: playerName, pos: p.metadata ? p.metadata.position : '', pick: p.pick_no,
            season: season.league.season, points, manager: canonicalOwnerNameForRoster(p.roster_id, season),
          };
        }
      });
    }

    try {
      const bracket = await sleeperFetch(`/league/${season.league.league_id}/winners_bracket`);
      const final = (bracket || []).find(m => m.p === 1 && m.t1 && m.t2 && m.w);
      const playoffStart = season.league.settings?.playoff_week_start;
      if (final && playoffStart) {
        const champWeek = playoffStart + final.r - 1;
        const weekData = matchups[champWeek - 1];
        const loserRosterId = final.t1 === final.w ? final.t2 : final.t1;
        const winnerEntry = weekData && weekData.find(e => e.roster_id === final.w);
        const loserEntry = weekData && weekData.find(e => e.roster_id === loserRosterId);
        if (winnerEntry && loserEntry && typeof winnerEntry.points === 'number' && typeof loserEntry.points === 'number') {
          const margin = winnerEntry.points - loserEntry.points;
          if (!worstChampLossMargin || margin > worstChampLossMargin.margin) {
            worstChampLossMargin = {
              season: season.league.season,
              winner: canonicalOwnerNameForRoster(final.w, season), winnerPts: winnerEntry.points,
              loser: canonicalOwnerNameForRoster(loserRosterId, season), loserPts: loserEntry.points, margin,
            };
          }
        }
      }
    } catch (e) { /* bracket may not exist yet for this season */ }
  }
  return { mostPointsInLoss, biggestBust, worstChampLossMargin };
}

async function renderFame() {
  const root = document.getElementById('tab-fame');
  const loadingMsg = el('div', { class: 'status-msg' }, ['Checking the latest bookings', el('span', { class: 'blink' }, '...')]);
  root.appendChild(loadingMsg);
  let sleeperSeasons = [];
  try {
    await ensureLiveSeasonMerged();
    sleeperSeasons = await loadSleeperHistory();
  } catch (e) { /* fall back to spreadsheet-only years */ }
  root.removeChild(loadingMsg);

  const years = Object.keys(SEASON_DATA).filter(y => Object.keys(SEASON_DATA[y]).length).sort((a, b) => a - b);

  const hofRows = [], wosRows = [];
  years.forEach(y => {
    const data = SEASON_DATA[y];
    const entries = Object.entries(data);
    const champ = entries.find(([, s]) => s.overall_winner);
    const worst = [...entries].sort((a, b) => (a[1].wins || 0) - (b[1].wins || 0) || (a[1].pf || 0) - (b[1].pf || 0))[0];
    const gamesPlayed = entries.reduce((sum, [, s]) => sum + (s.wins || 0) + (s.losses || 0), 0);
    if (champ) hofRows.push({ year: y, owner: champ[0], wins: champ[1].wins, losses: champ[1].losses });
    if (worst && gamesPlayed > 0) wosRows.push({ year: y, owner: worst[0], wins: worst[1].wins, losses: worst[1].losses });
  });

  root.appendChild(el('div', { class: 'panel', 'data-file-no': 'FILE 04A' }, [
    el('h2', { class: 'section-title' }, 'Wall of Fame — Champions'),
    el('p', { class: 'section-desc' }, 'Every league champion, cell block by cell block.'),
    el('div', { class: 'era-list' }, hofRows.reverse().map(r => el('div', { class: 'era-row champion-row' }, [
      el('span', { class: 'yr' }, r.year), el('span', { class: 'who' }, `🏆 ${r.owner}`), el('span', { class: 'rec' }, `${fmtInt(r.wins)}-${fmtInt(r.losses)}`)
    ]))),
  ]));

  root.appendChild(el('div', { class: 'panel', 'data-file-no': 'FILE 04B' }, [
    el('h2', { class: 'section-title' }, 'Wall of Shame — Bottom of the Cell Block'),
    el('p', { class: 'section-desc' }, 'Lowest win total each season (ties broken by points for). Sentence subject to appeal (it won’t be granted).'),
    el('div', { class: 'era-list' }, wosRows.reverse().map(r => el('div', { class: 'era-row shame' }, [
      el('span', { class: 'yr' }, r.year),
      el('span', { class: 'who' }, [
        `⛓️ ${r.owner}`,
        el('span', { class: 'pill pill-rust', style: 'margin-left:8px;white-space:normal;' }, `SENTENCED: ${woodenSpoonSentence(r.year, r.owner)}`),
      ]),
      el('span', { class: 'rec' }, `${fmtInt(r.wins)}-${fmtInt(r.losses)}`),
    ]))),
  ]));

  const extrasHolder = el('div', { class: 'panel', 'data-file-no': 'FILE 04C' }, [
    el('h2', { class: 'section-title' }, 'The Rest of the Rap Sheet'),
    el('p', { class: 'section-desc' }, 'More records, pulled from every Sleeper-era box score on file.'),
    el('div', { class: 'status-msg' }, ['Cross-referencing the evidence', el('span', { class: 'blink' }, '...')]),
  ]);
  root.appendChild(extrasHolder);
  try {
    const { mostPointsInLoss, biggestBust, worstChampLossMargin } = await computeFameExtras(sleeperSeasons);
    extrasHolder.removeChild(extrasHolder.lastElementChild);
    const cards = [];
    if (mostPointsInLoss) cards.push(statCard(`${mostPointsInLoss.owner} (${fmt(mostPointsInLoss.points)})`, `Most Points in a Loss — Wk ${mostPointsInLoss.week}, ${mostPointsInLoss.season}`, true));
    if (biggestBust) cards.push(statCard(`${biggestBust.player} (${biggestBust.pos || '—'})`, `Biggest Draft Bust — Pick #${biggestBust.pick}, ${biggestBust.season} · ${fmt(biggestBust.points)} pts for ${biggestBust.manager}`, true));
    if (worstChampLossMargin) cards.push(statCard(`${worstChampLossMargin.loser} lost by ${fmt(worstChampLossMargin.margin)}`, `Worst Championship Loss — ${worstChampLossMargin.season} (${fmt(worstChampLossMargin.winnerPts)}-${fmt(worstChampLossMargin.loserPts)} vs. ${worstChampLossMargin.winner})`, true));
    if (cards.length) extrasHolder.appendChild(el('div', { class: 'stat-grid' }, cards));
    else extrasHolder.appendChild(el('div', { class: 'status-msg' }, 'Not enough Sleeper-era data yet for these records.'));
  } catch (e) {
    extrasHolder.removeChild(extrasHolder.lastElementChild);
    extrasHolder.appendChild(el('div', { class: 'status-msg error' }, 'Could not load the extra records right now.'));
  }
}

// ===========================================================
// TAB 5: RULES — live breakdown of Sleeper league settings
// ===========================================================
const SCORING_LABELS = {
  // Passing
  pass_yd: ['Passing Yard', 'Passing'], pass_td: ['Passing TD', 'Passing'], pass_int: ['Interception Thrown', 'Passing'],
  pass_2pt: ['Passing 2pt Conversion', 'Passing'], pass_cmp: ['Completion', 'Passing'], pass_inc: ['Incompletion', 'Passing'],
  pass_40p_td: ['40+ Yard Passing TD (bonus)', 'Passing'], pass_50p_yds: ['50+ Yard Passing Game (bonus)', 'Passing'],
  // Rushing
  rush_yd: ['Rushing Yard', 'Rushing'], rush_td: ['Rushing TD', 'Rushing'], rush_2pt: ['Rushing 2pt Conversion', 'Rushing'],
  rush_40p_td: ['40+ Yard Rushing TD (bonus)', 'Rushing'], rush_att: ['Rushing Attempt', 'Rushing'],
  // Receiving
  rec: ['Reception (PPR)', 'Receiving'], rec_yd: ['Receiving Yard', 'Receiving'], rec_td: ['Receiving TD', 'Receiving'],
  rec_2pt: ['Receiving 2pt Conversion', 'Receiving'], bonus_rec_te: ['TE Reception Bonus', 'Receiving'],
  rec_40p_td: ['40+ Yard Receiving TD (bonus)', 'Receiving'], rec_0_4: ['Short Reception (0-4 yd)', 'Receiving'],
  // Misc offense
  fum: ['Fumble', 'Misc Offense'], fum_lost: ['Fumble Lost', 'Misc Offense'], fum_rec_td: ['Fumble Recovery TD', 'Misc Offense'],
  // Kicking
  fgm_0_19: ['FG Made 0–19 yd', 'Kicking'], fgm_20_29: ['FG Made 20–29 yd', 'Kicking'], fgm_30_39: ['FG Made 30–39 yd', 'Kicking'],
  fgm_40_49: ['FG Made 40–49 yd', 'Kicking'], fgm_50p: ['FG Made 50+ yd', 'Kicking'], fgmiss: ['FG Missed', 'Kicking'],
  xpm: ['Extra Point Made', 'Kicking'], xpmiss: ['Extra Point Missed', 'Kicking'],
  // Defense/Special Teams
  def_td: ['Defensive TD', 'Defense/Special Teams'], def_st_td: ['Special Teams TD', 'Defense/Special Teams'],
  sack: ['Sack', 'Defense/Special Teams'], int: ['Interception (Defense)', 'Defense/Special Teams'],
  fum_rec: ['Fumble Recovery', 'Defense/Special Teams'], safe: ['Safety', 'Defense/Special Teams'],
  blk_kick: ['Blocked Kick', 'Defense/Special Teams'], def_2pt: ['Defensive 2pt Return', 'Defense/Special Teams'],
  st_td: ['Kick/Punt Return TD', 'Defense/Special Teams'], st_fum_rec: ['Special Teams Fumble Recovery', 'Defense/Special Teams'],
  pts_allow_0: ['0 Points Allowed', 'Defense/Special Teams'], pts_allow_1_6: ['1–6 Points Allowed', 'Defense/Special Teams'],
  pts_allow_7_13: ['7–13 Points Allowed', 'Defense/Special Teams'], pts_allow_14_20: ['14–20 Points Allowed', 'Defense/Special Teams'],
  pts_allow_21_27: ['21–27 Points Allowed', 'Defense/Special Teams'], pts_allow_28_34: ['28–34 Points Allowed', 'Defense/Special Teams'],
  pts_allow_35p: ['35+ Points Allowed', 'Defense/Special Teams'],
  // IDP (in case league uses them)
  idp_tkl: ['Tackle (IDP)', 'IDP'], idp_tkl_solo: ['Solo Tackle (IDP)', 'IDP'], idp_sack: ['Sack (IDP)', 'IDP'],
  idp_int: ['Interception (IDP)', 'IDP'], idp_fum_rec: ['Fumble Recovery (IDP)', 'IDP'], idp_pass_def: ['Pass Defended (IDP)', 'IDP'],
  idp_qb_hit: ['QB Hit (IDP)', 'IDP'], idp_tkl_loss: ['Tackle for Loss (IDP)', 'IDP'],
};
function scoringLabel(key) {
  return SCORING_LABELS[key] || [key.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase()), 'Other'];
}
const ROSTER_LABELS = {
  QB: 'Quarterback', RB: 'Running Back', WR: 'Wide Receiver', TE: 'Tight End',
  FLEX: 'Flex (RB/WR/TE)', SUPER_FLEX: 'Superflex (QB/RB/WR/TE)', WRRB_FLEX: 'Flex (RB/WR)', REC_FLEX: 'Flex (WR/TE)',
  DEF: 'Team Defense/ST', K: 'Kicker', BN: 'Bench', IR: 'Injured Reserve', TAXI: 'Taxi Squad',
  DL: 'Defensive Line', LB: 'Linebacker', DB: 'Defensive Back', IDP_FLEX: 'IDP Flex',
};

async function renderRules() {
  const root = document.getElementById('tab-rules');
  const holder = el('div', { class: 'panel', 'data-file-no': 'FILE 05' }, [
    el('h2', { class: 'section-title' }, 'Inmate Handbook — League Rules'),
    el('p', { class: 'section-desc' }, 'Live from Sleeper league settings — roster construction and scoring.'),
    el('div', { id: 'rulesHolder' }, el('div', { class: 'status-msg' }, ['Reviewing the intake paperwork', el('span', { class: 'blink' }, '...')])),
  ]);
  root.appendChild(holder);
  try {
    const seasons = await loadSleeperHistory();
    const latest = seasons[seasons.length - 1];
    const h = document.getElementById('rulesHolder');
    h.innerHTML = '';
    if (!latest) {
      h.appendChild(el('div', { class: 'status-msg' }, 'Could not load league settings from Sleeper yet.'));
      return;
    }
    const league = latest.league;
    const settings = league.settings || {};
    const scoring = league.scoring_settings || {};
    const positions = league.roster_positions || [];

    // ---- League format stat cards ----
    h.appendChild(el('div', { class: 'stat-grid' }, [
      statCard(league.total_rosters || settings.num_teams || '—', 'Teams'),
      statCard(positions.length, 'Roster Spots'),
      statCard(settings.playoff_teams ?? '—', 'Playoff Teams'),
      statCard(settings.playoff_week_start ? `Wk ${settings.playoff_week_start}` : '—', 'Playoffs Start'),
      statCard((settings.type === 2) ? 'Dynasty' : (settings.type === 1 ? 'Keeper' : 'Redraft'), 'League Type'),
      statCard(scoring.rec ? `${scoring.rec} PPR` : (scoring.rec === 0 ? 'Standard' : '—'), 'Scoring Format'),
    ]));

    // ---- Roster composition ----
    const counts = {};
    positions.forEach(p => { counts[p] = (counts[p] || 0) + 1; });
    const rosterRows = Object.entries(counts).sort((a, b) => b[1] - a[1]);
    h.appendChild(el('h2', { class: 'section-title', style: 'font-size:18px;margin-top:4px' }, 'Roster Composition'));
    h.appendChild(el('p', { class: 'section-desc' }, `${positions.length} total roster spots per team.`));
    h.appendChild(el('div', { class: 'table-wrap' }, el('table', {}, [
      el('thead', {}, el('tr', {}, ['Slot', 'Position', 'Count'].map(x => el('th', {}, x)))),
      el('tbody', {}, rosterRows.map(([pos, count]) => el('tr', {}, [
        el('td', { class: 'owner-cell' }, pos),
        el('td', {}, ROSTER_LABELS[pos] || pos),
        el('td', { class: 'num-cell' }, String(count)),
      ]))),
    ])));

    // ---- Scoring settings, grouped ----
    h.appendChild(el('h2', { class: 'section-title', style: 'font-size:18px;margin-top:24px' }, 'Scoring Rules'));
    const grouped = {};
    Object.entries(scoring).forEach(([key, val]) => {
      const [label, category] = scoringLabel(key);
      (grouped[category] = grouped[category] || []).push({ label, val });
    });
    const categoryOrder = ['Passing', 'Rushing', 'Receiving', 'Misc Offense', 'Kicking', 'Defense/Special Teams', 'IDP', 'Other'];
    categoryOrder.forEach(cat => {
      if (!grouped[cat] || !grouped[cat].length) return;
      h.appendChild(el('h2', { class: 'section-title', style: 'font-size:14px;margin-top:16px;color:var(--brass)' }, cat));
      const rows = grouped[cat].sort((a, b) => a.label.localeCompare(b.label));
      h.appendChild(el('div', { class: 'table-wrap' }, el('table', {}, [
        el('tbody', {}, rows.map(r => el('tr', {}, [
          el('td', {}, r.label),
          el('td', { class: 'num-cell' }, (r.val > 0 ? '+' : '') + r.val),
        ]))),
      ])));
    });

    // ---- League operations ----
    h.appendChild(el('h2', { class: 'section-title', style: 'font-size:18px;margin-top:24px' }, 'League Operations'));
    const opsRows = [
      ['Waiver Type', settings.waiver_type === 2 ? 'FAAB Budget' : (settings.waiver_type === 1 ? 'Reverse Standings' : 'Rolling List')],
      ['FAAB Budget', settings.waiver_budget ? `$${settings.waiver_budget}` : '—'],
      ['Trade Deadline', settings.trade_deadline ? `Week ${settings.trade_deadline}` : 'None set'],
      ['Playoff Teams', settings.playoff_teams ?? '—'],
      ['Playoff Start Week', settings.playoff_week_start ?? '—'],
      ['Regular Season Length', settings.playoff_week_start ? `${settings.playoff_week_start - 1} weeks` : '—'],
    ];
    h.appendChild(el('div', { class: 'table-wrap' }, el('table', {}, [
      el('tbody', {}, opsRows.map(([label, val]) => el('tr', {}, [
        el('td', { class: 'owner-cell' }, label), el('td', {}, String(val)),
      ]))),
    ])));
  } catch (e) {
    const h = document.getElementById('rulesHolder');
    h.innerHTML = '';
    h.appendChild(el('div', { class: 'status-msg error' }, 'Could not load league rules from Sleeper right now.'));
  }
}

// ===========================================================
// TAB 7: HEAD TO HEAD
// ===========================================================
let h2hRecordsPromise = null;
function buildH2HRecords() {
  if (h2hRecordsPromise) return h2hRecordsPromise;
  h2hRecordsPromise = (async () => {
    const seasons = await loadSleeperHistory();
    const record = {}; // "A|B" -> {aWins, bWins, totalPoints, marginSum, meetings}
    const nameSet = new Set();
    for (const season of seasons) {
      const maxWeek = season.league.settings?.playoff_week_start ? season.league.settings.playoff_week_start - 1 : 14;
      const matchups = await loadMatchupsForSeason(season, Math.max(maxWeek, 14));
      matchups.forEach(week => {
        const byMatch = {};
        (week || []).forEach(entry => {
          if (!entry.matchup_id) return;
          (byMatch[entry.matchup_id] = byMatch[entry.matchup_id] || []).push(entry);
        });
        Object.values(byMatch).forEach(pair => {
          if (pair.length !== 2) return;
          const [a, b] = pair;
          const nameA = canonicalOwnerNameForRoster(a.roster_id, season);
          const nameB = canonicalOwnerNameForRoster(b.roster_id, season);
          nameSet.add(nameA); nameSet.add(nameB);
          if (typeof a.points !== 'number' || typeof b.points !== 'number') return;
          const key = [nameA, nameB].sort().join('|');
          record[key] = record[key] || { [nameA]: 0, [nameB]: 0, totalPoints: 0, marginSum: 0, meetings: 0 };
          record[key][nameA] = record[key][nameA] || 0;
          record[key][nameB] = record[key][nameB] || 0;
          if (a.points > b.points) record[key][nameA]++;
          else if (b.points > a.points) record[key][nameB]++;
          record[key].totalPoints += a.points + b.points;
          record[key].marginSum += Math.abs(a.points - b.points);
          record[key].meetings += 1;
        });
      });
    }
    return { record, names: Array.from(nameSet).sort() };
  })();
  h2hRecordsPromise.catch(() => { h2hRecordsPromise = null; });
  return h2hRecordsPromise;
}

async function renderH2H() {
  const root = document.getElementById('tab-h2h');
  const panel = el('div', { class: 'panel', 'data-file-no': 'FILE 07' }, [
    el('h2', { class: 'section-title' }, 'Head-to-Head Records'),
    el('p', { class: 'section-desc' }, 'Computed from Sleeper matchup data (Sleeper-era seasons only — earlier NFL.com seasons did not export matchup-level detail). Win-loss grid below; combined scoring and average margin per pairing further down.'),
    el('div', { id: 'h2hHolder' }, el('div', { class: 'status-msg' }, ['Cross-referencing the rap sheets', el('span', { class: 'blink' }, '...')])),
  ]);
  root.appendChild(panel);
  try {
    const h = document.getElementById('h2hHolder');
    h.innerHTML = '';
    const { record, names } = await buildH2HRecords();
    if (!names.length) {
      h.appendChild(el('div', { class: 'status-msg' }, 'No matchup data available yet.'));
      return;
    }
    const table = el('table', {}, [
      el('thead', {}, el('tr', {}, [el('th', {}, '')].concat(names.map(n => el('th', {}, n))))),
      el('tbody', {}, names.map(rowName => el('tr', {}, [el('td', { class: 'owner-cell' }, rowName)].
        concat(names.map(colName => {
          if (rowName === colName) return el('td', { class: 'num-cell' }, '—');
          const key = [rowName, colName].sort().join('|');
          const rec = record[key];
          if (!rec) return el('td', { class: 'num-cell' }, '—');
          return el('td', { class: 'num-cell' }, `${rec[rowName] || 0}-${rec[colName] || 0}`);
        }))
      ))),
    ]);
    h.appendChild(el('p', {}, el('em', {}, 'Reading the grid: row vs. column, row\u2019s win-loss record.')));
    h.appendChild(el('div', { class: 'table-wrap' }, table));

    h.appendChild(el('h2', { class: 'section-title', style: 'font-size:16px;margin-top:28px' }, 'Combined Scoring by Pairing'));
    h.appendChild(el('p', { class: 'section-desc' }, 'Every combined point scored and the average margin of victory, per matchup pairing. Click a column header to sort.'));
    const pairRows = Object.entries(record).map(([key, rec]) => {
      const [nameA, nameB] = key.split('|');
      return {
        nameA, nameB,
        winsA: rec[nameA] || 0, winsB: rec[nameB] || 0,
        totalPoints: rec.totalPoints, avgMargin: rec.meetings ? rec.marginSum / rec.meetings : 0,
        meetings: rec.meetings,
      };
    }).sort((a, b) => b.totalPoints - a.totalPoints);
    const pairTable = el('table', {}, [
      el('thead', {}, el('tr', {}, [
        th('Pairing', 'pairing', 'str'), th('Meetings', 'meetings'), th('Record', 'record', 'str'),
        th('Combined Points', 'totalPoints'), th('Avg Margin', 'avgMargin'),
      ])),
      el('tbody', {}, pairRows.map(r => {
        const tr = el('tr', {}, [
          el('td', { class: 'owner-cell' }, `${r.nameA} vs ${r.nameB}`),
          el('td', { class: 'num-cell' }, String(r.meetings)),
          el('td', {}, `${r.winsA}-${r.winsB}`),
          el('td', { class: 'num-cell' }, fmt(r.totalPoints)),
          el('td', { class: 'num-cell' }, fmt(r.avgMargin)),
        ]);
        tr.dataset.pairing = `${r.nameA} vs ${r.nameB}`; tr.dataset.meetings = r.meetings;
        tr.dataset.record = r.winsA; tr.dataset.totalPoints = r.totalPoints; tr.dataset.avgMargin = r.avgMargin;
        return tr;
      })),
    ]);
    h.appendChild(el('div', { class: 'table-wrap' }, pairTable));
    makeSortable(pairTable);
  } catch (e) {
    document.getElementById('h2hHolder').innerHTML = '';
    document.getElementById('h2hHolder').appendChild(el('div', { class: 'status-msg error' }, 'Could not compute head-to-head records right now.'));
  }
}

// ===========================================================
// TAB 8: RECORDS BOOK
// ===========================================================
async function renderRecords() {
  const root = document.getElementById('tab-records');
  const panel = el('div', { class: 'panel', 'data-file-no': 'FILE 08' }, [
    el('h2', { class: 'section-title' }, 'The Records Book'),
    el('p', { class: 'section-desc' }, 'Highest and lowest weekly scores across Sleeper-era seasons, with who they played that week.'),
    el('div', { id: 'recordsHolder' }, el('div', { class: 'status-msg' }, ['Digging through the archive', el('span', { class: 'blink' }, '...')])),
  ]);
  root.appendChild(panel);
  try {
    await ensureLiveSeasonMerged();
    const seasons = await loadSleeperHistory();
    const h = document.getElementById('recordsHolder');
    h.innerHTML = '';
    const playerDirPromise = getPlayerDirectory();
    const weeklyScores = [];
    const allMargins = [];
    const gameLog = {};
    let topPlayerPerf = null;
    for (const season of seasons) {
      const matchups = await loadMatchupsForSeason(season, 17);
      matchups.forEach((week, wi) => {
        const byMatch = {};
        (week || []).forEach(entry => {
          if (entry.matchup_id === null || entry.matchup_id === undefined) return;
          (byMatch[entry.matchup_id] = byMatch[entry.matchup_id] || []).push(entry);
        });
        Object.values(byMatch).forEach(pair => {
          if (pair.length !== 2) return;
          const [a, b] = pair;
          if (typeof a.points !== 'number' || typeof b.points !== 'number') return;
          [[a, b], [b, a]].forEach(([mine, theirs]) => {
            if (mine.points <= 0) return;
            const ownerName = canonicalOwnerNameForRoster(mine.roster_id, season);
            const result = mine.points > theirs.points ? 'W' : (mine.points < theirs.points ? 'L' : 'T');
            weeklyScores.push({
              owner: ownerName, points: mine.points,
              opponent: canonicalOwnerNameForRoster(theirs.roster_id, season), opponentPoints: theirs.points,
              result, week: wi + 1, season: season.league.season,
            });
            (gameLog[ownerName] = gameLog[ownerName] || []).push({ result, week: wi + 1, season: season.league.season });
          });
          const margin = Math.abs(a.points - b.points);
          const winner = a.points > b.points ? a : b, loser = a.points > b.points ? b : a;
          allMargins.push({
            margin, week: wi + 1, season: season.league.season,
            winner: canonicalOwnerNameForRoster(winner.roster_id, season), winnerPts: winner.points,
            loser: canonicalOwnerNameForRoster(loser.roster_id, season), loserPts: loser.points,
          });
          [a, b].forEach(entry => {
            Object.entries(entry.players_points || {}).forEach(([pid, pts]) => {
              if (typeof pts === 'number' && (!topPlayerPerf || pts > topPlayerPerf.points)) {
                topPlayerPerf = { pid, points: pts, owner: canonicalOwnerNameForRoster(entry.roster_id, season), week: wi + 1, season: season.league.season };
              }
            });
          });
        });
      });
    }
    weeklyScores.sort((a, b) => b.points - a.points);
    const top10 = weeklyScores.slice(0, 10);
    const bottom10 = [...weeklyScores].sort((a, b) => a.points - b.points).slice(0, 10);
    const wins = weeklyScores.filter(r => r.result === 'W');
    const losses = weeklyScores.filter(r => r.result === 'L');
    const lowestWin = wins.length ? [...wins].sort((a, b) => a.points - b.points)[0] : null;
    const highestLoss = losses.length ? [...losses].sort((a, b) => b.points - a.points)[0] : null;
    const biggestBlowout = allMargins.length ? [...allMargins].sort((a, b) => b.margin - a.margin)[0] : null;
    const closestGame = allMargins.length ? [...allMargins].sort((a, b) => a.margin - b.margin)[0] : null;

    let bestWinStreak = null, bestLossStreak = null;
    Object.entries(gameLog).forEach(([owner, games]) => {
      let curType = null, curLen = 0;
      games.forEach(g => {
        curLen = (g.result === curType) ? curLen + 1 : 1;
        curType = g.result;
        if (curType === 'W' && (!bestWinStreak || curLen > bestWinStreak.length)) bestWinStreak = { owner, length: curLen, week: g.week, season: g.season };
        if (curType === 'L' && (!bestLossStreak || curLen > bestLossStreak.length)) bestLossStreak = { owner, length: curLen, week: g.week, season: g.season };
      });
    });

    let mostSeasonPts = null, fewestSeasonPts = null;
    Object.entries(SEASON_DATA).forEach(([year, data]) => {
      Object.entries(data).forEach(([owner, s]) => {
        if (typeof s.pf !== 'number' || !s.pf || (s.wins || 0) + (s.losses || 0) === 0) return;
        if (!mostSeasonPts || s.pf > mostSeasonPts.pf) mostSeasonPts = { owner, year, pf: s.pf };
        if (!fewestSeasonPts || s.pf < fewestSeasonPts.pf) fewestSeasonPts = { owner, year, pf: s.pf };
      });
    });

    const playerDir = await playerDirPromise;

    h.appendChild(el('h2', { class: 'section-title', style: 'font-size:16px' }, 'Highest Single-Week Scores'));
    h.appendChild(recordsTable(top10));
    h.appendChild(el('h2', { class: 'section-title', style: 'font-size:16px;margin-top:24px' }, 'Lowest Single-Week Scores'));
    h.appendChild(recordsTable(bottom10));

    h.appendChild(el('h2', { class: 'section-title', style: 'font-size:16px;margin-top:24px' }, 'More Records'));
    const cards = [];
    if (topPlayerPerf) cards.push(statCard(`${playerLabel(playerDir, topPlayerPerf.pid)} — ${fmt(topPlayerPerf.points)}`, `Best Individual Player Week — ${topPlayerPerf.owner}, Wk ${topPlayerPerf.week} ${topPlayerPerf.season}`, true));
    if (lowestWin) cards.push(statCard(`${lowestWin.owner} (${fmt(lowestWin.points)})`, `Lowest Score in a Win — vs ${lowestWin.opponent} (${fmt(lowestWin.opponentPoints)}), Wk ${lowestWin.week} ${lowestWin.season}`, true));
    if (highestLoss) cards.push(statCard(`${highestLoss.owner} (${fmt(highestLoss.points)})`, `Highest Score in a Loss — vs ${highestLoss.opponent} (${fmt(highestLoss.opponentPoints)}), Wk ${highestLoss.week} ${highestLoss.season}`, true));
    if (biggestBlowout) cards.push(statCard(`${biggestBlowout.winner} d. ${biggestBlowout.loser} by ${fmt(biggestBlowout.margin)}`, `Biggest Blowout — Wk ${biggestBlowout.week} ${biggestBlowout.season}`, true));
    if (closestGame) cards.push(statCard(`${closestGame.winner} d. ${closestGame.loser} by ${fmt(closestGame.margin)}`, `Closest Game — Wk ${closestGame.week} ${closestGame.season}`, true));
    if (bestWinStreak) cards.push(statCard(`${bestWinStreak.owner} — ${bestWinStreak.length} games`, `Longest Win Streak — through Wk ${bestWinStreak.week} ${bestWinStreak.season}`, true));
    if (bestLossStreak) cards.push(statCard(`${bestLossStreak.owner} — ${bestLossStreak.length} games`, `Longest Losing Streak — through Wk ${bestLossStreak.week} ${bestLossStreak.season}`, true));
    if (mostSeasonPts) cards.push(statCard(`${mostSeasonPts.owner} (${fmt(mostSeasonPts.pf)})`, `Most Points in a Season — ${mostSeasonPts.year}`, true));
    if (fewestSeasonPts) cards.push(statCard(`${fewestSeasonPts.owner} (${fmt(fewestSeasonPts.pf)})`, `Fewest Points in a Season — ${fewestSeasonPts.year}`, true));
    if (cards.length) h.appendChild(el('div', { class: 'stat-grid' }, cards));
  } catch (e) {
    document.getElementById('recordsHolder').innerHTML = '';
    document.getElementById('recordsHolder').appendChild(el('div', { class: 'status-msg error' }, 'Could not load records right now.'));
  }
}
function recordsTable(rows) {
  const hasOpponent = rows.some(r => r.opponent);
  const headers = hasOpponent
    ? ['#', 'Inmate', 'Points', 'Opponent', 'Result', 'Week', 'Season']
    : ['#', 'Inmate', 'Points', 'Week', 'Season'];
  return el('div', { class: 'table-wrap' }, el('table', {}, [
    el('thead', {}, el('tr', {}, headers.map(x => el('th', {}, x)))),
    el('tbody', {}, rows.map((r, i) => {
      const cells = [
        el('td', {}, String(i + 1)), el('td', { class: 'owner-cell' }, r.owner),
        el('td', { class: 'num-cell' }, fmt(r.points)),
      ];
      if (hasOpponent) {
        cells.push(
          el('td', {}, `${r.opponent} (${fmt(r.opponentPoints)})`),
          el('td', {}, r.result === 'W' ? el('span', { class: 'pill pill-gold' }, 'W') : r.result === 'L' ? el('span', { class: 'pill pill-rust' }, 'L') : '—'),
        );
      }
      cells.push(el('td', {}, String(r.week)), el('td', {}, String(r.season)));
      return el('tr', {}, cells);
    })),
  ]));
}

// ---------- DRAFT MANAGER ANALYSIS ----------
// Rounds 1-3 count as "early"; the last 3 rounds of that year's draft count
// as "late" (roster/round counts vary by season, so this is relative to
// each draft rather than a fixed round number). Middle rounds count as
// neither, so the early/late comparison isn't diluted by average picks.
function draftRoundTier(round, maxRound) {
  if (round <= 3) return 'early';
  if (round > maxRound - 3) return 'late';
  return 'mid';
}
async function buildDraftValueLeaderboard(draftSeasons) {
  const byManager = {};
  for (const season of draftSeasons) {
    let stats;
    try { stats = await buildPlayerSeasonStats(season); } catch (e) { continue; }
    const maxRound = Math.max(...season.picks.map(p => p.round));
    season.picks.forEach(p => {
      const tier = draftRoundTier(p.round, maxRound);
      if (tier === 'mid') return;
      const manager = canonicalOwnerNameForRoster(p.roster_id, season);
      const rec = byManager[manager] = byManager[manager] || { earlyPicks: 0, earlySum: 0, latePicks: 0, lateSum: 0 };
      const contribution = stats[p.player_id] ? stats[p.player_id].pointsInWins : 0;
      if (tier === 'early') { rec.earlyPicks++; rec.earlySum += contribution; }
      else { rec.latePicks++; rec.lateSum += contribution; }
    });
  }
  return Object.entries(byManager).map(([manager, r]) => ({
    manager,
    earlyPicks: r.earlyPicks, earlyAvg: r.earlyPicks ? r.earlySum / r.earlyPicks : null,
    latePicks: r.latePicks, lateAvg: r.latePicks ? r.lateSum / r.latePicks : null,
  }));
}
function renderDraftValueLeaderboardLists(rows) {
  const early = rows.filter(r => r.earlyPicks >= 2 && r.earlyAvg !== null).sort((a, b) => b.earlyAvg - a.earlyAvg);
  const late = rows.filter(r => r.latePicks >= 2 && r.lateAvg !== null).sort((a, b) => b.lateAvg - a.lateAvg);
  const rankedList = (items, key) => el('div', { class: 'era-list' }, items.map((r, i) => el('div', { class: 'era-row' + (i === 0 ? ' champion-row' : '') }, [
    el('span', { class: 'yr' }, `#${i + 1}`),
    el('span', { class: 'who' }, r.manager),
    el('span', { class: 'rec' }, `${fmt(r[key])} avg pts-in-wins`),
  ])));
  return el('div', { style: 'display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:24px;' }, [
    el('div', {}, [el('h2', { class: 'section-title', style: 'font-size:14px;color:var(--brass)' }, '🥇 Best Early Drafters (Rd 1-3)'), rankedList(early, 'earlyAvg')]),
    el('div', {}, [el('h2', { class: 'section-title', style: 'font-size:14px;color:var(--brass)' }, '🌱 Best Late Drafters (Last 3 Rd)'), rankedList(late, 'lateAvg')]),
  ]);
}

// ---------- DRAFT POSITION VS. FINISH ----------
async function collectDraftVsFinish(draftSeasons) {
  const points = [];
  draftSeasons.forEach(season => {
    const round1 = season.picks.filter(p => p.round === 1);
    if (!round1.length) return;
    const standings = season.rosters.map(r => {
      const s = r.settings || {};
      return { rosterId: r.roster_id, wins: s.wins || 0, pf: (s.fpts || 0) + (s.fpts_decimal || 0) / 100 };
    }).sort((a, b) => b.wins - a.wins || b.pf - a.pf);
    const finishByRoster = {};
    standings.forEach((s, i) => { finishByRoster[s.rosterId] = i + 1; });
    round1.forEach(p => {
      const finish = finishByRoster[p.roster_id];
      if (!finish) return;
      const manager = canonicalOwnerNameForRoster(p.roster_id, season);
      points.push({ season: season.league.season, manager, draftPos: p.pick_no, finish });
    });
  });
  return points;
}
function pearsonCorrelation(points, xKey, yKey) {
  const n = points.length;
  if (n < 2) return null;
  const xs = points.map(p => p[xKey]), ys = points.map(p => p[yKey]);
  const mean = arr => arr.reduce((a, b) => a + b, 0) / arr.length;
  const mx = mean(xs), my = mean(ys);
  let num = 0, dx2 = 0, dy2 = 0;
  for (let i = 0; i < n; i++) { const dx = xs[i] - mx, dy = ys[i] - my; num += dx * dy; dx2 += dx * dx; dy2 += dy * dy; }
  const denom = Math.sqrt(dx2 * dy2);
  return denom === 0 ? 0 : num / denom;
}
function computePositionalFinishRows(points) {
  const byPos = {};
  points.forEach(p => { (byPos[p.draftPos] = byPos[p.draftPos] || []).push(p.finish); });
  return Object.entries(byPos).map(([pos, finishes]) => ({
    draftPos: Number(pos),
    avgFinish: finishes.reduce((a, b) => a + b, 0) / finishes.length,
    count: finishes.length,
  })).sort((a, b) => a.draftPos - b.draftPos);
}
function positionalFinishChartSVG(rows) {
  const w = Math.max(380, rows.length * 46), h = 220, pad = 40;
  const maxFinish = Math.max(...rows.map(r => r.avgFinish), 1);
  const midpoint = (maxFinish + 1) / 2;
  const slot = (w - 2 * pad) / rows.length;
  const barWidth = Math.min(slot * 0.6, 34);
  let bars = '';
  rows.forEach((r, i) => {
    const x = pad + i * slot + (slot - barWidth) / 2;
    const barH = (r.avgFinish / maxFinish) * (h - 2 * pad);
    const y = (h - pad) - barH;
    const color = r.avgFinish <= midpoint ? '#bfc1c2' : '#cc1d00';
    bars += `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barWidth.toFixed(1)}" height="${barH.toFixed(1)}" fill="${color}"><title>Pick #${r.draftPos}: avg finish ${r.avgFinish.toFixed(1)} across ${r.count} draft${r.count === 1 ? '' : 's'}</title></rect>`;
    bars += `<text x="${(x + barWidth / 2).toFixed(1)}" y="${h - pad + 16}" fill="#a9a6bb" font-size="10" text-anchor="middle" font-family="IBM Plex Mono, monospace">${r.draftPos}</text>`;
    bars += `<text x="${(x + barWidth / 2).toFixed(1)}" y="${(y - 5).toFixed(1)}" fill="#f2efe9" font-size="10" text-anchor="middle" font-family="IBM Plex Mono, monospace">${r.avgFinish.toFixed(1)}</text>`;
  });
  const baseline = `<line x1="${pad}" y1="${h - pad}" x2="${w - pad}" y2="${h - pad}" stroke="#454363" stroke-width="1"/>`;
  const label = `<text x="${w / 2}" y="${h - 8}" fill="#a9a6bb" font-size="11" text-anchor="middle" font-family="IBM Plex Mono, monospace">Draft Position (Round 1 pick #)</text>`;
  return `<svg viewBox="0 0 ${w} ${h}" style="width:100%;max-width:${w}px;display:block;margin:0 auto;">${baseline}${bars}${label}</svg>`;
}
async function renderDraftManagerAnalysis(draftSeasons, holder) {
  holder.innerHTML = '';
  holder.appendChild(el('div', { class: 'status-msg' }, ['Cross-referencing every draft on file', el('span', { class: 'blink' }, '...')]));
  try {
    const leaderboardRows = await buildDraftValueLeaderboard(draftSeasons);
    const points = await collectDraftVsFinish(draftSeasons);
    holder.innerHTML = '';

    holder.appendChild(el('h2', { class: 'section-title', style: 'font-size:18px;margin-top:8px' }, 'Draft Value Leaderboard'));
    holder.appendChild(el('p', { class: 'section-desc' }, 'Early-round picks are rounds 1-3; late-round picks are the last 3 rounds of that year’s draft. "Avg pts-in-wins" is how many fantasy points that pick’s player scored, on average, in games the manager’s team actually won — across every Sleeper-era draft on record.'));
    holder.appendChild(renderDraftValueLeaderboardLists(leaderboardRows));

    holder.appendChild(el('h2', { class: 'section-title', style: 'font-size:18px;margin-top:28px' }, 'Average Finish by Draft Position'));
    const posRows = computePositionalFinishRows(points);
    const r = pearsonCorrelation(points, 'draftPos', 'finish');
    let interp = 'Not enough data yet to say.';
    if (r !== null) {
      const strength = Math.abs(r) < 0.15 ? 'little to no' : Math.abs(r) < 0.4 ? 'a weak' : Math.abs(r) < 0.7 ? 'a moderate' : 'a strong';
      const direction = r >= 0
        ? 'early picks tend to finish better and late picks tend to finish worse'
        : 'early picks tend to finish worse and late picks tend to finish better';
      const rStr = r.toFixed(2) === '-0.00' ? '0.00' : r.toFixed(2);
      interp = `Overall correlation: ${rStr} (${strength} relationship) — ${direction}.`;
    }
    holder.appendChild(el('p', { class: 'section-desc' }, `Where a manager drafted in round 1 vs. their average final standing that season, across every Sleeper-era draft. Lower bar = better average finish. ${interp}`));
    holder.appendChild(el('div', { html: positionalFinishChartSVG(posRows) }));
  } catch (e) {
    holder.innerHTML = '';
    holder.appendChild(el('div', { class: 'status-msg error' }, 'Could not compute draft analysis right now.'));
  }
}

// ===========================================================
// TAB 6: DRAFT (current board + browsable past drafts + pick analysis)
// ===========================================================
async function renderDraft() {
  const root = document.getElementById('tab-draft');
  const panel = el('div', { class: 'panel', 'data-file-no': 'FILE 06' }, [
    el('h2', { class: 'section-title' }, 'Draft'),
    el('p', { class: 'section-desc' }, 'Current year\u2019s draft board, plus every browsable past Sleeper-era draft. Pick slot alongside the manager\u2019s eventual season record shows value returned per pick.'),
    el('div', { id: 'draftHolder' }, el('div', { class: 'status-msg' }, ['Reviewing the intake photos', el('span', { class: 'blink' }, '...')])),
  ]);
  root.appendChild(panel);
  try {
    const seasons = await loadSleeperHistory();
    const h = document.getElementById('draftHolder');
    h.innerHTML = '';
    const draftSeasons = seasons.filter(s => s.draft && s.picks && s.picks.length);
    if (!draftSeasons.length) {
      h.appendChild(el('div', { class: 'status-msg' }, 'No draft data available yet from Sleeper for this league.'));
      return;
    }
    const select = el('select', {}, draftSeasons.map(s => el('option', { value: s.league.season }, s.league.season)));
    const tableHolder = el('div');
    const boardHint = el('span', { class: 'hint' }, 'click to collapse');
    const boardDetails = el('details', { class: 'collapsible-board', open: 'open' }, [
      el('summary', {}, ['Draft Board', boardHint]),
      el('div', { class: 'control-row' }, [el('label', {}, 'Season:'), select]),
      tableHolder,
    ]);
    boardDetails.addEventListener('toggle', () => {
      boardHint.textContent = boardDetails.open ? 'click to collapse' : 'click to expand';
    });
    h.appendChild(boardDetails);

    async function renderForSeason(seasonYear) {
      const season = draftSeasons.find(s => s.league.season === seasonYear);
      tableHolder.innerHTML = '';
      tableHolder.appendChild(el('div', { class: 'status-msg' }, ['Pulling each player’s box scores', el('span', { class: 'blink' }, '...')]));
      let playerStats = {};
      try { playerStats = await buildPlayerSeasonStats(season); } catch (e) { /* fall back to draft-slot-only view */ }
      tableHolder.innerHTML = '';
      const rows = season.picks.sort((a, b) => a.pick_no - b.pick_no).map(p => {
        const owner = rosterOwnerName(p.roster_id, season);
        const roster = season.rosters.find(r => r.roster_id === p.roster_id);
        const finishWins = roster ? (roster.settings?.wins || 0) : null;
        const player = p.metadata ? `${p.metadata.first_name || ''} ${p.metadata.last_name || ''} (${p.metadata.team || 'FA'})` : p.player_id;
        const pos = p.metadata ? p.metadata.position : '';
        const stats = playerStats[p.player_id];
        return { pick: p.pick_no, round: p.round, owner, player, pos, finishWins, stats };
      });
      const table = el('table', {}, [
        el('thead', {}, el('tr', {}, ['Pick', 'Rd', 'Manager', 'Player', 'Pos', 'Season Pts', 'Starts', 'Starts in Wins', 'Manager Season Wins'].map(x => el('th', {}, x)))),
        el('tbody', {}, rows.map(r => el('tr', {}, [
          el('td', {}, String(r.pick)), el('td', {}, String(r.round)), el('td', { class: 'owner-cell' }, r.owner),
          el('td', {}, r.player), el('td', {}, r.pos || '—'),
          el('td', { class: 'num-cell' }, r.stats ? fmt(r.stats.points) : '—'),
          el('td', { class: 'num-cell' }, r.stats ? String(r.stats.starts) : '—'),
          el('td', { class: 'num-cell' }, r.stats ? String(r.stats.startsInWins) : '—'),
          el('td', { class: 'num-cell' }, r.finishWins === null ? '—' : String(r.finishWins)),
        ]))),
      ]);
      tableHolder.appendChild(el('div', { class: 'table-wrap' }, table));
      tableHolder.appendChild(el('p', { class: 'section-desc' }, '"Season Pts" is the player\u2019s total fantasy points under this league\u2019s own scoring that season. "Starts" counts weeks they were in their manager\u2019s starting lineup; "Starts in Wins" counts how many of those starts came in a game that manager won. "Manager Season Wins" is separate \u2014 the drafting manager\u2019s overall record that year, regardless of this specific player.'));
    }
    select.addEventListener('change', () => renderForSeason(select.value));
    select.value = draftSeasons[draftSeasons.length - 1].league.season;
    renderForSeason(select.value);

    h.appendChild(el('h2', { class: 'section-title', style: 'font-size:18px;margin-top:28px' }, 'Manager Draft Analysis'));
    h.appendChild(el('p', { class: 'section-desc' }, 'Aggregated across every Sleeper-era draft on record — not just the season selected above.'));
    const analysisHolder = el('div');
    h.appendChild(analysisHolder);
    renderDraftManagerAnalysis(draftSeasons, analysisHolder);
  } catch (e) {
    document.getElementById('draftHolder').innerHTML = '';
    document.getElementById('draftHolder').appendChild(el('div', { class: 'status-msg error' }, 'Could not load draft data right now.'));
  }
}

// ===========================================================
// TAB 9: TEAM / INMATE PAGES
// ===========================================================
// Sleeper avatar thumbnail for a canonical owner, from whichever season's
// /users response is most recent for their account. Past players with no
// Sleeper account (not in MANAGER_MAP) get null and keep the letter tile.
async function getOwnerAvatarUrl(owner) {
  const ids = MANAGER_MAP[owner];
  if (!ids || !ids.length) return null;
  try {
    const seasons = await loadSleeperHistory();
    for (let i = seasons.length - 1; i >= 0; i--) {
      const user = seasons[i].users.find(u => ids.includes(u.user_id));
      if (user && user.avatar) return `https://sleepercdn.com/avatars/thumbs/${user.avatar}`;
    }
  } catch (e) { /* fall back to letter tile */ }
  return null;
}

async function renderTeams() {
  const root = document.getElementById('tab-teams');
  const gridPanel = el('div', { class: 'panel', 'data-file-no': 'FILE 09' }, [
    el('h2', { class: 'section-title' }, 'Inmate Roster'),
    el('p', { class: 'section-desc' }, 'Select an inmate to view their full case file.'),
  ]);
  const grid = el('div', { class: 'mug-grid' });
  const liveAlltime = await getLiveAlltime();
  const sorted = [...liveAlltime].sort((a, b) => b.wins - a.wins);
  sorted.forEach((o, i) => {
    const photo = el('div', { class: 'mug-photo' }, [el('div', { class: 'height-lines' }), o.owner.charAt(0)]);
    const card = el('div', { class: 'mug-card' }, [
      photo,
      el('div', { class: 'mug-name' }, o.owner),
      el('div', { class: 'mug-sub' }, `# ${String(i + 1).padStart(3, '0')}`),
    ]);
    card.addEventListener('click', () => renderTeamDetail(o.owner));
    grid.appendChild(card);
    getOwnerAvatarUrl(o.owner).then(url => {
      if (!url) return;
      const img = el('img', { src: url, alt: `${o.owner} avatar` });
      img.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;object-fit:cover;z-index:1;';
      img.addEventListener('error', () => img.remove());
      photo.appendChild(img);
    });
  });
  gridPanel.appendChild(grid);
  root.appendChild(gridPanel);
  root.appendChild(el('div', { id: 'teamDetailHolder' }));
}
function seasonBarChartSVG(history) {
  const w = Math.max(360, history.length * 46), h = 200, pad = 32;
  const maxWins = Math.max(...history.map(r => r.wins || 0), 1);
  const slot = (w - 2 * pad) / history.length;
  const barWidth = Math.min(slot * 0.6, 34);
  let bars = '';
  history.forEach((r, i) => {
    const x = pad + i * slot + (slot - barWidth) / 2;
    const barH = ((r.wins || 0) / maxWins) * (h - 2 * pad);
    const y = h - pad - barH;
    const color = r.overall_winner ? '#bfc1c2' : '#ff751f';
    bars += `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barWidth.toFixed(1)}" height="${barH.toFixed(1)}" fill="${color}"><title>${r.year}: ${fmtInt(r.wins)}-${fmtInt(r.losses)}${r.overall_winner ? ' — Champion' : ''}</title></rect>`;
    bars += `<text x="${(x + barWidth / 2).toFixed(1)}" y="${h - pad + 16}" fill="#a9a6bb" font-size="10" text-anchor="middle" font-family="IBM Plex Mono, monospace">'${String(r.year).slice(2)}</text>`;
    bars += `<text x="${(x + barWidth / 2).toFixed(1)}" y="${(y - 5).toFixed(1)}" fill="#f2efe9" font-size="10" text-anchor="middle" font-family="IBM Plex Mono, monospace">${fmtInt(r.wins)}</text>`;
  });
  const baseline = `<line x1="${pad}" y1="${h - pad}" x2="${w - pad}" y2="${h - pad}" stroke="#454363" stroke-width="1"/>`;
  return `<svg viewBox="0 0 ${w} ${h}" style="width:100%;max-width:${w}px;display:block;">${baseline}${bars}</svg>`;
}

async function renderTeamDetail(owner) {
  const holder = document.getElementById('teamDetailHolder');
  holder.innerHTML = '';
  if (!ALLTIME.find(x => x.owner === owner)) return;
  holder.appendChild(el('div', { class: 'status-msg' }, ['Pulling the case file', el('span', { class: 'blink' }, '...')]));
  const liveAlltime = await getLiveAlltime();
  const o = liveAlltime.find(x => x.owner === owner);
  holder.innerHTML = '';

  const years = Object.keys(SEASON_DATA).sort();
  const history = years.map(y => ({ year: y, ...(SEASON_DATA[y][owner] || {}) })).filter(r => r.wins !== undefined);

  const panel = el('div', { class: 'panel', 'data-file-no': `CASE #${owner.toUpperCase()}` });
  const backBtn = el('button', { class: 'back-link' }, '\u2190 Back to Cell Block');
  backBtn.addEventListener('click', () => { holder.innerHTML = ''; window.scrollTo({ top: document.getElementById('tab-teams').offsetTop - 80, behavior: 'smooth' }); });
  panel.appendChild(backBtn);
  panel.appendChild(el('h2', { class: 'section-title' }, owner));
  panel.appendChild(el('div', { class: 'stat-grid' }, [
    statCard(fmtInt(o.seasons), 'Seasons'),
    statCard(`${fmtInt(o.wins)}-${fmtInt(o.losses)}`, 'Career Record'),
    statCard(o.overall_winner, 'Championships'),
    statCard(o.league_winner, 'Reg. Season Titles'),
    statCard(o.scoring_titles, 'Scoring Titles'),
    statCard(`${fmtInt(o.playoff_wins)}-${fmtInt(o.playoff_losses)}`, 'Playoff Record'),
    statCard(fmt(o.pf, 0), 'Career Points For'),
    statCard(fmt(o.pa, 0), 'Career Points Against'),
  ]));

  const table = el('table', {}, [
    el('thead', {}, el('tr', {}, ['Season', 'W', 'L', 'PF', 'PA', 'Playoffs', 'Finish', 'Honors'].map(x => el('th', (x === 'PF' || x === 'PA') ? { style: 'text-align:center;' } : {}, x)))),
    el('tbody', {}, history.map(r => {
      const honors = [];
      if (r.overall_winner) honors.push(honorBadge('🏆', 'League Champion'));
      if (r.league_winner) honors.push(honorBadge('📋', 'Best Regular-Season Record'));
      if (r.scoring_title) honors.push(honorBadge('📈', 'Highest-Scoring Team'));
      return el('tr', {}, [
        el('td', { class: 'owner-cell' }, r.year), el('td', {}, fmtInt(r.wins)), el('td', {}, fmtInt(r.losses)),
        el('td', { class: 'num-cell', style: 'text-align:center;' }, fmt(r.pf)),
        el('td', { class: 'num-cell', style: 'text-align:center;' }, fmt(r.pa)),
        el('td', {}, (typeof r.playoff_wins === 'number') ? `${fmtInt(r.playoff_wins)}-${fmtInt(r.playoff_losses)}` : '—'),
        el('td', {}, r.finish ? ordinal(r.finish) : '—'),
        el('td', {}, honors.length ? honors : '—'),
      ]);
    })),
  ]);
  panel.appendChild(el('h2', { class: 'section-title', style: 'font-size:16px;margin-top:10px' }, 'Season-by-Season'));
  if (history.length) panel.appendChild(el('div', { html: seasonBarChartSVG(history) }));
  panel.appendChild(el('div', { class: 'table-wrap' }, table));

  panel.appendChild(el('h2', { class: 'section-title', style: 'font-size:16px;margin-top:24px' }, 'Head-to-Head'));
  const h2hHolder = el('div', {}, el('div', { class: 'status-msg' }, ['Cross-referencing the rap sheets', el('span', { class: 'blink' }, '...')]));
  panel.appendChild(h2hHolder);

  panel.appendChild(el('h2', { class: 'section-title', style: 'font-size:16px;margin-top:24px' }, 'Draft History'));
  const draftHolder = el('div', {}, el('div', { class: 'status-msg' }, ['Pulling every draft card on file', el('span', { class: 'blink' }, '...')]));
  panel.appendChild(draftHolder);

  holder.appendChild(panel);
  holder.scrollIntoView({ behavior: 'smooth', block: 'start' });

  try {
    const { record, names } = await buildH2HRecords();
    h2hHolder.innerHTML = '';
    const opponents = names.filter(n => n !== owner);
    if (!opponents.length) {
      h2hHolder.appendChild(el('div', { class: 'status-msg' }, 'No Sleeper-era matchup data available yet.'));
    } else {
      const h2hTable = el('table', {}, [
        el('thead', {}, el('tr', {}, ['Opponent', 'Record', 'Meetings', 'Combined Points', 'Avg Margin'].map(x => el('th', {}, x)))),
        el('tbody', {}, opponents.map(opp => {
          const key = [owner, opp].sort().join('|');
          const rec = record[key];
          if (!rec) return el('tr', {}, [el('td', { class: 'owner-cell' }, opp), el('td', {}, '—'), el('td', {}, '—'), el('td', {}, '—'), el('td', {}, '—')]);
          const avgMargin = rec.meetings ? rec.marginSum / rec.meetings : 0;
          return el('tr', {}, [
            el('td', { class: 'owner-cell' }, opp),
            el('td', {}, `${rec[owner] || 0}-${rec[opp] || 0}`),
            el('td', { class: 'num-cell' }, String(rec.meetings)),
            el('td', { class: 'num-cell' }, fmt(rec.totalPoints)),
            el('td', { class: 'num-cell' }, fmt(avgMargin)),
          ]);
        })),
      ]);
      h2hHolder.appendChild(el('div', { class: 'table-wrap' }, h2hTable));
    }
  } catch (e) {
    h2hHolder.innerHTML = '';
    h2hHolder.appendChild(el('div', { class: 'status-msg error' }, 'Could not load head-to-head records right now.'));
  }

  try {
    const seasons = await loadSleeperHistory();
    draftHolder.innerHTML = '';
    const picks = [];
    seasons.forEach(season => {
      if (!season.draft || !season.picks) return;
      season.picks.forEach(p => {
        if (canonicalOwnerNameForRoster(p.roster_id, season) !== owner) return;
        const player = p.metadata ? `${p.metadata.first_name || ''} ${p.metadata.last_name || ''} (${p.metadata.team || 'FA'})` : p.player_id;
        picks.push({ season: season.league.season, round: p.round, pick: p.pick_no, player, pos: p.metadata ? p.metadata.position : '' });
      });
    });
    if (!picks.length) {
      draftHolder.appendChild(el('div', { class: 'status-msg' }, 'No Sleeper-era draft picks on file for this inmate.'));
    } else {
      picks.sort((a, b) => b.season - a.season || a.pick - b.pick);
      const draftTable = el('table', {}, [
        el('thead', {}, el('tr', {}, ['Season', 'Rd', 'Pick', 'Player', 'Pos'].map(x => el('th', {}, x)))),
        el('tbody', {}, picks.map(p => el('tr', {}, [
          el('td', { class: 'owner-cell' }, String(p.season)), el('td', {}, String(p.round)), el('td', {}, String(p.pick)),
          el('td', {}, p.player), el('td', {}, p.pos || '—'),
        ]))),
      ]);
      draftHolder.appendChild(el('div', { class: 'table-wrap' }, draftTable));
    }
  } catch (e) {
    draftHolder.innerHTML = '';
    draftHolder.appendChild(el('div', { class: 'status-msg error' }, 'Could not load draft history right now.'));
  }
}

// ===========================================================
// TAB 10: LIVE SCORES
// ===========================================================
let liveScoresInterval = null;
async function renderLive() {
  const root = document.getElementById('tab-live');
  root.appendChild(el('div', { class: 'panel', 'data-file-no': 'FILE 10' }, [
    el('h2', { class: 'section-title' }, [el('span', { class: 'live-dot' }), 'Live Scores']),
    el('p', { class: 'section-desc' }, 'Refreshes automatically every 30 seconds while this tab is open.'),
    el('div', { id: 'liveHolder' }, el('div', { class: 'status-msg' }, ['Checking the scoreboard', el('span', { class: 'blink' }, '...')])),
  ]));
  await refreshLiveScores();
  if (liveScoresInterval) clearInterval(liveScoresInterval);
  liveScoresInterval = setInterval(refreshLiveScores, 30000);
}
async function refreshLiveScores() {
  const holder = document.getElementById('liveHolder');
  if (!holder) { clearInterval(liveScoresInterval); return; }
  try {
    const state = await sleeperFetch('/state/nfl');
    const seasons = await loadSleeperHistory();
    const current = seasons[seasons.length - 1];
    if (!current) { holder.innerHTML = ''; holder.appendChild(el('div', { class: 'status-msg' }, 'No active season found.')); return; }
    if (!isRegularSeasonLive(state)) {
      holder.innerHTML = '';
      holder.appendChild(el('p', { class: 'section-desc' }, `${current.league.season} season`));
      holder.appendChild(el('div', { class: 'status-msg' }, 'Preseason — live scores begin once Week 1 kicks off.'));
      return;
    }
    const week = state.week || 1;
    const matchups = await sleeperFetch(`/league/${current.league.league_id}/matchups/${week}`);
    const byMatch = {};
    (matchups || []).forEach(entry => {
      if (entry.matchup_id === null || entry.matchup_id === undefined) return;
      (byMatch[entry.matchup_id] = byMatch[entry.matchup_id] || []).push(entry);
    });
    holder.innerHTML = '';
    holder.appendChild(el('p', { class: 'section-desc' }, `Week ${week} · ${current.league.season} · Last checked ${new Date().toLocaleTimeString()}`));
    const pairs = Object.values(byMatch).filter(p => p.length === 2);
    if (!pairs.length) {
      holder.appendChild(el('div', { class: 'status-msg' }, 'No matchups found for the current week yet.'));
      return;
    }
    const stdDev = await getScoreStdDev();
    const grid = el('div', { class: 'mug-grid' });
    pairs.forEach(([a, b]) => {
      const nameA = rosterOwnerName(a.roster_id, current);
      const nameB = rosterOwnerName(b.roster_id, current);
      const ptsA = (a.points || 0).toFixed(2);
      const ptsB = (b.points || 0).toFixed(2);
      const leading = a.points > b.points ? nameA : (b.points > a.points ? nameB : null);
      const probA = estimateWinProb(a.points || 0, b.points || 0, stdDev);
      const pctA = Math.round(probA * 100), pctB = 100 - pctA;
      grid.appendChild(el('div', { class: 'mug-card', style: 'cursor:default' }, [
        el('div', { style: 'padding:16px;' }, [
          matchupRow(nameA, ptsA, leading === nameA),
          el('div', { style: 'text-align:center;color:var(--brass);font-family:IBM Plex Mono,monospace;font-size:10px;margin:6px 0;' }, 'VS'),
          matchupRow(nameB, ptsB, leading === nameB),
          winProbBar(pctA, pctB),
        ]),
      ]));
    });
    holder.appendChild(grid);
    holder.appendChild(el('p', { class: 'section-desc', style: 'margin-top:14px;' }, 'Win probability is an estimate from the current score margin against this league’s own historical week-to-week scoring spread — not a play-by-play model.'));
  } catch (e) {
    holder.innerHTML = '';
    holder.appendChild(el('div', { class: 'status-msg error' }, 'Could not load live scores right now.'));
  }
}
function matchupRow(name, pts, leading) {
  return el('div', { style: `display:flex;justify-content:space-between;padding:4px 0;${leading ? 'color:var(--jumpsuit-bright);font-weight:600;' : ''}` }, [
    el('span', {}, name), el('span', { style: 'font-family:IBM Plex Mono,monospace;' }, pts),
  ]);
}
function winProbBar(pctA, pctB) {
  return el('div', { style: 'margin-top:10px;' }, [
    el('div', { style: 'display:flex;justify-content:space-between;font-family:IBM Plex Mono,monospace;font-size:10px;color:var(--paper-dim);margin-bottom:3px;' }, [
      el('span', {}, `${pctA}%`), el('span', {}, `${pctB}%`),
    ]),
    el('div', { style: 'height:6px;background:var(--line);display:flex;overflow:hidden;' }, [
      el('div', { style: `width:${pctA}%;background:var(--jumpsuit-bright);` }),
      el('div', { style: `width:${pctB}%;background:var(--brass);` }),
    ]),
    el('div', { style: 'text-align:center;font-family:IBM Plex Mono,monospace;font-size:9px;color:var(--paper-dim);margin-top:3px;letter-spacing:0.5px;' }, 'EST. WIN PROBABILITY'),
  ]);
}

// ===========================================================
// TAB 11: WEEKLY RECAP (AI-generated, via GitHub Actions)
// ===========================================================
async function renderRecap() {
  const root = document.getElementById('tab-recap');
  const panel = el('div', { class: 'panel', 'data-file-no': 'FILE 11' }, [
    el('h2', { class: 'section-title' }, 'Weekly Recap'),
    el('p', { class: 'section-desc' }, 'AI-written recap, generated automatically each week.'),
    el('div', { id: 'recapHolder' }, el('div', { class: 'status-msg' }, ['Pulling the warden\u2019s weekly report', el('span', { class: 'blink' }, '...')])),
  ]);
  root.appendChild(panel);
  const h = document.getElementById('recapHolder');
  try {
    const res = await fetch('recaps/index.json');
    if (!res.ok) throw new Error('no index');
    const index = await res.json();
    h.innerHTML = '';
    if (!index.length) {
      h.appendChild(el('div', { class: 'status-msg' }, 'No recaps have been generated yet — the first one lands after Week 1 wraps up.'));
      return;
    }
    const select = el('select', {}, index.map(e => el('option', { value: e.file }, `${e.season} — Week ${e.week}`)));
    h.appendChild(el('div', { class: 'control-row' }, [el('label', {}, 'Week:'), select]));
    const recapHolder = el('div');
    h.appendChild(recapHolder);

    async function loadRecap(file) {
      recapHolder.innerHTML = '';
      recapHolder.appendChild(el('div', { class: 'status-msg' }, 'Loading...'));
      try {
        const r = await fetch(`recaps/${file}`);
        const data = await r.json();
        recapHolder.innerHTML = '';
        if (data.games && data.games.length) {
          const games = data.games; // pre-sorted by margin ascending
          const closest = games[0];
          const blowout = games[games.length - 1];
          let topScorer = null;
          games.forEach(g => {
            if (!topScorer || g.pts_a > topScorer.pts) topScorer = { owner: g.owner_a, pts: g.pts_a };
            if (!topScorer || g.pts_b > topScorer.pts) topScorer = { owner: g.owner_b, pts: g.pts_b };
          });
          recapHolder.appendChild(el('div', { class: 'stat-grid' }, [
            statCard(`${topScorer.owner} (${fmt(topScorer.pts)})`, 'Top Scorer This Week', true),
            statCard(`${closest.winner} by ${fmt(closest.margin)}`, `Closest Game — ${closest.owner_a} ${fmt(closest.pts_a)} - ${fmt(closest.pts_b)} ${closest.owner_b}`, true),
            statCard(`${blowout.winner} by ${fmt(blowout.margin)}`, `Biggest Blowout — ${blowout.owner_a} ${fmt(blowout.pts_a)} - ${fmt(blowout.pts_b)} ${blowout.owner_b}`, true),
          ]));
        }
        recapHolder.appendChild(el('div', { class: 'recap-prose' }, data.recap_text));
        if (data.top_performers && data.top_performers.length) {
          recapHolder.appendChild(el('h2', { class: 'section-title', style: 'font-size:14px;margin-top:20px;color:var(--brass)' }, 'Top Performers'));
          recapHolder.appendChild(recordsTable(data.top_performers.map(p => ({ owner: p.owner, points: p.points, week: data.week, season: data.season }))));
        }
      } catch (e) {
        recapHolder.innerHTML = '';
        recapHolder.appendChild(el('div', { class: 'status-msg error' }, 'Could not load that recap.'));
      }
    }
    select.addEventListener('change', () => loadRecap(select.value));
    loadRecap(index[0].file);
  } catch (e) {
    h.innerHTML = '';
    h.appendChild(el('div', { class: 'status-msg' }, 'No recaps available yet — check back once the weekly automation has run.'));
  }
}

// ===========================================================
// TAB 12: THE ACCA (weekly group prop-bet accumulator)
// Data lives in bets/<season>-week<N>.json, one file per week, listed in
// bets/index.json. Each leg's result is 'won' | 'lost' | 'void' | 'pending'.
// Each leg should also carry `player` (the NFL player the prop is on, null for
// game totals) and `team` (that player's NFL team nickname as written in the
// game label, e.g. "Bengals"), which feed the Team Sheet and Player Sheet.
// ===========================================================
function fracToDecimal(odds) {
  if (!odds) return null;
  const s = String(odds).trim().toLowerCase();
  if (s === 'evens' || s === 'evs') return 2;
  const m = s.match(/^([\d.]+)\s*\/\s*([\d.]+)$/);
  return m ? 1 + parseFloat(m[1]) / parseFloat(m[2]) : null;
}
// Standard UK bookmaker price ladder, used to show an averaged price as the
// nearest familiar fraction rather than an arbitrary one like 187/100.
const FRACTIONAL_LADDER = [
  '1/10', '1/8', '1/7', '1/6', '1/5', '2/9', '1/4', '2/7', '3/10', '1/3', '4/11', '2/5', '4/9', '1/2',
  '8/15', '4/7', '8/13', '4/6', '8/11', '4/5', '5/6', '10/11', '1/1', '11/10', '6/5', '5/4', '11/8',
  '6/4', '13/8', '7/4', '15/8', '2/1', '9/4', '5/2', '11/4', '3/1', '10/3', '7/2', '4/1', '9/2',
  '5/1', '11/2', '6/1', '13/2', '7/1', '15/2', '8/1', '9/1', '10/1',
];
function decimalToFrac(dec) {
  if (!dec) return '—';
  if (dec > 11) return `${Math.round(dec - 1)}/1`;
  let best = FRACTIONAL_LADDER[0];
  FRACTIONAL_LADDER.forEach(f => {
    if (Math.abs(fracToDecimal(f) - dec) < Math.abs(fracToDecimal(best) - dec)) best = f;
  });
  return best === '1/1' ? 'Evens' : best;
}
// Display a stored price as a clean fraction: "1/1" -> "Evens", and a
// bookmaker-style decimal numerator like "1146.75/1" -> whole-number "1147/1".
function displayOdds(odds) {
  if (!odds) return '—';
  const dec = fracToDecimal(odds);
  if (!dec) return String(odds);
  if (dec === 2) return 'Evens';
  const m = String(odds).match(/^([\d.]+)\s*\/\s*([\d.]+)$/);
  if (m && (!Number.isInteger(+m[1]) || !Number.isInteger(+m[2]))) return `${Math.round(dec - 1)}/1`;
  return String(odds);
}
function betResultPill(result) {
  const r = result || 'pending';
  const labels = { won: '✓ WON', lost: '✗ LOST', void: 'VOID', pending: 'PENDING' };
  return el('span', { class: `pill pill-bet-${r}` }, labels[r] || r.toUpperCase());
}
function accaOwnerLink(owner) {
  const link = el('span', { class: 'owner-link' }, owner);
  link.addEventListener('click', () => { activateTab('teams'); renderTeamDetail(owner); });
  return link;
}
function fmtMoney(n) {
  if (n === null || n === undefined || isNaN(n)) return '—';
  return '£' + Number(n).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function hitRate(won, lost) {
  return won + lost ? (won / (won + lost)) * 100 : null;
}

// Who/which team a leg is on. Newer slips carry `player` and `team` on each
// leg; fall back to the live-tracker spec so older or hand-typed slips still count.
function legPlayer(leg) { return leg.player || (leg.live && leg.live.player) || null; }
function legTeam(leg) { return leg.team || (leg.live && leg.live.team) || null; }

function buildAccaStats(weeks) {
  const byOwner = {}, byType = {}, byTeam = {}, byPlayer = {};
  let legsWon = 0, legsLost = 0, staked = 0, returned = 0, landed = 0, settledWeeks = 0;
  const bump = (map, key) => (map[key] = map[key] || { key, legs: 0, won: 0, lost: 0, pending: 0, satOut: 0, oddsSum: 0, oddsN: 0, pl: 0, plN: 0, owners: new Set(), teams: new Set() });
  weeks.forEach(w => {
    staked += w.stake || 0;
    if (w.result === 'won') { landed++; returned += w.returns ?? w.potential_returns ?? 0; }
    if (w.result === 'won' || w.result === 'lost') settledWeeks++;
    (w.sat_out || []).forEach(o => bump(byOwner, o).satOut++);
    w.legs.forEach(leg => {
      const o = bump(byOwner, leg.owner), t = bump(byType, leg.type || 'Other');
      const team = legTeam(leg), player = legPlayer(leg);
      const buckets = [o, t];
      if (team) buckets.push(bump(byTeam, team));
      if (player) {
        const pb = bump(byPlayer, player);
        if (team) pb.teams.add(team);
        buckets.push(pb);
      }
      const dec = fracToDecimal(leg.odds);
      buckets.forEach(s => {
        s.owners.add(leg.owner);
        // "Legs" counts settled legs only, so Legs = Won + Lost; open legs go in Pending.
        if (leg.result === 'won') { s.won++; s.legs++; }
        else if (leg.result === 'lost') { s.lost++; s.legs++; }
        else if (leg.result !== 'void') s.pending++;
        if (dec) { s.oddsSum += dec; s.oddsN++; }
        // Notional profit if each leg had been a £1 single at its listed price.
        if (dec && leg.result === 'won') { s.pl += dec - 1; s.plN++; }
        else if (dec && leg.result === 'lost') { s.pl -= 1; s.plN++; }
      });
      if (leg.result === 'won') legsWon++;
      if (leg.result === 'lost') legsLost++;
    });
  });
  return { byOwner: Object.values(byOwner), byType: Object.values(byType), byTeam: Object.values(byTeam), byPlayer: Object.values(byPlayer), legsWon, legsLost, staked, returned, landed, settledWeeks };
}

// ---------- LIVE ACCA TRACKER (ESPN public scoreboard/box scores) ----------
// Legs that carry a `live: { player, stat, line }` spec are tracked live from
// ESPN while their result in the bets file is still 'pending'. Recorded results
// always win; live status is display-only until the week is settled.
const ESPN_NFL_API = 'https://site.api.espn.com/apis/site/v2/sports/football/nfl';
const ACCA_LIVE_REFRESH_MS = 60000;
let accaLiveTimer = null;

function normName(s) {
  return String(s || '').toLowerCase().replace(/[.'’]/g, '').replace(/\b(jr|sr|ii|iii|iv)\b/g, '').replace(/[^a-z]+/g, ' ').trim();
}
function num(v) { const n = parseFloat(v); return isNaN(n) ? 0 : n; }

// Flatten an ESPN summary box score into { normName: { team, passing, rushing, receiving } }.
function parseEspnBox(summary) {
  const players = {};
  ((summary.boxscore && summary.boxscore.players) || []).forEach(teamBlock => {
    const team = teamBlock.team && teamBlock.team.id;
    (teamBlock.statistics || []).forEach(cat => {
      (cat.athletes || []).forEach(a => {
        const key = normName(a.athlete && a.athlete.displayName);
        if (!key) return;
        const rec = players[key] = players[key] || { team };
        const vals = {};
        (cat.keys || []).forEach((k, i) => { vals[k] = (a.stats || [])[i]; });
        rec[cat.name] = vals;
      });
    });
  });
  return players;
}

// Current value of a leg's stat from a parsed box score (0 if the player has no line yet).
function legStatValue(box, player, stat) {
  const p = box[normName(player)] || {};
  const pass = p.passing || {}, rush = p.rushing || {}, recv = p.receiving || {};
  const cmpAtt = String(pass['completions/passingAttempts'] || '0/0').split('/');
  switch (stat) {
    case 'pass_yds': return num(pass.passingYards);
    case 'pass_cmp': return num(cmpAtt[0]);
    case 'pass_att': return num(cmpAtt[1]);
    case 'pass_td': return num(pass.passingTouchdowns);
    case 'int': return num(pass.interceptions);
    case 'rush_yds': return num(rush.rushingYards);
    case 'rush_att': return num(rush.rushingAttempts);
    case 'rush_long': return num(rush.longRushing);
    case 'rec_yds': return num(recv.receivingYards);
    case 'rec_long': return num(recv.longReception);
    case 'tackles': return num((p.defensive || {}).totalTackles);
    case 'game_rush_yds': return Object.values(box).reduce((t, o) => t + (o.rushing ? num(o.rushing.rushingYards) : 0), 0);
    case 'rec': return num(recv.receptions);
    case 'rush_rec_yds': return num(rush.rushingYards) + num(recv.receivingYards);
    case 'tds': return num(rush.rushingTouchdowns) + num(recv.receivingTouchdowns);
    case 'longest_pass': {
      // ESPN has no per-QB longest completion, so use the longest catch by the QB's team.
      let best = 0;
      Object.values(box).forEach(o => { if (o.team === p.team && o.receiving) best = Math.max(best, num(o.receiving.longReception)); });
      return best;
    }
    default: return null;
  }
}

function findEspnEvent(events, gameLabel) {
  const label = String(gameLabel).toLowerCase();
  return events.find(ev => {
    const comps = (ev.competitions && ev.competitions[0] && ev.competitions[0].competitors) || [];
    return comps.length === 2 && comps.every(c => label.includes(String((c.team && (c.team.name || c.team.shortDisplayName)) || '???').toLowerCase()));
  });
}

// Returns an array (one entry per leg) of { state, detail, value, status }, or null if ESPN is unreachable.
async function fetchAccaLive(w) {
  try {
    const sb = await fetch(`${ESPN_NFL_API}/scoreboard?seasontype=2&week=${w.week}&dates=${w.season}`, { cache: 'no-store' });
    if (!sb.ok) return null;
    const events = (await sb.json()).events || [];
    const boxes = {};
    const needed = new Set();
    const legEvents = w.legs.map(leg => {
      if (!leg.live || leg.result !== 'pending') return null;
      const ev = findEspnEvent(events, leg.game);
      if (ev && ev.status && ev.status.type && ev.status.type.state !== 'pre') needed.add(ev.id);
      return ev || null;
    });
    await Promise.all([...needed].map(async id => {
      const r = await fetch(`${ESPN_NFL_API}/summary?event=${id}`, { cache: 'no-store' });
      if (r.ok) boxes[id] = parseEspnBox(await r.json());
    }));
    return w.legs.map((leg, i) => {
      const ev = legEvents[i];
      if (!ev) return null;
      const type = ev.status.type;
      const state = type.state; // 'pre' | 'in' | 'post'
      const detail = state === 'pre'
        ? new Date(ev.date).toLocaleString(undefined, { weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false })
        : (type.shortDetail || type.detail || '');
      const spec = leg.live;
      const comps = ev.competitions[0].competitors;
      const score = c => num(c.score);
      let value;
      if (spec.stat === 'game_total') value = comps.reduce((s, c) => s + score(c), 0);
      else if (spec.stat === 'spread') {
        // value = backed team's margin; the leg covers when margin + line > 0
        const mine = comps.find(c => String(c.team.name).toLowerCase() === String(spec.team).toLowerCase());
        const theirs = comps.find(c => c !== mine);
        value = mine && theirs ? score(mine) - score(theirs) : null;
      } else {
        value = boxes[ev.id] ? legStatValue(boxes[ev.id], spec.player, spec.stat) : (state === 'pre' ? 0 : null);
      }
      let status = state === 'in' ? 'live' : 'pending';
      if (value !== null) {
        if (spec.stat === 'spread') {
          if (state === 'post') status = value + spec.line > 0 ? 'won' : 'lost';
        } else if (spec.side === 'under') {
          if (value > spec.line) status = 'lost';
          else if (state === 'post') status = 'won';
        } else if (value > spec.line) status = 'won';
        else if (state === 'post') status = 'lost';
      }
      return { state, detail, value, status };
    });
  } catch (e) {
    return null; // CORS/network failure: slip just shows without live data
  }
}

function accaTrackerBar(w, live) {
  const statuses = w.legs.map((leg, i) => leg.result !== 'pending' ? leg.result : ((live && live[i] && live[i].status) || 'pending'));
  const won = statuses.filter(s => s === 'won').length;
  const lost = statuses.filter(s => s === 'lost').length;
  const inPlay = statuses.filter(s => s === 'live').length;
  const pct = Math.round((won / w.legs.length) * 100);
  const headline = lost
    ? `ACCA DOWN — ${lost} leg${lost === 1 ? '' : 's'} missed`
    : won === w.legs.length ? 'ACCA LANDED!' : 'ACCA ALIVE';
  return el('div', { class: 'acca-tracker' }, [
    el('div', { class: 'acca-tracker-head' }, [
      el('span', { class: `acca-tracker-title ${lost ? 'down' : 'alive'}` }, [el('span', { class: 'live-dot' }), headline]),
      el('span', {}, `${won} / ${w.legs.length} legs landed · ${pct}%${inPlay ? ` · ${inPlay} in play` : ''}`),
    ]),
    el('div', { class: 'acca-tracker-bar' }, statuses.map((s, i) => el('div', {
      class: `acca-seg seg-${s}`, title: `${w.legs[i].owner}: ${w.legs[i].pick} — ${s.toUpperCase()}`,
    }))),
    el('div', { class: 'acca-tracker-foot' }, 'Live stats via ESPN, refreshed every minute while games are on. Official results are confirmed after the final whistle.'),
  ]);
}

function liveLegCell(leg, lv) {
  const spec = leg.live;
  const line = spec.line;
  const value = lv.value;
  let label, pct;
  if (spec.stat === 'spread') {
    // Bar shows how far the margin is from covering, centred on the line.
    const cover = value === null ? 0 : value + line;
    label = value === null ? '—' : `${spec.team} ${value > 0 ? '+' : ''}${value} (need ${-line > 0 ? '+' : ''}${-line})`;
    pct = value === null ? 0 : Math.max(0, Math.min(100, 50 + cover * 5));
  } else {
    label = value === null ? '—' : `${value} / ${spec.side === 'under' ? 'under ' : ''}${line}`;
    pct = value === null ? 0 : Math.min(100, (value / line) * 100);
  }
  return el('div', { class: 'live-leg' }, [
    el('div', { class: 'live-leg-top' }, [
      el('span', {}, label),
      el('span', { class: 'live-leg-clock' }, lv.state === 'pre' ? `KO ${lv.detail}` : lv.detail),
    ]),
    el('div', { class: 'live-leg-bar' }, el('div', { class: `live-leg-fill fill-${lv.status}`, style: `width:${pct}%;` })),
  ]);
}

function accaSlip(w, live) {
  const lost = w.legs.filter(l => l.result === 'lost');
  const summary = w.odds
    ? [
      `${w.legs.length}-fold @ ${displayOdds(w.odds)}`,
      `Stake ${fmtMoney(w.stake)}`,
      w.result === 'won' ? `Returned ${fmtMoney(w.returns ?? w.potential_returns)}` : `Potential ${fmtMoney(w.potential_returns)}`,
    ].join(' · ')
    : `${w.legs.length}-fold · odds & stake not recorded`;
  const table = el('table', {}, [
    el('thead', {}, el('tr', {}, ['Inmate', 'Game', 'Pick', 'Type', 'Odds', 'Result', 'Actual'].map(h => el('th', {}, h)))),
    el('tbody', {}, w.legs.map((leg, i) => {
      const lv = leg.result === 'pending' && live ? live[i] : null;
      const shown = lv ? lv.status : leg.result;
      return el('tr', { class: shown === 'lost' ? 'bet-leg-lost' : '' }, [
        el('td', { class: 'owner-cell' }, accaOwnerLink(leg.owner)),
        el('td', {}, leg.game),
        el('td', {}, leg.pick),
        el('td', {}, leg.type),
        el('td', { class: 'num-cell' }, displayOdds(leg.odds)),
        el('td', {}, lv ? betResultPill(lv.status) : betResultPill(leg.result)),
        el('td', { style: 'color:var(--paper-dim);' }, [
          lv ? liveLegCell(leg, lv) : (leg.actual || '—'),
          leg.note ? el('div', { class: 'bet-leg-note' }, `⚠ ${leg.note}`) : null,
        ]),
      ]);
    })),
  ]);
  const tracked = w.result === 'pending' && w.legs.some(l => l.live);
  return el('div', {}, [
    el('div', { class: 'acca-summary' }, [el('span', {}, summary), betResultPill(w.result)]),
    tracked ? accaTrackerBar(w, live) : null,
    w.note ? el('p', { class: 'bet-leg-note', style: 'max-width:none;margin:0 0 12px;' }, `⚠ ${w.note}`) : null,
    el('div', { class: 'table-wrap' }, table),
    w.sat_out && w.sat_out.length ? el('p', { class: 'section-desc', style: 'margin-top:10px;' }, `Sat out: ${w.sat_out.join(', ')}`) : null,
    w.result === 'lost' && lost.length
      ? el('p', { class: 'section-desc', style: 'margin-top:6px;color:var(--rust-bright);' }, `Acca sunk by: ${lost.map(l => l.owner).join(', ')}`)
      : null,
  ]);
}

function accaOwnerTable(rows) {
  const table = el('table', {}, [
    el('thead', {}, el('tr', {}, [
      th('Inmate', 'owner', 'str'), th('Legs', 'legs'), th('Won', 'won'), th('Lost', 'lost'), th('Pending', 'pending'),
      th('Hit %', 'hit'), th('Avg Odds', 'avgodds'), th('Sat Out', 'satout'),
    ])),
    el('tbody', {}, rows.map(r => {
      const hit = hitRate(r.won, r.lost);
      const avg = r.oddsN ? r.oddsSum / r.oddsN : null;
      const tr = el('tr', {}, [
        el('td', { class: 'owner-cell' }, accaOwnerLink(r.key)),
        el('td', { class: 'num-cell' }, r.legs),
        el('td', { class: 'num-cell' }, r.won),
        el('td', { class: 'num-cell' }, r.lost),
        el('td', { class: 'num-cell', style: r.pending ? '' : 'color:var(--paper-dim);' }, r.pending),
        el('td', { class: 'num-cell' }, hit === null ? '—' : hit.toFixed(0) + '%'),
        el('td', { class: 'num-cell' }, avg ? decimalToFrac(avg) : el('span', { title: 'No odds recorded for these legs yet', style: 'color:var(--paper-dim);' }, 'n/a')),
        el('td', { class: 'num-cell' }, r.satOut),
      ]);
      Object.assign(tr.dataset, { owner: r.key, legs: r.legs, won: r.won, lost: r.lost, pending: r.pending, hit: hit ?? -1, avgodds: avg ?? 0, satout: r.satOut });
      return tr;
    })),
  ]);
  makeSortable(table);
  return el('div', { class: 'table-wrap' }, table);
}

function accaTypeTable(rows) {
  const table = el('table', {}, [
    el('thead', {}, el('tr', {}, [
      th('Bet Type', 'type', 'str'), th('Legs', 'legs'), th('Won', 'won'), th('Lost', 'lost'), th('Pending', 'pending'),
      th('Hit %', 'hit'), th('Avg Odds', 'avgodds'),
    ])),
    el('tbody', {}, rows.map(r => {
      const hit = hitRate(r.won, r.lost);
      const avg = r.oddsN ? r.oddsSum / r.oddsN : null;
      const tr = el('tr', {}, [
        el('td', { class: 'owner-cell' }, r.key),
        el('td', { class: 'num-cell' }, r.legs),
        el('td', { class: 'num-cell' }, r.won),
        el('td', { class: 'num-cell' }, r.lost),
        el('td', { class: 'num-cell', style: r.pending ? '' : 'color:var(--paper-dim);' }, r.pending),
        el('td', { class: 'num-cell' }, hit === null ? '—' : hit.toFixed(0) + '%'),
        el('td', { class: 'num-cell' }, avg ? decimalToFrac(avg) : el('span', { title: 'No odds recorded for these legs yet', style: 'color:var(--paper-dim);' }, 'n/a')),
      ]);
      Object.assign(tr.dataset, { type: r.key, legs: r.legs, won: r.won, lost: r.lost, pending: r.pending, hit: hit ?? -1, avgodds: avg ?? 0 });
      return tr;
    })),
  ]);
  makeSortable(table);
  return el('div', { class: 'table-wrap' }, table);
}

function fmtPL(n, counted) {
  if (!counted) return el('span', { style: 'color:var(--paper-dim);' }, 'n/a');
  const v = Math.round(n * 100) / 100;
  const txt = (v > 0 ? '+' : v < 0 ? '−' : '') + fmtMoney(Math.abs(v));
  return el('span', { style: v > 0 ? 'color:#6fd49b;' : v < 0 ? 'color:var(--rust-bright);' : '' }, txt);
}

// League table for teams or players: same columns as the leg leaderboard plus
// a notional £1-singles profit/loss. `kind` is 'team' or 'player'.
function accaSubjectTable(rows, kind) {
  const isPlayer = kind === 'player';
  const table = el('table', {}, [
    el('thead', {}, el('tr', {}, [
      th(isPlayer ? 'Player' : 'Team', 'name', 'str'),
      isPlayer ? th('Team', 'team', 'str') : null,
      th('Legs', 'legs'), th('Won', 'won'), th('Lost', 'lost'), th('Pending', 'pending'),
      th('Hit %', 'hit'), th('Avg Odds', 'avgodds'), th('£1 P/L', 'pl'),
      th('Picked By', 'owners', 'str'),
    ])),
    el('tbody', {}, rows.map(r => {
      const hit = hitRate(r.won, r.lost);
      const avg = r.oddsN ? r.oddsSum / r.oddsN : null;
      const owners = [...r.owners].sort();
      const team = [...r.teams].join(' / ');
      const tr = el('tr', {}, [
        el('td', { class: 'owner-cell' }, r.key),
        isPlayer ? el('td', {}, team || '—') : null,
        el('td', { class: 'num-cell' }, r.legs),
        el('td', { class: 'num-cell' }, r.won),
        el('td', { class: 'num-cell' }, r.lost),
        el('td', { class: 'num-cell', style: r.pending ? '' : 'color:var(--paper-dim);' }, r.pending),
        el('td', { class: 'num-cell' }, hit === null ? '—' : hit.toFixed(0) + '%'),
        el('td', { class: 'num-cell' }, avg ? decimalToFrac(avg) : el('span', { title: 'No odds recorded for these legs yet', style: 'color:var(--paper-dim);' }, 'n/a')),
        el('td', { class: 'num-cell' }, fmtPL(r.pl, r.plN)),
        el('td', { style: 'color:var(--paper-dim);' }, owners.join(', ')),
      ]);
      Object.assign(tr.dataset, { name: r.key, team, legs: r.legs, won: r.won, lost: r.lost, pending: r.pending, hit: hit ?? -1, avgodds: avg ?? 0, pl: r.plN ? r.pl : 0, owners: owners.join(', ') });
      return tr;
    })),
  ]);
  makeSortable(table);
  return el('div', { class: 'table-wrap' }, table);
}

// Default ranking for the team/player tables: profit first (it rewards
// landing the longer prices), then hit rate, then volume.
function sortSubjects(rows) {
  return rows.sort((a, b) => (b.plN ? b.pl : -1e9) - (a.plN ? a.pl : -1e9)
    || (hitRate(b.won, b.lost) ?? -1) - (hitRate(a.won, a.lost) ?? -1)
    || b.legs - a.legs || a.key.localeCompare(b.key));
}

async function renderAcca() {
  const root = document.getElementById('tab-acca');
  const holder = el('div', {}, el('div', { class: 'status-msg' }, ['Counting the commissary', el('span', { class: 'blink' }, '...')]));
  root.appendChild(el('div', { class: 'panel', 'data-file-no': 'FILE 12' }, [
    el('h2', { class: 'section-title' }, 'The Acca'),
    el('p', { class: 'section-desc' }, 'Every inmate is assigned a game and picks one prop from it. The legs get stacked into one accumulator — if every leg lands, the pot gets split. One bad leg and the whole block goes hungry.'),
    holder,
  ]));

  let weeks;
  try {
    const res = await fetch('bets/index.json', { cache: 'no-cache' });
    if (!res.ok) throw new Error('no index');
    const index = await res.json();
    weeks = await Promise.all(index.map(async e => {
      const r = await fetch(`bets/${e.file}`, { cache: 'no-cache' });
      if (!r.ok) throw new Error(`missing ${e.file}`);
      return r.json();
    }));
  } catch (e) {
    holder.innerHTML = '';
    holder.appendChild(el('div', { class: 'status-msg' }, 'No bet slips on file yet.'));
    return;
  }
  holder.innerHTML = '';
  if (!weeks.length) {
    holder.appendChild(el('div', { class: 'status-msg' }, 'No bet slips on file yet.'));
    return;
  }
  weeks.sort((a, b) => (b.season - a.season) || (b.week - a.week));

  const stats = buildAccaStats(weeks);
  const legHit = hitRate(stats.legsWon, stats.legsLost);
  holder.appendChild(el('div', { class: 'stat-grid' }, [
    statCard(weeks.length, 'Weeks on File'),
    statCard(`${stats.landed} / ${stats.settledWeeks}`, 'Accas Landed', true),
    statCard(legHit === null ? '—' : legHit.toFixed(0) + '%', 'Leg Hit Rate', true),
    statCard(fmtMoney(stats.staked), 'Total Staked', true),
    statCard(fmtMoney(stats.returned), 'Total Returned', true),
  ]));

  // --- Weekly slip browser ---
  const select = el('select', {}, weeks.map((w, i) => el('option', { value: i }, `${w.season} — Week ${w.week}`)));
  const slipHolder = el('div');
  const showSlip = () => {
    const w = weeks[select.value];
    clearInterval(accaLiveTimer); accaLiveTimer = null;
    slipHolder.innerHTML = '';
    slipHolder.appendChild(accaSlip(w));
    if (w.result !== 'pending' || !w.legs.some(l => l.live && l.result === 'pending')) return;
    const refresh = async () => {
      const tab = document.getElementById('tab-acca');
      if (!tab.classList.contains('active') || weeks[select.value] !== w) return;
      const live = await fetchAccaLive(w);
      if (!live || weeks[select.value] !== w) return;
      slipHolder.innerHTML = '';
      slipHolder.appendChild(accaSlip(w, live));
      if (!live.some(l => l && l.state === 'in') && live.every(l => !l || l.state === 'post')) {
        clearInterval(accaLiveTimer); accaLiveTimer = null; // everything final: stop polling
      }
    };
    refresh();
    accaLiveTimer = setInterval(refresh, ACCA_LIVE_REFRESH_MS);
  };
  select.addEventListener('change', showSlip);
  root.appendChild(el('div', { class: 'panel' }, [
    el('h2', { class: 'section-title' }, 'The Slip'),
    el('div', { class: 'control-row' }, [el('label', {}, 'Week:'), select]),
    slipHolder,
  ]));
  showSlip();

  // --- Leaderboards ---
  const owners = stats.byOwner.sort((a, b) => (hitRate(b.won, b.lost) ?? -1) - (hitRate(a.won, a.lost) ?? -1) || b.won - a.won || a.key.localeCompare(b.key));
  const types = stats.byType.sort((a, b) => b.legs - a.legs || a.key.localeCompare(b.key));
  const settledNote = stats.legsWon + stats.legsLost ? '' : ' Results are still pending, so hit rates fill in once legs are settled.';
  root.appendChild(el('div', { class: 'panel' }, [
    el('h2', { class: 'section-title' }, 'Leg Leaderboard'),
    el('p', { class: 'section-desc' }, `Who actually lands their leg. Legs counts settled legs (Won + Lost); legs still being played show under Pending. "Lost" doubles as the number of times that inmate sank the acca. Avg Odds only counts legs where the price was recorded. Click a column header to sort.${settledNote}`),
    accaOwnerTable(owners),
  ]));
  root.appendChild(el('div', { class: 'panel' }, [
    el('h2', { class: 'section-title' }, 'What’s Working'),
    el('p', { class: 'section-desc' }, `Hit rate by type of pick — are anytime TDs worth it, or are the safe yardage overs doing the heavy lifting? Avg Odds only counts legs where the price was recorded.${settledNote}`),
    accaTypeTable(types),
  ]));
  const plNote = '£1 P/L is what you\u2019d be up or down if every leg had been a separate £1 single at its listed price, so it rewards landing the longer odds, not just hitting.';
  root.appendChild(el('div', { class: 'panel' }, [
    el('h2', { class: 'section-title' }, 'Team Sheet'),
    el('p', { class: 'section-desc' }, `Which NFL teams pay out when we back their players. Every player prop counts towards the player\u2019s team, and a spread bet counts towards the team backed; game totals aren\u2019t tied to one team so they\u2019re left out. ${plNote} Click a column header to sort.${settledNote}`),
    accaSubjectTable(sortSubjects(stats.byTeam), 'team'),
  ]));
  root.appendChild(el('div', { class: 'panel' }, [
    el('h2', { class: 'section-title' }, 'Player Sheet'),
    el('p', { class: 'section-desc' }, `Every NFL player we\u2019ve put a leg on, ranked the same way. ${plNote} Click a column header to sort.${settledNote}`),
    accaSubjectTable(sortSubjects(stats.byPlayer), 'player'),
  ]));
}

// ---------- REGISTER RENDERERS ----------
const renderers = {
  home: renderHome,
  alltime: renderAlltime,
  seasons: renderSeasons,
  fame: renderFame,
  rules: renderRules,
  draft: renderDraft,
  h2h: renderH2H,
  records: renderRecords,
  teams: renderTeams,
  live: renderLive,
  recap: renderRecap,
  acca: renderAcca,
};

// ---------- INIT ----------
document.addEventListener('DOMContentLoaded', () => {
  const hdrSeasons = document.getElementById('hdrSeasons');
  const hdrInmates = document.getElementById('hdrInmates');
  if (hdrSeasons) hdrSeasons.textContent = alltimeTotalSeasons();
  if (hdrInmates) hdrInmates.textContent = ALLTIME.length;
  activateTab('home');
  // The header badge is outside the tab system and only ever set once here,
  // so it needs its own live-data update — the static count (alltimeTotalSeasons)
  // undercounts by however many seasons have happened since data.js was last
  // exported from the spreadsheet (see ALLTIME_STATIC_THROUGH_YEAR).
  getLiveAlltime().then(live => {
    if (hdrSeasons) hdrSeasons.textContent = liveAlltimeTotalSeasons(live);
  }).catch(() => { /* header keeps the static count if Sleeper is unreachable */ });
});
