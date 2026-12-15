#!/usr/bin/env node
/**
 * Qafield 站点自检脚本（零依赖、只读，--fix 仅重写 sitemap lastmod）
 *
 * 用法：
 *   node scripts/check-seo.mjs          只检查，发现问题 exit 1
 *   node scripts/check-seo.mjs --fix    顺带把 sitemap.xml 的 lastmod 按 git 重算
 *   node scripts/check-seo.mjs --remote 额外实测线上（sitemap 各条、docs 必须 404、旧地址 301）
 *   node scripts/check-seo.mjs --quiet  只输出问题
 *
 * 约定：
 *   - lastmod = 该页最后一次 git 提交日期；工作区有未提交改动时按今天算（提交前跑 --fix 即为准）。
 *   - 改正文的提交：可见「更新」、dateModified、lastmod 必须同一次提交一起动；
 *     只动 JSON-LD / og 的提交：只动 lastmod。
 *   - 退出码 1 表示存在 FAIL 项，CI 或提交前钩子可直接用。
 *
 * 检查项：
 *   1  链接完整性   站内 href/src、CSS url()、sitemap URL、llms URL、页内锚点
 *   2  结构化数据   JSON-LD 可解析、必填字段、图片/logo/url 绝对且真实存在、图片尺寸
 *   3  页面元信息   title/description 唯一性与长度、canonical 自指唯一
 *   4  sitemap      lastmod 与 git 一致（可 --fix）
 *   5  抓取配置     robots.txt / _redirects / 404.html 与实际目录一致
 *   6  事实一致性   facts 页与各页、llms.txt 的年份/区域/服务数/应用数/资料数
 *   7  性能粗查     页面体积、背景图、图片宽高与懒加载、第三方脚本
 *   8  Article 一致 可见「发布/更新」<time> 与 JSON-LD 逐一一致；og:image = image；image 在正文出现
 *   9  作废地址     sitemap/llms 不得含作废 URL；_redirects 必须在预期清单内
 *   10 线上实测     --remote：sitemap 各条 200、docs 必须 404、两条旧地址 301 到新地址
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SITE = 'https://www.qafield.com';
const FIX = process.argv.includes('--fix');
const QUIET = process.argv.includes('--quiet');
const today = new Date().toLocaleDateString('sv-SE'); // YYYY-MM-DD

const results = { fail: [], warn: [], pass: [] };
const fail = (t) => results.fail.push(t);
const warn = (t) => results.warn.push(t);
const pass = (t) => results.pass.push(t);
const rel = (p) => path.relative(ROOT, p).replace(/\\/g, '/');

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === '.git' || e.name === 'node_modules' || e.name === 'docs') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

const ALL_FILES = walk(ROOT);
const HTMLS = ALL_FILES.filter((f) => f.endsWith('.html'));
const read = (p) => fs.readFileSync(p, 'utf8');

/* ---------- git ---------- */
function git(args, cwd = ROOT) {
  // 沙箱环境下管道不可用，统一用临时文件接 stdout，避免 EPERM
  const tmp = path.join(os.tmpdir(), `qafield-git-${process.pid}-${Date.now()}.txt`);
  const fd = fs.openSync(tmp, 'w');
  const r = spawnSync('git', args, { cwd, stdio: ['ignore', fd, 'inherit'] });
  fs.closeSync(fd);
  const out = fs.existsSync(tmp) ? read(tmp) : '';
  if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
  return { status: r.status, out };
}
const GIT_OK = git(['rev-parse', '--is-inside-work-tree']).status === 0;

function gitDate(file) {
  if (!GIT_OK) return null;
  const r = git(['log', '-1', '--format=%ad', '--date=short', '--', file]);
  return (r.out || '').trim() || null;
}
function gitDirty(file) {
  if (!GIT_OK) return false;
  const r = git(['status', '--porcelain', '--', file]);
  return (r.out || '').trim().length > 0;
}

/* ---------- 路径解析 ---------- */
function urlToFile(u) {
  let p = u.replace(/^https?:\/\/[^/]+/i, '');
  p = p.split('#')[0].split('?')[0];
  if (p === '' || p === '/') return path.join(ROOT, 'index.html');
  const abs = path.join(ROOT, decodeURIComponent(p).replace(/^\//, ''));
  const cands = [abs];
  if (p.endsWith('/')) cands.push(path.join(abs, 'index.html'));
  else if (!path.extname(p)) cands.push(abs + '.html', path.join(abs, 'index.html'));
  return cands.find((c) => fs.existsSync(c) && fs.statSync(c).isFile()) || null;
}
const isInternal = (u) => /^https?:\/\/(www\.)?qafield\.com(\/|$)/i.test(u) || /^https?:\/\/[a-z]+\.qafield\.com(\/|$)/i.test(u);

/* ---------- 1. 链接完整性 ---------- */
function collectAnchors() {
  const map = {};
  for (const h of HTMLS) {
    const p = '/' + rel(h).replace(/\.html$/, '').replace(/(^|\/)index$/, '');
    map[p === '/' ? '/' : p] = new Set([...read(h).matchAll(/\sid\s*=\s*["']([^"']+)["']/g)].map((m) => m[1]));
  }
  return map;
}
function checkLinks() {
  const anchors = collectAnchors();
  const problems = [];
  let count = 0;

  for (const h of HTMLS) {
    const text = read(h);
    for (const m of text.matchAll(/(?:href|src)\s*=\s*["']([^"']+)["']/gi)) {
      const raw = m[1].trim();
      if (!raw || /^(mailto:|tel:|javascript:|data:|#)/i.test(raw)) continue;
      count++;
      if (/^https?:\/\//i.test(raw)) {
        if (isInternal(raw) && !urlToFile(raw)) problems.push(`${rel(h)} -> ${raw}（站内绝对 URL 不存在）`);
        continue;
      }
      const target = urlToFile(raw.startsWith('/') ? SITE + raw : SITE + '/' + path.posix.join(path.posix.dirname(rel(h)), raw));
      if (!target) problems.push(`${rel(h)} -> ${raw}（目标文件不存在）`);
      else if (raw.includes('#')) {
        const [base, frag] = raw.split('#');
        const key = base ? urlToFile(base.startsWith('/') ? SITE + base : SITE + '/' + path.posix.join(path.posix.dirname(rel(h)), base)) : path.join(ROOT, rel(h));
        const k = key ? '/' + rel(key).replace(/\.html$/, '').replace(/\/index$/, '') : '/';
        const set = anchors[k === '/index' ? '/' : k] || anchors['/'];
        if (set && frag && !set.has(frag)) problems.push(`${rel(h)} -> ${raw}（目标页无 id="${frag}"）`);
      }
    }
    // CSS url()
    for (const m of text.matchAll(/url\(\s*['"]?([^'")]+)['"]?\s*\)/gi)) {
      const raw = m[1].trim();
      if (/^(data:|https?:|#)/i.test(raw)) continue;
      count++;
      if (!urlToFile('/' + raw.replace(/^\//, ''))) problems.push(`${rel(h)} -> url(${raw})（资源不存在）`);
    }
  }

  const cssPath = path.join(ROOT, 'style.css');
  if (fs.existsSync(cssPath)) {
    for (const m of read(cssPath).matchAll(/url\(\s*['"]?([^'")]+)['"]?\s*\)/gi)) {
      const raw = m[1].trim();
      if (/^(data:|https?:|#)/i.test(raw)) continue;
      count++;
      const p = path.join(ROOT, path.dirname('style.css'), raw);
      if (!fs.existsSync(p)) problems.push(`style.css -> url(${raw})（资源不存在）`);
    }
  }

  // sitemap URL
  const smPath = path.join(ROOT, 'sitemap.xml');
  const locs = [...read(smPath).matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1].trim());
  for (const l of locs) {
    count++;
    if (!urlToFile(l)) problems.push(`sitemap.xml -> ${l}（对应文件不存在）`);
  }

  // llms 引用
  for (const f of ['llms.txt', 'llms-full.txt']) {
    const fp = path.join(ROOT, f);
    if (!fs.existsSync(fp)) { fail(`缺少 ${f}`); continue; }
    for (const m of read(fp).matchAll(/https?:\/\/[^\s)\]"'<>]+/g)) {
      const u = m[0].replace(/[.,;)]$/, '');
      count++;
      if (/qafield\.com\//i.test(u) && !urlToFile(u)) problems.push(`${f} -> ${u}（对应文件不存在）`);
    }
  }

  problems.forEach(fail);
  if (!problems.length) pass(`链接完整性：${count} 条引用全部命中（含 sitemap、llms、CSS、页内锚点）`);
}

/* ---------- 2. 结构化数据 ---------- */
function imgDims(buf) {
  if (!buf || buf.length < 24) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50) return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20), type: 'png' };
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const mk = buf[i + 1];
      if (mk >= 0xc0 && mk <= 0xcf && mk !== 0xc4 && mk !== 0xc8 && mk !== 0xcc) {
        return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7), type: 'jpeg' };
      }
      const len = buf.readUInt16BE(i + 2);
      if (!len) break;
      i += 2 + len;
    }
    return { w: 0, h: 0, type: 'jpeg' };
  }
  if (buf.slice(0, 3).toString() === 'GIF') return { w: buf.readUInt16LE(6), h: buf.readUInt16LE(8), type: 'gif' };
  if (buf.slice(0, 4).toString() === 'RIFF') return { w: 0, h: 0, type: 'webp' };
  return null;
}
const REQUIRED = {
  Organization: ['name'],
  WebSite: ['name', 'url'],
  Article: ['headline', 'image', 'datePublished', 'author'],
  BreadcrumbList: ['itemListElement'],
};
function checkJsonLd() {
  const problems = [];
  const warns = [];
  let blocks = 0;
  const typesSeen = new Set();
  const orgIds = [];

  for (const h of HTMLS) {
    const text = read(h);
    const found = [...text.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
    for (const [i, raw] of found.entries()) {
      blocks++;
      let data;
      try {
        data = JSON.parse(raw);
      } catch (e) {
        problems.push(`${rel(h)} JSON-LD#${i + 1} 无法解析：${e.message}`);
        continue;
      }
      const items = data['@graph'] || (Array.isArray(data) ? data : [data]);
      for (const it of items) {
        const type = it['@type'];
        typesSeen.add(type);
        for (const f of REQUIRED[type] || []) {
          if (it[f] === undefined || it[f] === '') problems.push(`${rel(h)} ${type} 缺必填字段 ${f}`);
        }
        if (type === 'Organization' && !it['@id']) orgIds.push(rel(h));
        for (const key of ['url', 'image', 'logo', 'mainEntityOfPage', '@id']) {
          if (it[key] === undefined) continue;
          const vals = Array.isArray(it[key]) ? it[key] : [it[key]];
          for (const v of vals) {
            const u = typeof v === 'string' ? v : v && v.url;
            if (!u) continue;
            if (!/^https?:\/\//i.test(u)) { problems.push(`${rel(h)} ${type}.${key} 非绝对 URL：${u}`); continue; }
            if (key === 'logo' || key === 'image') {
              const file = urlToFile(u);
              if (!file) { problems.push(`${rel(h)} ${type}.${key} 指向的文件不存在：${u}`); continue; }
              const dim = imgDims(fs.readFileSync(file));
              if (key === 'logo' && dim && (dim.w < 112 || dim.h < 112)) {
                warns.push(`${rel(h)} ${type}.logo 尺寸 ${dim.w}×${dim.h}，低于 112×112 最低要求（需方图素材）：${u}`);
              }
              if (type === 'Article' && dim && (dim.w < 1200 || dim.h < 630)) warns.push(`${rel(h)} Article.image ${dim.w}×${dim.h}，低于 1200×630 大图预览建议：${u}`);
              if (type === 'Article' && /qafield_logo\.(jpg|jpeg|png)$/i.test(u)) {
                problems.push(`${rel(h)} Article.image 用了站点 logo，不是本文配图（实际 ${dim ? dim.w + '×' + dim.h : '?'}）：${u}`);
              }
            }
          }
        }
        if (type === 'Article') {
          for (const f of ['datePublished', 'dateModified']) {
            if (it[f] && !/^\d{4}-\d{2}-\d{2}/.test(it[f])) problems.push(`${rel(h)} Article.${f} 格式不是 YYYY-MM-DD：${it[f]}`);
          }
          if (it.dateModified && it.datePublished && it.dateModified < it.datePublished) {
            problems.push(`${rel(h)} Article.dateModified(${it.dateModified}) 早于 datePublished(${it.datePublished})`);
          }
        }
        if (type === 'BreadcrumbList') {
          const list = it.itemListElement || [];
          if (!list.length) problems.push(`${rel(h)} BreadcrumbList 为空`);
          list.forEach((x, idx) => {
            if (x.position !== idx + 1) problems.push(`${rel(h)} BreadcrumbList 第 ${idx + 1} 项 position=${x.position} 不连续`);
            if (!x.name) problems.push(`${rel(h)} BreadcrumbList 第 ${idx + 1} 项缺 name`);
            if (x.item && !/^https?:\/\//i.test(x.item)) problems.push(`${rel(h)} BreadcrumbList 第 ${idx + 1} 项 item 非绝对 URL`);
          });
        }
      }
    }
  }

  problems.forEach(fail);
  warns.forEach(warn);
  if (!problems.length) pass(`结构化数据：${blocks} 个 JSON-LD 块均可解析，必填字段与绝对 URL 通过（类型：${[...typesSeen].join(' / ')}）`);
  if (orgIds.length) warn(`Organization 缺 @id 的有 ${orgIds.length} 页，实体串联偏弱（建议全站统一加 @id）`);
}

/* ---------- 3. 元信息 ---------- */
function checkMeta() {
  const titles = {};
  const descs = {};
  const problems = [];
  const NOINDEX_OK = ['404.html', 'blog.html'];
  for (const h of HTMLS) {
    const text = read(h);
    const name = rel(h);
    const title = (text.match(/<title>([\s\S]*?)<\/title>/i) || [, ''])[1].trim();
    const desc = (text.match(/<meta[^>]*name=["']description["'][^>]*content=["']([\s\S]*?)["']/i) || [, ''])[1].trim();
    const canon = [...text.matchAll(/<link[^>]*rel=["']canonical["'][^>]*href=["']([^"']*)["']/gi)].map((m) => m[1]);
    const isStub = NOINDEX_OK.includes(name) || /google[0-9a-f]{16}\.html$/.test(name);
    if (isStub) continue;

    if (!title) problems.push(`${name} 缺 title`);
    if (!desc) problems.push(`${name} 缺 description`);
    if (canon.length !== 1) problems.push(`${name} canonical 数量为 ${canon.length}，应为 1`);
    else {
      const expect = SITE + '/' + name.replace(/index\.html$/, '').replace(/\.html$/, '');
      if (canon[0] !== expect && canon[0] !== expect.replace(/\/$/, '')) problems.push(`${name} canonical 非自指：${canon[0]}（应为 ${expect}）`);
    }
    (titles[title] ||= []).push(name);
    (descs[desc] ||= []).push(name);

    if (title && [...title].length > 40) warn(`${name} title ${[...title].length} 字，偏长（中文建议 ≤ 30）`);
    if (desc && [...desc].length > 120) warn(`${name} description ${[...desc].length} 字，偏长`);
    if (desc && [...desc].length < 50) warn(`${name} description 仅 ${[...desc].length} 字，偏短`);
  }
  for (const [t, pages] of Object.entries(titles)) if (pages.length > 1) problems.push(`title 重复：${pages.join(' / ')}`);
  for (const [d, pages] of Object.entries(descs)) if (pages.length > 1) problems.push(`description 重复：${pages.join(' / ')}`);
  problems.forEach(fail);
  if (!problems.length) pass(`元信息：${Object.keys(titles).length} 页 title/description 无重复，canonical 均自指唯一`);
}

/* ---------- 4. sitemap lastmod ---------- */
function checkSitemap(fix) {
  const smPath = path.join(ROOT, 'sitemap.xml');
  const sm = read(smPath);
  const problems = [];
  let changed = 0;
  const bars = [];

  const next = sm.replace(/<url>[\s\S]*?<\/url>/g, (block) => {
    const loc = (block.match(/<loc>([^<]+)<\/loc>/) || [, ''])[1].trim();
    const file = urlToFile(loc);
    if (!file) { problems.push(`sitemap 条目 ${loc} 无对应文件`); return block; }
    const f = rel(file);
    const dirty = gitDirty(f);
    const g = gitDate(f);
    const expected = dirty && GIT_OK ? today : g;
    bars.push({ loc: loc.replace(SITE, '') || '/', sitemap: (block.match(/<lastmod>([^<]+)<\/lastmod>/) || [, ''])[1], expected, dirty });
    if (!expected) { warn(`${f} 无法取得 git 日期（未提交或非仓库）`); return block; }
    if (expected !== (block.match(/<lastmod>([^<]+)<\/lastmod>/) || [, ''])[1]) {
      if (fix) { changed++; return block.replace(/<lastmod>[^<]+<\/lastmod>/, `<lastmod>${expected}</lastmod>`); }
      problems.push(`sitemap lastmod 漂移：${loc} 写 ${(block.match(/<lastmod>([^<]+)<\/lastmod>/) || [, ''])[1]}，应为 ${expected}${dirty ? '（工作区有未提交改动）' : ''}`);
    }
    return block;
  });

  if (fix && next !== sm) {
    fs.writeFileSync(smPath, next, 'utf8');
    pass(`sitemap lastmod：已重算并写回 ${changed} 条`);
  } else if (!problems.length) {
    pass(`sitemap lastmod：${bars.length} 条与 git 真实提交日期一致`);
  }
  problems.forEach(fail);

  // 未收录页面
  const inSm = new Set(bars.map((b) => b.loc));
  const allowed = new Set(['/404', '/blog', '/google6ec1f9d632c52151']);
  for (const h of HTMLS) {
    const p = '/' + rel(h).replace(/\.html$/, '').replace(/\/index$/, '');
    const key = p === '/index' ? '/' : p;
    if (!inSm.has(key) && !allowed.has(key)) warn(`${rel(h)} 未出现在 sitemap.xml`);
  }
  return bars;
}

/* ---------- 5. 抓取配置 ---------- */
function checkCrawl() {
  const problems = [];
  const robotsPath = path.join(ROOT, 'robots.txt');
  if (!fs.existsSync(robotsPath)) { fail('缺少 robots.txt'); return; }
  const robots = read(robotsPath);
  for (const m of robots.matchAll(/^Disallow:\s*(\S+)/gim)) {
    const p = m[1];
    if (p === '/' ) continue;
    const target = path.join(ROOT, p.replace(/^\//, '').replace(/\*$/, ''));
    if (!fs.existsSync(target)) problems.push(`robots.txt Disallow: ${p} 指向不存在的路径`);
  }
  for (const m of robots.matchAll(/^Sitemap:\s*(\S+)/gim)) {
    if (!urlToFile(m[1])) problems.push(`robots.txt Sitemap: ${m[1]} 不存在`);
  }

  const rp = path.join(ROOT, '_redirects');
  if (fs.existsSync(rp)) {
    const lines = read(rp).split(/\r?\n/);
    lines.forEach((line, i) => {
      const t = line.trim();
      if (!t || t.startsWith('#')) return;
      const parts = t.split(/\s+/);
      if (parts.length < 2) { problems.push(`_redirects 第 ${i + 1} 行格式不对：${t}`); return; }
      const [from, to] = parts;
      if (/:splat|\*/.test(to)) return;
      if (!to.startsWith('/') || /^https?:/i.test(to)) return;
      if (!urlToFile(SITE + to)) problems.push(`_redirects 第 ${i + 1} 行目标不存在：${from} -> ${to}`);
    });
    if (!lines.some((l) => l.trim().startsWith('/blog'))) warn('_redirects 里没有 /blog 相关规则（旧栏目地址若无 301 会 404）');
  } else {
    warn('缺少 _redirects');
  }

  if (!fs.existsSync(path.join(ROOT, '404.html'))) problems.push('缺少 404.html（Cloudflare Pages 会用 SPA 兜底返回 200）');

  problems.forEach(fail);
  if (!problems.length) pass('抓取配置：robots.txt / _redirects / 404.html 均无指向不存在路径的规则');
}

/* ---------- 6. 事实一致性 ---------- */
function checkFacts() {
  const problems = [];
  const services = [...read(path.join(ROOT, 'services.html')).matchAll(/class="service-card"/g)].length;
  const techHome = read(path.join(ROOT, 'tech.html'));
  const techLinks = new Set([...techHome.matchAll(/href="\/tech\/([a-z0-9-]+)"/g)].map((m) => m[1]));
  const appCards = [...read(path.join(ROOT, 'apps.html')).matchAll(/class="app-card"/g)].length;
  const cn = ['零', '一', '两', '三', '四', '五', '六', '七', '八', '九', '十'];

  const facts = read(path.join(ROOT, 'facts.html'));
  if (!facts.includes(`${cn[services]}项服务`)) problems.push(`facts.html 的服务数不是「${cn[services]}项服务」（services.html 实际 ${services} 项）`);
  if (!facts.includes(`${cn[appCards]}个免费应用`)) problems.push(`facts.html 的应用数不是「${cn[appCards]}个免费应用」（apps.html 实际 ${appCards} 个）`);
  if (!facts.includes(`${cn[techLinks.size]}篇`)) problems.push(`facts.html 的资料数不是「${cn[techLinks.size]}篇」（tech.html 实际 ${techLinks.size} 篇）`);
  if (!/2015/.test(facts)) problems.push('facts.html 缺成立年份 2015');
  if (!/杭州/.test(facts)) problems.push('facts.html 缺成立地点杭州');
  if (!/中国大陆/.test(facts) || !/东南亚/.test(facts)) problems.push('facts.html 缺服务区域中国大陆/东南亚');

  const llms = fs.existsSync(path.join(ROOT, 'llms.txt')) ? read(path.join(ROOT, 'llms.txt')) : '';
  if (!llms.includes('2015')) problems.push('llms.txt 缺成立年份 2015');
  if (!llms.includes('中国大陆') || !llms.includes('东南亚')) problems.push('llms.txt 缺服务区域');

  // 各页 Organization 的 foundingDate / areaServed 与 facts 基准一致
  for (const h of HTMLS) {
    const text = read(h);
    for (const m of text.matchAll(/"foundingDate"\s*:\s*"([^"]+)"/g)) {
      if (m[1] !== '2015') problems.push(`${rel(h)} Organization.foundingDate = ${m[1]}，与 facts 的 2015 不一致`);
    }
    for (const m of text.matchAll(/"areaServed"\s*:\s*\[([^\]]*)\]/g)) {
      // 中文页用「中国大陆/东南亚」，英文页（index-en）用英文等价名，两者都算与 facts 一致
      const served = m[1].replace(/\s+/g, '').toLowerCase();
      const hasCN = served.includes('中国大陆') || served.includes('chinamainland');
      const hasSEA = served.includes('东南亚') || served.includes('southeastasia');
      if (!hasCN || !hasSEA) problems.push(`${rel(h)} areaServed 与 facts 的「中国大陆/东南亚」不一致：${m[1].replace(/\s+/g, '')}`);
    }
  }

  // 技术资料页数量与 tech.html 卡片是否一一对应
  const techPages = HTMLS.filter((h) => rel(h).startsWith('tech/') && !/-en\.html$/.test(rel(h))).length;
  if (techPages !== techLinks.size) problems.push(`tech/ 下实际 ${techPages} 篇，tech.html 只链了 ${techLinks.size} 篇`);
  if (llms && !llms.includes(`${cn[techLinks.size]}篇技术资料`)) warn(`llms.txt 的资料数表述与 tech.html 的 ${techLinks.size} 篇可能不一致`);

  problems.forEach(fail);
  if (!problems.length) pass(`事实一致性：${services} 项服务 / ${appCards} 个应用 / ${techLinks.size} 篇资料 / 2015 年杭州 / 中国大陆+东南亚，facts、llms 与各页一致`);
}

/* ---------- 7. 性能粗查 ---------- */
function checkPerf() {
  const warns = [];
  const problems = [];
  const big = (p) => (fs.statSync(p).size / 1024);
  const noDim = [];
  const noLazy = [];
  const noSrcset = [];

  for (const h of HTMLS) {
    const text = read(h);
    const imgs = [...text.matchAll(/<img\b[^>]*>/gi)].map((m) => m[0]);
    if (imgs.filter((t) => !(/\bwidth\s*=/.test(t) && /\bheight\s*=/.test(t))).length) noDim.push(rel(h));
    if (imgs.filter((t) => !/\bloading\s*=/.test(t)).length) noLazy.push(rel(h));
    if (imgs.length && !/<img[^>]*srcset=/i.test(text) && imgs.length > 1) noSrcset.push(rel(h));
    for (const src of text.matchAll(/<img[^>]*src="(\/images\/[^"]+)"/gi)) {
      const f = path.join(ROOT, src[1].replace(/^\//, ''));
      if (fs.existsSync(f) && big(f) > 200) warns.push(`${rel(h)} 图片 ${src[1]} ${big(f).toFixed(0)} KB 偏大`);
    }
    const pages = [...text.matchAll(/<script[^>]*src="(https?:[^"]+)"/gi)].map((m) => m[1]);
    for (const s of pages) warns.push(`${rel(h)} 引用第三方脚本（阻塞风险）：${s}`);
  }

  const css = path.join(ROOT, 'style.css');
  if (fs.existsSync(css)) {
    for (const m of read(css).matchAll(/url\(\s*['"]?([^'")]+\.(?:jpg|jpeg|png|webp))['"]?\s*\)/gi)) {
      const f = path.join(ROOT, m[1]);
      if (fs.existsSync(f) && big(f) > 200) warns.push(`style.css 背景/装饰图 ${m[1]} ${big(f).toFixed(0)} KB，每页都会加载`);
    }
  }

  const heavy = HTMLS.map((h) => ({ f: rel(h), kb: +(fs.statSync(h).size / 1024).toFixed(1) })).filter((x) => x.kb > 40);
  heavy.forEach((x) => warns.push(`${x.f} 单页 HTML ${x.kb} KB`));
  if (noDim.length) warns.push(`${noDim.length} 页 <img> 缺 width/height（累积布局偏移）：${noDim.slice(0, 4).join(', ')}${noDim.length > 4 ? ' 等' : ''}`);
  if (noLazy.length) warns.push(`${noLazy.length} 页 <img> 未用 loading="lazy"：${noLazy.slice(0, 4).join(', ')}${noLazy.length > 4 ? ' 等' : ''}`);
  if (noSrcset.length) warns.push(`${noSrcset.length} 页未提供 srcset 响应式尺寸：${noSrcset.slice(0, 4).join(', ')}${noSrcset.length > 4 ? ' 等' : ''}`);

  warns.forEach(warn);
  if (!warns.length) pass('性能：未发现明显重资源');
}

/* ---------- 8. Article 三处一致性（可见时间 / og:image / 正文配图） ---------- */
function checkArticleConsistency() {
  const problems = [];
  let pages = 0;
  for (const h of HTMLS) {
    const name = rel(h);
    const text = read(h);
    const article = [...text.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)]
      .map((m) => { try { return JSON.parse(m[1]); } catch { return null; } })
      .flatMap((d) => (d ? d['@graph'] || [d] : []))
      .find((x) => x && x['@type'] === 'Article');
    if (!article) continue;
    pages++;

    // 8.1 可见 <time> 顺序与取值必须等于 datePublished / dateModified
    const metaHtml = (/<p class="article-meta">([\s\S]*?)<\/p>/.exec(text) || [, ''])[1];
    const times = [...metaHtml.matchAll(/<time datetime="([^"]*)">([^<]*)<\/time>/g)].map((m) => ({ dt: m[1].trim(), text: m[2].trim() }));
    if (times.length !== 2) {
      problems.push(`${name} article-meta 应有 2 个 <time>（发布/更新），实际 ${times.length} 个`);
    } else {
      if (times[0].dt !== article.datePublished) problems.push(`${name} 可见「发布」${times[0].dt} ≠ JSON-LD datePublished ${article.datePublished}`);
      if (times[1].dt !== article.dateModified) problems.push(`${name} 可见「更新」${times[1].dt} ≠ JSON-LD dateModified ${article.dateModified}`);
      if (times[0].text !== article.datePublished) problems.push(`${name} 「发布」显示文字 ${times[0].text} 与 datetime 不一致`);
      if (times[1].text !== article.dateModified) problems.push(`${name} 「更新」显示文字 ${times[1].text} 与 datetime 不一致`);
    }

    // 8.2 og:image 必须等于 Article.image
    const ogImage = (text.match(/<meta[^>]*property=["']og:image["'][^>]*content=["']([^"']*)["']/i) || [, ''])[1].trim();
    const ldImage = typeof article.image === 'string' ? article.image : (article.image && article.image.url) || '';
    if (!ogImage) problems.push(`${name} 缺 og:image（Article 页必须有）`);
    else if (ogImage !== ldImage) problems.push(`${name} og:image 与 Article.image 不一致：og=${ogImage} image=${ldImage}`);

    // 8.3 Article.image 必须在该页正文 <img> 中真实出现过
    const bodyImgs = [...text.matchAll(/<img\b[^>]*\bsrc=["']([^"']+)["']/gi)].map((m) => m[1].trim());
    const sameImg = bodyImgs.some((src) => src === ldImage || src.replace(/^https?:\/\/[^/]+/i, '') === ldImage.replace(/^https?:\/\/[^/]+/i, ''));
    if (!sameImg) problems.push(`${name} Article.image 未在本页正文 <img> 中出现：${ldImage}`);
  }
  problems.forEach(fail);
  if (!problems.length) pass(`Article 一致性：${pages} 篇的可见「发布/更新」与 JSON-LD 逐一吻合，og:image = image 且配图均在正文出现`);
}

/* ---------- 9. 作废地址与跳转清单 ---------- */
const RETIRED_PATHS = [
  '/app/Qafiled_App', '/app/Qafiled_App.html',
  '/blog', '/blog/', '/blog.html',
  '/index_cn', '/index_cn.html', '/services_cn', '/services_cn.html',
  '/apps_cn', '/apps_cn.html', '/blog_cn', '/blog_cn.html',
  '/app-cn', '/services-cn', '/blog-cn',
];
const EXPECTED_REDIRECTS = new Set([
  '/index_cn.html -> / 301',
  '/index_cn -> / 301',
  '/services_cn.html -> /services 301',
  '/services_cn -> /services 301',
  '/apps_cn.html -> /apps 301',
  '/apps_cn -> /apps 301',
  '/blog_cn.html -> /tech 301',
  '/blog_cn -> /tech 301',
  '/blog -> /tech 301',
  '/blog.html -> /tech 301',
  '/blog/ -> /tech 301',
  '/app-cn/* -> /app/:splat 301',
  '/services-cn/* -> /services/:splat 301',
  '/blog-cn/* -> /tech/:splat 301',
  '/index.html -> / 301',
  '/services.html -> /services 301',
  '/apps.html -> /apps 301',
  '/app/Qafiled_App.html -> /app/Qafield_App 301',
  '/app/Qafiled_App -> /app/Qafield_App 301',
]);
function isRetired(u) {
  const p = u.replace(/^https?:\/\/[^/]+/i, '').split('#')[0].split('?')[0] || '/';
  return RETIRED_PATHS.some((r) => p === r || p === r + '/' || p.startsWith(r + '/'));
}
function checkRetired() {
  const problems = [];
  // sitemap 不得出现作废旧 URL
  for (const m of read(path.join(ROOT, 'sitemap.xml')).matchAll(/<loc>([^<]+)<\/loc>/g)) {
    if (isRetired(m[1].trim())) problems.push(`sitemap.xml 出现作废旧 URL：${m[1].trim()}`);
  }
  // llms 不得出现作废旧 URL
  for (const f of ['llms.txt', 'llms-full.txt']) {
    if (!fs.existsSync(path.join(ROOT, f))) continue;
    for (const m of read(path.join(ROOT, f)).matchAll(/https?:\/\/[^\s)\]"'<>]+/g)) {
      if (isRetired(m[0])) problems.push(`${f} 出现作废旧 URL：${m[0]}`);
    }
  }
  // _redirects 必须在预期清单内，且一一对应
  const rp = path.join(ROOT, '_redirects');
  const actual = new Set();
  read(rp).split(/\r?\n/).forEach((line, i) => {
    const t = line.trim();
    if (!t || t.startsWith('#')) return;
    const [from, to, code] = t.split(/\s+/);
    if (!from || !to || !code) { problems.push(`_redirects 第 ${i + 1} 行格式不完整：${t}`); return; }
    if (!/^30[1278]$/.test(code)) problems.push(`_redirects 第 ${i + 1} 行状态码 ${code} 不在 301/302/307/308：${t}`);
    actual.add(`${from} -> ${to} ${code}`);
  });
  for (const r of actual) if (!EXPECTED_REDIRECTS.has(r)) problems.push(`_redirects 出现清单外规则：${r}（如属新增，请同步更新脚本里的预期清单）`);
  for (const r of EXPECTED_REDIRECTS) if (!actual.has(r)) problems.push(`_redirects 缺少预期规则：${r}`);

  problems.forEach(fail);
  if (!problems.length) pass(`作废地址与跳转：sitemap/llms 无作废旧 URL，_redirects ${EXPECTED_REDIRECTS.size} 条全部在预期清单内`);
}

/* ---------- 10. --remote 线上实测 ---------- */
const REMOTE_BASE = 'https://www.qafield.com';
async function head(url, method = 'GET') {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const r = await fetch(url, { method, redirect: 'manual', signal: ctrl.signal, headers: { 'user-agent': 'qafield-check-seo/2' } });
    return { status: r.status, location: r.headers.get('location'), body: method === 'GET' && r.status === 200 ? await r.text() : '' };
  } catch (e) {
    return { status: 0, error: e.cause?.code || e.message };
  } finally {
    clearTimeout(timer);
  }
}
async function follow(url) {
  let cur = url;
  const chain = [];
  for (let i = 0; i < 5; i++) {
    const r = await head(cur, 'HEAD');
    const got = r.status === 405 || r.error ? await head(cur, 'GET') : r;
    chain.push({ url: cur, status: got.status, location: got.location });
    if (got.status >= 300 && got.status < 400 && got.location) {
      cur = new URL(got.location, cur).toString();
      continue;
    }
    return { chain, final: cur, status: got.status };
  }
  return { chain, final: cur, status: 0, loop: true };
}
async function checkRemote() {
  const problems = [];
  const ok = [];
  const sm = await head(`${REMOTE_BASE}/sitemap.xml`, 'GET');
  if (sm.status !== 200) problems.push(`线上 sitemap.xml 返回 ${sm.status || sm.error}`);
  const locs = sm.body ? [...sm.body.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1].trim()) : [];
  if (locs.length) {
    if (!locs.includes(`${REMOTE_BASE}/app/Qafield_App`)) problems.push('线上 sitemap 的 loc 里没有 /app/Qafield_App（可能尚未部署）');
    if (locs.some((l) => isRetired(l))) problems.push('线上 sitemap 仍含作废旧 URL');
    let bad = 0;
    for (const l of locs) {
      const r = await follow(l);
      if (r.status !== 200) { bad++; problems.push(`线上 sitemap 条目状态 ${r.status}：${l}`); }
    }
    if (!bad) ok.push(`线上 sitemap：${locs.length} 条全部 200，loc 已是新地址`);
  }

  // docs 必须 404（仓库即部署产物，内部报告不得公开）
  for (const p of ['/docs/qafield-技术体检-2026-12.md', '/docs/', '/docs/发布验收清单.md']) {
    const r = await follow(`${REMOTE_BASE}${p}`);
    if (r.status === 200) problems.push(`线上 ${p} 返回 200，内部文档被公开（必须 404，立刻回滚）`);
    else ok.push(`线上 ${p} 返回 ${r.status}`);
  }

  // 两条旧地址必须 301 到新地址
  for (const p of ['/app/Qafiled_App', '/app/Qafiled_App.html']) {
    const r = await follow(`${REMOTE_BASE}${p}`);
    const hop = r.chain[0] || {};
    if (!(hop.status === 301 || hop.status === 308)) problems.push(`旧地址 ${p} 首跳状态 ${hop.status || '?'}，期望 301`);
    if (r.final !== `${REMOTE_BASE}/app/Qafield_App` && r.final !== `${REMOTE_BASE}/app/Qafield_App/`) problems.push(`旧地址 ${p} 未跳到 /app/Qafield_App，最终为 ${r.final}`);
    if (r.chain.length > 1) ok.push(`旧地址 ${p}：${r.chain.map((c) => c.status).join(' → ')} → ${r.final.replace(REMOTE_BASE, '')}`);
  }

  // 关键文件可访问
  for (const p of ['/robots.txt', '/llms.txt', '/llms-full.txt', '/facts']) {
    const r = await follow(`${REMOTE_BASE}${p}`);
    if (r.status !== 200) problems.push(`线上 ${p} 返回 ${r.status || r.error}`);
  }
  const scriptR = await follow(`${REMOTE_BASE}/scripts/check-seo.mjs`);
  ok.push(`线上 /scripts/check-seo.mjs 返回 ${scriptR.status}（仓库即产物，公开可接受）`);

  ok.forEach(pass);
  problems.forEach(fail);
}

/* ---------- 输出 ---------- */
async function main() {
  const REMOTE = process.argv.includes('--remote');
  if (!QUIET) console.log(`Qafield 自检 · ${ROOT}${GIT_OK ? '' : '（非 git 仓库，跳过 lastmod 校验）'}${REMOTE ? ' · 含线上实测' : ''}\n`);
  checkLinks();
  checkJsonLd();
  checkMeta();
  checkSitemap(FIX);
  checkCrawl();
  checkFacts();
  checkArticleConsistency();
  checkRetired();
  checkPerf();
  if (REMOTE) await checkRemote();

  const line = (tag, t) => console.log(`${tag} ${t}`);
  if (!QUIET) {
    results.pass.forEach((t) => line('PASS', t));
  }
  results.warn.forEach((t) => line('WARN', t));
  results.fail.forEach((t) => line('FAIL', t));

  console.log(`\n合计：PASS ${results.pass.length} · WARN ${results.warn.length} · FAIL ${results.fail.length}`);
  if (results.fail.length) process.exit(1);
}

main();
