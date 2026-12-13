import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  brotliCompressSync,
  constants as zlibConstants,
  gzipSync,
} from 'node:zlib';
import { minify as minifyHtml } from 'html-minifier-terser';
import sharp from 'sharp';
import subsetFont from 'subset-font';
import { parse as parseToml } from 'smol-toml';
import { defineConfig } from 'vite';
import {
  escapeHtml,
  INITIAL_PLACEMENT,
  PHOTO_SIZES_ATTR,
  renderBioPlainText,
  renderSiteHtml,
} from './src/template.js';

const rootDir = dirname(fileURLToPath(import.meta.url));
const VIRTUAL_PHOTOS_ID = 'virtual:photos';
const RESOLVED_VIRTUAL_PHOTOS_ID = `\0${VIRTUAL_PHOTOS_ID}`;

const TARGET_WIDTHS = [320, 640, 860];

function readToml(relativePath) {
  return parseToml(readFileSync(resolve(rootDir, relativePath), 'utf8'));
}

function readBio(content) {
  const bioPath = resolve(rootDir, 'bio.md');
  if (existsSync(bioPath)) {
    return readFileSync(bioPath, 'utf8');
  }
  return content.profile?.bio ?? '';
}

function normalizePhotoFile(file) {
  return file.replace(/^\.?\//, '').replace(/^photos\//, '');
}

function getPreviewPhotoFile(photosConfig) {
  const first = photosConfig.photos?.[0]?.file ?? 'headshot.jpg';
  return normalizePhotoFile(first);
}

function pickWidths(sourceWidth) {
  if (!sourceWidth) return TARGET_WIDTHS;
  const filtered = TARGET_WIDTHS.filter((w) => w <= sourceWidth);
  if (filtered.length === 0) return [sourceWidth];
  return filtered;
}

async function encodeVariant(photoPath, width, format) {
  const pipeline = sharp(photoPath)
    .rotate()
    .resize({ width, withoutEnlargement: true });

  if (format === 'avif') {
    return pipeline.avif({ quality: 52, effort: 7 }).toBuffer();
  }
  if (format === 'webp') {
    return pipeline.webp({ quality: 78, effort: 4 }).toBuffer();
  }
  return pipeline.jpeg({ quality: 82, mozjpeg: true }).toBuffer();
}

function contentHash(buffer) {
  return createHash('sha256').update(buffer).digest('hex').slice(0, 8);
}

/**
 * Loads .toml imports, optimizes photos into responsive AVIF/WebP/JPEG variants
 * via sharp, pre-renders initial HTML & SEO/OpenGraph metadata into index.html,
 * and emits an optimized static OpenGraph preview image.
 */
function siteContentPlugin() {
  let isBuild = false;
  let basePath = '/';
  let lastResolvedPhotos = null;
  const devCache = new Map();

  async function resolvePhotos(pluginCtx) {
    const photosTomlPath = resolve(rootDir, 'photos.toml');
    pluginCtx?.addWatchFile?.(photosTomlPath);

    const photosConfig = readToml('photos.toml');
    const photographers = photosConfig.photographers ?? {};
    const entries = photosConfig.photos ?? [];

    const resolvedPhotos = await Promise.all(
      entries.map(async (entry) => {
        const fileName = normalizePhotoFile(entry.file);
        const photoPath = resolve(rootDir, 'photos', fileName);
        pluginCtx?.addWatchFile?.(photoPath);

        const photographer = photographers[entry.photographer];
        if (!photographer) {
          const message = `[photos.toml] Unknown photographer "${entry.photographer}" for "${fileName}". Define it under [photographers.${entry.photographer}].`;
          if (pluginCtx?.warn) {
            pluginCtx.warn(message);
          } else {
            console.warn(message);
          }
        }

        const meta = await sharp(photoPath).rotate().metadata();
        const origWidth = meta.width ?? 640;
        const origHeight = meta.height ?? 640;
        const widths = pickWidths(origWidth);
        const fallbackWidth = widths[widths.length - 1];
        const outHeight = Math.round((origHeight / origWidth) * fallbackWidth);

        let avifSrcset = '';
        let webpSrcset = '';
        let jpgSrcset = '';
        let fallbackSrc = '';

        if (isBuild && pluginCtx?.emitFile) {
          const stem = basename(fileName, extname(fileName));
          const formatSets = { avif: [], webp: [], jpg: [] };

          await Promise.all(
            widths.flatMap((w) =>
              ['avif', 'webp', 'jpg'].map(async (fmt) => {
                const buf = await encodeVariant(photoPath, w, fmt);
                const hash = contentHash(buf);
                const emittedName = `assets/${stem}-${w}w-${hash}.${fmt}`;
                pluginCtx.emitFile({
                  type: 'asset',
                  fileName: emittedName,
                  source: buf,
                });
                const url = `${basePath}${emittedName}`;
                formatSets[fmt].push({ w, url });
              }),
            ),
          );

          for (const fmt of ['avif', 'webp', 'jpg']) {
            formatSets[fmt].sort((a, b) => a.w - b.w);
          }

          avifSrcset = formatSets.avif
            .map(({ url, w }) => `${url} ${w}w`)
            .join(', ');
          webpSrcset = formatSets.webp
            .map(({ url, w }) => `${url} ${w}w`)
            .join(', ');
          jpgSrcset = formatSets.jpg
            .map(({ url, w }) => `${url} ${w}w`)
            .join(', ');
          fallbackSrc = formatSets.jpg[formatSets.jpg.length - 1].url;
        } else {
          const makeDevUrl = (w, fmt) =>
            `/__opt-photo?file=${encodeURIComponent(fileName)}&w=${w}&fmt=${fmt}`;

          avifSrcset = widths
            .map((w) => `${makeDevUrl(w, 'avif')} ${w}w`)
            .join(', ');
          webpSrcset = widths
            .map((w) => `${makeDevUrl(w, 'webp')} ${w}w`)
            .join(', ');
          jpgSrcset = widths
            .map((w) => `${makeDevUrl(w, 'jpg')} ${w}w`)
            .join(', ');
          fallbackSrc = makeDevUrl(fallbackWidth, 'jpg');
        }

        return {
          src: fallbackSrc,
          srcset: jpgSrcset,
          sources: {
            avif: avifSrcset,
            webp: webpSrcset,
          },
          width: fallbackWidth,
          height: outHeight,
          alt: entry.alt,
          photographerName: photographer?.name ?? entry.photographer,
          photographerUrl: photographer?.url?.trim() ?? '',
          sourceUrl: entry.source?.trim() ?? '',
        };
      }),
    );

    lastResolvedPhotos = resolvedPhotos;
    return resolvedPhotos;
  }

  return {
    name: 'site-content-plugin',
    configResolved(config) {
      isBuild = config.command === 'build';
      basePath = config.base.endsWith('/') ? config.base : `${config.base}/`;
    },
    buildStart() {
      lastResolvedPhotos = null;
    },
    resolveId(id) {
      if (id === VIRTUAL_PHOTOS_ID) {
        return RESOLVED_VIRTUAL_PHOTOS_ID;
      }
      return null;
    },
    async load(id) {
      if (id !== RESOLVED_VIRTUAL_PHOTOS_ID) return null;
      const resolvedPhotos = await resolvePhotos(this);
      return `export default ${JSON.stringify(resolvedPhotos)};`;
    },
    configureServer(server) {
      server.middlewares.use('/__opt-photo', async (req, res, next) => {
        try {
          const url = new URL(req.url ?? '', 'http://localhost');
          const file = normalizePhotoFile(url.searchParams.get('file') ?? '');
          const width = Number(url.searchParams.get('w')) || 640;
          const fmt = url.searchParams.get('fmt') || 'jpg';

          if (!file || file.includes('..') || !['avif', 'webp', 'jpg'].includes(fmt)) {
            res.statusCode = 400;
            res.end('Invalid image request');
            return;
          }

          const photoPath = resolve(rootDir, 'photos', file);
          if (!existsSync(photoPath)) {
            res.statusCode = 404;
            res.end('Photo not found');
            return;
          }

          const cacheKey = `${file}:${width}:${fmt}`;
          let buffer = devCache.get(cacheKey);
          if (!buffer) {
            buffer = await encodeVariant(photoPath, width, fmt);
            devCache.set(cacheKey, buffer);
          }

          const mime =
            fmt === 'avif'
              ? 'image/avif'
              : fmt === 'webp'
                ? 'image/webp'
                : 'image/jpeg';
          res.setHeader('Content-Type', mime);
          res.setHeader('Cache-Control', 'public, max-age=3600');
          res.end(buffer);
        } catch (err) {
          next(err);
        }
      });
    },
    handleHotUpdate(ctx) {
      if (ctx.file.endsWith('photos.toml') || ctx.file.includes(`${resolve(rootDir, 'photos')}`)) {
        devCache.clear();
        const mod = ctx.server.moduleGraph.getModuleById(
          RESOLVED_VIRTUAL_PHOTOS_ID,
        );
        if (mod) {
          ctx.server.moduleGraph.invalidateModule(mod);
          return [mod];
        }
      }
      return undefined;
    },
    transform(code, id) {
      if (!id.endsWith('.toml')) return null;
      return {
        code: `export default ${JSON.stringify(parseToml(code))};`,
        map: null,
      };
    },
    transformIndexHtml: {
      order: 'post',
      async handler(html, ctx) {
        const parsedContent = readToml('content.toml');
        const content = {
          ...parsedContent,
          profile: {
            ...parsedContent.profile,
            bio: readBio(parsedContent),
          },
        };
        const photosConfig = readToml('photos.toml');
        const resolvedPhotos =
          isBuild && lastResolvedPhotos
            ? lastResolvedPhotos
            : await resolvePhotos(this);

        const title = content.meta.title;
        const description = renderBioPlainText(
          content.profile.bio,
          content.profile.birthday,
        );
        const baseUrl = content.meta.url.replace(/\/$/, '');
        const previewFile = getPreviewPhotoFile(photosConfig);
        const imageUrl = `${baseUrl}/${previewFile}`;
        const ssrHtml =
          resolvedPhotos.length > 0
            ? renderSiteHtml(content, resolvedPhotos[0], INITIAL_PLACEMENT)
            : '';

        let outputHtml = html
          .replace(
            /<title>.*?<\/title>/s,
            () => `<title>${escapeHtml(title)}</title>`,
          )
          .replace(
            /<div id="app">\s*<\/div>/,
            () => `<div id="app">${ssrHtml}</div>`,
          );

        const headTags = [
          {
            tag: 'meta',
            attrs: { name: 'description', content: description },
            injectTo: 'head',
          },
          {
            tag: 'meta',
            attrs: { property: 'og:type', content: 'website' },
            injectTo: 'head',
          },
          {
            tag: 'meta',
            attrs: { property: 'og:url', content: `${baseUrl}/` },
            injectTo: 'head',
          },
          {
            tag: 'meta',
            attrs: { property: 'og:title', content: title },
            injectTo: 'head',
          },
          {
            tag: 'meta',
            attrs: { property: 'og:description', content: description },
            injectTo: 'head',
          },
          {
            tag: 'meta',
            attrs: { property: 'og:image', content: imageUrl },
            injectTo: 'head',
          },
          {
            tag: 'meta',
            attrs: { name: 'twitter:card', content: 'summary_large_image' },
            injectTo: 'head',
          },
          {
            tag: 'meta',
            attrs: { name: 'twitter:title', content: title },
            injectTo: 'head',
          },
          {
            tag: 'meta',
            attrs: { name: 'twitter:description', content: description },
            injectTo: 'head',
          },
          {
            tag: 'meta',
            attrs: { name: 'twitter:image', content: imageUrl },
            injectTo: 'head',
          },
          {
            tag: 'link',
            attrs: { rel: 'canonical', href: `${baseUrl}/` },
            injectTo: 'head',
          },
        ];

        if (isBuild && ctx?.bundle) {
          const toBundleKey = (assetUrl) =>
            assetUrl.startsWith(basePath)
              ? assetUrl.slice(basePath.length)
              : assetUrl.replace(/^\//, '');

          outputHtml = outputHtml.replace(
            /<link\b[^>]*rel="stylesheet"[^>]*>/g,
            (tag) => {
              const hrefMatch = /\bhref="([^"]+)"/.exec(tag);
              if (!hrefMatch) return tag;
              const key = toBundleKey(hrefMatch[1]);
              const entry = ctx.bundle[key];
              if (!entry || entry.type !== 'asset') return tag;
              const css =
                typeof entry.source === 'string'
                  ? entry.source
                  : Buffer.from(entry.source).toString('utf8');
              delete ctx.bundle[key];
              return `<style>${css}</style>`;
            },
          );

          outputHtml = outputHtml.replace(
            /<script\b([^>]*\bsrc="([^"]+)"[^>]*)>/g,
            (tag, attrs, src) => {
              if (/\bintegrity=/i.test(attrs)) return tag;
              const key = toBundleKey(src);
              const entry = ctx.bundle[key];
              if (!entry || entry.type !== 'chunk') return tag;
              const sri = createHash('sha384')
                .update(entry.code, 'utf8')
                .digest('base64');
              const hasCrossorigin = /\bcrossorigin\b/i.test(attrs);
              const extra = hasCrossorigin
                ? ` integrity="sha384-${sri}"`
                : ` crossorigin integrity="sha384-${sri}"`;
              return `<script${attrs}${extra}>`;
            },
          );

          const gochiKey = Object.keys(ctx.bundle).find(
            (k) => k.startsWith('assets/gochi-hand-') && k.endsWith('.woff2'),
          );
          const gochiEntry = gochiKey ? ctx.bundle[gochiKey] : null;
          if (
            gochiKey &&
            gochiEntry &&
            gochiEntry.type === 'asset' &&
            content.profile?.name
          ) {
            const subsetBuf = await subsetFont(
              Buffer.from(gochiEntry.source),
              content.profile.name,
              { targetFormat: 'woff2' },
            );
            const subsetKey = `assets/gochi-hand-subset-${contentHash(subsetBuf)}.woff2`;
            delete ctx.bundle[gochiKey];
            ctx.bundle[subsetKey] = {
              type: 'asset',
              fileName: subsetKey,
              name: 'gochi-hand-subset.woff2',
              names: ['gochi-hand-subset.woff2'],
              originalFileName: null,
              originalFileNames: [],
              source: subsetBuf,
              needsCodeReference: false,
            };
            outputHtml = outputHtml.replaceAll(
              `${basePath}${gochiKey}`,
              `${basePath}${subsetKey}`,
            );
          }

          const fontPreloadTags = Object.keys(ctx.bundle)
            .filter((k) => k.endsWith('.woff2'))
            .sort()
            .map(
              (k) =>
                `<link rel="preload" as="font" type="font/woff2" href="${escapeHtml(`${basePath}${k}`)}" crossorigin>`,
            )
            .join('');

          const renderedHeadTags = headTags
            .map(({ tag, attrs }) => {
              const attrText = Object.entries(attrs)
                .map(([k, v]) => `${k}="${escapeHtml(v)}"`)
                .join(' ');
              return `<${tag} ${attrText}>`;
            })
            .join('');

          outputHtml = outputHtml.replace(
            /<\/head>/,
            () => `${fontPreloadTags}${renderedHeadTags}</head>`,
          );

          outputHtml = await minifyHtml(outputHtml, {
            collapseWhitespace: true,
            removeComments: true,
            removeRedundantAttributes: true,
            removeStyleLinkTypeAttributes: true,
            useShortDoctype: true,
            minifyJS: true,
            minifyCSS: false,
          });

          const inlineScriptMatch = /<script>([\s\S]*?)<\/script>/.exec(outputHtml);
          if (inlineScriptMatch) {
            const cspHash = createHash('sha256')
              .update(inlineScriptMatch[1], 'utf8')
              .digest('base64');
            console.log(`[csp] inline theme script hash: 'sha256-${cspHash}'`);
          }

          return outputHtml;
        }

        return {
          html: outputHtml,
          tags: headTags,
        };
      },
    },
    async generateBundle() {
      const photosConfig = readToml('photos.toml');
      const previewFile = getPreviewPhotoFile(photosConfig);
      const photoPath = resolve(rootDir, 'photos', previewFile);
      if (existsSync(photoPath)) {
        const optimizedOg = await sharp(photoPath)
          .rotate()
          .resize({
            width: 1200,
            height: 1200,
            fit: 'inside',
            withoutEnlargement: true,
          })
          .jpeg({ quality: 82, mozjpeg: true })
          .toBuffer();

        this.emitFile({
          type: 'asset',
          fileName: previewFile,
          source: optimizedOg,
        });
      }
    },
    closeBundle() {
      if (!isBuild) return;
      const distDir = resolve(rootDir, 'dist');
      if (!existsSync(distDir)) return;

      const compressDir = (dir) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const fullPath = resolve(dir, entry.name);
          if (entry.isDirectory()) {
            compressDir(fullPath);
            continue;
          }
          if (!/\.(html|js|css|svg)$/i.test(entry.name)) continue;

          const buf = readFileSync(fullPath);
          writeFileSync(`${fullPath}.gz`, gzipSync(buf, { level: 9 }));
          writeFileSync(
            `${fullPath}.br`,
            brotliCompressSync(buf, {
              params: {
                [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
                [zlibConstants.BROTLI_PARAM_QUALITY]:
                  zlibConstants.BROTLI_MAX_QUALITY,
                [zlibConstants.BROTLI_PARAM_SIZE_HINT]: buf.length,
              },
            }),
          );
        }
      };

      compressDir(distDir);
    },
  };
}

export default defineConfig({
  base: '/',
  plugins: [siteContentPlugin()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    assetsInlineLimit: 0,
  },
});
