'use client';

import React, { useEffect, useMemo, useRef } from 'react';
import type { Mounted } from 'pele/lazy';
import { marked, type Tokens } from 'marked';
import { createRepoMarkdownRenderer } from '@/lib/markdown-renderer';
import { escapeHtml, hasUnsafeScheme, resolveRepoRelativePath } from '@/lib/markdown-navigation';

interface MarkdownPreviewProps {
  content: string;
  filePath: string;
  isLoading: boolean;
  inline?: boolean;
  fetchImage?: (path: string, signal?: AbortSignal) => Promise<Blob>;
  onOpenFile?: (
    path: string,
    searchPattern?: string,
    scrollToLine?: number,
    searchScope?: string[],
    repoTarget?: { owner: string; repo: string }
  ) => void;
}

const MarkdownPreview: React.FC<MarkdownPreviewProps> = ({
  content,
  filePath,
  isLoading,
  onOpenFile,
  inline = false,
  fetchImage,
}) => {
  const articleRef = useRef<HTMLElement | null>(null);

  const html = useMemo(() => {
    const renderer = createRepoMarkdownRenderer({
      baseFilePath: filePath,
      allowDiagrams: true,
      escapeHtmlBlocks: true,
    });

    const renderImage = (href: string, title: string | null | undefined, alt: string) => {
      const safeHref = href?.trim() || '';
      if (
        !safeHref ||
        hasUnsafeScheme(safeHref) ||
        (/^[a-z][a-z\d+.-]*:/i.test(safeHref) && !/^https?:\/\//i.test(safeHref))
      ) {
        return '';
      }
      const repoPath = resolveRepoRelativePath(filePath, safeHref.split(/[?#]/)[0]);
      let decodedPath = repoPath;
      try {
        if (repoPath) decodedPath = decodeURIComponent(repoPath);
      } catch {
        /* Preserve literal percent characters in repository filenames. */
      }
      const srcAttr = repoPath ? '' : ` src="${escapeHtml(safeHref)}"`;
      const repoAttr = repoPath ? ` data-repo-image="${escapeHtml(decodedPath!)}"` : '';
      const titleAttr = title ? ` title="${escapeHtml(title)}"` : '';
      return `<img${srcAttr} alt="${escapeHtml(alt)}"${titleAttr}${repoAttr} />`;
    };

    renderer.image = function ({ href, title, text, tokens }: Tokens.Image) {
      const altText = tokens ? this.parser.parseInline(tokens, this.parser.textRenderer) : text;
      return renderImage(href, title, altText || '');
    };

    renderer.html = ({ text }: Tokens.HTML | Tokens.Tag) => {
      if (!/<img\b/i.test(text) || typeof DOMParser === 'undefined') return escapeHtml(text);
      const document = new DOMParser().parseFromString(text, 'text/html');
      // Rebuild image tags from allowed attributes; never insert repository HTML directly.
      const renderNode = (node: Node): string => {
        if (node.nodeType === Node.TEXT_NODE) return escapeHtml(node.textContent ?? '');
        if (!(node instanceof Element)) return '';
        if (node.tagName === 'IMG') {
          return renderImage(
            node.getAttribute('src') ?? '',
            node.getAttribute('title'),
            node.getAttribute('alt') ?? ''
          );
        }
        if (['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT'].includes(node.tagName)) return '';
        return Array.from(node.childNodes).map(renderNode).join('');
      };
      return Array.from(document.body.childNodes).map(renderNode).join('');
    };

    marked.setOptions({
      gfm: true,
      breaks: true,
      renderer,
    });

    return marked.parse(content) as string;
  }, [content, filePath]);

  useEffect(() => {
    const root = articleRef.current;
    if (!root || !fetchImage) return;
    const controller = new AbortController();
    const urls: string[] = [];
    const images = Array.from(root.querySelectorAll<HTMLImageElement>('img[data-repo-image]'));
    const paths = [...new Set(images.map((image) => image.dataset.repoImage!))];
    for (const path of paths) {
      void fetchImage(path, controller.signal)
        .then((blob) => {
          if (controller.signal.aborted) return;
          const url = URL.createObjectURL(blob);
          urls.push(url);
          for (const image of images) if (image.dataset.repoImage === path) image.src = url;
        })
        .catch(() => {
          if (!controller.signal.aborted)
            for (const image of images)
              if (image.dataset.repoImage === path) image.dataset.imageError = 'true';
        });
    }
    return () => {
      controller.abort();
      urls.forEach((url) => URL.revokeObjectURL(url));
    };
  }, [html, fetchImage, isLoading]);

  useEffect(() => {
    const root = articleRef.current;
    const diagrams = root ? Array.from(root.querySelectorAll<HTMLElement>('[data-diagram]')) : [];
    if (diagrams.length === 0) {
      return;
    }

    let isCancelled = false;
    const mounted: Mounted[] = [];

    import('pele/lazy')
      .then(({ mountAsync }) => {
        if (isCancelled) return;
        return Promise.all(
          diagrams.map(async (diagram) => {
            const instance = await mountAsync(diagram, diagram.textContent ?? '', {
              links: false,
              images: false,
              zoom: false,
              onError: () => diagram.setAttribute('data-diagram-error', 'true'),
              onRender: () => diagram.removeAttribute('data-diagram-error'),
            });
            if (isCancelled) instance.destroy();
            else mounted.push(instance);
          })
        );
      })
      .catch((error) => {
        if (isCancelled) return;
        for (const diagram of diagrams) {
          diagram.setAttribute('data-diagram-error', 'true');
        }
        console.error('Failed to load diagram renderer', error);
      });

    return () => {
      isCancelled = true;
      mounted.forEach((instance) => instance.destroy());
    };
  }, [html, isLoading]);

  if (isLoading) {
    return (
      <div className="vscode-editor">
        <div className="vscode-loading">
          <div className="vscode-spinner" />
          <div>Loading markdown preview...</div>
        </div>
      </div>
    );
  }

  return (
    <div
      className={inline ? undefined : 'vscode-editor'}
      style={{ overflow: inline ? undefined : 'auto' }}
    >
      <div
        style={{
          maxWidth: '920px',
          margin: '0 auto',
          padding: inline ? 0 : '32px 40px 48px',
          color: inline ? 'inherit' : 'var(--vscode-editor-foreground, #d4d4d4)',
          lineHeight: inline ? undefined : 1.7,
          fontSize: inline ? '12px' : '15px',
          fontFamily: 'inherit',
        }}
      >
        {!inline && (
          <div
            style={{
              fontSize: '11px',
              textTransform: 'uppercase',
              letterSpacing: '0.08em',
              color: 'var(--vscode-text-muted, #999)',
              marginBottom: '20px',
            }}
          >
            Markdown Preview
          </div>
        )}
        <article
          ref={articleRef}
          data-markdown-preview={filePath}
          data-guide-markdown={inline ? filePath : undefined}
          dangerouslySetInnerHTML={{ __html: html }}
          onClick={(event) => {
            const target = event.target as HTMLElement;
            const anchor = target.closest('a[data-repo-path]');
            if (!anchor) {
              return;
            }

            const repoPath = anchor.getAttribute('data-repo-path');
            if (!repoPath || !onOpenFile) {
              return;
            }

            const searchPattern = anchor.getAttribute('data-search-pattern') || undefined;
            const scrollToLineAttr = anchor.getAttribute('data-scroll-to-line');
            const scrollToLine = scrollToLineAttr ? parseInt(scrollToLineAttr, 10) : undefined;
            const repoOwner = anchor.getAttribute('data-repo-owner') || undefined;
            const repoName = anchor.getAttribute('data-repo-name') || undefined;

            event.preventDefault();
            onOpenFile(
              repoPath,
              searchPattern,
              scrollToLine,
              undefined,
              repoOwner && repoName ? { owner: repoOwner, repo: repoName } : undefined
            );
          }}
          style={{
            wordBreak: 'break-word',
          }}
        />
      </div>
    </div>
  );
};

export default MarkdownPreview;
