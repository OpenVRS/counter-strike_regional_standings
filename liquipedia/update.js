const fs = require("fs");
const path = require("path");
const axios = require("axios");
const countries = require("i18n-iso-countries");

// Register English
countries.registerLocale(require("i18n-iso-countries/langs/en.json"));

// BLOCKED NOTES
// 375036_TNrPsXh0TD_R01-M006 -- should be included, forfeiture issue

function chmodIfPermitted(target) {
  try {
    fs.chmodSync(target, 0o664);
  } catch (err) {
    if (err.code !== "EPERM") throw err;
    console.warn(
      `[update] could not chmod ${path.basename(target)} (owned by another ` +
      `user); it was written successfully and is left as it is`
    );
  }
}

// Setup
const DATA_DIR = path.join(__dirname, "..", "data");
const MATCHDATA_PATH = path.join(DATA_DIR, "matchdata.json");
const BLOCKED_PATH = path.join(__dirname, "blocked.json");
const PUSHED_PATH = path.join(__dirname, "pushed.json");
const API_KEY = process.env.LIQUIPEDIA_API_KEY;
const WIKI = "counterstrike";
const HEADERS = {
  Authorization: `Apikey ${API_KEY}`,
  "Accept-Encoding": "gzip",
};

const API_MATCH = "https://api.liquipedia.net/api/v3/match";
const API_PLACEMENT = "https://api.liquipedia.net/api/v3/placement";
const API_TOURNAMENT = "https://api.liquipedia.net/api/v3/tournament";
const DEFAULT_IMAGE = "https://liquipedia.net/commons/images/thumb/d/da/Counter-Strike_2_default_darkmode.png/373px-Counter-Strike_2_default_darkmode.png";

const blocked = JSON.parse(fs.readFileSync(BLOCKED_PATH, "utf-8"));
const blockedMatches = new Set(blocked.matches);
const blockedEvents = new Set(blocked.events);

const pushed = JSON.parse(fs.readFileSync(PUSHED_PATH, "utf-8"));
const pushedMatches = new Set(pushed.matches);
const pushedEvents = new Set(pushed.events);

const formatDate = (date) => date.toISOString().split("T")[0];



const TOURNAMENT_CONDITIONS = `([[publishertier::!]])`;
const LADDER_FORWARD_DAYS = 90;

//Counry worker
function getISOCode(countryName) {
  if (countryName === "Non-representing") return "RU"; // catch all, may not be accurate
  if (countryName === "Moldova") return "MD";
  return countries.getAlpha2Code(countryName, "en") || "XX";
}

function formatPlayers(players) {
  return players.map((p) => {
    let country = p.flag;
    let countryIso = getISOCode(country);
    if (country === "Non-representing") {
      country = "Russia";
      countryIso = "RU";
    }
    return {
      playerId: p.name,
      nick: p.displayname,
      country,
      countryIso,
      steamIds: [],
    };
  });
}

function buildRosterMap(matches) {
  const rosterMap = new Map();
  // Sort ascending by time so the last write for each team is the most recent full roster
  const sorted = [...matches].sort((a, b) => a.matchStartTime - b.matchStartTime);

  for (const match of sorted) {
    if (match.team1Id && match.team1Players?.length === 5) {
      rosterMap.set(match.team1Id, match.team1Players);
    }
    if (match.team2Id && match.team2Players?.length === 5) {
      rosterMap.set(match.team2Id, match.team2Players);
    }
  }

  return rosterMap;
}

function backfillIncompleteRosters(matchesToFill, rosterMap) {
  for (const match of matchesToFill) {
    if (match.team1Id && match.team1Players.length !== 5) {
      const roster = rosterMap.get(match.team1Id);
      if (roster) {
        match.team1Players = roster;
        match.team1PlayersFilled = true;
      }
    }
    if (match.team2Id && match.team2Players.length !== 5) {
      const roster = rosterMap.get(match.team2Id);
      if (roster) {
        match.team2Players = roster;
        match.team2PlayersFilled = true;
      }
    }
  }
}

function formatMaps(match2games) {
  return match2games.map((game) => ({
    mapName: game.map?.toLowerCase?.() || "",
    team1Score: game.scores[0],
    team2Score: game.scores[1],
  }));
}

function formatMatch(match) {
  const team1 = match.match2opponents.find((t) => t.id === 1);
  const team2 = match.match2opponents.find((t) => t.id === 2);

  return {
    matchStartTime:
      match.extradata?.timestamp ||
      Math.floor(new Date(match.date).getTime() / 1000),
    team1Id: team1?.template,
    team1Name: team1?.name,
    team1Image: team1?.teamtemplate?.imagedarkurl || DEFAULT_IMAGE,
    team2Id: team2?.template,
    team2Name: team2?.name,
    team2Image: team2?.teamtemplate?.imagedarkurl || DEFAULT_IMAGE,
    team1Players: formatPlayers(team1?.match2players || []),
    team2Players: formatPlayers(team2?.match2players || []),
    eventId: match.pageid,
    pagename: match.pagename,
    matchId: match.objectname,
    parentEventPage: match.parent,
    maps: formatMaps(match.match2games || []),
    winningTeam: parseInt(match.winner, 10) || null,
    forfeited: match.walkover == "ff",
    valveRanked: true,
    lan: match.type == "Offline",
    hltvLink: extractHltvLink(match.links),
  };
}

function hasValidHLTVLink(links) {
  if (!links || !links.hltv) return false;
  return Object.values(links.hltv).some((entry) =>
    Object.values(entry).some(
      (val) => typeof val === "string" && val.toLowerCase().includes("hltv"),
    ),
  );
}

function generateEventId(eventId, isOnline) {
  const id = String(eventId);
  if (isOnline && !id.endsWith("_On")) {
    return `${id}_On`;
  }
  return id;
}

function normalizeEventName(name) {
  return name.replace(/[_/]/g, " ").trim();
}

function groupMatchesByEventLan(matches) {
  const groups = {};
  for (const match of matches) {
    const key = `${match.eventId}__${match.lan}`;
    if (!groups[key]) groups[key] = [];
    groups[key].push(match);
  }
  return groups;
}

function extractHltvLink(links) {
  if (!links?.hltv) return null;

  for (const entry of Object.values(links.hltv)) {
    for (const val of Object.values(entry)) {
      if (typeof val === "string" && val.toLowerCase().includes("hltv")) {
        return val;
      }
    }
  }
  return null;
}

function extractEventsFromMatches(matches) {
  const grouped = groupMatchesByEventLan(matches);
  const events = [];
  const parentEventLMT = {};

  for (const key in grouped) {
    const [eventIdBase, lanStr] = key.split("__");
    const lan = lanStr === "true";
    const group = grouped[key];

    if (group[0].parentEventPage?.toLowerCase().includes("showmatch")) {
      //this does not catch all showmatches due to how the cs wiki works
      continue;
    }

    const eventId = eventIdBase;

    const sortedMatches = group.sort(
      (a, b) => a.matchStartTime - b.matchStartTime,
    );
    const fmt = sortedMatches[0].matchStartTime;
    const lmt = sortedMatches[sortedMatches.length - 1].matchStartTime;

    let differingParent = false;
    if (group[0].parentEventPage !== group[0].pagename) {
      differingParent = true;
    }

    const event = {
      eventId,
      eventPage: group[0].pagename,
      parent: group[0].parentEventPage,
      eventName: normalizeEventName(group[0].pagename),
      prizePool: "$1",
      lan,
      location: "",
      valveRanked: true,
      finished: true,
      fmt,
      lmt,
      differingParent,
      prizeDistribution: [],
    };

    const teamMap = new Map();
    for (const match of group) {
      [match.team1Id, match.team2Id].forEach((teamId) => {
        if (teamId && !teamMap.has(teamId)) {
          teamMap.set(teamId, {
            placement: "",
            teamId,
            prize: 0,
            clubShare: 0,
            shared: false,
            progress: false,
            qualifiedEvents: [],
          });
        }
      });
    }

    event.prizeDistribution = [...teamMap.values()];
    events.push(event);

    if (!parentEventLMT[event.parent] || parentEventLMT[event.parent] < lmt) {
      parentEventLMT[event.parent] = lmt;
    }
  }

  for (const event of events) {
    const currentLmt = event.lmt;
    const parent = event.parent;
    const maxLmt = parentEventLMT[parent];
    if (currentLmt < maxLmt) {
      for (const prizeItem of event.prizeDistribution) {
        prizeItem.progress = true;
      }
    }
  }

  return events;
}

async function fetchMatches(MATCH_CONDITIONS) {
  const LIMIT = 1000;
  let offset = 0;
  const all = [];

  while (true) {
    const params = {
      wiki: WIKI,
      conditions: MATCH_CONDITIONS,
      limit: LIMIT,
      offset,
      order: "date desc",
    };

    console.log(`Fetching matches offset ${offset}`);
    const res = await axios.get(API_MATCH, { headers: HEADERS, params });
    const data = res.data.result;

    if (!data.length) break;

    const valid = data.filter((match) => hasValidHLTVLink(match.links));
    const formatted = valid.map(formatMatch);

    // Remove Showmatch parents (this is now unused and does not work due to cs wiki setup, DeadlockVRS might work one day using this)
    const filtered = formatted.filter(
      (m) => !m.parentEventPage?.toLowerCase().includes("showmatch"),
    );

    all.push(...formatted);

    if (data.length < LIMIT) break;
    offset += LIMIT;
    await new Promise((r) => setTimeout(r, 1000));
  }

  return all;
}

async function fetchPlacements(MATCH_CONDITIONS) {
  const all = [];
  const LIMIT = 1000;
  let offset = 0;

  while (true) {
    const params = {
      wiki: WIKI,
      conditions: MATCH_CONDITIONS,
      limit: LIMIT,
      offset,
    };

    const res = await axios.get(API_PLACEMENT, { headers: HEADERS, params });
    const data = res.data.result;
    if (!data.length) break;
    all.push(...data);
    offset += LIMIT;
    await new Promise((r) => setTimeout(r, 1000));
  }

  console.log(`Fetched ${all.length} placements`);

  return all;
}

async function fetchTournaments() {
  const all = [];
  const LIMIT = 1000;
  let offset = 0;

  while (true) {
    const params = {
      wiki: WIKI,
      conditions: TOURNAMENT_CONDITIONS,
      limit: LIMIT,
      offset,
    };

    const res = await axios.get(API_TOURNAMENT, { headers: HEADERS, params });
    const data = res.data.result;
    if (!data.length) break;
    all.push(...data);
    offset += LIMIT;
    await new Promise((r) => setTimeout(r, 1000));
  }

  console.log(`Fetched ${all.length} tournaments`);

  return all;
}
function buildPrizeLadders(placements) {
  const byPage = new Map();

  for (const p of placements) {
    const placement = String(p.placement ?? "").trim();
    if (!placement) continue; // no defined placements yet

    const template = String(p.opponenttemplate ?? "").toLowerCase();
    const name = String(p.opponentname ?? "").toLowerCase();
    const occupied = template !== "tbd" && name !== "tbd" && name !== "";

    if (!byPage.has(p.pagename)) byPage.set(p.pagename, []);
    byPage.get(p.pagename).push({
      placement,
      prize: p.prizemoney || 0,
      occupied,
    });
  }

  return byPage;
}

function applyPlacements(events, placements) {
  const placementMap = {};
  for (const p of placements) {
    const key = `${p.pagename}__${p.opponenttemplate}`;
    placementMap[key] = p;
  }

  for (const event of events) {
    if (!event.finished) continue;

    for (const item of event.prizeDistribution) {
      if (item.progress) continue;
      const key = `${event.parent}__${item.teamId}`;
      const placement = placementMap[key];
      if (placement) {
        item.prize = placement.prizemoney || 0;
        item.placement = placement.placement || "";
        item.shared = (placement.placement || "").includes("-");
      }
    }
  }
}

async function updateData({ backfillRosters = false, sourcePath, outputPath, includeUnfinished = false } = {}) {
  const today = new Date();
  const lastYear = new Date(today);

  // Create end data limit
  const tomorrow = new Date(today);
  tomorrow.setDate(today.getDate() + 1); // can ommit the +1 to use today either, only really an issue if theres a marked finished event but theres a match result error / cache error.

  lastYear.setFullYear(today.getFullYear() - 1);

  const MATCH_CONDITIONS = [
    `[[date::>${formatDate(lastYear)}]]`,
    `[[date::<${formatDate(tomorrow)}]]`,
    `([[publishertier::!]])`,
  ].join(" AND ");
  const source = sourcePath || MATCHDATA_PATH;
  const output = outputPath || MATCHDATA_PATH;
  const oldData = JSON.parse(fs.readFileSync(source, "utf-8"));
  const oldMatches = oldData.matches;
  const oldEvents = oldData.events;

  const oldMatchIds = new Set(oldMatches.map((m) => m.matchId));
  const oldEventIds = new Set(oldEvents.map((e) => e.eventId));
  const unfinishedEventIds = new Set(
    oldEvents.filter((e) => e.finished === false).map((e) => e.eventId),
  );

  const allNewMatches = await fetchMatches(MATCH_CONDITIONS);
  const newMatches = allNewMatches.filter((m) => !oldMatchIds.has(m.matchId));
  

  // Build roster lookup from full match knwoledge,
  // backfill any incomplete rosters on the matches being newly inserted this run
  if (backfillRosters) {
    const rosterMap = buildRosterMap([...oldMatches, ...newMatches]);
    backfillIncompleteRosters(newMatches, rosterMap);
  }

  const updatedMatches = [...oldMatches, ...newMatches];

  // Update eventId with online marker, split events in accordance to HLTV. accurate most of the time. May require some manual tinkerring
  const updatedWithEventId = updatedMatches.map((m) => ({
    ...m,
    eventId: generateEventId(m.eventId, !m.lan),
  }));

  const extractedEvents = extractEventsFromMatches(updatedWithEventId);
  const placements = await fetchPlacements(MATCH_CONDITIONS);
  applyPlacements(extractedEvents, placements);

  let prizeLadders = new Map();
  if (includeUnfinished) {
    const horizon = new Date(today);
    horizon.setDate(horizon.getDate() + LADDER_FORWARD_DAYS);
    const LADDER_CONDITIONS = [
      `[[date::>${formatDate(today)}]]`,
      `[[date::<${formatDate(horizon)}]]`,
      `([[publishertier::!]])`,
    ].join(" AND ");

    console.log(
      `Fetching prize for ` +
      `(${formatDate(today)} to ${formatDate(horizon)})`
    );
    const ladderPlacements = await fetchPlacements(LADDER_CONDITIONS);
    prizeLadders = buildPrizeLadders(ladderPlacements);
    console.log(`Prize ladders found for ${prizeLadders.size} event page(s)`);
  }

  const tournaments = await fetchTournaments();

  const tournamentMap = Object.fromEntries(
    tournaments.map((t) => [t.pagename, t]),
  );

  for (const event of extractedEvents) {
    const tournament = tournamentMap[event.eventPage];

    if (tournament?.enddate && !pushedEvents.has(event.eventId)) {
      const end = new Date(tournament.enddate);
      const todayOnly = new Date(today.toISOString().split("T")[0]);
      if (todayOnly <= end) {
        event.finished = false;
      }
    }

    if (tournament?.publishertier) {
      event.tier = tournament.publishertier;
    }

    if (tournament?.prizepool) {
      const eventPrize = tournament.prizepool; // important to note , Liquipedia does not necessarily display the true event prizepool due to the lack of handling of clubshare. This must be manually added after
      const formattedPrize = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 }).format(eventPrize);// issue is also most prevalent with Tier 1 events.
      event.prizePool = formattedPrize;
    }

    if (event.finished === false) {
      const ladder = prizeLadders.get(event.eventPage);
      if (ladder && ladder.length) event.prizeLadder = ladder;
    }
  }

  // data production

  // Get latest match start time
  const latestMatch = oldMatches.reduce((max, m) => {
    return m.matchStartTime > max ? m.matchStartTime : max;
  }, 0);

  const latestDate = new Date(latestMatch * 1000);

  // Format YYYYMMDD
  const pad = (n) => n.toString().padStart(2, "0");
  const dateStr = `${latestDate.getFullYear()}${pad(latestDate.getMonth() + 1)}${pad(latestDate.getDate())}`;

  const snapshotName = `matchdata_sample_${dateStr}.json`;
  const SNAPSHOT_PATH = path.join(DATA_DIR, snapshotName);

  if( source === output ) fs.renameSync(MATCHDATA_PATH, SNAPSHOT_PATH);

  console.log(`Previous sample snapshot created: ${snapshotName}`);

  const EVENTS_REPORT_PATH = path.join(
    DATA_DIR,
    includeUnfinished ? "updated_events_live.json" : "updated_events.json",
  );

  // update log to track for changes, potential needed fixes &/ club share
  const newOrUpdatedEvents = extractedEvents.filter(
    (e) =>
      !oldEventIds.has(e.eventId) ||
      unfinishedEventIds.has(e.eventId) ||
      pushedEvents.has(e.eventId),
  );

  const slimUpdate = newOrUpdatedEvents.map((e) => ({
    eventId: e.eventId,
    eventName: e.eventName,
    eventPage: e.eventPage,
    tier: e.tier,
    lan: e.lan,
    prizePool: e.prizePool,
    differingParent: e.differingParent,
    finished: e.finished,
  }));

  const filteredSlim = slimUpdate.filter((e) => !blockedEvents.has(e.eventId));

  fs.writeFileSync(EVENTS_REPORT_PATH, JSON.stringify(filteredSlim, null, 2));
  chmodIfPermitted(EVENTS_REPORT_PATH);

  console.log("Updated events report saved");

  const mergedEventMap = new Map(
    [...oldEvents, ...newOrUpdatedEvents].map((e) => [e.eventId, e]),
  );

  const finalEvents = [...mergedEventMap.values()];

  const eventWanted = (e) => e.finished || includeUnfinished;
  const keptEventIds = new Set(finalEvents.filter(eventWanted).map(e => e.eventId));

  const filteredMatches = updatedWithEventId.filter(
  (m) =>
    !blockedMatches.has(m.matchId) &&
    !blockedEvents.has(m.eventId) &&
    keptEventIds.has(m.eventId) 
  );

  const filteredEvents = finalEvents.filter(
    (e) => !blockedEvents.has(e.eventId) && eventWanted(e)
  );

  // Sort by matchStartTime, then matchId 
  filteredMatches.sort((a, b) => {
    if (a.matchStartTime !== b.matchStartTime) return a.matchStartTime - b.matchStartTime;
    return a.matchId.localeCompare(b.matchId);
  });

  // Ensure startTimes are unique
  const seenTimestamps = new Set();
  for (const match of filteredMatches) {
    let ts = match.matchStartTime;
    while (seenTimestamps.has(ts)) ts++;
    seenTimestamps.add(ts);
    match.matchStartTime = ts;
  }

  fs.writeFileSync(
    output,
    JSON.stringify({ matches: filteredMatches, events: filteredEvents }, null, 2),
  );
  chmodIfPermitted(output);

  if (backfillRosters) {
    const PUBLISH_DIR = path.join(DATA_DIR, "publish");
    const PUBLISH_PATH = path.join(PUBLISH_DIR, "matchdata.json");

    fs.mkdirSync(PUBLISH_DIR, { recursive: true });

    fs.writeFileSync(
      PUBLISH_PATH,
      JSON.stringify(
        {
          matches: filteredMatches,
          events: filteredEvents,
        },
        null,
        2,
      ),
    );
    chmodIfPermitted(PUBLISH_PATH);

    console.log(`Matchdata published for usage`);
  }

  console.log(
    `Updated matchdata.json: ${newMatches.length} new matches, ${newOrUpdatedEvents.length} new/updated events`,
  );
}

module.exports = { updateData };

if (require.main === module) {
  require("dotenv").config({ path: path.join(__dirname, "..", ".env") });
  const backfillRosters = process.argv.includes("--backfill-rosters");
  updateData({ backfillRosters }).catch((err) => {
    console.error("Update failed:", err.message);
  });
}
