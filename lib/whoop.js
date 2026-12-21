import { cache } from "react";

const API = "https://api.prod.whoop.com";
const KEY = "portfolio:whoop:tokens";

export const whoopConfigured = () => Boolean(
  process.env.WHOOP_CLIENT_ID && process.env.WHOOP_CLIENT_SECRET &&
  process.env.WHOOP_REDIRECT_URI && process.env.KV_REST_API_URL && process.env.KV_REST_API_TOKEN
);

async function redis(command) {
  const response = await fetch(process.env.KV_REST_API_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.KV_REST_API_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify(command),
    cache: "no-store",
  });
  if (!response.ok) throw new Error("Token storage unavailable");
  const data = await response.json();
  if (data.error) throw new Error("Token storage error");
  return data.result;
}

export async function saveTokens(tokens) {
  if (!tokens?.access_token || !tokens?.refresh_token) throw new Error("Incomplete WHOOP tokens");
  await redis(["SET", KEY, JSON.stringify({
    access_token: tokens.access_token,
    refresh_token: tokens.refresh_token,
    expires_at: Date.now() + (tokens.expires_in || 3600) * 1000,
  })]);
}

async function getTokens() {
  const raw = await redis(["GET", KEY]);
  return raw ? (typeof raw === "string" ? JSON.parse(raw) : raw) : null;
}

export async function getAccessToken() {
  const tokens = await getTokens();
  if (!tokens) return null;
  if (tokens.expires_at > Date.now() + 120000) return tokens.access_token;
  // A short-lived distributed lock avoids rotating the same refresh token twice.
  const lock = await redis(["SET", KEY + ":lock", "1", "NX", "EX", "30"]);
  if (lock !== "OK") return null;
  try {
    const latest = await getTokens();
    if (latest?.expires_at > Date.now() + 120000) return latest.access_token;
    const response = await fetch(API + "/oauth/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token", refresh_token: latest.refresh_token,
        client_id: process.env.WHOOP_CLIENT_ID,
        client_secret: process.env.WHOOP_CLIENT_SECRET,
        scope: "offline",
      }),
      cache: "no-store",
    });
    if (!response.ok) throw new Error("WHOOP token refresh failed");
    const refreshed = await response.json();
    await saveTokens(refreshed);
    return refreshed.access_token;
  } finally {
    await redis(["DEL", KEY + ":lock"]);
  }
}

async function getCollection(path, token) {
  const response = await fetch(API + "/developer/v2/" + path + "?limit=5", {
    headers: { Authorization: `Bearer ${token}` },
    next: { revalidate: 600 },
  });
  if (!response.ok) throw new Error("WHOOP data unavailable");
  const data = await response.json();
  return data.records || [];
}

export const getWhoopSnapshot = cache(async () => {
  if (!whoopConfigured()) return null;
  try {
    const token = await getAccessToken();
    if (!token) return null;
    const [recoveries, sleeps, cycles] = await Promise.all([
      getCollection("recovery", token),
      getCollection("activity/sleep", token),
      getCollection("cycle", token),
    ]);
    const recovery = recoveries.find(r => r.score_state === "SCORED" && r.score?.recovery_score != null);
    const sleep = sleeps.find(s => !s.nap && s.score_state === "SCORED" && s.score?.sleep_performance_percentage != null);
    const cycle = cycles.find(c => c.score_state === "SCORED" && c.score?.strain != null);
    if (!recovery && !sleep && !cycle) return null;
    return {
      recovery: recovery?.score?.recovery_score ?? null,
      sleep: sleep?.score?.sleep_performance_percentage ?? null,
      strain: cycle?.score?.strain ?? null,
      updated: new Date().toISOString(),
    };
  } catch (error) {
    console.error("WHOOP snapshot unavailable:", error.message);
    return null;
  }
});

export const HISTORY_DEFAULT_DAYS = 30;
export const HISTORY_MAX_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

const minutes = (milli) => (typeof milli === "number" ? Math.round(milli / MINUTE_MS) : null);
const round = (value, digits = 1) => (typeof value === "number" ? Number(value.toFixed(digits)) : null);

// Calendar date of a WHOOP timestamp in the wearer's own time zone, e.g. "2026-12-21".
function localDate(timestamp, offset) {
  if (!timestamp) return null;
  const match = /^([+-])(\d{2}):?(\d{2})$/.exec(offset || "");
  const shift = match ? (match[1] === "-" ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3])) * MINUTE_MS : 0;
  return new Date(Date.parse(timestamp) + shift).toISOString().slice(0, 10);
}

// Reads every record since `start`, following WHOOP's next_token pagination (25 per page).
async function getCollectionSince(path, token, start, maxPages = 10) {
  const records = [];
  let nextToken = null;
  for (let page = 0; page < maxPages; page++) {
    const params = new URLSearchParams({ limit: "25", start });
    if (nextToken) params.set("nextToken", nextToken);
    const response = await fetch(API + "/developer/v2/" + path + "?" + params, {
      headers: { Authorization: `Bearer ${token}` },
      next: { revalidate: 600 },
    });
    if (!response.ok) throw new Error("WHOOP data unavailable");
    const data = await response.json();
    records.push(...(data.records || []));
    nextToken = data.next_token;
    if (!nextToken) break;
  }
  return records;
}

function summarizeSleep(sleep) {
  if (!sleep) return null;
  const score = sleep.score_state === "SCORED" ? sleep.score : null;
  const stages = score?.stage_summary;
  const asleep = stages
    ? stages.total_light_sleep_time_milli + stages.total_slow_wave_sleep_time_milli + stages.total_rem_sleep_time_milli
    : null;
  return {
    start: sleep.start,
    end: sleep.end,
    performance_percent: round(score?.sleep_performance_percentage),
    efficiency_percent: round(score?.sleep_efficiency_percentage),
    consistency_percent: round(score?.sleep_consistency_percentage),
    asleep_minutes: minutes(asleep),
    in_bed_minutes: minutes(stages?.total_in_bed_time_milli),
    light_minutes: minutes(stages?.total_light_sleep_time_milli),
    deep_minutes: minutes(stages?.total_slow_wave_sleep_time_milli),
    rem_minutes: minutes(stages?.total_rem_sleep_time_milli),
    awake_minutes: minutes(stages?.total_awake_time_milli),
    disturbances: stages?.disturbance_count ?? null,
    respiratory_rate: round(score?.respiratory_rate),
  };
}

// One entry per WHOOP day (cycle), newest first, joining recovery and the main sleep.
export async function getWhoopHistory(days = HISTORY_DEFAULT_DAYS) {
  if (!whoopConfigured()) return null;
  const token = await getAccessToken();
  if (!token) return null;
  // Start at a UTC midnight so the request URL, and therefore the cache entry, is stable for the day.
  const start = new Date(Math.floor(Date.now() / DAY_MS) * DAY_MS - days * DAY_MS).toISOString();
  const [cycles, recoveries, sleeps] = await Promise.all([
    getCollectionSince("cycle", token, start),
    getCollectionSince("recovery", token, start),
    getCollectionSince("activity/sleep", token, start),
  ]);
  const recoveryByCycle = new Map(recoveries.map(r => [r.cycle_id, r]));
  const sleepByCycle = new Map();
  for (const sleep of sleeps) {
    if (sleep.nap || sleepByCycle.has(sleep.cycle_id)) continue;
    sleepByCycle.set(sleep.cycle_id, sleep);
  }
  const daysOut = cycles
    .sort((a, b) => Date.parse(b.start) - Date.parse(a.start))
    .map(cycle => {
      const recovery = recoveryByCycle.get(cycle.id);
      const recoveryScore = recovery?.score_state === "SCORED" ? recovery.score : null;
      const cycleScore = cycle.score_state === "SCORED" ? cycle.score : null;
      const sleep = sleepByCycle.get(cycle.id);
      // A WHOOP day starts when you fall asleep, so label it by the morning you woke up.
      const date = sleep?.end
        ? localDate(sleep.end, sleep.timezone_offset)
        : localDate(new Date(Date.parse(cycle.start) + 12 * 60 * MINUTE_MS).toISOString(), cycle.timezone_offset);
      return {
        date,
        cycle_start: cycle.start,
        cycle_end: cycle.end ?? null,
        in_progress: !cycle.end,
        recovery: {
          score_percent: recoveryScore?.recovery_score ?? null,
          hrv_rmssd_ms: round(recoveryScore?.hrv_rmssd_milli),
          resting_heart_rate: recoveryScore?.resting_heart_rate ?? null,
          spo2_percent: round(recoveryScore?.spo2_percentage),
          skin_temp_celsius: round(recoveryScore?.skin_temp_celsius),
          calibrating: recoveryScore?.user_calibrating ?? null,
        },
        sleep: summarizeSleep(sleep),
        strain: {
          score: round(cycleScore?.strain),
          kilojoules: round(cycleScore?.kilojoule, 0),
          average_heart_rate: cycleScore?.average_heart_rate ?? null,
          max_heart_rate: cycleScore?.max_heart_rate ?? null,
        },
      };
    });
  return { days: daysOut, range_start: start, generated_at: new Date().toISOString() };
}
