let lastSerialized = null;
let lastSentAt = 0;
let activitySettings = { displayOrder: 'series', showArtwork: true, showBrowsing: true };
const LOGO = 'https://raw.githubusercontent.com/ChudForks/ChudPresence-Activities/main/activities/67movies/icon.png';
let metadata = null;
let metadataKey = '';
let metadataRetryAt = 0;
let lastRoute = null;
let cachedKey = '';
let cachedArtwork = '';
const TMDB_API_KEY = 'a46c50a0ccb1bafe2b15665df7fad7e1';
// Origins of the iframe src for each server in the 67Movies picker.
const PLAYER_ORIGINS = new Set([
  'https://111movies.net',
  'https://api.cinezo.net',
  'https://embed.vidrift.net',
  'https://player.vidcine.net',
  'https://player.videasy.net',
  'https://player.vidlove.cc',
  'https://player.vidmario.net',
  'https://player.vidqueen.st',
  'https://vidbolt.xyz',
  'https://vidlink.pro',
  'https://vidsuper.net',
  'https://vidup.to',
  'https://vsembed.ru',
]);
// Players that post { type: 'PLAYER_EVENT' | 'MEDIA_DATA' | 'WATCH_PROGRESS', data }.
// api.cinezo.net redirects to player.cinezo.live and 111movies.net to VidMario,
// so their messages come from these origins rather than the iframe src.
const PLAYER_EVENT_ORIGINS = new Set([
  'https://player.cinezo.live',
  'https://player.vidcine.net',
  'https://player.vidlove.cc',
  'https://player.vidmario.net',
  'https://player.vidqueen.st',
  'https://vidlink.pro',
  'https://vidup.to',
]);
const PLAYER_MESSAGE_ORIGINS = new Set([...PLAYER_ORIGINS, ...PLAYER_EVENT_ORIGINS]);
const PLAY_EVENTS = new Set(['play', 'playing', 'resume']);
const PAUSE_EVENTS = new Set(['pause', 'paused', 'unavailable', 'error']);
const END_EVENTS = new Set(['ended', 'complete', 'completed']);
const CLOCK_EVENTS = new Set(['timeupdate', 'progress']);
// VidCine keeps sending the same whole-second time every second while paused,
// with no pause event. A clock that stops moving this long counts as paused.
const STALL_MS = 2500;
const EVENT_FRESH_MS = 8000;

function freshPlayer() {
  return { position: 0, duration: 0, playing: false, ended: false, updatedAt: 0, clockPosition: -1, advancedAt: 0 };
}

let player = freshPlayer();

function routeFromPath(pathname, prefixPattern = 'watch/', allowIncompleteTv = false) {
  const match = String(pathname || '').match(
    new RegExp(`^/${prefixPattern}(movie|tv)/(\\d+)(?:/(\\d+)/(\\d+))?/?$`, 'i'),
  );
  if (!match) return null;
  const type = match[1].toLowerCase();
  const season = Number(match[3]) || 0;
  const episode = Number(match[4]) || 0;
  if (type === 'tv' && (!season || !episode) && !allowIncompleteTv) return null;
  return {
    type,
    id: match[2],
    season,
    episode,
    key: `${type}:${match[2]}:${season}:${episode}`,
  };
}

function playerFrames() {
  return [...document.querySelectorAll('iframe')].flatMap((frame) => {
    try {
      const url = new URL(frame.src);
      return PLAYER_ORIGINS.has(url.origin) ? [{ frame, url }] : [];
    } catch {
      return [];
    }
  });
}

function playerRouteInfo(pageRoute) {
  if (pageRoute?.type !== 'tv') return null;
  for (const { frame, url } of playerFrames()) {
    // VidQueen-style players use /embed/tv/..., VidBolt, Vidup and others /tv/...
    const route = routeFromPath(url.pathname, '(?:embed/)?');
    if (route?.type === pageRoute.type && route.id === pageRoute.id) {
      route.frame = frame;
      return route;
    }
  }
  return null;
}

function historyRoute(pageRoute) {
  const history = readJson('continueWatching');
  if (!history || typeof history !== 'object' || !pageRoute) return null;
  let best = null;
  for (const [key, item] of Object.entries(history)) {
    if (!item || typeof item !== 'object') continue;
    const type = item.type === 'tv' || item.type === 'movie'
      ? item.type
      : key.startsWith('tv-') ? 'tv' : key.startsWith('movie-') ? 'movie' : '';
    if (type !== pageRoute.type) continue;
    if (String(item.id || '') !== pageRoute.id && !key.startsWith(`${type}-${pageRoute.id}`)) continue;
    const season = Number(item.season) || 0;
    const episode = Number(item.episode) || 0;
    if (type === 'tv' && (!season || !episode)) continue;
    const updatedAt = Number(item.updatedAt) || 0;
    if (!best || updatedAt >= best.updatedAt) {
      best = {
        type,
        id: pageRoute.id,
        season,
        episode,
        key: `${type}:${pageRoute.id}:${season}:${episode}`,
        updatedAt,
      };
    }
  }
  return best;
}

function liveRouteInfo() {
  // /watch/movie/{id} is a movie. /watch/tv/{id} is a show; the selected
  // season and episode live in the embed URL or continue-watching history.
  const pageRoute = routeFromPath(location.pathname, 'watch/', true);
  if (!pageRoute) return null;
  const embeddedRoute = playerRouteInfo(pageRoute);
  if (embeddedRoute) return embeddedRoute;
  if (pageRoute.type === 'tv' && (!pageRoute.season || !pageRoute.episode)) return historyRoute(pageRoute);
  return pageRoute;
}

function routeInfo() {
  const pageRoute = routeFromPath(location.pathname, 'watch/', true);
  // A /movie URL must never keep a previous /tv route, and the reverse.
  if (lastRoute && pageRoute && (lastRoute.type !== pageRoute.type || lastRoute.id !== pageRoute.id)) {
    lastRoute = null;
    if (metadataKey && !metadataKey.startsWith(`${pageRoute.type}:${pageRoute.id}:`)) {
      metadata = null;
      metadataKey = '';
      cachedKey = '';
      cachedArtwork = '';
    }
  }
  const live = liveRouteInfo();
  if (live) {
    lastRoute = live;
    return live;
  }
  // Background tabs often unload the embed. Keep the last route only for this
  // same movie or show, so a pause update does not drop the poster.
  if (document.hidden && lastRoute && pageRoute && lastRoute.type === pageRoute.type && lastRoute.id === pageRoute.id) {
    return lastRoute;
  }
  return null;
}

function rememberArtwork(route, artworkUrl) {
  if (!route?.key || !artworkUrl || (cachedKey === route.key && cachedArtwork === artworkUrl)) return;
  cachedKey = route.key;
  cachedArtwork = artworkUrl;
  void ChudPresence.storage.set('media', {
    key: route.key,
    artwork: artworkUrl,
    title: metadata?.title || '',
    series: metadata?.series || '',
    year: metadata?.year || '',
    seasonLabel: metadata?.seasonLabel || '',
    duration: metadata?.duration || 0,
  }).catch(() => {});
}

function titledPageArtwork(title) {
  const expected = String(title || '').replace(/\s+/g, ' ').trim().toLowerCase();
  if (!expected) return '';
  try {
    for (const img of document.querySelectorAll('img')) {
      if ((img.alt || '').replace(/\s+/g, ' ').trim().toLowerCase() !== expected) continue;
      const found = tmdbImageUrl(img.currentSrc || img.src || '');
      if (found && found.length <= 313) return found;
    }
  } catch {
    return '';
  }
  return '';
}

function artworkFor(route) {
  // Only the poster for this movie or episode. The site logo and leftover
  // recommendation images are what Discord replaces with the question mark.
  const found = image(metadata?.artwork) || titledPageArtwork(metadata?.title || storedTitle(route));
  if (found && found.length <= 313) {
    rememberArtwork(route, found);
    return found;
  }
  return cachedKey === route.key && cachedArtwork.length <= 313 ? cachedArtwork : '';
}

function tmdbImageUrl(value) {
  const text = String(value || '');
  const wrapped = text.match(/image\.tmdb\.org%2Ft%2Fp%2F(?:w\d+|original)%2F([^&?#]+)/i);
  if (wrapped) {
    try {
      return image(`/${decodeURIComponent(wrapped[1])}`);
    } catch {
      return '';
    }
  }
  const direct = text.match(/https:\/\/image\.tmdb\.org\/t\/p\/(?:w\d+|original)\/[^?\s#]+/i);
  return direct ? image(direct[0]) : '';
}

function progressKey(route) {
  return route.type === 'tv'
    ? `progress:t${route.id}:s${route.season}:e${route.episode}`
    : `progress:m${route.id}`;
}

function continueWatchingKey(route) {
  return route.type === 'tv'
    ? `tv-${route.id}-${route.season}-${route.episode}`
    : `movie-${route.id}`;
}

function readJson(key) {
  try {
    return JSON.parse(localStorage.getItem(key) || 'null');
  } catch {
    return null;
  }
}

function storedProgress(route) {
  const direct = readJson(progressKey(route));
  let watched = Number(direct?.position);
  let duration = Number(direct?.duration);

  if (!(duration > 0)) {
    const history = readJson('continueWatching');
    const saved = history?.[continueWatchingKey(route)]?.progress;
    watched = Number(saved?.watched);
    duration = Number(saved?.duration);
  }

  return {
    position: Number.isFinite(watched) && watched >= 0 ? watched : 0,
    duration: Number.isFinite(duration) && duration > 1 ? duration : 0,
  };
}

function storedTitle(route) {
  const history = readJson('continueWatching');
  const title = history?.[continueWatchingKey(route)]?.title;
  return typeof title === 'string' ? title.replace(/\s+/g, ' ').trim() : '';
}

function image(path, size = 'w500') {
  if (typeof path !== 'string' || !path || path.startsWith('data:')) return '';
  try {
    const url = path.startsWith('https://')
      ? new URL(path)
      : new URL(`https://image.tmdb.org/t/p/${size}${path.startsWith('/') ? path : `/${path}`}`);
    return url.protocol === 'https:' ? url.toString().slice(0, 2048) : '';
  } catch {
    return '';
  }
}

function boundedTime(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return 0;
  return Math.min(number, 31_536_000);
}

function pageTmdb(url) {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = setTimeout(() => controller?.abort(), 4000);
  return fetch(url, controller ? { signal: controller.signal } : undefined).then(async (response) => {
    if (!response.ok) throw new Error(`TMDB HTTP ${response.status}`);
    return response.json();
  }).finally(() => clearTimeout(timer));
}

async function tmdb(path) {
  const separator = path.includes('?') ? '&' : '?';
  const url = `https://api.themoviedb.org/3/${path}${separator}api_key=${TMDB_API_KEY}&language=en-US`;
  // The extension fetch is failing immediately in the lab (network_error, 0 bytes).
  // The old provider used a page fetch, which returns in about a tenth of a second.
  try {
    const data = await pageTmdb(url);
    if (data && typeof data === 'object') return data;
  } catch {
    // Fall through to the extension fetch when the page blocks the request.
  }
  const response = await ChudPresence.net.fetch(url);
  if (!response?.ok || !response.data || typeof response.data !== 'object') {
    throw new Error(`TMDB HTTP ${response?.status || 0}`);
  }
  return response.data;
}

async function loadMetadata(route) {
  const requestedKey = route.key;
  const refreshing = metadataKey === requestedKey && metadata;
  metadataKey = requestedKey;
  metadataRetryAt = 0;
  // Keep the poster already shown for this title. Clearing it here publishes a
  // title-only report, and a background tab may not get another chance to send
  // the image until the page is focused again.
  if (!refreshing) {
    metadata = cachedKey === requestedKey && cachedArtwork ? {
      title: '',
      series: '',
      year: '',
      seasonLabel: '',
      artwork: cachedArtwork,
      duration: 0,
    } : null;
  }
  try {
    if (route.type === 'movie') {
      const movie = await tmdb(`movie/${route.id}`);
      if (metadataKey !== requestedKey) return;
      metadata = {
        title: movie.title || movie.original_title || storedTitle(route),
        series: '',
        year: movie.release_date?.slice(0, 4) || '',
        seasonLabel: '',
        artwork: image(movie.poster_path || movie.backdrop_path),
        duration: Number(movie.runtime) > 0 ? Number(movie.runtime) * 60 : 0,
      };
    } else {
      const [show, season] = await Promise.all([
        tmdb(`tv/${route.id}`),
        tmdb(`tv/${route.id}/season/${route.season}`),
      ]);
      if (metadataKey !== requestedKey) return;
      const episode = (season.episodes || []).find(
        (item) => Number(item.episode_number) === route.episode,
      );
      const seriesTitle = show.name || show.original_name || storedTitle(route);
      metadata = {
        title: episode?.name || seriesTitle,
        series: seriesTitle,
        year: '',
        seasonLabel: `Season ${route.season}, Episode ${route.episode}`,
        artwork: image(episode?.still_path || show.poster_path || show.backdrop_path),
        duration:
          Number(episode?.runtime) > 0
            ? Number(episode.runtime) * 60
            : Number(show.episode_run_time?.[0]) > 0
              ? Number(show.episode_run_time[0]) * 60
              : 0,
      };
    }
    metadataRetryAt = 0;
  } catch {
    if (metadataKey !== requestedKey) return;
    metadataRetryAt = Date.now() + 3_000;
    const keptArtwork = metadata?.artwork || (cachedKey === requestedKey ? cachedArtwork : '') || titledPageArtwork(storedTitle(route));
    metadata = {
      title: metadata?.title || storedTitle(route),
      series: route.type === 'tv' ? metadata?.series || storedTitle(route) : '',
      year: metadata?.year || '',
      seasonLabel: route.type === 'tv' ? metadata?.seasonLabel || `Season ${route.season}, Episode ${route.episode}` : '',
      artwork: keptArtwork,
      duration: metadata?.duration || 0,
    };
  }
  tick();
}

function ensureMetadata(route) {
  if (route.key !== metadataKey) {
    player = freshPlayer();
    loadMetadata(route);
    return;
  }
  if (metadataRetryAt && Date.now() >= metadataRetryAt) loadMetadata(route);
}

function messageData(data) {
  if (typeof data === 'string') {
    try {
      return JSON.parse(data);
    } catch {
      return null;
    }
  }
  return data && typeof data === 'object' ? data : null;
}

function eventName(value) {
  return typeof value === 'string' ? value.toLowerCase() : '';
}

function normalizedPlayerEvent(event) {
  const data = messageData(event.data);
  if (!data) return null;
  const inner = data.data && typeof data.data === 'object' ? data.data : null;

  if (PLAYER_EVENT_ORIGINS.has(event.origin)) {
    if (data.type === 'PLAYER_EVENT' && inner) {
      return {
        event: eventName(inner.event),
        position: Number(inner.currentTime),
        duration: Number(inner.duration),
      };
    }
    if (data.type === 'WATCH_PROGRESS' && inner) {
      return {
        event: eventName(inner.eventType) || 'timeupdate',
        position: Number(inner.currentTime),
        duration: Number(inner.duration),
      };
    }
    // VidQueen, VidMario and VidCine put this title's progress at data.progress.
    // Vidlink and Vidup send their whole history keyed by id instead; that is
    // skipped, since their PLAYER_EVENT messages already carry the time.
    if (data.type === 'MEDIA_DATA' && inner?.progress) {
      return {
        event: 'mediadata',
        position: Number(inner.progress.watched),
        duration: Number(inner.progress.duration),
      };
    }
    return null;
  }

  if (event.origin === 'https://111movies.net' && typeof data.event === 'string') {
    return {
      event: eventName(data.event),
      position: Number(inner?.currentTime),
      duration: Number(inner?.duration),
    };
  }

  if (event.origin === 'https://embed.vidrift.net' && typeof data.type === 'string' && data.type.startsWith('vidrift:')) {
    const name = data.type.slice('vidrift:'.length);
    return {
      event: name === 'unpaused' ? 'play' : name === 'paused' ? 'pause' : name,
      position: Number(data.currentTime),
      duration: Number(data.duration),
    };
  }

  if (event.origin === 'https://vidbolt.xyz' && typeof data.type === 'string') {
    return {
      event: eventName(data.type),
      position: Number(data.time),
      duration: Number(data.duration),
    };
  }

  if (event.origin === 'https://player.videasy.net' && typeof event.data === 'string') {
    return {
      event: eventName(data.event || data.type) || 'timeupdate',
      position: Number(data.timestamp),
      duration: Number(data.duration),
    };
  }

  if (event.origin === 'https://vidsuper.net') {
    return {
      event: eventName(data.type),
      position: Number(data.progress),
      duration: Number(data.duration),
    };
  }

  return null;
}

function onPlayerMessage(event) {
  if (!PLAYER_MESSAGE_ORIGINS.has(event.origin) || !event.source) return;
  const route = routeInfo();
  if (!route) return;
  // Match the frame by its window, not its src origin: some servers redirect
  // the frame to another player origin before it starts posting.
  if (!playerFrames().some(({ frame }) => frame.contentWindow === event.source)) return;
  const update = normalizedPlayerEvent(event);
  if (!update) return;

  const now = Date.now();
  const position = Number.isFinite(update.position) && update.position >= 0 ? update.position : null;
  if (Number.isFinite(update.duration) && update.duration > 1) player.duration = update.duration;

  if (update.event === 'mediadata') {
    // MEDIA_DATA rides along with PLAYER_EVENT and can trail it, so it only
    // fills the time before the player has reported anything else.
    if (position !== null && !player.updatedAt) player.position = position;
    tick();
    return;
  }
  if (position !== null) player.position = position;

  if (END_EVENTS.has(update.event)) {
    player.playing = false;
    player.ended = true;
  } else if (PAUSE_EVENTS.has(update.event)) {
    player.playing = false;
    player.ended = false;
  } else if (PLAY_EVENTS.has(update.event)) {
    player.playing = true;
    player.ended = false;
    player.advancedAt = now;
  } else if (CLOCK_EVENTS.has(update.event)) {
    // The first time seen has nothing to compare with, so it never counts as moving.
    if (position !== null && player.clockPosition >= 0 && position > player.clockPosition + 0.01) {
      player.playing = true;
      player.ended = false;
      player.advancedAt = now;
    } else if (position !== null && now - player.advancedAt >= STALL_MS) {
      player.playing = false;
    }
  } else {
    // seeked, durationchange, ready and the like say nothing about play state.
    // A seek still moves the clock, so it is not mistaken for playback later.
    if (position !== null) player.clockPosition = position;
    tick();
    return;
  }
  if (position !== null) player.clockPosition = position;
  player.updatedAt = now;
  tick();
}

function isServiceHost(hostname) {
  return hostname === '67movies.st' || hostname === 'www.67movies.st';
}

function serviceUrl(pathname) {
  try {
    const url = new URL(location.href);
    if (url.protocol !== 'https:' || !isServiceHost(url.hostname)) return '';
    url.pathname = pathname;
    url.search = '';
    url.hash = '';
    return url.toString().slice(0, 2048);
  } catch {
    return '';
  }
}

function homeUrl() {
  try {
    const url = new URL(location.href);
    if (url.protocol === 'https:' && isServiceHost(url.hostname)) return `${url.origin}/`;
  } catch {
    // Fall back to the canonical service origin.
  }
  return 'https://67movies.st/';
}

function episodeLabel(route, seasonLabel) {
  return seasonLabel || (route.season && route.episode
    ? `Season ${route.season}, Episode ${route.episode}`
    : '');
}

function collect() {
  const route = routeInfo();
  if (!route) return null;
  ensureMetadata(route);

  const stored = storedProgress(route);
  const title = metadata?.title || storedTitle(route);
  if (!title) return null;

  const series = route.type === 'tv' ? metadata?.series || storedTitle(route) || title : '';
  const seasonLabel = route.type === 'tv' ? episodeLabel(route, metadata?.seasonLabel) : '';
  const episodeTitle = route.type === 'tv' ? title : '';
  const seriesFirst = activitySettings.displayOrder !== 'episode';
  const watch = serviceUrl(route.type === 'tv'
    ? `/watch/tv/${route.id}/${route.season}/${route.episode}`
    : `/watch/movie/${route.id}`);
  const home = homeUrl();
  const buttons = [
    watch && { label: route.type === 'movie' ? 'Watch movie' : 'Watch on 67Movies', url: watch },
    home && home !== watch && { label: 'Open 67Movies', url: home },
  ].filter(Boolean).slice(0, 2);
  const artworkUrl = artworkFor(route);
  const show = route.type === 'tv';
  const episodeName = show ? title : '';
  const seriesName = show ? series || episodeName : '';
  // Match the old Chromium provider: shows are series / episode title,
  // movies are title / 67Movies. Season and episode stay on the artwork tooltip.
  const display = show ? {
    details: String(seriesFirst && seriesName ? seriesName : episodeName || seriesName).slice(0, 256),
    state: String(seriesFirst ? episodeName || seasonLabel : seriesName || seasonLabel).slice(0, 256),
  } : {
    details: String(title).slice(0, 256),
    state: '',
    // The second line falls back to 67Movies, so the artist choice shows the movie instead.
    statusFields: { artist: 'details' },
  };
  const largeText = show
    ? [seasonLabel, episodeName].filter((part, index, parts) => part && parts.indexOf(part) === index).join(' • ')
    : title;
  const eventFresh = player.updatedAt && Date.now() - player.updatedAt < EVENT_FRESH_MS;
  const position = boundedTime(player.position || stored.position);
  const duration = boundedTime(player.duration || stored.duration || metadata?.duration || 0);

  return {
    kind: route.type === 'movie' ? 'movie' : 'episode',
    media: {
      title: String(title).slice(0, 256),
      ...(series && route.type === 'tv' ? { series: String(series).slice(0, 256) } : {}),
      ...(route.type === 'tv' && route.season ? { season: route.season } : {}),
      ...(route.type === 'tv' && route.episode ? { episode: route.episode } : {}),
      ...(route.type === 'movie' && metadata?.year ? { subtitle: String(metadata.year).slice(0, 256) } : {}),
      ...(seasonLabel ? { subtitle: String(seasonLabel).slice(0, 256) } : {}),
    },
    display,
    playback: {
      state: player.playing && eventFresh && !player.ended ? 'playing' : 'paused',
      position,
      duration,
      live: false,
      rate: 1,
    },
    artwork: artworkUrl ? {
      large: artworkUrl,
      ...(largeText ? { largeText: String(largeText).slice(0, 256) } : {}),
    } : {},
    buttons,
  };
}

// 67Movies keeps its Movies, TV and 4K tabs on the home page, so browsing shares only that
// the home page is open, and never its address's query.
function browsing() {
  if (activitySettings.showBrowsing === false || !isServiceHost(location.hostname)) return null;
  if ((location.pathname.replace(/\/+$/, '') || '/') !== '/') return null;
  const home = homeUrl();
  return {
    kind: 'generic',
    focusPolicy: 'foreground',
    media: { title: 'Browsing 67Movies' },
    display: { details: 'Browsing 67Movies', detailsUrl: home, statusDisplayOverride: 'name', hideState: true },
    artwork: { large: LOGO, largeText: '67Movies' },
    buttons: [{ label: 'Visit 67Movies', url: home }],
  };
}

function tick() {
  if (ChudPresence.lifecycle.signal.aborted) return;
  const report = collect() || browsing();
  const serialized = report ? JSON.stringify(report) : '';
  const now = Date.now();
  if (serialized === lastSerialized && now - lastSentAt < 8000) return;
  const artworkUrl = report?.artwork?.large || '';
  const artworkArrived = Boolean(artworkUrl) && !String(lastSerialized || '').includes(artworkUrl);
  // A background tab can miss the follow-up tick. Don't let the 1s gate drop
  // the first report that actually includes the poster.
  if (report && !artworkArrived && now - lastSentAt < 1000) return;
  lastSerialized = serialized;
  lastSentAt = now;
  if (report) ChudPresence.report(report);
  else ChudPresence.clear();
}

const observer = new MutationObserver(tick);
function observePage() {
  observer.disconnect();
  observer.observe(document.documentElement, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ['src', 'hidden'],
  });
}

observePage();
ChudPresence.lifecycle.interval(tick, 2000);
ChudPresence.navigation.onChange(() => {
  lastSerialized = null;
  observePage();
  tick();
});
ChudPresence.dom.observe('iframe', () => tick(), { immediate: true, attributes: true });
ChudPresence.settings.onChange(({ settings }) => {
  activitySettings = { ...activitySettings, ...settings };
  lastSerialized = null;
  tick();
});
ChudPresence.settings.getAll().then((settings) => {
  activitySettings = { ...activitySettings, ...settings };
  tick();
}).catch(() => {});
window.addEventListener('message', onPlayerMessage);
ChudPresence.storage.get('media').then((saved) => {
  if (saved && typeof saved === 'object' && typeof saved.key === 'string' && typeof saved.artwork === 'string' && saved.artwork) {
    cachedKey = saved.key;
    cachedArtwork = saved.artwork;
    if (!metadata && saved.title) {
      metadataKey = saved.key;
      metadata = {
        title: saved.title,
        series: saved.series || '',
        year: saved.year || '',
        seasonLabel: saved.seasonLabel || '',
        artwork: saved.artwork,
        duration: Number(saved.duration) || 0,
      };
    }
    lastSerialized = null;
    tick();
  }
}).catch(() => {});
tick();
ChudPresence.lifecycle.onCleanup(() => {
  observer.disconnect();
  window.removeEventListener('message', onPlayerMessage);
  void ChudPresence.clear().catch(() => {});
});
