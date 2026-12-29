'use client';
/* eslint-disable @typescript-eslint/no-explicit-any */

import { useEffect } from 'react';

const HAS_CJK = /[\u3400-\u9FFF\uF900-\uFAFF]/;

const SKIP_TAGS = new Set([
  'SCRIPT',
  'STYLE',
  'NOSCRIPT',
  'TEXTAREA',
  'INPUT',
  'CODE',
  'PRE',
  'SVG',
  'MATH',
]);

const SKIP_ANCESTOR_SELECTOR =
  'code, pre, svg, math, .art-subtitle, .art-danmaku, .ignore-opencc';

const SKIP_ATTR_SELECTOR = '.art-subtitle, .art-danmaku, .ignore-opencc';
const TRANSLATABLE_ATTRS = ['placeholder', 'title', 'aria-label'];

export function TraditionalChineseConverter() {
  useEffect(() => {
    let cancelled = false;
    let observer: MutationObserver | null = null;
    let rafId: number | null = null;

    const init = async () => {
      try {
        const openccMod: any = await import('opencc-js');
        if (cancelled) return;

        const Converter =
          openccMod.Converter || openccMod.default?.Converter;
        if (typeof Converter !== 'function') return;

        // cn -> twp：簡體轉台灣繁體並轉換常用詞彙（如 视频->影片、设置->設定）
        // 若只想純轉字形不換詞，可把 'twp' 改成 'tw'
        const convert: (text: string) => string = Converter({
          from: 'cn',
          to: 'twp',
        });

        const convertTextNode = (node: Text) => {
          const text = node.nodeValue;
          if (!text || !HAS_CJK.test(text)) return;

          const parent = node.parentElement;
          if (!parent) return;
          if (SKIP_TAGS.has(parent.tagName)) return;
          if (parent.isContentEditable) return;
          if (parent.closest(SKIP_ANCESTOR_SELECTOR)) return;

          const next = convert(text);
          if (next !== text) {
            node.nodeValue = next;
          }
        };

        const convertElementAttrs = (el: Element) => {
          if (el.closest(SKIP_ATTR_SELECTOR)) return;
          for (const attr of TRANSLATABLE_ATTRS) {
            const val = el.getAttribute(attr);
            if (!val || !HAS_CJK.test(val)) continue;
            const next = convert(val);
            if (next !== val) {
              el.setAttribute(attr, next);
            }
          }
        };

        const convertTree = (root: Node) => {
          if (root.nodeType === Node.TEXT_NODE) {
            convertTextNode(root as Text);
            return;
          }

          if (root.nodeType !== Node.ELEMENT_NODE) return;
          const rootEl = root as Element;
          if (rootEl.closest(SKIP_ATTR_SELECTOR)) return;

          convertElementAttrs(rootEl);

          const walker = document.createTreeWalker(
            rootEl,
            NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT
          );
          let current: Node | null = walker.nextNode();
          while (current) {
            if (current.nodeType === Node.TEXT_NODE) {
              convertTextNode(current as Text);
            } else if (current.nodeType === Node.ELEMENT_NODE) {
              convertElementAttrs(current as Element);
            }
            current = walker.nextNode();
          }
        };

        const convertTitle = () => {
          if (document.title && HAS_CJK.test(document.title)) {
            const nextTitle = convert(document.title);
            if (nextTitle !== document.title) {
              document.title = nextTitle;
            }
          }
        };

        const pendingNodes = new Set<Node>();

        const startObserve = () => {
          if (!observer || !document.documentElement) return;
          observer.observe(document.documentElement, {
            childList: true,
            subtree: true,
            characterData: true,
          });
        };

        const flush = () => {
          rafId = null;
          if (cancelled) return;

          observer?.disconnect();
          try {
            convertTitle();
            pendingNodes.forEach((node: Node) => {
              if (!node.isConnected) return;
              if (
                document.head &&
                document.head.contains(node) &&
                node.nodeName !== 'TITLE'
              ) {
                return;
              }
              convertTree(node);
            });
            pendingNodes.clear();
          } finally {
            startObserve();
          }
        };

        observer = new MutationObserver((mutations: MutationRecord[]) => {
          for (const mutation of mutations) {
            if (mutation.type === 'characterData') {
              pendingNodes.add(mutation.target);
            } else if (mutation.type === 'childList') {
              mutation.addedNodes.forEach((node: Node) => {
                pendingNodes.add(node);
              });
            }
          }
          if (rafId === null) {
            rafId = window.requestAnimationFrame(flush);
          }
        });

        // 首次掛載轉換整個頁面與分頁標題
        convertTitle();
        if (document.body) {
          convertTree(document.body);
        }
        startObserve();
      } catch (error) {
        console.warn('[TraditionalChineseConverter] init failed:', error);
      }
    };

    void init();

    return () => {
      cancelled = true;
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
      observer?.disconnect();
    };
  }, []);

  return null;
}
