import assert from 'node:assert/strict';
import {
  MIN_MAIN_DURATION_SECONDS,
  parseMasterPlaylist,
  parseMediaPlaylist,
  sanitizeFilename,
  splitByteRanges,
  extractResolutionFromText,
  normalizePageKey,
  isLikelyAdOrPreviewUrl,
  formatDuration,
} from '../extension/lib/m3u8-parser.js';

// 1. Master playlist with separate audio (Dailymotion-style)
const masterText = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio0",NAME="Vietnamese",LANGUAGE="vi",DEFAULT=YES,AUTOSELECT=YES,URI="audio/vi.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio0",NAME="English",LANGUAGE="en",DEFAULT=NO,AUTOSELECT=YES,URI="/audio/en.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=640x360,CODECS="avc1.4d401e,mp4a.40.2",AUDIO="audio0"
cell/360p.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2800000,RESOLUTION=1280x720,CODECS="avc1.64001f,mp4a.40.2",AUDIO="audio0"
https://cdn.example.com/v/720p.m3u8
`;

const master = parseMasterPlaylist(masterText, 'https://vod.example.com/hls/master.m3u8');
assert.equal(master.isMaster, true);
assert.equal(master.audioTracks.length, 2);
assert.equal(master.variants.length, 2);
assert.equal(master.variants[0].height, 720);
assert.equal(master.variants[0].resolution, '1280x720');
assert.equal(master.variants[0].url, 'https://cdn.example.com/v/720p.m3u8');
assert.equal(master.variants[0].audioUrl, 'https://vod.example.com/hls/audio/vi.m3u8');
assert.equal(master.variants[1].url, 'https://vod.example.com/hls/cell/360p.m3u8');
assert.equal(master.variants[1].audioUrl, 'https://vod.example.com/hls/audio/vi.m3u8');

// 2. Media playlist (fMP4 with EXT-X-MAP)
const mediaFmp4 = `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:4
#EXT-X-MAP:URI="init.mp4"
#EXTINF:4.0,
seg1.m4s
#EXTINF:4.0,
seg2.m4s
#EXT-X-ENDLIST
`;
const parsedFmp4 = parseMediaPlaylist(mediaFmp4, 'https://cdn.example.com/720/list.m3u8');
assert.equal(parsedFmp4.encrypted, false);
assert.equal(parsedFmp4.hasInitMap, true);
assert.equal(parsedFmp4.initMapUrl, 'https://cdn.example.com/720/init.mp4');
assert.equal(parsedFmp4.duration, 8);
assert.ok(parsedFmp4.duration < MIN_MAIN_DURATION_SECONDS);
assert.deepEqual(parsedFmp4.segments, [
  'https://cdn.example.com/720/seg1.m4s',
  'https://cdn.example.com/720/seg2.m4s',
]);

// 3. Encrypted HLS detection (must reject DRM/encrypted content)
const encryptedText = `#EXTM3U
#EXT-X-KEY:METHOD=AES-128,URI="https://example.com/key.bin"
#EXTINF:5.0,
seg1.ts
`;
assert.equal(parseMediaPlaylist(encryptedText, 'https://example.com/enc.m3u8').encrypted, true);

// 4. Sanitize filename for Android
assert.equal(
  sanitizeFilename('  Video: Test / Demo * 1080p?  '),
  'Video_ Test _ Demo _ 1080p_'
);
assert.equal(sanitizeFilename(''), 'video');

// 5. Split byte ranges evenly into 1, 2, 4, 6, 8 chunks
for (const parts of [1, 2, 4, 6, 8]) {
  const ranges = splitByteRanges(1000, parts);
  assert.equal(ranges.length, parts);
  assert.equal(ranges[0].start, 0);
  assert.equal(ranges[ranges.length - 1].end, 999);
  let covered = 0;
  for (let i = 0; i < ranges.length; i++) {
    if (i > 0) assert.equal(ranges[i].start, ranges[i - 1].end + 1);
    covered += ranges[i].end - ranges[i].start + 1;
  }
  assert.equal(covered, 1000);
}

// 6. Resolution detection from URL
assert.equal(extractResolutionFromText('https://cdn.example.com/video_1080p.mp4'), '1080p');
assert.equal(extractResolutionFromText('https://cdn.example.com/clip_1280x720.m3u8'), '720p');

// 7. Page key ignores hash and timestamp params
assert.equal(
  normalizePageKey('https://www.dailymotion.com/video/x9abc?utm_source=x#t=20'),
  normalizePageKey('https://www.dailymotion.com/video/x9abc')
);
assert.notEqual(
  normalizePageKey('https://www.dailymotion.com/video/x9abc'),
  normalizePageKey('https://www.dailymotion.com/video/x9xyz')
);

// 8. Ad / preview URL filter
assert.equal(isLikelyAdOrPreviewUrl('https://cdn.example.com/previews/12345.mp4'), true);
assert.equal(isLikelyAdOrPreviewUrl('https://cdn.example.com/video_preview_10s.mp4'), true);
assert.equal(isLikelyAdOrPreviewUrl('https://cdn.example.com/thumbs/clip/thumb.mp4'), true);
assert.equal(isLikelyAdOrPreviewUrl('https://cdn.example.com/preroll/ad.mp4'), true);
assert.equal(isLikelyAdOrPreviewUrl('https://googleads.g.doubleclick.net/pagead/ad.mp4'), true);
assert.equal(isLikelyAdOrPreviewUrl('https://cdn.example.com/video.mp4?preview=1'), true);
assert.equal(isLikelyAdOrPreviewUrl('https://cdn.example.com/hls/video_720p/master.m3u8'), false);
assert.equal(isLikelyAdOrPreviewUrl('https://vod.example.com/2026/05/movie_1080p.mp4'), false);
assert.equal(isLikelyAdOrPreviewUrl('https://cdn.example.com/advert_free_movie.mp4'), false);
assert.equal(isLikelyAdOrPreviewUrl('https://cdn.example.com/shadows_720p.m3u8'), false);

// 9. Duration formatting
assert.equal(formatDuration(0), '');
assert.equal(formatDuration(15), '00:15');
assert.equal(formatDuration(125), '02:05');
assert.equal(formatDuration(3665), '1:01:05');

console.log('All parser & utility unit tests passed!');
