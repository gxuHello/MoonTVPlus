/* eslint-disable @typescript-eslint/no-explicit-any, no-console */

import { NextRequest, NextResponse } from 'next/server';

import { getConfig } from '@/lib/config';
import { getNextApiKey } from '@/lib/tmdb.client';

export const dynamic = 'force-dynamic';

const HAS_CJK = /[\u3400-\u9FFF\uF900-\uFAFF]/;
const DEFAULT_TMDB_BASE_URL = 'https://api.themoviedb.org';

interface ResolvePayload {
  translated: boolean;
  cnTitle?: string;
  twTitle?: string;
  mediaType?: 'movie' | 'tv';
  tmdbId?: number;
  reason?: string;
}

const resolveCache = new Map<
  string,
  { data: ResolvePayload; expiresAt: number }
>();
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_CACHE_SIZE = 500;

function normalizeTitle(text: string): string {
  return text
    .toLowerCase()
    .replace(
      /[\s\u3000·・:：\-—_~!！?？。.,，、'"‘’“”()（）[\]【】《》<>]+/g,
      ''
    );
}

async function fetchJsonWithTimeout(
  url: string,
  timeoutMs: number
): Promise<any | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function setCache(key: string, data: ResolvePayload) {
  if (resolveCache.size >= MAX_CACHE_SIZE) {
    const firstKey = resolveCache.keys().next().value;
    if (firstKey) resolveCache.delete(firstKey);
  }
  resolveCache.set(key, {
    data,
    expiresAt: Date.now() + CACHE_TTL_MS,
  });
}

export async function GET(request: NextRequest) {
  try {
    const rawQuery = (request.nextUrl.searchParams.get('q') || '').trim();
    if (!rawQuery || rawQuery.length < 2 || !HAS_CJK.test(rawQuery)) {
      return NextResponse.json({ translated: false, reason: 'skip' });
    }

    const cached = resolveCache.get(rawQuery);
    if (cached && cached.expiresAt > Date.now()) {
      return NextResponse.json(cached.data);
    }

    const config = await getConfig();
    const siteConfig = (config?.SiteConfig || {}) as Record<string, any>;
    const rawApiKey = String(
      siteConfig.TMDBApiKey || process.env.TMDB_API_KEY || ''
    ).trim();
    const apiKey = getNextApiKey(rawApiKey);

    if (!apiKey) {
      return NextResponse.json({ translated: false, reason: 'no_api_key' });
    }

    const rawBaseUrl = String(
      siteConfig.TMDBApiBaseUrl ||
        siteConfig.TMDBReverseProxyUrl ||
        siteConfig.TMDBBaseUrl ||
        process.env.TMDB_API_BASE_URL ||
        DEFAULT_TMDB_BASE_URL
    ).trim();
    const baseUrl = rawBaseUrl.replace(/\/+$/, '') || DEFAULT_TMDB_BASE_URL;

    // 1. 以 zh-TW 查詢 TMDB，優先配對台灣譯名
    const searchUrl = `${baseUrl}/3/search/multi?api_key=${encodeURIComponent(
      apiKey
    )}&language=zh-TW&query=${encodeURIComponent(rawQuery)}&page=1`;
    const searchData = await fetchJsonWithTimeout(searchUrl, 2500);
    const results: any[] = Array.isArray(searchData?.results)
      ? searchData.results
      : [];

    if (results.length === 0) {
      const payload: ResolvePayload = {
        translated: false,
        reason: 'no_results',
      };
      setCache(rawQuery, payload);
      return NextResponse.json(payload);
    }

    const qNorm = normalizeTitle(rawQuery);
    if (!qNorm) {
      return NextResponse.json({ translated: false, reason: 'empty_norm' });
    }

    // 避免將演員／導演人名誤轉為作品名
    const hasExactPerson = results.slice(0, 5).some((item: any) => {
      if (item?.media_type !== 'person') return false;
      const personName = String(item?.name || '');
      const knownOriginal = String(item?.original_name || '');
      return (
        normalizeTitle(personName) === qNorm ||
        normalizeTitle(knownOriginal) === qNorm
      );
    });
    if (hasExactPerson) {
      const payload: ResolvePayload = {
        translated: false,
        reason: 'person_match',
      };
      setCache(rawQuery, payload);
      return NextResponse.json(payload);
    }

    const queryHasColon = /[:：]/.test(rawQuery);

    type ScoredCandidate = {
      id: number;
      mediaType: 'movie' | 'tv';
      twTitle: string;
      tier: number;
      matchedMainTitleOnly: boolean;
      popularity: number;
    };

    const candidates: ScoredCandidate[] = [];

    for (const item of results.slice(0, 8)) {
      if (item?.media_type !== 'movie' && item?.media_type !== 'tv') continue;
      const id = Number(item.id);
      if (!id) continue;

      const twTitle = String(item.title || item.name || '').trim();
      if (!twTitle) continue;

      const twNorm = normalizeTitle(twTitle);
      if (!twNorm) continue;

      const twMainTitle = twTitle.split(/[:：]/)[0].trim();
      const twMainNorm = normalizeTitle(twMainTitle);

      let tier = 0;
      let matchedMainTitleOnly = false;

      if (twNorm === qNorm) {
        tier = 3;
      } else if (
        !queryHasColon &&
        /[:：]/.test(twTitle) &&
        twMainNorm &&
        twMainNorm === qNorm
      ) {
        tier = 3;
        matchedMainTitleOnly = true;
      } else if (
        (qNorm.length >= 2 && twNorm.startsWith(qNorm)) ||
        (twNorm.length >= 2 && qNorm.startsWith(twNorm))
      ) {
        tier = 2;
      }

      if (tier > 0) {
        candidates.push({
          id,
          mediaType: item.media_type,
          twTitle,
          tier,
          matchedMainTitleOnly,
          popularity: Number(item.popularity) || 0,
        });
      }
    }

    if (candidates.length === 0) {
      const payload: ResolvePayload = {
        translated: false,
        reason: 'no_strong_match',
      };
      setCache(rawQuery, payload);
      return NextResponse.json(payload);
    }

    candidates.sort((a: ScoredCandidate, b: ScoredCandidate) => {
      if (b.tier !== a.tier) return b.tier - a.tier;
      return b.popularity - a.popularity;
    });

    const best = candidates[0];

    // 2. 用拿到的 TMDB ID 反查 zh-CN 大陸官方譯名
    const detailUrl = `${baseUrl}/3/${best.mediaType}/${best.id}?api_key=${encodeURIComponent(
      apiKey
    )}&language=zh-CN`;
    const detailData = await fetchJsonWithTimeout(detailUrl, 2000);
    let cnTitle = String(detailData?.title || detailData?.name || '').trim();

    if (!cnTitle || !HAS_CJK.test(cnTitle)) {
      const payload: ResolvePayload = {
        translated: false,
        reason: 'no_cn_title',
      };
      setCache(rawQuery, payload);
      return NextResponse.json(payload);
    }

    // 若用戶只搜系列主標題（如「神鬼奇航」），且大陸譯名也帶冒號副標，只取主標題避免搜得過窄
    if (best.matchedMainTitleOnly && /[:：]/.test(cnTitle)) {
      const cnMain = cnTitle.split(/[:：]/)[0].trim();
      if (cnMain && HAS_CJK.test(cnMain)) {
        cnTitle = cnMain;
      }
    }

    const payload: ResolvePayload = {
      translated: true,
      cnTitle,
      twTitle: best.twTitle,
      mediaType: best.mediaType,
      tmdbId: best.id,
    };
    setCache(rawQuery, payload);
    return NextResponse.json(payload);
  } catch (error) {
    console.error('[resolve-query] error:', error);
    return NextResponse.json({ translated: false, reason: 'error' });
  }
}
