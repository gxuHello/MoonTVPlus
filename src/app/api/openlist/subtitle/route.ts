/* eslint-disable @typescript-eslint/no-explicit-any, no-console */

import { NextRequest, NextResponse } from 'next/server';

import { getAuthInfoFromCookie } from '@/lib/auth';
import { getConfig } from '@/lib/config';
import {
  createClientForSource,
  resolveFolderSource,
} from '@/lib/openlist-sources';
import { requireFeaturePermission } from '@/lib/permissions';

export const runtime = 'nodejs';

function srtToVtt(srt: string): string {
  const cleaned = srt
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .trim();

  if (/^WEBVTT/i.test(cleaned)) {
    return `${cleaned}\n`;
  }

  const converted = cleaned.replace(
    /(\d{1,2}:\d{2}:\d{2}),(\d{3})\s*-->\s*(\d{1,2}:\d{2}:\d{2}),(\d{3})/g,
    '$1.$2 --> $3.$4'
  );

  return `WEBVTT\n\n${converted}\n`;
}

/**
 * GET /api/openlist/subtitle?folder=xxx&fileName=xxx&format=vtt
 * 代理 OpenList 字幕文件，避开 CORS 并将 .srt 自动转为 WebVTT
 */
export async function GET(request: NextRequest) {
  try {
    const authResult = await requireFeaturePermission(
      request,
      'private_library',
      '无权限访问私人影库'
    );
    if (authResult instanceof NextResponse) return authResult;

    const authInfo = getAuthInfoFromCookie(request);
    if (!authInfo || !authInfo.username) {
      return NextResponse.json({ error: '未授权' }, { status: 401 });
    }

    const { searchParams } = new URL(request.url);
    const folderName = searchParams.get('folder');
    const fileName = searchParams.get('fileName');
    const requestedFormat = (searchParams.get('format') || '').toLowerCase();

    if (!folderName || !fileName) {
      return NextResponse.json({ error: '缺少参数' }, { status: 400 });
    }

    if (
      fileName.includes('..') ||
      fileName.includes('/') ||
      fileName.includes('\\')
    ) {
      return NextResponse.json({ error: '非法文件名' }, { status: 400 });
    }

    const config = await getConfig();
    const openListConfig = config.OpenListConfig;

    if (
      !openListConfig ||
      !openListConfig.Enabled ||
      !openListConfig.URL ||
      !openListConfig.Username ||
      !openListConfig.Password
    ) {
      return NextResponse.json(
        { error: 'OpenList 未配置或未启用' },
        { status: 400 }
      );
    }

    const resolved = resolveFolderSource(config, folderName);
    if (!resolved) {
      return NextResponse.json({ error: 'OpenList 未配置' }, { status: 400 });
    }

    const { source } = resolved;
    const folderPath = resolved.path;
    const filePath = `${folderPath}/${fileName}`;
    const client = createClientForSource(source);

    const fileResponse = await client.getFile(filePath);
    if (fileResponse.code !== 200 || !fileResponse.data?.raw_url) {
      return NextResponse.json({ error: '获取字幕链接失败' }, { status: 404 });
    }

    let subtitleUrl = fileResponse.data.raw_url;
    if (subtitleUrl.startsWith('/') && !subtitleUrl.startsWith('//')) {
      subtitleUrl = `${source.url.replace(/\/+$/, '')}${subtitleUrl}`;
    }

    const abortController = new AbortController();
    const timeoutId = setTimeout(() => abortController.abort(), 30000);

    let subtitleResponse: Response;
    try {
      subtitleResponse = await fetch(subtitleUrl, {
        redirect: 'follow',
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        },
        signal: abortController.signal,
      });
    } finally {
      clearTimeout(timeoutId);
    }

    if (!subtitleResponse.ok) {
      console.error('[OpenList Subtitle] 下载字幕失败:', {
        fileName,
        status: subtitleResponse.status,
      });
      return NextResponse.json(
        { error: '下载字幕失败' },
        { status: subtitleResponse.status || 500 }
      );
    }

    const ext = fileName.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase() || '';
    const buffer = await subtitleResponse.arrayBuffer();
    const text = new TextDecoder('utf-8').decode(buffer);

    const headers = new Headers();
    headers.set('Cache-Control', 'private, max-age=3600');

    if (ext === 'srt' && requestedFormat !== 'srt') {
      headers.set('Content-Type', 'text/vtt; charset=utf-8');
      return new NextResponse(srtToVtt(text), { status: 200, headers });
    }

    if (ext === 'vtt') {
      headers.set('Content-Type', 'text/vtt; charset=utf-8');
    } else {
      headers.set('Content-Type', 'text/plain; charset=utf-8');
    }

    return new NextResponse(text.replace(/^\uFEFF/, ''), {
      status: 200,
      headers,
    });
  } catch (error) {
    if ((error as Error).name === 'AbortError') {
      return NextResponse.json({ error: '字幕请求超时' }, { status: 504 });
    }
    console.error('[OpenList Subtitle] 错误:', error);
    return NextResponse.json(
      { error: '字幕代理失败: ' + (error as Error).message },
      { status: 500 }
    );
  }
}
