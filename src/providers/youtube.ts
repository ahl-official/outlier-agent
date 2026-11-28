import { OutlierCandidate, RealComment, BaselineMethod } from '../types';
import { calculateOutlierScore, deriveSOPTaxonomy } from '../scoring/outlier';
import { isCoreHairContent } from '../keywords';

const YOUTUBE_API_BASE = 'https://www.googleapis.com/youtube/v3';

interface ChannelCacheEntry {
  medianViews: number;
  subCount: number;
  title: string;
  avatarUrl?: string;
  uploadsPlaylistId?: string;
  recentUploads?: { title: string; views: number; publishedAt?: string }[];
  timestamp: number;
}

// In-memory cache for channel medians to conserve API quota
const channelMedianCache = new Map<string, ChannelCacheEntry>();
const CACHE_TTL_MS = 1000 * 60 * 60 * 6; // 6 hours

// ---------------------------------------------------------------------
// Per-video baseline: "how does this video do compared with the creator's normal?"
//
// Comparing a 3-year-old viral Short with the channel's last 8 uploads gave 159,384x outliers -
// channels that blew up once and then went quiet look like miracles. So the baseline is the
// channel's own uploads published closest in time to THIS video, of the same type (Shorts are
// compared with Shorts), the way Sandcastles-style outlier scores work.
//
// Cost: the uploads list is 1 quota unit per 50 videos (paged back at most BASELINE_MAX_PAGES),
// plus 1 unit for the neighbours' stats - against 100 units for every search call.
// ---------------------------------------------------------------------
const BASELINE_MAX_PAGES = 6; // 300 uploads back
const BASELINE_NEIGHBOURS = 30;
const BASELINE_MIN_SAMPLE = 5;
const SHORT_MAX_SECONDS = 180; // YouTube Shorts can run up to 3 minutes

export interface VideoBaseline {
  medianViews: number;
  sampleSize: number;
  method: BaselineMethod;
}

interface UploadsListEntry {
  items: { videoId: string; publishedAt: string }[];
  nextPageToken?: string;
  pagesFetched: number;
  timestamp: number;
}
const uploadsListCache = new Map<string, UploadsListEntry>();

async function getUploadsReaching(playlistId: string, targetMs: number, apiKey: string): Promise<UploadsListEntry> {
  let entry = uploadsListCache.get(playlistId);
  if (!entry || Date.now() - entry.timestamp > CACHE_TTL_MS) {
    entry = { items: [], pagesFetched: 0, timestamp: Date.now() };
    uploadsListCache.set(playlistId, entry);
  }

  // Newest first: keep paging until we hold half a neighbourhood of uploads older than the target
  const olderThanTarget = () => entry!.items.filter((it) => Date.parse(it.publishedAt) < targetMs).length;
  while (
    (entry.pagesFetched === 0 || entry.nextPageToken) &&
    entry.pagesFetched < BASELINE_MAX_PAGES &&
    olderThanTarget() < BASELINE_NEIGHBOURS / 2
  ) {
    const url = new URL(`${YOUTUBE_API_BASE}/playlistItems`);
    url.searchParams.set('part', 'contentDetails');
    url.searchParams.set('playlistId', playlistId);
    url.searchParams.set('maxResults', '50');
    if (entry.nextPageToken) url.searchParams.set('pageToken', entry.nextPageToken);
    url.searchParams.set('key', apiKey);

    const res = await fetch(url.toString());
    if (!res.ok) break;
    const data = await res.json();
    for (const it of data.items || []) {
      const videoId = it.contentDetails?.videoId;
      const publishedAt = it.contentDetails?.videoPublishedAt;
      if (videoId && publishedAt) entry.items.push({ videoId, publishedAt });
    }
    entry.nextPageToken = data.nextPageToken;
    entry.pagesFetched += 1;
  }
  return entry;
}

async function getVideoBaseline(
  playlistId: string,
  videoId: string,
  publishedAt: string,
  durationSeconds: number,
  apiKey: string
): Promise<VideoBaseline | null> {
  const targetMs = Date.parse(publishedAt);
  if (!playlistId || isNaN(targetMs)) return null;

  try {
    const uploads = await getUploadsReaching(playlistId, targetMs, apiKey);
    const others = uploads.items.filter((it) => it.videoId !== videoId);
    if (others.length < BASELINE_MIN_SAMPLE) return null;

    // 50 nearest in time (one videos.list call), then keep the same type
    const nearest = [...others]
      .sort((a, b) => Math.abs(Date.parse(a.publishedAt) - targetMs) - Math.abs(Date.parse(b.publishedAt) - targetMs))
      .slice(0, 50);
    const stats = await getVideoDetailsBatch(nearest.map((n) => n.videoId), apiKey);

    const isShort = durationSeconds > 0 && durationSeconds <= SHORT_MAX_SECONDS;
    const withViews = nearest
      .map((n) => stats.get(n.videoId))
      .filter(Boolean)
      .map((v: any) => ({
        views: parseInt(v.statistics?.viewCount || '0', 10),
        short: parseIsoDuration(v.contentDetails?.duration || '') <= SHORT_MAX_SECONDS
      }));
    const sameType = withViews.filter((v) => v.short === isShort);
    const sample = (sameType.length >= BASELINE_MIN_SAMPLE ? sameType : withViews).slice(0, BASELINE_NEIGHBOURS);
    if (sample.length < BASELINE_MIN_SAMPLE) return null;

    const views = sample.map((v) => v.views).sort((a, b) => a - b);
    const mid = Math.floor(views.length / 2);
    const median = views.length % 2 ? views[mid] : Math.round((views[mid - 1] + views[mid]) / 2);

    // Didn't page back far enough to surround the video: the oldest uploads we reached stand in
    const oldestReached = Math.min(...uploads.items.map((it) => Date.parse(it.publishedAt)));
    const method: BaselineMethod = uploads.nextPageToken && oldestReached > targetMs ? 'oldest-available' : 'nearby-uploads';

    return { medianViews: Math.max(median, 50), sampleSize: sample.length, method };
  } catch (err: any) {
    console.warn(`[YouTube] baseline for ${videoId} failed: ${err.message}`);
    return null;
  }
}

/** Baselines for many videos at once (each channel's uploads list is fetched once and shared). */
async function getVideoBaselines(
  videos: { videoId: string; playlistId?: string; publishedAt: string; durationSeconds: number }[],
  apiKey: string
): Promise<Map<string, VideoBaseline>> {
  const result = new Map<string, VideoBaseline>();
  // one channel at a time per playlist so the shared uploads cache isn't paged twice in parallel
  const byPlaylist = new Map<string, typeof videos>();
  for (const v of videos) {
    if (!v.playlistId) continue;
    byPlaylist.set(v.playlistId, [...(byPlaylist.get(v.playlistId) || []), v]);
  }
  await Promise.all(
    Array.from(byPlaylist.entries()).map(async ([playlistId, list]) => {
      for (const v of list) {
        const baseline = await getVideoBaseline(playlistId, v.videoId, v.publishedAt, v.durationSeconds, apiKey);
        if (baseline) result.set(v.videoId, baseline);
      }
    })
  );
  return result;
}

export interface YouTubeSearchOptions {
  keyword: string;
  maxResults?: number;
  publishedAfterDays?: number;
  videoDuration?: 'short' | 'any';
  minViews?: number;
  minSubscribers?: number;
  minFollowerRatio?: number; // default 3x reach
}

function getApiKey(): string {
  const key = process.env.YOUTUBE_API_KEY;
  if (!key) {
    throw new Error('YOUTUBE_API_KEY is missing from environment');
  }
  return key;
}

/**
 * Searches YouTube for recent niche videos and returns outlier-scored candidates.
 * Strictly searches last 48 hours by default.
 */
async function searchYouTubeOutliersForDays(
  options: YouTubeSearchOptions,
  days: number,
  windowTag: '48h' | '4d' | '6d' | 'evergreen'
): Promise<OutlierCandidate[]> {
  const apiKey = getApiKey();
  const maxResults = options.maxResults || 15;
  const minViews = typeof options.minViews === 'number' ? options.minViews : 20_000;
  const minSubscribers = typeof options.minSubscribers === 'number' ? options.minSubscribers : 1_000;

  // 1. Search videos: if searching for high view outliers, prioritize viewCount order
  const searchOrder = minViews >= 20_000 ? 'viewCount' : 'relevance';
  const searchUrl = new URL(`${YOUTUBE_API_BASE}/search`);
  searchUrl.searchParams.set('part', 'snippet');
  searchUrl.searchParams.set('q', options.keyword);
  searchUrl.searchParams.set('type', 'video');
  searchUrl.searchParams.set('order', searchOrder);
  if (days > 0) {
    const publishedAfter = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
    searchUrl.searchParams.set('publishedAfter', publishedAfter);
  }
  searchUrl.searchParams.set('maxResults', String(maxResults));
  if (options.videoDuration) {
    searchUrl.searchParams.set('videoDuration', options.videoDuration);
  }
  searchUrl.searchParams.set('key', apiKey);

  const searchRes = await fetch(searchUrl.toString());
  if (!searchRes.ok) {
    const errText = await searchRes.text();
    throw new Error(`YouTube search failed (${searchRes.status}): ${errText}`);
  }

  const searchData = await searchRes.json();
  const items = searchData.items || [];
  if (items.length === 0) return [];

  const videoIds = items.map((it: any) => it.id?.videoId).filter(Boolean);
  if (videoIds.length === 0) return [];

  // 2. Batch get detailed video statistics (only costs 1 quota unit for up to 50 videos)
  const videoDetails = await getVideoDetailsBatch(videoIds, apiKey);

  // 3. Collect unique channel IDs to inspect channel baseline
  const channelIds = Array.from(new Set(items.map((it: any) => it.snippet?.channelId).filter(Boolean))) as string[];
  const channelBaselines = await getChannelBaselines(channelIds, apiKey);

  // 3b. Per-video baselines - only for videos that pass the cheap filters below, to save quota
  const eligible = items.filter((item: any) => {
    const details = videoDetails.get(item.id?.videoId);
    const channel = channelBaselines.get(item.snippet?.channelId);
    if (!details || !channel) return false;
    if (minViews > 0 && parseInt(details.statistics?.viewCount || '0', 10) < minViews) return false;
    if (minSubscribers > 0 && channel.subCount < minSubscribers) return false;
    return isCoreHairContent(`${decodeHtmlEntities(item.snippet?.title || '')} ${decodeHtmlEntities(item.snippet?.description || '')}`);
  });
  const videoBaselines = await getVideoBaselines(
    eligible.map((item: any) => ({
      videoId: item.id.videoId,
      playlistId: channelBaselines.get(item.snippet.channelId)?.uploadsPlaylistId,
      publishedAt: item.snippet.publishedAt,
      durationSeconds: parseIsoDuration(videoDetails.get(item.id.videoId)?.contentDetails?.duration || '')
    })),
    apiKey
  );

  // 4. Transform and score candidates
  const candidates: OutlierCandidate[] = [];

  for (const item of items) {
    const videoId = item.id?.videoId;
    if (!videoId) continue;

    const details = videoDetails.get(videoId);
    const snippet = item.snippet || {};
    const channelId = snippet.channelId;
    const channelInfo = channelBaselines.get(channelId) || {
      medianViews: 2000,
      subCount: 0,
      title: snippet.channelTitle || 'Creator',
      avatarUrl: undefined,
      recentUploads: []
    };

    const viewCount = details ? parseInt(details.statistics?.viewCount || '0', 10) : 0;

    // Filter by minViews
    if (minViews > 0 && viewCount < minViews) {
      continue;
    }

    // Filter by creator audience size (must be > 14k subscribers)
    if (minSubscribers > 0 && channelInfo.subCount < minSubscribers) {
      continue;
    }

    const likeCount = details ? parseInt(details.statistics?.likeCount || '0', 10) : 0;
    const commentCount = details ? parseInt(details.statistics?.commentCount || '0', 10) : 0;
    const durationIso = details?.contentDetails?.duration || '';
    const durationSeconds = parseIsoDuration(durationIso);
    const isShort = durationSeconds > 0 && durationSeconds <= 65;

    const rawTitle = snippet.title || 'Untitled';
    const cleanTitle = decodeHtmlEntities(rawTitle);
    const cleanDesc = decodeHtmlEntities(snippet.description || '');

    // Relevance gate: YouTube's search is fuzzy/relevance-ranked, not exact-phrase, so a query
    // like "Hair patch for men" can surface a completely unrelated video that just happens to
    // mention "hair" once. Require an actual hair-replacement product term to be present.
    if (!isCoreHairContent(`${cleanTitle} ${cleanDesc}`)) {
      continue;
    }

    const baseline = videoBaselines.get(videoId);
    const medianViews = baseline?.medianViews ?? channelInfo.medianViews;
    const multiplier = Math.round((viewCount / Math.max(medianViews, 50)) * 10) / 10;

    const score = calculateOutlierScore({
      viewCount,
      medianViews,
      publishedAt: snippet.publishedAt,
      likeCount,
      commentCount,
      titleOrCaption: `${cleanTitle} ${cleanDesc}`,
      followerCount: channelInfo.subCount
    });

    const thumbnailUrl = snippet.thumbnails?.high?.url || snippet.thumbnails?.medium?.url || snippet.thumbnails?.default?.url || '';
    const viewToFollowerRatio = channelInfo.subCount > 0
      ? Math.round((viewCount / channelInfo.subCount) * 10) / 10
      : 0;

    // Follower reach filter: default min 3x reach required
    const minFollowerRatio = typeof options.minFollowerRatio === 'number' ? options.minFollowerRatio : 3;
    if (minFollowerRatio > 0 && channelInfo.subCount > 0 && viewToFollowerRatio < minFollowerRatio) {
      continue; // Skip videos that didn't reach minFollowerRatio x subscribers!
    }

    candidates.push({
      id: `yt_${videoId}`,
      platform: 'youtube',
      url: `https://www.youtube.com/watch?v=${videoId}`,
      timeWindow: windowTag,
      title: cleanTitle,
      caption: cleanDesc,
      thumbnailUrl,
      publishedAt: snippet.publishedAt,
      viewCount,
      likeCount,
      commentCount,
      durationSeconds,
      isShortOrReel: isShort,
      tags: details?.snippet?.tags || [],
      creator: {
        id: channelId,
        username: channelInfo.title,
        displayName: channelInfo.title,
        avatarUrl: channelInfo.avatarUrl,
        medianViews,
        sampleVideoCount: baseline?.sampleSize,
        baselineMethod: baseline?.method ?? 'estimated',
        subscriberOrFollowerCount: channelInfo.subCount,
        profileUrl: `https://www.youtube.com/channel/${channelId}`,
        recentUploads: channelInfo.recentUploads
      },
      outlierMultiplier: multiplier,
      viewToFollowerRatio,
      outlierScore: score.totalScore,
      matchedKeyword: options.keyword,
      whyOutlier: score.whyOutlier,
      formatType: detectFormatType(cleanTitle, cleanDesc),
      sopTaxonomy: deriveSOPTaxonomy({
        title: cleanTitle,
        caption: cleanDesc,
        multiplier,
        formatType: detectFormatType(cleanTitle, cleanDesc),
        likeCount,
        commentCount,
        viewCount,
        followerCount: channelInfo.subCount,
        viewToFollowerRatio
      })
    });
  }

  return candidates;
}

/**
 * Searches YouTube for recent niche videos and returns outlier-scored candidates.
 * Searches the chosen number of days, or all time when the value is zero.
 */
export async function searchYouTubeOutliers(options: YouTubeSearchOptions): Promise<OutlierCandidate[]> {
  // If specific days given (and not default), run that directly
  if (typeof options.publishedAfterDays === 'number') {
    if (options.publishedAfterDays <= 0) return searchYouTubeOutliersForDays(options, 0, 'evergreen');
    const tag = options.publishedAfterDays <= 2 ? '48h' : options.publishedAfterDays <= 4 ? '4d' : '6d';
    return searchYouTubeOutliersForDays(options, options.publishedAfterDays, tag as any);
  }

  // Cascading time window logic:
  // Step 1: Strictly try 48 hours first (2 days)
  const candidates48h = await searchYouTubeOutliersForDays(options, 2, '48h');
  if (candidates48h.length > 0) {
    return candidates48h;
  }

  // Step 2: If 48 hours window produces 0 matches, scrape 4 days back (96 hours)
  try {
    const candidates4d = await searchYouTubeOutliersForDays(options, 4, '4d');
    if (candidates4d.length > 0) {
      return candidates4d;
    }
  } catch (err: any) {
    console.warn(`[YouTube] 4-day fallback warning: ${err.message}`);
  }

  // Step 3: If four days produces no matches, extend to six days.
  try {
    const candidates6d = await searchYouTubeOutliersForDays(options, 6, '6d');
    if (candidates6d.length > 0) {
      return candidates6d;
    }
  } catch (err: any) {
    console.warn(`[YouTube] 6-day fallback warning: ${err.message}`);
  }

  // Step 4: Last resort - no fresh upload matched. Surface the best all-time matches
  // (no publishedAfter restriction) instead of nothing, tagged 'evergreen' so the team
  // knows it's not a live trend.
  try {
    return await searchYouTubeOutliersForDays(options, 0, 'evergreen');
  } catch (err: any) {
    console.warn(`[YouTube] evergreen fallback warning: ${err.message}`);
    return [];
  }
}

/**
 * Fetch a single YouTube video by URL or ID with deep metadata
 */
export async function getYouTubeVideoByUrl(rawUrlOrId: string): Promise<OutlierCandidate | null> {
  const apiKey = getApiKey();
  const videoId = extractYouTubeVideoId(rawUrlOrId);
  if (!videoId) return null;

  const detailsMap = await getVideoDetailsBatch([videoId], apiKey);
  const details = detailsMap.get(videoId);
  if (!details) return null;

  const snippet = details.snippet || {};
  const channelId = snippet.channelId;
  const channelBaselines = await getChannelBaselines([channelId], apiKey);
  const channelInfo = channelBaselines.get(channelId) || {
    medianViews: 2000,
    subCount: 0,
    title: snippet.channelTitle || 'Creator',
    avatarUrl: undefined,
    recentUploads: []
  };

  const viewCount = parseInt(details.statistics?.viewCount || '0', 10);
  const likeCount = parseInt(details.statistics?.likeCount || '0', 10);
  const commentCount = parseInt(details.statistics?.commentCount || '0', 10);
  const durationSeconds = parseIsoDuration(details.contentDetails?.duration || '');

  const cleanTitle = decodeHtmlEntities(snippet.title || '');
  const cleanDesc = decodeHtmlEntities(snippet.description || '');

  const baseline = await getVideoBaseline(
    (channelInfo as ChannelCacheEntry).uploadsPlaylistId || '',
    videoId,
    snippet.publishedAt,
    durationSeconds,
    apiKey
  );
  const medianViews = baseline?.medianViews ?? channelInfo.medianViews;
  const multiplier = Math.round((viewCount / Math.max(medianViews, 50)) * 10) / 10;

  const viewToFollowerRatio = channelInfo.subCount > 0
    ? Math.round((viewCount / channelInfo.subCount) * 10) / 10
    : 0;

  const score = calculateOutlierScore({
    viewCount,
    medianViews,
    publishedAt: snippet.publishedAt,
    likeCount,
    commentCount,
    titleOrCaption: `${cleanTitle} ${cleanDesc}`,
    followerCount: channelInfo.subCount
  });

  return {
    id: `yt_${videoId}`,
    platform: 'youtube',
    url: `https://www.youtube.com/watch?v=${videoId}`,
    title: cleanTitle,
    caption: cleanDesc,
    thumbnailUrl: snippet.thumbnails?.high?.url || snippet.thumbnails?.medium?.url || '',
    publishedAt: snippet.publishedAt,
    viewCount,
    likeCount,
    commentCount,
    durationSeconds,
    isShortOrReel: durationSeconds <= 65,
    tags: snippet.tags || [],
    creator: {
      id: channelId,
      username: channelInfo.title,
      displayName: channelInfo.title,
      avatarUrl: channelInfo.avatarUrl,
      medianViews,
      sampleVideoCount: baseline?.sampleSize,
      baselineMethod: baseline?.method ?? 'estimated',
      subscriberOrFollowerCount: channelInfo.subCount,
      profileUrl: `https://www.youtube.com/channel/${channelId}`,
      recentUploads: channelInfo.recentUploads
    },
    outlierMultiplier: multiplier,
    viewToFollowerRatio,
    outlierScore: score.totalScore,
    matchedKeyword: 'direct-url',
    whyOutlier: score.whyOutlier,
    formatType: detectFormatType(cleanTitle, cleanDesc),
    sopTaxonomy: deriveSOPTaxonomy({
      title: cleanTitle,
      caption: cleanDesc,
      multiplier,
      formatType: detectFormatType(cleanTitle, cleanDesc),
      likeCount,
      commentCount,
      viewCount,
      followerCount: channelInfo.subCount,
      viewToFollowerRatio
    })
  };
}

/**
 * Fetch real comments from a YouTube video
 */
export async function getYouTubeVideoComments(videoId: string, maxResults: number = 8): Promise<RealComment[]> {
  const apiKey = getApiKey();
  const url = new URL(`${YOUTUBE_API_BASE}/commentThreads`);
  url.searchParams.set('part', 'snippet');
  url.searchParams.set('videoId', videoId);
  url.searchParams.set('maxResults', String(maxResults));
  url.searchParams.set('order', 'relevance');
  url.searchParams.set('key', apiKey);

  try {
    const res = await fetch(url.toString());
    if (!res.ok) {
      return [];
    }
    const data = await res.json();
    const items = data.items || [];

    return items.map((item: any) => {
      const top = item.snippet?.topLevelComment?.snippet || {};
      return {
        id: item.id,
        author: top.authorDisplayName || 'Viewer',
        authorProfileImageUrl: top.authorProfileImageUrl,
        text: decodeHtmlEntities(top.textDisplay || ''),
        likeCount: top.likeCount || 0,
        publishedAt: top.publishedAt || new Date().toISOString()
      };
    });
  } catch (err) {
    console.warn(`Could not fetch comments for video ${videoId}:`, err);
    return [];
  }
}

async function getVideoDetailsBatch(videoIds: string[], apiKey: string): Promise<Map<string, any>> {
  const map = new Map<string, any>();
  if (videoIds.length === 0) return map;

  const url = new URL(`${YOUTUBE_API_BASE}/videos`);
  url.searchParams.set('part', 'snippet,statistics,contentDetails');
  url.searchParams.set('id', videoIds.join(','));
  url.searchParams.set('key', apiKey);

  const res = await fetch(url.toString());
  if (!res.ok) return map;

  const data = await res.json();
  for (const item of data.items || []) {
    map.set(item.id, item);
  }
  return map;
}

/**
 * Retrieves creator baseline statistics and recent uploads
 */
async function getChannelBaselines(
  channelIds: string[],
  apiKey: string
): Promise<Map<string, ChannelCacheEntry>> {
  const result = new Map<string, ChannelCacheEntry>();
  const toFetch: string[] = [];

  for (const cid of channelIds) {
    const cached = channelMedianCache.get(cid);
    if (cached && Date.now() - cached.timestamp < CACHE_TTL_MS) {
      result.set(cid, cached);
    } else {
      toFetch.push(cid);
    }
  }

  if (toFetch.length === 0) return result;

  const url = new URL(`${YOUTUBE_API_BASE}/channels`);
  url.searchParams.set('part', 'snippet,statistics,contentDetails');
  url.searchParams.set('id', toFetch.slice(0, 50).join(','));
  url.searchParams.set('key', apiKey);

  try {
    const res = await fetch(url.toString());
    if (res.ok) {
      const data = await res.json();
      for (const item of data.items || []) {
        const subCount = parseInt(item.statistics?.subscriberCount || '0', 10);
        const totalViews = parseInt(item.statistics?.viewCount || '0', 10);
        const videoCount = parseInt(item.statistics?.videoCount || '1', 10);
        const uploadsPlaylistId = item.contentDetails?.relatedPlaylists?.uploads;

        let recentUploads: { title: string; views: number; publishedAt?: string }[] = [];
        let calculatedMedian = 0;

        // Fetch recent uploads if playlist exists to calculate REAL recent median
        if (uploadsPlaylistId) {
          recentUploads = await fetchRecentUploads(uploadsPlaylistId, apiKey);
          if (recentUploads.length > 0) {
            const sortedViews = recentUploads.map((v) => v.views).sort((a, b) => a - b);
            const mid = Math.floor(sortedViews.length / 2);
            calculatedMedian = sortedViews.length % 2 !== 0 ? sortedViews[mid] : Math.round((sortedViews[mid - 1] + sortedViews[mid]) / 2);
          }
        }

        if (!calculatedMedian || calculatedMedian === 0) {
          const avgViews = totalViews / Math.max(videoCount, 1);
          calculatedMedian = Math.max(50, Math.round(avgViews * 0.35));
        }

        const entry: ChannelCacheEntry = {
          medianViews: Math.max(calculatedMedian, 50),
          subCount,
          title: item.snippet?.title || 'Creator',
          avatarUrl: item.snippet?.thumbnails?.default?.url || '',
          uploadsPlaylistId,
          recentUploads,
          timestamp: Date.now()
        };

        channelMedianCache.set(item.id, entry);
        result.set(item.id, entry);
      }
    }
  } catch (err) {
    console.error('Error fetching channel baselines:', err);
  }

  return result;
}

async function fetchRecentUploads(playlistId: string, apiKey: string): Promise<{ title: string; views: number; publishedAt?: string }[]> {
  try {
    const pUrl = new URL(`${YOUTUBE_API_BASE}/playlistItems`);
    pUrl.searchParams.set('part', 'snippet');
    pUrl.searchParams.set('playlistId', playlistId);
    pUrl.searchParams.set('maxResults', '8');
    pUrl.searchParams.set('key', apiKey);

    const res = await fetch(pUrl.toString());
    if (!res.ok) return [];

    const pData = await res.json();
    const items = pData.items || [];
    const vIds = items.map((it: any) => it.snippet?.resourceId?.videoId).filter(Boolean);
    if (vIds.length === 0) return [];

    const vUrl = new URL(`${YOUTUBE_API_BASE}/videos`);
    vUrl.searchParams.set('part', 'statistics,snippet');
    vUrl.searchParams.set('id', vIds.join(','));
    vUrl.searchParams.set('key', apiKey);

    const vRes = await fetch(vUrl.toString());
    if (!vRes.ok) return [];

    const vData = await vRes.json();
    return (vData.items || []).map((v: any) => ({
      title: decodeHtmlEntities(v.snippet?.title || ''),
      views: parseInt(v.statistics?.viewCount || '0', 10),
      publishedAt: v.snippet?.publishedAt
    }));
  } catch (err) {
    return [];
  }
}

export function extractYouTubeVideoId(urlOrId: string): string | null {
  const trimmed = urlOrId.trim();
  if (/^[a-zA-Z0-9_-]{11}$/.test(trimmed)) return trimmed;

  const patterns = [
    /(?:youtu\.be\/|youtube\.com\/(?:embed\/|v\/|watch\?v=|watch\?.+&v=|shorts\/))([\w-]{11})/,
    /^https?:\/\/.*?youtube\.com\/.*[?&]v=([^#&?]+)/
  ];

  for (const p of patterns) {
    const match = trimmed.match(p);
    if (match && match[1]) return match[1];
  }
  return null;
}

function parseIsoDuration(iso: string): number {
  if (!iso) return 0;
  const match = iso.match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/);
  if (!match) return 0;
  const hours = parseInt(match[1] || '0', 10);
  const minutes = parseInt(match[2] || '0', 10);
  const seconds = parseInt(match[3] || '0', 10);
  return hours * 3600 + minutes * 60 + seconds;
}

function detectFormatType(title: string, desc: string): OutlierCandidate['formatType'] {
  const text = `${title} ${desc}`.toLowerCase();
  if (text.includes('before and after') || text.includes('before/after') || text.includes('b&a') || text.includes('transformation')) {
    return 'before-after';
  }
  if (text.includes('step by step') || text.includes('fitting') || text.includes('process') || text.includes('kaise lagaye')) {
    return 'transformation';
  }
  if (text.includes('pov') || text.includes('when you')) {
    return 'pov';
  }
  if (text.includes('cost') || text.includes('price') || text.includes('truth') || text.includes('my experience')) {
    return 'face-cam';
  }
  return 'text-overlay';
}

export function decodeHtmlEntities(str: string): string {
  if (!str) return '';
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/&#x2F;/g, '/')
    .replace(/&ndash;/g, '-')
    .replace(/&mdash;/g, '—');
}
