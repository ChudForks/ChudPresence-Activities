const TWITCH_ORIGIN = 'https://www.twitch.tv';
const LOGO = 'https://raw.githubusercontent.com/ChudForks/ChudPresence-Activities/main/activities/twitch/icon.png';
const RESERVED_ROUTES = new Set([
  'activate', 'bits', 'broadcast', 'clip', 'clips', 'directory', 'downloads', 'drops',
  'embed', 'event', 'following', 'friends', 'inventory', 'jobs', 'login', 'messages',
  'moderator', 'p', 'payments', 'popout', 'prime', 'search', 'settings', 'signup',
  'store', 'subs', 'subscriptions', 'team', 'turbo', 'u', 'videos', 'wallet',
]);

let lastSerialized = null;
let lastSentAt = 0;
let activitySettings = { showBrowsing: true };

function textOf(element) {
  return (element?.textContent || '').replace(/\s+/g, ' ').trim();
}

function firstText(selectors) {
  for (const selector of selectors) {
    const value = textOf(document.querySelector(selector));
    if (value) return value;
  }
  return '';
}

function meta(name) {
  return document.querySelector(`meta[property="${name}"], meta[name="${name}"]`)?.content?.trim() || '';
}

function httpsUrl(value, base = location.href) {
  if (typeof value !== 'string' || !value.trim()) return '';
  try {
    const url = new URL(value, base);
    return url.protocol === 'https:' && !url.username && !url.password ? url.toString().slice(0, 2048) : '';
  } catch {
    return '';
  }
}

function channelName() {
  const first = location.pathname.match(/^\/([^/?#]+)/)?.[1] || '';
  return first && !RESERVED_ROUTES.has(first.toLowerCase()) ? first : '';
}

function isVodRoute() {
  const path = location.pathname.toLowerCase();
  return path.startsWith('/videos/') || path.includes('/video/') ||
    new URLSearchParams(location.search).has('video');
}

function mediaSession() {
  const metadata = navigator.mediaSession?.metadata;
  const image = Array.isArray(metadata?.artwork)
    ? [...metadata.artwork].reverse().map((item) => httpsUrl(item?.src)).find(Boolean) || ''
    : '';
  return {
    title: String(metadata?.title || '').trim(),
    artist: String(metadata?.artist || '').trim(),
    image,
  };
}

function cleanPageTitle(value) {
  return String(value || '')
    .replace(/\s*(?:-\s*)?Twitch$/i, '')
    .replace(/^Twitch\s*-\s*/i, '')
    .trim();
}

function isChannelLiveLabel(value) {
  return /\s*-\s*Live on Twitch\s*$/i.test(String(value || ''));
}

function videoObjectTitle() {
  const find = (value) => {
    if (!value || typeof value !== 'object') return '';
    const types = Array.isArray(value['@type']) ? value['@type'] : [value['@type']];
    if (types.includes('VideoObject') && typeof value.name === 'string') return value.name.trim();
    for (const child of Object.values(value)) {
      if (!child || typeof child !== 'object') continue;
      const title = Array.isArray(child) ? child.map(find).find(Boolean) : find(child);
      if (title) return title;
    }
    return '';
  };
  for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
    try {
      const title = find(JSON.parse(script.textContent || 'null'));
      if (title) return title;
    } catch {
      // Twitch may expose incomplete structured data during navigation.
    }
  }
  return '';
}

function vodTitle(channel, session) {
  const title = firstText([
    '[data-a-target="video-title"]', '[data-a-target="video-title-link"]',
    '[data-a-target="video-title"] h1', '[data-a-target="video-title"] h2',
  ]) || videoObjectTitle();
  if (title) return title;
  if (session.title && !isChannelLiveLabel(session.title)) return session.title;
  const heading = firstText(['h2[data-a-target="stream-title"]']);
  if (heading && !isChannelLiveLabel(heading)) return heading;
  const metadataTitle = meta('og:title');
  const source = !isChannelLiveLabel(metadataTitle) ? metadataTitle : document.title;
  if (isChannelLiveLabel(source)) return '';
  const pageTitle = cleanPageTitle(source);
  if (!pageTitle || !channel) return pageTitle;
  const escapedChannel = channel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return pageTitle.replace(new RegExp(`\\s*-\\s*${escapedChannel}\\s*$`, 'i'), '').trim();
}

function streamTitle(session) {
  return session.title || firstText([
    '[data-a-target="stream-title"]', 'h2[data-a-target="stream-title"]',
  ]) || cleanPageTitle(meta('og:title'));
}

function collect() {
  const channel = channelName();
  const vodRoute = isVodRoute();
  if (!channel && !vodRoute) return null;
  const video = document.querySelector('video[data-a-target="player-video"], .video-player video, video') ||
    ChudPresence.media.find();
  const snapshot = video ? ChudPresence.media.snapshot(video) : null;
  const liveBadge = document.querySelector(
    '[data-a-target="player-live-badge"], [data-test-selector="live-indicator"]',
  );
  const live = !vodRoute && Boolean(video?.duration === Infinity || (channel && liveBadge));
  const vod = vodRoute || (!live && Number.isFinite(video?.duration) && video.duration > 0);
  if (!video && !live) return null;

  const session = mediaSession();
  const title = (vod ? vodTitle(channel, session) : streamTitle(session)).slice(0, 256);
  if (!title) return null;
  const creator = (channel || session.artist).slice(0, 256);
  const pageUrl = new URL(location.href);
  pageUrl.hash = '';
  const watchUrl = httpsUrl(pageUrl.toString());
  const channelUrl = channel ? httpsUrl(`${TWITCH_ORIGIN}/${encodeURIComponent(channel)}`) : '';
  const image = session.image || httpsUrl(meta('og:image'));
  const position = Number.isFinite(snapshot?.currentTime) ? snapshot.currentTime : video?.currentTime;
  const duration = Number.isFinite(snapshot?.duration) ? snapshot.duration : video?.duration;
  const playing = snapshot?.playing === true || Boolean(video && !video.paused && !video.ended);
  const rate = Number.isFinite(snapshot?.playbackRate) ? snapshot.playbackRate : video?.playbackRate;

  return {
    kind: live ? 'stream' : 'video',
    media: {
      title,
      ...(creator ? { creator, channel: creator } : {}),
    },
    playback: {
      state: playing ? 'playing' : 'paused',
      position: Number.isFinite(position) && position >= 0 ? position : 0,
      duration: !live && Number.isFinite(duration) && duration > 0 ? duration : 0,
      live,
      rate: Number.isFinite(rate) && rate >= 0 && rate <= 16 ? rate : 1,
    },
    display: { details: title, state: creator },
    artwork: image ? { large: image, largeText: title } : {},
    buttons: [
      watchUrl && { label: 'Watch on Twitch', url: watchUrl },
      channelUrl && channelUrl !== watchUrl && { label: 'Visit channel', url: channelUrl },
    ].filter(Boolean),
    visibility: 'normal',
  };
}

// Letters and digits only, so a page's name and its address compare alike.
function comparable(value) {
  return String(value || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9]/g, '');
}

function browsingReport(details, url, button = 'Visit Twitch') {
  return {
    kind: 'generic',
    focusPolicy: 'foreground',
    media: { title: details },
    display: { details, detailsUrl: url, statusDisplayOverride: 'name', hideState: true },
    artwork: { large: LOGO, largeText: 'Twitch' },
    buttons: [{ label: button, url }],
  };
}

// Browsing shares the section, a category, or the channel being viewed. Twitch keeps the
// last page's title for a moment after the address changes, and a search page's title is
// the search text, so a title is used only when it names the page's own address.
function browsing() {
  const path = location.pathname.replace(/\/+$/, '') || '/';
  if (path === '/') return browsingReport('Browsing Twitch', `${TWITCH_ORIGIN}/`);
  if (/^\/search$/i.test(path)) return browsingReport('Searching Twitch', `${TWITCH_ORIGIN}/`);
  if (/^\/directory\/following(?:\/|$)/i.test(path)) {
    return browsingReport('Browsing followed channels', `${TWITCH_ORIGIN}/directory/following`);
  }
  const category = path.match(/^\/directory\/(category|game)\/([^/]+)/i);
  if (category) {
    let slug = '';
    try { slug = decodeURIComponent(category[2]); } catch { return null; }
    const title = cleanPageTitle(document.title);
    const url = httpsUrl(`${TWITCH_ORIGIN}/directory/${category[1].toLowerCase()}/${encodeURIComponent(slug)}`);
    if (!url) return null;
    const named = title && comparable(title) === comparable(slug);
    return browsingReport(named ? `Browsing ${title}`.slice(0, 256) : 'Browsing categories', url);
  }
  if (/^\/directory(?:\/|$)/i.test(path)) return browsingReport('Browsing categories', `${TWITCH_ORIGIN}/directory`);
  const channel = channelName();
  if (!/^\w{1,25}$/.test(channel)) return null;
  // A display name is the login in its own letter case; streamer_ is not streamer.
  const title = cleanPageTitle(document.title);
  const name = title.toLowerCase() === channel.toLowerCase() ? title : channel;
  return browsingReport(`Viewing ${name}`.slice(0, 256),
    `${TWITCH_ORIGIN}/${encodeURIComponent(channel.toLowerCase())}`, 'View channel');
}

function currentReport() {
  const report = collect();
  if (report || activitySettings.showBrowsing === false) return report;
  return browsing();
}

function tick() {
  if (ChudPresence.lifecycle.signal.aborted) return;
  const report = currentReport();
  const serialized = report ? JSON.stringify(report) : '';
  const now = Date.now();
  if (serialized === lastSerialized && now - lastSentAt < 8000) return;
  if (report && now - lastSentAt < 1000) return;
  lastSerialized = serialized;
  lastSentAt = now;
  if (report) ChudPresence.report(report);
  else ChudPresence.clear();
}

const observer = new MutationObserver(tick);
observer.observe(document.documentElement, {
  subtree: true,
  childList: true,
  characterData: true,
  attributes: true,
  attributeFilter: ['class', 'content', 'src'],
});
ChudPresence.lifecycle.interval(tick, 2000);
ChudPresence.navigation.onChange(() => {
  lastSerialized = null;
  lastSentAt = 0;
  tick();
});
ChudPresence.media.onChange(tick);
ChudPresence.dom.observe('video', tick);
ChudPresence.settings.onChange(({ settings }) => {
  activitySettings = { ...activitySettings, ...settings };
  lastSerialized = null;
  lastSentAt = 0;
  tick();
});
ChudPresence.settings.getAll().then((settings) => {
  activitySettings = { ...activitySettings, ...settings };
  tick();
}).catch(() => {});
document.addEventListener('play', tick, true);
document.addEventListener('pause', tick, true);
document.addEventListener('loadedmetadata', tick, true);
document.addEventListener('durationchange', tick, true);
ChudPresence.lifecycle.onCleanup(() => {
  observer.disconnect();
  document.removeEventListener('play', tick, true);
  document.removeEventListener('pause', tick, true);
  document.removeEventListener('loadedmetadata', tick, true);
  document.removeEventListener('durationchange', tick, true);
  void ChudPresence.clear().catch(() => {});
});
tick();
