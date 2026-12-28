// Usage statistics from the IONOS access logs, run locally only.
//
//   npm run stats               write anonymous counts to stats/usage.json
//   npm run stats -- --list     show the log folder (names, sizes, dates)
//
// Login: STATS_SFTP_HOST and STATS_SFTP_USER in .env, the password in the
// macOS Keychain (service "kangaroos-stats-sftp"). Log lines are reduced to
// counts in memory: no IP address, user agent or raw line is ever written to
// disk. Visitors per day are counted with a hash of address + browser + day
// and a random salt that only lives while the script runs.
//
// IONOS keeps the logs for about eight weeks only. The counts per day are
// therefore kept in stats/history.json (local, git-ignored) and every run
// merges the days still in the logs into it. Do not delete that file: older
// days cannot be rebuilt.

import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import SftpClient from "ssh2-sftp-client";

// Pinned host key (ED25519) of the IONOS SFTP server, checked on 2026-10-26.
const HOST_KEY_SHA256 = "1gx2w8Rtv3wCgi7Jh8myf/KVd72cRQbow03UP8P095Q";
const KEYCHAIN_SERVICE = "kangaroos-stats-sftp";
const LOG_DIR = "/logs";
const OUT_FILE = "stats/usage.json";
const HISTORY_FILE = "stats/history.json";

const HOSTS = new Set(["bretten-kangaroos.net", "www.bretten-kangaroos.net", "neu.bretten-kangaroos.net"]);
// The domain moved from the old WordPress site to this one on 2026-10-30; count
// from the first full day after that, so no old-site traffic is mixed in.
const FIRST_DAY = "2026-10-31";

const BOT_AGENT =
  /bot|crawl|spider|slurp|scan|preview|monitor|fetch|http-client|headless|lighthouse|curl|wget|python|go-http|java\/|okhttp|axios|node|php|ruby|perl|wordpress|feed|rss|facebookexternalhit|whatsapp|telegram|discord|skype|embedly|bingpreview|semrush|ahrefs|mj12|dotbot|petal|bytespider|gptbot|claude|anthropic|perplexity|ccbot|dataforseo|censys|zgrab|masscan|nmap|nikto|sqlmap/i;
const ASSET = /\.(css|js|mjs|map|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|eot|xml|txt|json|webmanifest|mp4|webm|zip|php\d?|pl|py)$/i;
// Attack probes, not broken links: keep them out of the 404 list.
const PROBE = /^\/(wp-json|wp-admin|wp-includes|\.|ip$|ipfs|cgi-bin|vendor|admin|phpmyadmin|xmlrpc|owa|actuator|server-status|boaform|hnap|autodiscover)|\/\./i;
const MONTHS = { Jan: 1, Feb: 2, Mar: 3, Apr: 4, May: 5, Jun: 6, Jul: 7, Aug: 8, Sep: 9, Oct: 10, Nov: 11, Dec: 12 };
// IP host "-" ... [25/Oct/2026:00:00:12 +0200] "GET /path HTTP/1.1" 200 267 host "referer" "agent" "…"
const LINE =
  /^(\S+) \S+ \S+ \[(\d{2})\/(\w{3})\/(\d{4}):(\d{2}):\d{2}:\d{2} [^\]]+\] "(\S+) (\S+)[^"]*" (\d{3}) \S+ (\S+) "([^"]*)" "([^"]*)"/;

function readEnv(file = ".env") {
  const env = {};
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m) env[m[1]] = m[2].replace(/^(["'])(.*)\1$/, "$2");
  }
  return env;
}

function keychainPassword() {
  return execFileSync("security", ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-w"], {
    encoding: "utf8",
  }).trim();
}

async function connect() {
  const env = readEnv();
  if (!env.STATS_SFTP_HOST || !env.STATS_SFTP_USER) {
    throw new Error("STATS_SFTP_HOST and STATS_SFTP_USER must be set in .env");
  }
  const sftp = new SftpClient();
  await sftp.connect({
    host: env.STATS_SFTP_HOST,
    username: env.STATS_SFTP_USER,
    password: keychainPassword(),
    hostVerifier: (key) =>
      createHash("sha256").update(key).digest("base64").replace(/=+$/, "") === HOST_KEY_SHA256,
    readyTimeout: 20000,
  });
  return sftp;
}

async function list(sftp) {
  const files = (await sftp.list(LOG_DIR)).sort((a, b) => b.modifyTime - a.modifyTime);
  for (const f of files) {
    console.log(
      `${new Date(f.modifyTime).toISOString().slice(0, 16)}  ${String(f.size).padStart(10)}  ${f.name}${f.type === "d" ? "/" : ""}`,
    );
  }
}

// Paths into German sections (old WordPress links are redirected, not counted).
function section(path) {
  const p = path.toLowerCase();
  if (p === "/" || p === "/index.html") return "Startseite";
  if (/^\/(news|aktuelles|\d{4}\/\d{2}\/\d{2}|category)(\/|$)/.test(p)) return "News";
  if (/^\/(teams|herren|jugend|schueler|t-ball|softball)(\/|$)/.test(p)) return "Teams";
  if (/^\/(spielplan|heimspiele)/.test(p)) return "Spielplan";
  if (/^\/tabellen/.test(p)) return "Tabellen";
  if (/^\/(probetraining|mehr\/training)/.test(p)) return "Probetraining";
  if (/^\/(xmas-ball|turnieranmeldung)/.test(p)) return "Xmas-Ball";
  if (/^\/(ballpark|anfahrt)/.test(p)) return "Ballpark";
  if (/^\/(vereinsgeschichte|foerderverein|bkil|sponsoren|downloads|mehr\/downloads|kontakt)/.test(p)) return "Verein";
  if (/^\/(impressum|datenschutz)/.test(p)) return "Impressum/Datenschutz";
  return "Sonstige";
}

function referrerSource(referer, ownHost) {
  if (!referer || referer === "-") return "Direkt";
  let host;
  try {
    host = new URL(referer).hostname.replace(/^www\./, "");
  } catch {
    return "Sonstige";
  }
  if (host.endsWith("bretten-kangaroos.net") || host === ownHost) return null; // internal click
  if (/google\./.test(host)) return "Google";
  if (/bing\.|duckduckgo|ecosia|qwant|yahoo|startpage|brave/.test(host)) return "Andere Suchmaschinen";
  if (/facebook|fb\.|instagram/.test(host)) return "Facebook/Instagram";
  if (/baseball-softball\.de|bsm|dbv/.test(host)) return "Verband/BSM";
  return "Andere Websites";
}

const device = (agent) => (/ipad|tablet/i.test(agent) ? "Tablet" : /mobi|android|iphone/i.test(agent) ? "Handy" : "Computer");
const newDay = () => ({
  pageviews: 0, visitors: 0, botRequests: 0, signups: 0,
  sections: {}, pages: {}, devices: {}, sources: {}, hourByWeekday: {}, calendar: {}, downloads: {}, notFound: {},
});
const inc = (obj, key, by = 1) => (obj[key] = (obj[key] ?? 0) + by);

function aggregate(lines, stats, salt) {
  for (const line of lines) {
    const m = LINE.exec(line);
    if (!m) {
      stats.unparsed++;
      continue;
    }
    const [, ip, dd, mon, yyyy, hh, method, rawPath, status, vhost, referer, agent] = m;
    if (!HOSTS.has(vhost.toLowerCase())) continue;
    const day = `${yyyy}-${String(MONTHS[mon]).padStart(2, "0")}-${dd}`;
    if (day < FIRST_DAY) continue;
    const path = rawPath.split("?")[0].split("#")[0];
    const s = (stats.days[day] ??= newDay());

    if (method === "POST" && path === "/signup.php") {
      s.signups++;
      continue;
    }
    if (method !== "GET" && method !== "HEAD") continue;
    if (!agent || agent === "-" || BOT_AGENT.test(agent)) {
      s.botRequests++;
      continue;
    }

    if (/^\/kalender\/.+\.ics$/.test(path) && status === "200") {
      // Calendar apps poll the feed; count distinct subscribers per day.
      const feed = path.replace(/^\/kalender\//, "");
      const key = createHash("sha256").update(salt + ip + agent + day + feed).digest("base64");
      if (!stats.seen.has(key)) {
        stats.seen.add(key);
        inc(s.calendar, feed);
      }
      continue;
    }
    if (/\.pdf$/i.test(path) && (status === "200" || status === "206")) {
      inc(s.downloads, decodeURIComponent(path.split("/").pop()));
      continue;
    }
    if (status === "404" && !ASSET.test(path) && !PROBE.test(path)) {
      inc(s.notFound, path);
      continue;
    }
    if (status !== "200" && status !== "304") continue;
    if (ASSET.test(path) || /^\/(wp-|_astro|images|files|feed|xmlrpc|signup)/.test(path)) continue;

    const date = new Date(`${day}T00:00:00`);
    s.pageviews++;
    inc(s.sections, section(path));
    inc(s.pages, decodeURIComponent(path.replace(/\/$/, "") || "/"));
    inc(s.devices, device(agent));
    inc(s.hourByWeekday, `${(date.getDay() + 6) % 7}-${Number(hh)}`); // 0 = Monday
    const source = referrerSource(referer, vhost);
    if (source) inc(s.sources, source);

    const visitor = createHash("sha256").update(salt + ip + agent + day).digest("base64");
    if (!stats.seen.has(visitor)) {
      stats.seen.add(visitor);
      s.visitors++;
    }
  }
}

const top = (obj, n) =>
  Object.fromEntries(
    Object.entries(obj)
      .sort((a, b) => b[1] - a[1])
      .slice(0, n),
  );

function readHistory() {
  try {
    return JSON.parse(readFileSync(HISTORY_FILE, "utf8"));
  } catch (err) {
    // Only a missing file may start a new history; a broken one must not be overwritten.
    if (err.code !== "ENOENT") throw err;
    console.warn(`${HISTORY_FILE} not found, starting a new history from the logs`);
    return { base: null, days: {} };
  }
}

// A day can be incomplete on either side (today, or the oldest log already
// partly deleted), so keep whichever version saw more requests.
function mergeDays(history, days) {
  const requests = (d) => d.pageviews + d.botRequests;
  for (const [day, counts] of Object.entries(days)) {
    const stored = history.days[day];
    if (!stored || requests(counts) >= requests(stored)) history.days[day] = counts;
  }
  history.days = Object.fromEntries(Object.entries(history.days).sort(([a], [b]) => (a < b ? -1 : 1)));
}

// Totals over the whole history. `base` holds breakdowns of early days that
// are only known as a sum; their daily counts are in `days` like all others.
function totals(history) {
  const site = newDay();
  for (const key of ["pageviews", "visitors", "botRequests", "signups"]) {
    site[key] = Object.fromEntries(Object.entries(history.days).map(([day, d]) => [day, d[key]]));
  }
  for (const part of [history.base, ...Object.values(history.days)]) {
    for (const key of ["sections", "pages", "devices", "sources", "hourByWeekday", "calendar", "downloads", "notFound"]) {
      for (const [name, n] of Object.entries(part?.[key] ?? {})) inc(site[key], name, n);
    }
  }
  return site;
}

async function collect(sftp) {
  const history = readHistory();
  const salt = randomBytes(32).toString("hex");
  const stats = { unparsed: 0, seen: new Set(), days: {} };

  const files = (await sftp.list(LOG_DIR)).filter((f) => f.type === "-" && /^access\.log\.\d/.test(f.name));
  for (const f of files) {
    const buf = await sftp.get(`${LOG_DIR}/${f.name}`);
    const text = (f.name.endsWith(".gz") ? gunzipSync(buf) : buf).toString("utf8");
    aggregate(text.split("\n"), stats, salt);
    process.stdout.write(`${f.name} `);
  }
  console.log();

  mergeDays(history, stats.days);
  const site = totals(history);
  const days = Object.keys(history.days);
  const out = {
    generatedAt: new Date().toISOString(),
    period: { from: days[0], to: days.at(-1) },
    note: "Anonyme Zählung aus den IONOS-Zugriffsprotokollen, Bots herausgefiltert. Keine IP-Adressen gespeichert.",
    site: {
      ...site,
      pages: top(site.pages, 40),
      downloads: top(site.downloads, 20),
      notFound: top(site.notFound, 30),
    },
  };
  mkdirSync("stats/dashboard", { recursive: true });
  writeFileSync(`${HISTORY_FILE}.tmp`, JSON.stringify(history));
  renameSync(`${HISTORY_FILE}.tmp`, HISTORY_FILE);
  writeFileSync(OUT_FILE, JSON.stringify(out, null, 1));
  writeDashboardFiles(out);
  console.log(`Written ${OUT_FILE}: ${out.period.from} – ${out.period.to}, ${stats.unparsed} unparsed lines`);
}

// Flat row files for the claude.ai dashboard: one per day, and one row per
// breakdown value (dimension = Bereich, Seite, Quelle, …).
function writeDashboardFiles(out) {
  const s = out.site;
  const daily = [];
  const breakdown = [];
  for (const day of Object.keys(s.pageviews)) {
    daily.push({
      day,
      pageviews: s.pageviews[day],
      visitors: s.visitors[day],
      botRequests: s.botRequests[day],
      signups: s.signups[day],
    });
  }
  const add = (dimension, obj) => {
    for (const [key, views] of Object.entries(obj)) breakdown.push({ dimension, key, views });
  };
  add("Bereich", s.sections);
  add("Seite", s.pages);
  add("Quelle", s.sources);
  add("Gerät", s.devices);
  add("Stunde", s.hourByWeekday); // key "<weekday 0=Mo>-<hour>"
  add("Download", s.downloads);
  add("Nicht gefunden", s.notFound);
  add("Kalender", s.calendar);
  writeFileSync("stats/dashboard/daily.json", JSON.stringify(daily));
  writeFileSync("stats/dashboard/breakdown.json", JSON.stringify(breakdown));
}

const sftp = await connect();
try {
  if (process.argv.includes("--list")) await list(sftp);
  else await collect(sftp);
} finally {
  await sftp.end();
}
