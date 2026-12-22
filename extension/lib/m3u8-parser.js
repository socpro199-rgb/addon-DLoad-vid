export const MIN_MAIN_DURATION_SECONDS = 25;

export function parseAttributes(attrString) {
  const attrs = {};
  const regex = /([A-Z0-9-]+)=("([^"]*)"|[^,]*)/g;
  let match;
  while ((match = regex.exec(attrString)) !== null) {
    const key = match[1].toUpperCase();
    const val = match[3] !== undefined ? match[3] : match[2];
    attrs[key] = val.trim();
  }
  return attrs;
}

export function resolveUrl(uri, baseUrl) {
  try {
    return new URL(uri, baseUrl).href;
  } catch {
    return uri;
  }
}

export function parseMasterPlaylist(text, baseUrl) {
  const lines = String(text)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const audioTracks = [];
  const variants = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (line.startsWith('#EXT-X-MEDIA:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-MEDIA:'.length));
      if (attrs.TYPE === 'AUDIO' && attrs.URI) {
        audioTracks.push({
          groupId: attrs['GROUP-ID'] || '',
          name: attrs.NAME || attrs.LANGUAGE || 'Audio',
          language: attrs.LANGUAGE || '',
          isDefault: attrs.DEFAULT === 'YES',
          autoSelect: attrs.AUTOSELECT === 'YES',
          url: resolveUrl(attrs.URI, baseUrl),
        });
      }
      continue;
    }

    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-STREAM-INF:'.length));
      let nextUrl = null;
      for (let j = i + 1; j < lines.length; j++) {
        if (!lines[j].startsWith('#')) {
          nextUrl = resolveUrl(lines[j], baseUrl);
          i = j;
          break;
        }
      }
      if (!nextUrl) continue;

      const res = attrs.RESOLUTION || '';
      const resMatch = res.match(/^(\d+)x(\d+)$/i);
      const width = resMatch ? Number(resMatch[1]) : 0;
      const height = resMatch ? Number(resMatch[2]) : 0;
      const bandwidth = Number(attrs.BANDWIDTH || attrs['AVERAGE-BANDWIDTH'] || 0);
      const audioGroup = attrs.AUDIO || '';

      variants.push({
        url: nextUrl,
        resolution: res || null,
        width,
        height,
        label: height ? `${height}p` : bandwidth ? `${Math.round(bandwidth / 1000)} kbps` : 'Auto',
        bandwidth,
        codecs: attrs.CODECS || '',
        audioGroup,
        audioUrl: null,
        audioName: null,
      });
    }
  }

  for (const v of variants) {
    let matched = null;
    if (v.audioGroup) {
      const groupTracks = audioTracks.filter((a) => a.groupId === v.audioGroup);
      matched =
        groupTracks.find((a) => a.isDefault) ||
        groupTracks.find((a) => a.autoSelect) ||
        groupTracks[0] ||
        null;
    }
    if (matched) {
      v.audioUrl = matched.url;
      v.audioName = matched.name;
    }
  }

  variants.sort((a, b) => b.height - a.height || b.bandwidth - a.bandwidth);

  return {
    isMaster: variants.length > 0,
    variants,
    audioTracks,
  };
}

export function parseMediaPlaylist(text, baseUrl) {
  const lines = String(text)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  let encrypted = false;
  let initMapUrl = null;
  const segments = [];
  let duration = 0;

  for (const line of lines) {
    if (line.startsWith('#EXT-X-KEY:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-KEY:'.length));
      if (attrs.METHOD && attrs.METHOD.toUpperCase() !== 'NONE') {
        encrypted = true;
      }
      continue;
    }

    if (line.startsWith('#EXT-X-MAP:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-MAP:'.length));
      if (attrs.URI) {
        initMapUrl = resolveUrl(attrs.URI, baseUrl);
      }
      continue;
    }

    if (line.startsWith('#EXTINF:')) {
      const d = parseFloat(line.slice('#EXTINF:'.length));
      if (!Number.isNaN(d)) duration += d;
      continue;
    }

    if (!line.startsWith('#')) {
      segments.push(resolveUrl(line, baseUrl));
    }
  }

  return {
    encrypted,
    hasInitMap: Boolean(initMapUrl),
    initMapUrl,
    segments,
    duration,
  };
}

export function isLikelyAudioPlaylist(url) {
  return /(^|\/|_|-|\.)(audio|sound|aac|mp4a|track_a|eng|vie)([\/_\-.]|$)/i.test(url);
}

export function isLikelyAdOrPreviewUrl(urlStr) {
  const raw = String(urlStr || '').toLowerCase();
  if (!raw) return false;

  if (
    /(doubleclick\.net|googlesyndication\.com|googleadservices\.com|imasdk\.googleapis\.com|exoclick|trafficjunky|juicyads|tsyndicate|popads|adserver|adnxs\.com|taboola|outbrain)/i.test(
      raw
    )
  ) {
    return true;
  }

  let pathAndQuery = raw;
  try {
    const u = new URL(raw);
    pathAndQuery = `${u.pathname}${u.search}`;
  } catch {
    // keep raw string
  }

  if (
    /(?:^|[\/_.\-?=&])(previews?|teasers?|trailers?|thumbs?|thumbnails?|storyboards?|sprites?|preroll|midroll|postroll|vast|vmap|vpaid|popunder|hovervideo|mini_?video)(?:[\/_.\-?=&]|$)/i.test(
      pathAndQuery
    )
  ) {
    return true;
  }

  if (/(\/ads\/|\/adv\/|\/advert\/|[?&](ad|ads|preview|thumb|teaser)=1\b)/i.test(pathAndQuery)) {
    return true;
  }

  return false;
}

export function extractResolutionFromText(text) {
  const str = String(text || '');
  const dim = str.match(/(\d{3,4})x(\d{3,4})/i);
  if (dim) return `${dim[2]}p`;
  const p = str.match(/(?:^|[^0-9])(2160|1440|1080|720|540|480|360|240)p?(?:[^0-9]|$)/i);
  if (p) return `${p[1]}p`;
  return null;
}

export function sanitizeFilename(rawTitle) {
  const cleaned = String(rawTitle || '')
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/[. ]+$/g, '')
    .trim();

  if (!cleaned) return 'video';
  return cleaned.slice(0, 120);
}

export function splitByteRanges(totalBytes, parts) {
  const count = Math.max(1, Math.min(Number(parts) || 1, totalBytes));
  const baseSize = Math.floor(totalBytes / count);
  const ranges = [];

  for (let i = 0; i < count; i++) {
    const start = i * baseSize;
    const end = i === count - 1 ? totalBytes - 1 : (i + 1) * baseSize - 1;
    ranges.push({ index: i, start, end, total: end - start + 1 });
  }
  return ranges;
}

export function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return 'Không rõ';
  const units = ['B', 'KB', 'MB', 'GB'];
  let idx = 0;
  let val = n;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val.toFixed(idx === 0 ? 0 : 1)} ${units[idx]}`;
}

export function formatDuration(seconds) {
  const total = Math.floor(Number(seconds));
  if (!Number.isFinite(total) || total <= 0) return '';
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function normalizePageKey(urlStr) {
  try {
    const u = new URL(urlStr);
    u.hash = '';
    for (const key of [...u.searchParams.keys()]) {
      if (/^(utm_|fbclid|gclid|t|time|start|ref|feature)/i.test(key)) {
        u.searchParams.delete(key);
      }
    }
    return `${u.origin}${u.pathname}${u.search}`;
  } catch {
    return urlStr || '';
  }
}
