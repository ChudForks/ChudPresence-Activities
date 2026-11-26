// Netflix's player page has no title artwork, and its title overlay hides a
// few seconds after the mouse stops. The player loads a signed-in metadata
// record for every video instead. This Activity requests the same record from
// the Netflix page, so the browser attaches the viewer's existing Netflix
// session, as it does for the player. Only the title, its type, ID and year,
// the season and episode numbers and names, the playing episode's synopsis (for
// Alternative display), and up to three image addresses are kept, in memory,
// for the current page. Nothing else is stored, except the links of the opt-in
// poster upload (see uploadedPoster).
const SITE = 'https://www.netflix.com';
const LOGO = 'https://assets.nflxext.com/en_us/layout/ecweb/netflix-app-icon_152.jpg';
const RECORD_PATH = '/nq/website/memberapi/release/metadata';
const REQUEST_TIMEOUT_MS = 8000;
// A new route keeps the previous presence this long while its player or record
// loads, instead of clearing or showing "Watching Netflix" for a moment first.
const HOLD_MS = 2500;
const RETRY_AFTER_MS = 30000;
const CACHE_LIMIT = 16;
const HOLD = 'hold';
const OVERLAY = '.watch-video .watch-video--player-view h4:not(.advisory-header)';
const MODAL_TITLE = '.previewModal--container.detail-modal .about-header strong';
// Versions 1.x were the V2 package. Its overlay and artwork caches stay in this
// Activity's storage after the switch and are no longer read.
const LEGACY_STORAGE_KEYS = ['titles-v2', 'art-v2', 'art'];
// Netflix's image CDN only.
const NETFLIX_IMAGE = /^https:\/\/occ-[0-9a-z-]{1,40}\.1\.nflxso\.net\/dnm\/api\/v6\/[A-Za-z0-9_-]{8,64}\/[A-Za-z0-9_-]{8,2000}\.(?:jpg|jpeg|png|webp)(?:\?r=[0-9A-Za-z]{1,16})?$/;
// Opt-in: box art whose address is too long for Discord can be shown through a
// public Litterbox link, which expires after 24 hours and is reused for 23.
const UPLOAD_ENDPOINT = 'https://litterbox.catbox.moe/resources/internals/api.php';
const UPLOADED_URL = /^https:\/\/litter\.catbox\.moe\/[A-Za-z0-9]{1,32}\.(?:jpe?g|png|webp)$/;
const UPLOADS_KEY = 'poster-uploads';
const UPLOAD_LIFETIME_MS = 23 * 60 * 60 * 1000;
const UPLOAD_RETRY_MS = 10 * 60 * 1000;
const UPLOAD_TIMEOUT_MS = 20000;
const UPLOAD_MAX_BYTES = 4 * 1024 * 1024;
const IMAGE_TYPES = new Map([['image/jpeg', 'jpg'], ['image/png', 'png'], ['image/webp', 'webp']]);
const SECTIONS = {
  '/browse': 'Browsing Netflix',
  '/browse/genre/83': 'Browsing shows',
  '/browse/genre/34399': 'Browsing movies',
  '/browse/my-list': 'Browsing My Netflix',
  '/latest': 'Browsing New & Popular',
  '/games': 'Browsing games',
  '/browse/original-audio': 'Browsing by language',
  '/search': 'Searching Netflix',
};

let lastSerialized = null;
let lastSentAt = 0;
let scheduled = false;
let stopped = false;
let routeStartedAt = Date.now();
let uploadSetting = false;
let posterSetting = false;
let browsingSetting = true;
const records = new Map();
const overlays = new Map();
// Litterbox links by box-art address, and failed uploads by when to retry.
const uploads = new Map();
const retries = new Map();
let uploadsLoaded = false;
let uploadsLoading = false;
let uploading = null;
// Changes when the upload setting is turned off, so late results are ignored.
let generation = 0;

function text(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, 256) : '';
}

function videoId(value) {
  return typeof value === 'string' && /^[1-9]\d{0,11}$/.test(value) ? value : '';
}

function recordId(value) {
  return Number.isSafeInteger(value) && value > 0 ? videoId(String(value)) : '';
}

function count(value) {
  return Number.isInteger(value) && value >= 0 && value <= 10000 ? value : null;
}

function releaseYear(value) {
  return Number.isInteger(value) && value >= 1870 && value <= 2200 ? value : null;
}

// Short enough for Discord, which rejects a presence whose image address is
// too long.
function artUrl(value) {
  return typeof value === 'string' && value.length <= 256 && NETFLIX_IMAGE.test(value) ? value : '';
}

// Too long for Discord: shown only through the opt-in upload.
function longArtUrl(value) {
  return typeof value === 'string' && value.length > 256 && value.length <= 2048 && NETFLIX_IMAGE.test(value) ? value : '';
}

function remember(map, key, value) {
  map.delete(key);
  map.set(key, value);
  while (map.size > CACHE_LIMIT) map.delete(map.keys().next().value);
  return value;
}

// Diagnostics appear in Developer mode. Titles are never logged.
function log(...values) {
  try { void ChudPresence.log.info(...values).catch(() => {}); } catch { /* diagnostics are optional */ }
}

// The record also holds the series' and other episodes' synopses, ratings and
// the viewer's bookmarks; only what the presence shows is kept.
function parseRecord(json, id) {
  const video = json && typeof json === 'object' ? json.video : null;
  const title = text(video?.title);
  if (!title || (video.type !== 'show' && video.type !== 'movie')) return null;
  const art = (images, valid = artUrl) => (Array.isArray(images) ? images : []).map((image) => valid(image?.url)).find(Boolean) || '';
  // While a show has a new episode, Netflix draws badges such as New Episode
  // into its box art, and the badges make the address too long for Discord.
  // The title's landscape key art has no badges; Discord crops it to a square.
  // The long box-art address is kept only when no box art fits, for the
  // opt-in upload.
  const boxArt = art(video.boxart);
  const base = { title, titleId: recordId(video.id), poster: boxArt || art(video.storyart),
    longPoster: boxArt ? '' : art(video.boxart, longArtUrl) };
  if (video.type === 'movie') return { ...base, type: 'movie', year: releaseYear(video.year) };
  // An episode's record is its series. Find the episode by the playing video
  // ID, or use the record's current episode when the ID names the series.
  for (const target of [id, recordId(video.currentEpisode)]) {
    if (!target) continue;
    for (const season of Array.isArray(video.seasons) ? video.seasons : []) {
      for (const episode of Array.isArray(season?.episodes) ? season.episodes : []) {
        if (recordId(episode?.episodeId) !== target && recordId(episode?.id) !== target) continue;
        // Netflix hides episode numbers for some titles; so does the presence.
        const hidden = [video, season, episode].some((item) => item.hiddenEpisodeNumbers === true);
        return {
          ...base,
          type: 'show',
          episode: { name: text(episode.title), season: hidden ? null : count(season.seq), number: hidden ? null : count(episode.seq),
            // The episode's own preview image: a 1920x1080 still, else its
            // 350x197 thumbnail. Discord crops either to a square.
            still: art(episode.stills) || art(episode.thumbs),
            // Alternative display's second line.
            synopsis: text(episode.synopsis) },
        };
      }
    }
  }
  return { ...base, type: 'show', episode: null };
}

// One request per title for this page. A failure is retried after 30 seconds.
function titleRecord(id) {
  const cached = records.get(id);
  if (cached && (cached.status !== 'failed' || Date.now() - cached.at < RETRY_AFTER_MS)) return cached;
  const entry = remember(records, id, { status: 'pending', data: null, at: Date.now() });
  if (typeof fetch !== 'function') {
    entry.status = 'failed';
    return entry;
  }
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  if (controller) ChudPresence.lifecycle.timeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  fetch(`${location.origin}${RECORD_PATH}?movieid=${id}`, {
    credentials: 'same-origin',
    ...(controller ? { signal: controller.signal } : {}),
  }).then(async (response) => {
    if (!response?.ok) throw new Error(`HTTP ${response?.status}`);
    if (!/json/i.test(response.headers?.get?.('content-type') || '')) throw new Error('The response was not JSON.');
    const data = parseRecord(await response.json(), id);
    // Netflix answers an unknown ID with an empty object.
    if (!data) throw new Error('The record had no title.');
    entry.data = data;
    entry.status = 'ready';
    log('Netflix title record', data.type, data.longPoster ? 'box art too long' : data.poster ? 'poster' : 'no poster',
      ...(data.type === 'show' ? [data.episode?.still ? 'episode image' : 'no episode image'] : []));
  }).catch((error) => {
    entry.status = 'failed';
    entry.at = Date.now();
    log('Netflix title record unavailable', text(error?.message).slice(0, 80) || 'Request failed.');
  }).finally(() => {
    if (!stopped) tick();
  });
  return entry;
}

// Saved links outlive the page, so a box art is uploaded at most once while its
// link is valid. Only the box-art address, its link and the link's expiry are
// saved, and only while the upload setting is on.
function loadUploads() {
  if (uploadsLoaded || uploadsLoading) return;
  uploadsLoading = true;
  const current = generation;
  void (async () => {
    let stored = null;
    try { stored = await ChudPresence.storage.get(UPLOADS_KEY); } catch { stored = null; }
    if (current !== generation) return;
    const now = Date.now();
    for (const entry of Array.isArray(stored) ? stored : []) {
      if (!entry || !longArtUrl(entry.poster) || typeof entry.url !== 'string' || !UPLOADED_URL.test(entry.url) ||
          !Number.isFinite(entry.expires) || entry.expires <= now || entry.expires > now + UPLOAD_LIFETIME_MS) continue;
      remember(uploads, entry.poster, { url: entry.url, expires: entry.expires });
    }
    uploadsLoading = false;
    uploadsLoaded = true;
    if (!stopped) tick();
  })();
}

async function saveUploads() {
  const now = Date.now();
  const entries = [...uploads].filter(([, saved]) => saved.expires > now)
    .map(([poster, saved]) => ({ poster, url: saved.url, expires: saved.expires }));
  try { await ChudPresence.storage.set(UPLOADS_KEY, entries); } catch { /* the link still works on this page */ }
}

function removeSavedUploads() {
  try { void ChudPresence.storage.remove(UPLOADS_KEY).catch(() => {}); } catch { /* nothing to remove */ }
}

// Turning the setting off stops an upload in progress and forgets saved links.
function forgetUploads() {
  generation += 1;
  uploading?.controller?.abort();
  uploading = null;
  uploads.clear();
  retries.clear();
  uploadsLoaded = false;
  uploadsLoading = false;
  removeSavedUploads();
}

// Downloads the box art from Netflix's image CDN, which allows cross-origin
// reads, and uploads that image alone to Litterbox. Neither request carries
// cookies or the page address. Runs in this world because the network broker
// cannot carry binary bodies.
async function uploadPoster(poster, signal) {
  try {
    const response = await fetch(poster, { credentials: 'omit', referrerPolicy: 'no-referrer', signal });
    const extension = IMAGE_TYPES.get(String(response?.headers?.get?.('content-type') || '').split(';')[0].trim().toLowerCase());
    if (!response?.ok || !extension) return '';
    const image = await response.blob();
    if (!image?.size || image.size > UPLOAD_MAX_BYTES) return '';
    const form = new FormData();
    form.append('reqtype', 'fileupload');
    form.append('time', '24h');
    form.append('fileToUpload', image, `poster.${extension}`);
    const uploaded = await fetch(UPLOAD_ENDPOINT, { method: 'POST', body: form, credentials: 'omit',
      referrerPolicy: 'no-referrer', signal });
    const url = String(await uploaded.text()).trim();
    return uploaded.ok && UPLOADED_URL.test(url) ? url : '';
  } catch { return ''; }
}

// With the setting on, the Litterbox link for box art too long for Discord.
// Only playback starts an upload, one at a time, and a failed upload waits 10
// minutes before another try. Until a link exists, the key art is shown.
function uploadedPoster(poster, start) {
  if (!uploadSetting || !poster) return '';
  if (!uploadsLoaded) {
    loadUploads();
    return '';
  }
  const saved = uploads.get(poster);
  if (saved && saved.expires > Date.now()) return saved.url;
  if (!start || uploading || (retries.get(poster) || 0) > Date.now() ||
      typeof fetch !== 'function' || typeof FormData !== 'function') return '';
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  if (controller) ChudPresence.lifecycle.timeout(() => controller.abort(), UPLOAD_TIMEOUT_MS);
  const current = generation;
  uploading = { controller };
  log('Netflix poster upload', 'started');
  void uploadPoster(poster, controller?.signal).then((url) => {
    // The setting was turned off, or the Activity stopped, meanwhile.
    if (current !== generation || stopped) return;
    uploading = null;
    if (url) {
      retries.delete(poster);
      remember(uploads, poster, { url, expires: Date.now() + UPLOAD_LIFETIME_MS });
      void saveUploads();
    } else {
      remember(retries, poster, Date.now() + UPLOAD_RETRY_MS);
    }
    log('Netflix poster upload', url ? 'done' : 'failed');
    tick();
  });
  return '';
}

// The box art when it fits; otherwise the uploaded box art (opt-in), the key
// art, or nothing.
function posterFor(data, playing) {
  return uploadedPoster(data.longPoster, playing) || data.poster || '';
}

// Netflix labels "E3" for one season and "S2:E3" (localized letters) otherwise.
function parseLabel(value) {
  const match = /^(?:\p{L}{1,4}\.?\s*(\d{1,5})\s*[:：·•,.]\s*)?\p{L}{1,4}\.?\s*(\d{1,5})$/u.exec(text(value));
  if (!match) return null;
  const season = match[1] === undefined ? null : Number(match[1]);
  const episode = Number(match[2]);
  return episode <= 10000 && (season === null || season <= 10000) ? { season, episode } : null;
}

// Used only while the title record cannot be loaded: the overlay Netflix
// shows when the mouse moves over the player, remembered for its video ID.
function overlay(id) {
  const title = text(document.querySelector(OVERLAY)?.textContent);
  if (!title) return overlays.get(id) || null;
  const label = parseLabel(document.querySelector(`${OVERLAY} + span`)?.textContent);
  const name = text(document.querySelector(`${OVERLAY} + span + span`)?.textContent);
  const base = { title, titleId: '', poster: '' };
  return remember(overlays, id, !label && !name ? { ...base, type: 'movie', year: null } : {
    ...base,
    type: 'show',
    episode: { name, season: label ? label.season : null, number: label ? label.episode : null, still: '', synopsis: '' },
  });
}

function playerVideo() {
  const scoped = document.querySelectorAll('.watch-video video');
  const videos = scoped.length ? scoped : document.querySelectorAll('video');
  return videos.length === 1 ? videos[0] : null;
}

function playbackOf(video) {
  const media = video ? ChudPresence.media.snapshot(video) : null;
  if (!media || media.ended || !Number.isFinite(media.duration) || media.duration <= 0 ||
      !Number.isFinite(media.currentTime) || media.currentTime < 0 ||
      !Number.isFinite(media.playbackRate) || media.playbackRate < 0 || media.playbackRate > 16) return null;
  return {
    state: media.paused ? 'paused' : 'playing',
    position: Math.min(media.currentTime, media.duration),
    duration: media.duration,
    rate: media.playbackRate,
  };
}

function episodeText(episode) {
  if (!episode || episode.number === null) return '';
  return episode.season === null ? `Episode ${episode.number}` : `Season ${episode.season}, Episode ${episode.number}`;
}

function playbackReport(id, data, playback) {
  const url = `${SITE}/watch/${id}`;
  if (data.type === 'movie') {
    const year = data.year ? String(data.year) : '';
    return {
      kind: 'movie',
      media: { title: data.title, ...(year ? { subtitle: year } : {}) },
      // The release year below the title. Status display: Netflix shows
      // Netflix, and Series and Episode both show the movie, never the year.
      display: { details: data.title, state: year || 'Netflix', detailsUrl: url,
        statusFields: { app: 'name', artist: 'details', track: 'details' } },
      // Alternative display: Watching <movie>, then the movie and its year. The
      // artwork text stays the title, so Discord adds no season or episode.
      alternativeDisplay: { name: data.title, details: data.title, detailsUrl: url,
        ...(year ? { state: year } : { hideState: true }),
        statusFields: { app: 'name', artist: 'details', track: 'details' } },
      playback,
      artwork: { large: posterFor(data, true) || LOGO, largeText: data.title },
      buttons: [{ label: 'Watch movie', url }],
    };
  }
  // Without the series ID (overlay fallback), the episode's /title/ID still
  // opens the series: Netflix redirects it there.
  const seriesUrl = `${SITE}/title/${data.titleId || id}`;
  const episode = data.episode;
  // The episode's own image, unless series posters are chosen; each falls back
  // to the other. The box art is not uploaded while the episode image is shown.
  const still = episode?.still || '';
  const large = (posterSetting ? posterFor(data, true) || still : still || posterFor(data, true)) || LOGO;
  const numbers = episodeText(episode);
  const name = episode?.name || (episode && episode.number !== null ? `Episode ${episode.number}` : '');
  return {
    kind: 'episode',
    media: {
      title: name || data.title,
      series: data.title,
      ...(episode && episode.season !== null ? { season: episode.season } : {}),
      ...(episode && episode.number !== null ? { episode: episode.number } : {}),
      ...(numbers ? { subtitle: numbers } : {}),
    },
    // Episode name, then series. Discord shows artwork text of the form
    // "Season 2, Episode 4" as a third line, "S2E4".
    display: name
      ? { details: name, state: data.title, detailsUrl: url, stateUrl: seriesUrl }
      : { details: data.title, state: 'Netflix', detailsUrl: url },
    // Alternative display: Watching <series>, then the episode and its
    // synopsis. The artwork text stays "Season 2, Episode 4", so Discord still
    // adds S2E4. Without an episode, the usual lines are kept.
    ...(name ? { alternativeDisplay: { name: data.title, details: name, detailsUrl: url,
      ...(episode.synopsis ? { state: episode.synopsis } : { hideState: true }),
      statusFields: { app: 'name', artist: 'name', track: 'details' } } } : {}),
    playback,
    artwork: { large, largeText: numbers || data.title },
    buttons: [{ label: 'Watch episode', url }, { label: 'View series', url: seriesUrl }],
  };
}

function watchingNetflix(playback) {
  return {
    kind: 'video',
    media: { title: 'Netflix' },
    display: { details: 'Watching Netflix', statusDisplayOverride: 'name', hideState: true },
    playback,
    artwork: { large: LOGO, largeText: 'Netflix' },
    buttons: [{ label: 'Open Netflix', url: `${SITE}/browse` }],
  };
}

function browsingReport(details, url, large = LOGO, largeText = 'Netflix') {
  return {
    kind: 'generic',
    focusPolicy: 'foreground',
    media: { title: details },
    display: { details, detailsUrl: url, statusDisplayOverride: 'name', hideState: true },
    artwork: { large, largeText },
    buttons: [{ label: 'Visit Netflix', url }],
  };
}

const holding = (since) => Date.now() - since < HOLD_MS;

function watching(id) {
  if (!id) return null;
  // Clear when the player is missing, ambiguous or finished. Trailers on the
  // browse pages are never playback: only /watch/ID routes get here.
  const playback = playbackOf(playerVideo());
  if (!playback) return holding(routeStartedAt) ? HOLD : null;
  const entry = titleRecord(id);
  if (entry.status === 'ready') return playbackReport(id, entry.data, playback);
  if (entry.status === 'pending' && holding(entry.at)) return HOLD;
  const fallback = overlay(id);
  return fallback ? playbackReport(id, fallback, playback) : watchingNetflix(playback);
}

function currentReport() {
  if (location.protocol !== 'https:' || !/^(?:www\.)?netflix\.com$/i.test(location.hostname)) return null;
  const path = location.pathname || '/';
  const watch = /^\/watch\/(\d{1,12})\/?$/.exec(path);
  if (watch) return watching(videoId(watch[1]));
  if (!browsingSetting) return null;

  // Title details open as a panel over browse pages (?jbv=ID) or at /title/ID.
  const opened = new URLSearchParams(location.search).getAll('jbv');
  if (opened.length > 1) return null;
  const titlePath = /^\/title\/(\d{1,12})\/?$/.exec(path);
  const titleId = videoId(titlePath ? titlePath[1] : opened[0] || '');
  if (titleId) {
    const url = `${SITE}/title/${titleId}`;
    const entry = titleRecord(titleId);
    if (entry.status === 'ready') {
      // Browsing reuses a link uploaded during playback but never uploads.
      const { title } = entry.data;
      const poster = posterFor(entry.data, false);
      return browsingReport(text(`Viewing ${title}`), url, poster || LOGO, poster ? title : 'Netflix');
    }
    if (entry.status === 'pending' && holding(entry.at)) return HOLD;
    const title = text(document.querySelector(MODAL_TITLE)?.textContent);
    if (title) return browsingReport(text(`Viewing ${title}`), url);
    if (titlePath) return null;
  }

  const route = path === '/' ? path : path.replace(/\/$/, '');
  // Search text changes while typing; only the section is shared.
  if (Object.prototype.hasOwnProperty.call(SECTIONS, route)) return browsingReport(SECTIONS[route], `${SITE}${route}`);
  if (/^\/browse\/(?:genre|audio|subtitles|original-audio)\/[\w-]{1,32}$/.test(route)) {
    return browsingReport('Browsing Netflix', `${SITE}/browse`);
  }
  return null;
}

function publish(report) {
  if (stopped || ChudPresence.lifecycle.signal.aborted || report === HOLD) return;
  const serialized = report ? JSON.stringify(report) : '';
  const now = Date.now();
  if (serialized === lastSerialized && now - lastSentAt < 8000) return;
  if (report && now - lastSentAt < 1000) {
    if (!scheduled) {
      scheduled = true;
      ChudPresence.lifecycle.timeout(() => { scheduled = false; tick(); }, 1000 - (now - lastSentAt));
    }
    return;
  }
  lastSerialized = serialized;
  lastSentAt = now;
  if (report) void ChudPresence.report(report).catch(() => {});
  else void ChudPresence.clear().catch(() => {});
}

function tick() {
  if (stopped || ChudPresence.lifecycle.signal.aborted) return;
  publish(currentReport());
}

ChudPresence.lifecycle.interval(tick, 2000);
ChudPresence.media.onChange(() => tick());
ChudPresence.navigation.onChange(() => {
  routeStartedAt = Date.now();
  lastSerialized = null;
  lastSentAt = 0;
  tick();
});
ChudPresence.lifecycle.onUpgrade(async ({ fromVersion }) => {
  if (!/^1\./.test(fromVersion)) return;
  for (const key of LEGACY_STORAGE_KEYS) {
    try { await ChudPresence.storage.remove(key); } catch { /* the old copy is only unused space */ }
  }
});
ChudPresence.settings?.onChange?.((event) => {
  const upload = event?.settings?.uploadLongPosters === true;
  const posters = event?.settings?.seriesPosters === true;
  const browsing = event?.settings?.showBrowsing !== false;
  if (upload === uploadSetting && posters === posterSetting && browsing === browsingSetting) return;
  posterSetting = posters;
  browsingSetting = browsing;
  if (upload !== uploadSetting) {
    uploadSetting = upload;
    if (upload) loadUploads();
    else forgetUploads();
  }
  lastSerialized = null;
  tick();
});
void (async () => {
  let values = null;
  try { values = await ChudPresence.settings.getAll(); } catch { values = null; }
  posterSetting = values?.seriesPosters === true;
  uploadSetting = values?.uploadLongPosters === true;
  browsingSetting = values?.showBrowsing !== false;
  if (uploadSetting) loadUploads();
  // While the setting is off, nothing is kept, including links saved before
  // it was turned off.
  else removeSavedUploads();
  if (!stopped) tick();
})();
ChudPresence.lifecycle.onCleanup(() => {
  stopped = true;
  uploading?.controller?.abort();
  void ChudPresence.clear().catch(() => {});
});
tick();
