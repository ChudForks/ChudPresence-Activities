const SITE = 'https://www.crunchyroll.com';
const LOGO = 'https://raw.githubusercontent.com/ChudForks/ChudPresence-Activities/main/activities/crunchyroll/icon.png';
// Series posters are Crunchyroll's own 2x3 key art. Watch pages never name it, so the
// Activity remembers the key art each series card or series page shows.
const POSTER_BASE = 'https://imgsrv.crunchyroll.com/cdn-cgi/image/fit=contain%2Cformat=auto%2Cquality=85%2Cwidth=480%2Cheight=720/display/keyart/';
const POSTER_STORAGE_KEY = 'seriesPosters';
const MAX_POSTERS = 300;
const POSTER_SCAN_MS = 2000;
const SERIES_ID = /^[A-Za-z0-9]{6,20}$/;
const POSTER_ASSET = /^[A-Za-z0-9]{1,32}-base_asset_2x3-[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,4})?$/;
const KEYART = /\/display\/keyart\/([A-Za-z0-9]{1,32})-base_asset_(2x3|16x9)-([A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,4})?)(?![A-Za-z0-9-])/;
// Browsing shares only the section. Search text, account pages, and anything else clear.
const SECTIONS = [
  [/^\/(?:discover)?$/, 'Browsing Crunchyroll'],
  [/^\/search$/, 'Searching Crunchyroll'],
  [/^\/simulcasts?(?:\/|$)/, 'Browsing simulcasts'],
  [/^\/simulcastcalendar$/, 'Viewing the release calendar'],
  [/^\/videos(?:\/|$)/, 'Browsing anime'],
  [/^\/(?:watchlist|crunchylists|history)(?:\/|$)/, 'Browsing My Lists'],
];

// Crunchyroll changes the address before it draws the next page. Until an episode or
// series page names itself, keep what is showing, checking again every LOADING_CHECK_MS.
const PAGE_LOAD_GRACE_MS = 5000;
const LOADING_CHECK_MS = 250;
const REPORT_GAP_MS = 1000;
const PLAYER_ROOTS = '#player-container, .erc-current-media-info, main, [data-t="watch-page"]';
// Parts only an episode page has, unlike the series links on cards elsewhere.
const WATCH_PAGE_INFO = '.erc-current-media-info, [data-t="current-media-info"], .show-title-link';

let lastSerialized = null;
let lastSentAt = 0;
let navigatedAt = -Infinity;
let nextTickAt = 0;
let activitySettings = { displayOrder: 'series', seriesPosters: false, showBrowsing: true };
const posters = new Map();
let postersReady = false;
let postersChanged = false;
let lastPosterScan = -Infinity;

function textOf(el) {
  return (el?.textContent || '').replace(/\s+/g, ' ').trim();
}

function clip(value) {
  return String(value || '').slice(0, 256);
}

function firstText(selectors) {
  for (const selector of selectors) {
    const value = textOf(document.querySelector(selector));
    if (value) return value;
  }
  return '';
}

function firstHref(selectors) {
  for (const selector of selectors) {
    const href = document.querySelector(selector)?.href;
    if (href) return href;
  }
  return '';
}

function metaContent(names) {
  for (const name of names) {
    const element = document.querySelector(
      `meta[property="${name}"], meta[name="${name}"]`,
    );
    const value = element?.content?.trim();
    if (value) return value;
  }
  return '';
}

function jsonLdItems() {
  const items = [];
  for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
    try {
      const parsed = JSON.parse(script.textContent || 'null');
      const roots = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of roots) {
        if (!item || typeof item !== 'object') continue;
        items.push(item);
        if (item['@graph']) items.push(...(Array.isArray(item['@graph']) ? item['@graph'] : [item['@graph']]));
      }
    } catch {
      // Crunchyroll may expose incomplete JSON-LD while navigating.
    }
  }
  return items;
}

function isEpisodeRecord(item) {
  const type = String(item?.['@type'] || '');
  return Boolean(item) && (type.includes('TVEpisode') || type.includes('Movie') || type.includes('VideoObject') ||
    item.episodeNumber != null || Boolean(item.partOfSeries) || Boolean(item.partOfSeason));
}

// Right after the address changes, the page can still hold the last page's records:
// a series record, or another episode's. Neither describes this episode.
function jsonLd(items = jsonLdItems()) {
  const mediaId = mediaIdFromPath();
  const current = items.filter((item) => {
    const watchId = String(item['@id'] || item.url || '').match(/\/watch\/([A-Za-z0-9]+)/)?.[1];
    return !(mediaId && watchId && watchId !== mediaId) && !String(item['@type'] || '').includes('TVSeries');
  });
  return current.find(isEpisodeRecord) || current[0] || null;
}

function parsePageTitle(value) {
  const title = String(value || '').trim();
  const episode = title.match(/^(.*?)\s+Episode\s+(\d+)\s*[-–:]\s*(.+)$/i);
  if (episode) {
    return { series: episode[1].trim(), episode: episode[3].trim(), season: 0, number: Number(episode[2]) || 0 };
  }
  const short = title.match(/^(.*?)\s+(?:S(\d+)\s*)?E(\d+)\s*[-–:]\s*(.+)$/i);
  if (short) {
    return {
      series: short[1].trim(), episode: short[4].trim(),
      season: Number(short[2]) || 0, number: Number(short[3]) || 0,
    };
  }
  return { series: title, episode: '', season: 0, number: 0 };
}

function stripEpisodePrefix(value) {
  const title = String(value || '').trim();
  const prefixed = title.match(/^(?:S(\d+)\s*)?E(\d+)(?:\s*[—\-–:]\s*(.+))?$/i);
  if (prefixed) {
    return { name: (prefixed[3] || '').trim(), season: Number(prefixed[1]) || 0, number: Number(prefixed[2]) || 0 };
  }
  const words = title.match(/^Episode\s+(\d+)(?:\s*[—\-–:]\s*(.+))?$/i);
  if (words) return { name: (words[2] || '').trim(), season: 0, number: Number(words[1]) || 0 };
  return { name: title.replace(/\s+-\s+/g, ' — '), season: 0, number: 0 };
}

// Signed-in pages name the episode "Season 1 Part 4 | E155 - Title" in JSON-LD.
function withoutSeasonPrefix(value, seasonName) {
  const title = String(value || '').trim();
  const name = String(seasonName || '').trim();
  return name && title.startsWith(`${name} | `) ? title.slice(name.length + 3).trim() : title;
}

// Crunchyroll splits long seasons into parts, such as Season 1 Part 4, and numbers
// each part's season 4 in its data. The part's own name keeps the label right, and
// JSON-LD numbers the episode within that part.
function episodeLabel(seasonName, seasonNumber, episodeNumber) {
  const name = String(seasonName || '').trim();
  if (name && /\bepisode\s+\d+\b/i.test(name)) return name;
  const season = Number(seasonNumber) || 0;
  const episode = Number(episodeNumber) || 0;
  const episodeText = episode ? `Episode ${episode}` : '';
  if (name && episodeText) return `${name}, ${episodeText}`;
  if (name) return name;
  if (season && episodeText) return `Season ${season}, ${episodeText}`;
  if (episodeText) return episodeText;
  return season ? `Season ${season}` : '';
}

function parseIsoDuration(value) {
  const match = typeof value === 'string' && value.match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$/i);
  if (!match) return 0;
  return (Number(match[1]) || 0) * 3600 + (Number(match[2]) || 0) * 60 + (Number(match[3]) || 0);
}

function mediaIdFromPath() {
  return location.pathname.match(/\/watch\/([A-Za-z0-9]+)/)?.[1] || '';
}

function isWatchPage() {
  return /\/watch\//.test(location.pathname || '');
}

// Paths without a language prefix such as /pt-br, and without a trailing slash.
function sitePath() {
  const path = (location.pathname || '/').replace(/^\/[a-z]{2}(?:-[a-z0-9]{2,4})?(?=\/|$)/i, '').replace(/\/+$/, '');
  return path || '/';
}

function pageTitle() {
  return (document.title || '')
    .replace(/\s+[|\-–]\s+Watch on Crunchyroll\s*$/i, '')
    .replace(/\s+[|\-–]\s+Crunchyroll\s*$/i, '')
    .replace(/^Watch\s+/i, '')
    .trim();
}

function safeCrunchyrollUrl(value) {
  try {
    const url = new URL(value, location.origin);
    if (url.protocol !== 'https:' || !/(^|\.)crunchyroll\.com$/i.test(url.hostname)) return '';
    return url.toString().slice(0, 2048);
  } catch {
    return '';
  }
}

function seriesIdOf(value) {
  const id = String(value || '').match(/\/series\/([A-Za-z0-9]+)/)?.[1] || '';
  return SERIES_ID.test(id) ? id : '';
}

function seriesUrl() {
  const href = firstHref([
    'a.show-title-link',
    '.show-title-link',
    '.erc-current-media-info a[href*="/series/"]',
    'a[href*="/series/"]',
  ]);
  if (!href) return '';
  try {
    const url = new URL(href, location.origin);
    if (!/(^|\.)crunchyroll\.com$/i.test(url.hostname)) return '';
    url.search = '';
    url.hash = '';
    return safeCrunchyrollUrl(url.toString());
  } catch {
    return '';
  }
}

function watchUrl(mediaId) {
  try {
    const url = new URL(location.href);
    url.hash = '';
    url.search = '';
    if (mediaId) url.pathname = `/watch/${encodeURIComponent(mediaId)}`;
    return safeCrunchyrollUrl(url.toString());
  } catch {
    return '';
  }
}

function imageUrl(value) {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = imageUrl(item);
      if (found) return found;
    }
    return '';
  }
  if (value && typeof value === 'object') return imageUrl(value.url || value.contentUrl || value.src || '');
  if (typeof value !== 'string' || !value || value.startsWith('data:')) return '';
  try {
    const url = new URL(value, location.origin);
    return url.protocol === 'https:' ? url.toString().slice(0, 2048) : '';
  } catch {
    return '';
  }
}

function hasStorage() {
  try {
    return typeof ChudPresence.storage?.get === 'function' && typeof ChudPresence.storage?.set === 'function';
  } catch {
    return false;
  }
}

function posterUrl(seriesId) {
  const asset = seriesId && posters.get(seriesId);
  return asset ? `${POSTER_BASE}${asset}` : '';
}

// Newest first to be kept: the oldest entries go once the list is full. A poster read
// from a series card is exact; one derived from a series page's wide key art only fills a gap.
function rememberPoster(seriesId, asset, exact) {
  if (!SERIES_ID.test(seriesId) || !POSTER_ASSET.test(asset)) return;
  if (posters.get(seriesId) === asset || (!exact && posters.has(seriesId))) return;
  posters.delete(seriesId);
  posters.set(seriesId, asset);
  while (posters.size > MAX_POSTERS) posters.delete(posters.keys().next().value);
  postersChanged = true;
}

function savePosters() {
  if (!postersChanged || !postersReady || !hasStorage()) return;
  postersChanged = false;
  try {
    void ChudPresence.storage.set(POSTER_STORAGE_KEY, Object.fromEntries(posters)).catch(() => {});
  } catch {
    // The posters still work on this page.
  }
}

async function loadPosters() {
  if (hasStorage()) {
    let stored = null;
    try { stored = await ChudPresence.storage.get(POSTER_STORAGE_KEY); } catch { stored = null; }
    const fresh = [...posters];
    posters.clear();
    if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
      for (const [seriesId, asset] of Object.entries(stored)) {
        if (SERIES_ID.test(seriesId) && POSTER_ASSET.test(asset)) posters.set(seriesId, asset);
      }
    }
    for (const [seriesId, asset] of fresh) {
      posters.delete(seriesId);
      posters.set(seriesId, asset);
    }
    while (posters.size > MAX_POSTERS) posters.delete(posters.keys().next().value);
  }
  postersReady = true;
  savePosters();
}

function keyartOf(image) {
  const sources = [image?.currentSrc, image?.getAttribute?.('src'), image?.getAttribute?.('srcset'), image?.src]
    .filter((value) => typeof value === 'string' && value).join(' ');
  return KEYART.exec(sources);
}

function linkSeriesId(link) {
  return seriesIdOf(link?.getAttribute?.('href') || link?.href || '');
}

// The poster inside a series card. A container that links to more than one series is a
// row of cards, so its images cannot be told apart.
function cardPoster(link, seriesId) {
  const inside = link.querySelector?.('img[src*="keyart"], img[srcset*="keyart"]');
  if (inside) return inside;
  const card = link.closest?.('[class*="card"], [data-t*="card"]');
  if (!card || card === link) return null;
  const ids = new Set(Array.from(card.querySelectorAll('a[href*="/series/"]'), linkSeriesId));
  if (ids.size !== 1 || !ids.has(seriesId)) return null;
  const images = card.querySelectorAll('img[src*="keyart"], img[srcset*="keyart"]');
  return images.length === 1 ? images[0] : null;
}

function seriesRecord(seriesId, items = jsonLdItems()) {
  return items.find((item) => String(item['@type'] || '').includes('TVSeries') &&
    seriesIdOf(item.url || item['@id'] || '') === seriesId) || null;
}

function scanPosters() {
  const now = Date.now();
  if (now - lastPosterScan < POSTER_SCAN_MS) return;
  lastPosterScan = now;
  for (const link of document.querySelectorAll('a[href*="/series/"]')) {
    const seriesId = linkSeriesId(link);
    if (!seriesId) continue;
    const match = keyartOf(cardPoster(link, seriesId));
    if (match && match[2] === '2x3') rememberPoster(seriesId, `${match[1]}-base_asset_2x3-${match[3]}`, true);
  }
  // A series page shows its wide key art, which shares its ID with the poster.
  const seriesId = seriesIdOf(sitePath());
  const record = seriesId && seriesRecord(seriesId);
  const match = record && KEYART.exec(imageUrl(record.image) || '');
  if (match) rememberPoster(seriesId, `${match[1]}-base_asset_2x3-${match[3]}`, false);
  savePosters();
}

function findVideo() {
  return document.querySelector(
    '#player-container video, video[id^="bitmovinplayer-video"], #player0, #player_html5_api, .video-player video, video',
  );
}

function isPlaying(video, mediaSnapshot) {
  if (mediaSnapshot?.playing) return true;
  if (video && !video.paused && !video.ended) return true;
  return navigator.mediaSession?.playbackState === 'playing';
}

function isAd(video, episodeDuration, duration) {
  if (document.querySelector([
    '#vilosAdsContainer', '.vilos-ad', '[class*="ads-overlay"]', '[class*="ad-overlay"]',
    '[class*="preroll"]', '[data-testid="ad" i]', '[data-testid^="ad-" i]',
    '[data-testid$="-ad" i]', '[data-testid*="advert" i]', '[aria-label*="Advertisement" i]',
    '[aria-label*="Skip Ad" i]',
  ].join(', '))) return true;
  const videoDuration = Number.isFinite(video?.duration) && video.duration > 0 ? video.duration : 0;
  return Boolean(episodeDuration > 90 && duration > 0 && (videoDuration || duration) < 75);
}

function synopsisOf(items, ld) {
  const video = items.find((item) => String(item['@type'] || '').includes('VideoObject'));
  const text = [ld?.description, video?.description, metaContent(['og:description'])]
    .find((value) => typeof value === 'string' && value.trim());
  return text ? clip(text.replace(/\s+/g, ' ').trim()) : '';
}

function collect() {
  if (!isWatchPage()) return null;
  const video = findVideo() || ChudPresence.media.find();
  const mediaSnapshot = video ? ChudPresence.media.snapshot(video) : null;
  const items = jsonLdItems();
  const ld = jsonLd(items);
  const parsed = parsePageTitle(pageTitle());
  // Until the episode draws, the title and page data can still be the last page's.
  if (!video && !isEpisodeRecord(ld) && !document.querySelector(WATCH_PAGE_INFO)) return null;
  const ldType = String(ld?.['@type'] || '');
  const movie = /Movie/i.test(ldType) && !ld?.episodeNumber && !ld?.partOfSeason;

  const series = firstText([
    'a.show-title-link h4', '.show-title-link h4', 'a.show-title-link', '.show-title-link',
    '.erc-current-media-info a[href*="/series/"]', 'a[href*="/series/"] h4',
  ]) || ld?.partOfSeries?.name || parsed.series || '';
  const rawEpisode = firstText([
    '.erc-current-media-info h1.title', '.erc-current-media-info h1', 'h1.title',
    '[data-t="current-media-info"] h1',
  ]) || withoutSeasonPrefix(ld?.name, ld?.partOfSeason?.name) || parsed.episode || '';
  const stripped = stripEpisodePrefix(rawEpisode);
  const season = Number(ld?.partOfSeason?.seasonNumber) || stripped.season || parsed.season || 0;
  const episode = Number(ld?.episodeNumber) || stripped.number || parsed.number || 0;
  const episodeTitle = stripped.name || parsed.episode || '';
  const seasonName = !movie && ld?.partOfSeason?.name && ld.partOfSeason.name !== series
    ? ld.partOfSeason.name
    : '';
  const title = movie
    ? series || episodeTitle || ld?.name || parsed.series || pageTitle()
    : episodeTitle || series || pageTitle();
  const mediaId = mediaIdFromPath() ||
    String(ld?.identifier || ld?.['@id'] || '').match(/\/watch\/([A-Za-z0-9]+)/)?.[1] || '';
  const episodeArtwork = imageUrl(metaContent(['og:image', 'twitter:image'])) ||
    imageUrl(ld?.image) || imageUrl(ld?.thumbnailUrl) || imageUrl(video?.poster);

  const videoPosition = Number.isFinite(video?.currentTime) ? video.currentTime : NaN;
  const videoDuration = Number.isFinite(video?.duration) && video.duration > 0 ? video.duration : NaN;
  const episodeDuration = parseIsoDuration(ld?.duration);
  let duration = Number.isFinite(videoDuration) ? videoDuration : episodeDuration;
  let position = Number.isFinite(videoPosition) ? videoPosition : 0;
  if (isAd(video, episodeDuration, duration)) {
    duration = episodeDuration || duration;
    if (duration > 90 && Number.isFinite(videoDuration) && videoDuration < 75) position = 0;
  }

  if (!title || (!mediaId && !episodeTitle && !series)) return null;
  const url = watchUrl(mediaId);
  const seriesLink = seriesUrl();
  const poster = !movie && activitySettings.seriesPosters === true ? posterUrl(seriesIdOf(seriesLink)) : '';
  const artwork = poster || episodeArtwork;
  const label = movie ? '' : episodeLabel(seasonName, season, episode);
  const buttons = [
    url && { label: movie ? 'Watch movie' : 'Watch on Crunchyroll', url },
    !movie && seriesLink && seriesLink !== url && { label: 'View series', url: seriesLink },
  ].filter(Boolean).slice(0, 2);

  // Alternative display: Watching <series>, then the episode, then its season and
  // number, with the synopsis as the artwork text.
  const alternativeDisplay = !movie && series ? {
    name: clip(series),
    details: clip(episodeTitle || title),
    ...(url ? { detailsUrl: url } : {}),
    ...(label ? { state: clip(label), ...(seriesLink ? { stateUrl: seriesLink } : {}) } : { hideState: true }),
    statusFields: { app: 'name', artist: 'name', track: 'details' },
    largeText: synopsisOf(items, ld) || clip(episodeTitle || title),
  } : null;

  const isAdvertisement = isAd(video, episodeDuration, duration);
  return {
    kind: movie ? 'movie' : 'episode',
    // A movie's second line falls back to Crunchyroll, so the Series choice shows the movie instead.
    display: movie ? { statusFields: { artist: 'details' } } : {
      details: activitySettings.displayOrder === 'series' && series ? series : (episodeTitle || series || title),
      state: activitySettings.displayOrder === 'series' && series
        ? (label || episodeTitle || title)
        : (series || ''),
    },
    ...(alternativeDisplay ? { alternativeDisplay } : {}),
    media: {
      title: clip(title),
      ...(series && !movie ? { series: clip(series) } : {}),
      ...(seasonName && !movie ? { subtitle: clip(seasonName) } : {}),
    },
    playback: {
      state: isPlaying(video, mediaSnapshot) ? 'playing' : 'paused',
      position: Math.max(0, Number.isFinite(mediaSnapshot?.currentTime) ? mediaSnapshot.currentTime : position) || 0,
      duration: Math.max(0, Number.isFinite(mediaSnapshot?.duration) && mediaSnapshot.duration > 0 ? mediaSnapshot.duration : duration) || 0,
      live: false,
      rate: Number.isFinite(mediaSnapshot?.playbackRate) ? mediaSnapshot.playbackRate : Number.isFinite(video?.playbackRate) ? video.playbackRate : 1,
    },
    artwork: {
      ...(artwork ? { large: artwork } : {}),
      ...(title ? {
        largeText: clip(title),
      } : {}),
    },
    buttons,
    visibility: isAdvertisement ? 'ad' : 'normal',
  };
}

function browsingReport(details, url, { large = LOGO, largeText = 'Crunchyroll', button = 'Visit Crunchyroll' } = {}) {
  return {
    kind: 'generic',
    focusPolicy: 'foreground',
    media: { title: details },
    display: { details, ...(url ? { detailsUrl: url } : {}), statusDisplayOverride: 'name', hideState: true },
    artwork: { large, largeText },
    ...(url ? { buttons: [{ label: button, url }] } : {}),
  };
}

function seriesPageName(seriesId) {
  const named = (value) => String(value || '').replace(/\s+/g, ' ').trim().replace(/^Watch\s+/i, '');
  const record = seriesRecord(seriesId);
  if (record?.name) return named(record.name);
  // Watch pages end with "Watch on Crunchyroll", so a stale watch page title never matches.
  const title = String(document.title || '').match(/^Watch\s+(.+?)\s+[-|–]\s+Crunchyroll$/i)?.[1];
  return title ? named(title) : '';
}

function browsing() {
  const path = sitePath();
  const seriesId = /^\/series\//.test(path) ? seriesIdOf(path) : '';
  if (seriesId) {
    const name = clip(seriesPageName(seriesId));
    if (!name) return null;
    const url = safeCrunchyrollUrl(`${SITE}/series/${seriesId}`);
    const poster = posterUrl(seriesId);
    return browsingReport(clip(`Viewing ${name}`), url,
      { large: poster || LOGO, largeText: poster ? name : 'Crunchyroll', button: 'View series' });
  }
  for (const [pattern, details] of SECTIONS) {
    if (pattern.test(path)) return browsingReport(details, safeCrunchyrollUrl(`${SITE}${path === '/' ? '/discover' : path}`));
  }
  return null;
}

function currentReport() {
  if (isWatchPage()) return collect();
  scanPosters();
  return activitySettings.showBrowsing === false ? null : browsing();
}

// An episode or series page that has not drawn yet, shortly after the address changed.
// Pages that never report, such as account pages or series pages with browsing off, clear.
function waitingForPage(now) {
  if (now - navigatedAt >= PAGE_LOAD_GRACE_MS) return false;
  if (isWatchPage()) return true;
  return activitySettings.showBrowsing !== false && /^\/series\//.test(sitePath()) && Boolean(seriesIdOf(sitePath()));
}

// One pending check at a time; asking for an earlier one replaces a later one.
function tickAt(at) {
  if (nextTickAt && nextTickAt <= at) return;
  nextTickAt = at;
  ChudPresence.lifecycle.timeout(() => {
    if (nextTickAt !== at) return;
    nextTickAt = 0;
    tick();
  }, Math.max(0, at - Date.now()));
}

function tick() {
  if (ChudPresence.lifecycle.signal.aborted) return;
  observePlayer();
  const report = currentReport();
  const now = Date.now();
  if (!report && waitingForPage(now)) {
    tickAt(Math.min(now + LOADING_CHECK_MS, navigatedAt + PAGE_LOAD_GRACE_MS));
    return;
  }
  const serialized = report ? JSON.stringify(report) : '';
  if (serialized === lastSerialized && now - lastSentAt < 8000) return;
  // Send a report that comes too soon after the last one once the gap ends, not on the next timer.
  if (report && now - lastSentAt < REPORT_GAP_MS) {
    tickAt(lastSentAt + REPORT_GAP_MS);
    return;
  }
  lastSerialized = serialized;
  lastSentAt = now;
  if (report) ChudPresence.report(report);
  else ChudPresence.clear();
}

// Watch the player, or the page, again once Crunchyroll replaces the one being watched.
const observer = new MutationObserver(tick);
let observedRoot = null;
function observePlayer() {
  const root = document.querySelector(PLAYER_ROOTS) || document.documentElement;
  if (root === observedRoot && root?.isConnected !== false) return;
  observer.disconnect();
  observedRoot = root;
  observer.observe(root, { subtree: true, childList: true, characterData: true, attributes: true });
}

observePlayer();
ChudPresence.lifecycle.interval(tick, 2000);
ChudPresence.navigation.onChange(() => {
  lastSerialized = null;
  lastPosterScan = -Infinity;
  navigatedAt = Date.now();
  tick();
});
ChudPresence.media.onChange(() => tick());
ChudPresence.dom.observe('#player-container video, video', () => tick(), { immediate: true });
ChudPresence.settings.onChange(({ settings }) => {
  activitySettings = { ...activitySettings, ...settings };
  lastSerialized = null;
  tick();
});
ChudPresence.settings.getAll().then((settings) => {
  activitySettings = { ...activitySettings, ...settings };
  tick();
}).catch(() => {});
// Remembered posters arrive after the first report; the next tick picks them up.
loadPosters().then(() => tick()).catch(() => {});
tick();
document.addEventListener('play', tick, true);
function onPause(event) {
  if (event.target?.paused === false) return;
  tick();
}
document.addEventListener('pause', onPause, true);
ChudPresence.lifecycle.onCleanup(() => {
  observer.disconnect();
  document.removeEventListener('play', tick, true);
  document.removeEventListener('pause', onPause, true);
  void ChudPresence.clear().catch(() => {});
});
