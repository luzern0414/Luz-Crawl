import fs from 'node:fs/promises';
import path from 'node:path';
import { gzip } from 'node:zlib';
import { promisify } from 'node:util';
import { extractPage, expandPage, scrollPage, articleMediaFromNetwork, observedPostVideos, submitSearch, dismissLoginGate } from './extract-page.mjs';
import { platformOf, validateURL, canonicalURL, sourceURL, lzFixURL, lzLanded } from './platforms.mjs';
import { ARCHIVE_LAYOUT, DEFAULT_OUTPUT, allocateRun, archiveFile, nameRun, atomicWrite, hash, hashFile, mergeItems, recordExperience, recordReference, verifyArchive } from './archive.mjs';
import { htmlDocument } from './html.mjs';
import { createBrowserOperations } from './browser-operations.mjs';
import { classifyFailure, OperationError } from './failure.mjs';
import { VERSION } from './version.mjs';
import { fetchBrowserMedia } from './media.mjs';
import { normalizeSocialRecord, dedupeSocialComments, mergeCommentCoverage } from './social-schema.mjs';

const uniq = (items, key) => [...new Map(items.map((item) => [key(item), item])).values()];
const EXTRACTOR_VERSION = VERSION;
const compress = promisify(gzip);

export async function capture(page, options, sharedOperations) {
  const started = Date.now();
  const url = validateURL(options.url).href;
  const budget = Number(options.scrolls ?? 20);
  if (!Number.isInteger(budget) || budget < 0 || budget > 500) throw new Error('--scrolls must be an integer from 0 to 500.');
  const operations = sharedOperations || await createBrowserOperations(page, options);
  operations.url = url;
  const report = (patch = {}) => Promise.resolve(operations.reportProgress?.(patch)).catch(() => null);
  const pause = ms => operations.policy.delay(ms);
  const run = await allocateRun(options.out || DEFAULT_OUTPUT, url, Boolean(options.resume));
  const file = (name) => path.join(run.folder, name);
  // run.prefix is '' for the current layout and 'raw/' only while an older archive is being continued.
  const inArchive = (name) => run.prefix + name;
  let priorContent;
  if (run.previous) {
    try {
      const integrity = await verifyArchive(run.folder);
      if (!integrity.ok) throw new Error(`Cannot resume a modified/incomplete archive: ${integrity.failures.join(', ')}`);
      priorContent = JSON.parse(await fs.readFile(file(inArchive('content.json')), 'utf8'));
    } catch (error) { await run.release(); throw error; }
  }
  let result = { schema_version: 2, requested_url: sourceURL(url), canonical_url: canonicalURL(url), platform: platformOf(url), requested_platform: options.search_platform, query: options.query || '', title: '', captured_at: new Date().toISOString(), status: 'partial', stop_reason: 'scroll_budget', text: '', items: [], media: [], links: [], transcript: [], snapshots: [], expansions: [], related: [], limitations: [], route: 'LuzCrawl skill > LuzCrawl bridge daemon > LuzCrawl extension > real browser DOM', browser_opened: false, access_mode: options.access_mode === 'authorized_browser' ? 'authorized_browser' : 'public' };
  // A public-index fallback (for example Bing site:github.com) lands on the
  // search engine's host, but the result cards still belong to the requested
  // platform. Keep that platform for search extraction so platform-specific
  // card context and selectors remain available; the archive keeps the actual
  // landed platform in result.platform.
  const extractionPlatform = options.query && options.search_platform ? options.search_platform : result.platform;
  let files = [];
  let firstTarget = false;
  let stable = 0;
  let lzSame = 0;
  let lzBottom = false;
  let fingerprint = '';
  const savedSnapshots = new Map();
  let lastSnapshotKey;
  let lastSnapshot;
  let articleFingerprint = '';
  let scrollRounds = 0;
  let networkCapture = false;
  let articleMedia = {};
  let observedVideos = [];
  let commentNoGrowth = 0;
  const commentHardLimit = Math.max(20, Math.min(500, Number(options.comment_limit) || (budget + 1) * 25));
  await report({ stage: options.comments ? 'comments' : options.query ? 'query' : 'detail', query: options.query, query_count: options.query ? 1 : 0 });
  try {
    if (run.previous) {
      result.snapshots = priorContent.snapshots || [];
      result.related = priorContent.related || [];
      for (const item of result.related) for (const key of ['folder', 'html_file']) if (item[key]?.startsWith(run.previousFolder + path.sep)) item[key] = run.folder + item[key].slice(run.previousFolder.length);
      files = [...run.previous.files.filter((item) => ['snapshots/', 'legacy/', 'related/', 'media/', 'downloads.json'].some((prefix) => item.path.startsWith(inArchive(prefix))))];
    }
    result.extractor_version = EXTRACTOR_VERSION;
    console.error(`[luz-crawl] Opening ${sourceURL(url)}`);
    if (result.platform === 'x' && page.startNetworkCapture) {
      try { networkCapture = await operations.startResponseCapture('/i/api/graphql/'); } catch (error) { console.error(`[luz-crawl] Optional response capture unavailable: ${error.message}`); }
    }
    if (!options.current_page) await operations.navigate(validateURL(lzFixURL(options.search_form?.entry_url || url)).href);
    result.browser_opened = true;
    if (options.search_form) {
      await pause(900);
      try {
        result.search_action = await operations.evaluate(submitSearch, { ...options.search_form, url, query: options.query }, { idempotent: false, label: 'submit_search_once' });
      } catch (error) {
        if (classifyFailure(error).code !== 'write_outcome_unknown' || !options.search_form.query_parameter) throw error;
        // A successful navigation can destroy the evaluating context before
        // the reply arrives. Read its effect; never send the search twice.
        result.search_action = {submitted:false,method:'verify_navigation_after_unknown_dispatch',query:options.query,dispatch_outcome_unknown:true};
      }
      if (result.search_action.submitted || result.search_action.dispatch_outcome_unknown) await pause(1200);
      if (options.search_form.query_parameter && (result.search_action.submitted || result.search_action.dispatch_outcome_unknown)) {
        // A form navigation may briefly expose about:blank or an empty DOM.
        // Confirm its destination before URL repair could cancel the search
        // by navigating back to the entry page.
        await operations.policy.waitUntil(url,
          () => operations.evaluate('({url:location.href,ready:Boolean(document.body)})'),
          value => { try { return value.ready && new URL(value.url).searchParams.get(options.search_form.query_parameter) === options.query; } catch { return false; } },
          {timeout_ms:6000});
      }
    } else if (options.query) result.search_action = { submitted: true, method: 'browser_search_url', query: options.query };
    const resolvedURL = validateURL(await lzLanded(operations, options.search_form?.entry_url || url, Boolean(options.current_page))).href;
    result.resolved_url = sourceURL(resolvedURL);
    result.platform = platformOf(resolvedURL);
    operations.url = resolvedURL;
    const ready = await operations.policy.waitUntil(resolvedURL,
      () => operations.evaluate(extractPage, { platform: extractionPlatform, requestedURL: url, comments: Boolean(options.comments), includePresentation: false, readinessOnly: true, isSearch: Boolean(options.query) }),
      snapshot => snapshot?.target_present && Boolean(snapshot.text?.trim() || snapshot.post?.content_present));
    const initial = ready.last;
    if (initial?.post && !result.post) result.post = initial.post;
    const loginBypass = { attempts: 0, actions: [] };
    for (let round = 0; round <= budget; round++) {
      if (networkCapture && round < 3) {
        try {
          const network = await operations.readResponses();
          articleMedia = { ...articleMedia, ...articleMediaFromNetwork(network, url.match(/\/status\/(\d+)/)?.[1]) };
          observedVideos = observedPostVideos(network, url.match(/\/status\/(\d+)/)?.[1]);
        }
        catch (error) { networkCapture = false; console.error(`[luz-crawl] Response capture unavailable: ${error.message}`); }
      }
      const expanded = initial?.gate && initial.gate !== 'login_required' ? [] : await operations.evaluate(expandPage, { platform: extractionPlatform, comments: Boolean(options.comments) }, { idempotent: false, label: 'expand_visible_content_once' });
      if (expanded.length) { result.expansions.push(...expanded); await pause(600); }
      let snapshot = await operations.extract({ platform: extractionPlatform, requestedURL: url, comments: Boolean(options.comments), articleMedia, observedVideos, isSearch: Boolean(options.query), includePresentation: true, access_mode: result.access_mode });
      if (!snapshot || typeof snapshot.text !== 'string' || !Array.isArray(snapshot.items)) throw new Error('Browser Bridge returned an invalid extraction envelope.');
      if (!snapshot.scroll || typeof snapshot.scroll.at_bottom !== 'boolean') throw new OperationError('invalid_response', 'Extraction is missing its scroll position.');
      const social = ['xhs', 'douyin'].includes(extractionPlatform) && snapshot.post
        ? normalizeSocialRecord({ platform: extractionPlatform, requestedURL: url, access_mode: result.access_mode, post: snapshot.post, comments: snapshot.comments || [], coverage: snapshot.comments_coverage, field_sources: snapshot.post.field_sources })
        : null;
      if (social) {
        snapshot = { ...snapshot, post: social.post, comments: social.comments, comments_coverage: social.coverage, access_mode: social.access_mode, field_sources: social.field_sources };
        result.access_mode = social.access_mode;
      }
      lastSnapshot = snapshot;
      result.login_notice = snapshot.login_notice;
      if (snapshot.post) {
        const previous = result.post;
        const engagement = Object.fromEntries(Object.entries(snapshot.post.engagement).map(([key, value]) => [key, value.value === null && previous?.engagement?.[key]?.value != null ? previous.engagement[key] : value]));
        result.post = { ...previous, ...snapshot.post, engagement, text: (previous?.text?.length || 0) > snapshot.post.text.length ? previous.text : snapshot.post.text, images: uniq([...(previous?.images || []), ...snapshot.post.images], (item) => item.url), videos: uniq([...(previous?.videos || []), ...snapshot.post.videos], (item) => item.url) };
      }
      let commentGrew = false;
      if (social) {
        const previousComments = result.comments || [];
        const mergedComments = dedupeSocialComments([...previousComments, ...(snapshot.comments || [])]);
        const grew = mergedComments.comments.length > previousComments.length;
        commentGrew = grew;
        result.comments = mergedComments.comments;
        result.comments_coverage = mergeCommentCoverage(result.comments_coverage, { ...(snapshot.comments_coverage || {}), loaded: mergedComments.comments.length, batches: (result.comments_coverage?.batches || 0) + (grew ? 1 : 0) });
      } else result.comments = mergeItems(result.comments || [], snapshot.comments || []);
      if (social && options.comments) commentNoGrowth = commentGrew ? 0 : commentNoGrowth + 1;
      const index = result.snapshots.length;
      const stem = inArchive(`snapshots/${String(index).padStart(4, '0')}`);
      const { html, ...data } = snapshot;
      const json = JSON.stringify(data) + '\n';
      const snapshotKey = hash(json) + hash(html);
      const identical = snapshotKey === lastSnapshotKey;
      lastSnapshotKey = snapshotKey;
      let snapshotPath = savedSnapshots.get(snapshotKey);
      if (!snapshotPath) {
        for (const [suffix, value] of [['.json', json], ['.html', html]]) {
          const large = Buffer.byteLength(value) >= 1024 * 1024;
          const stored = large ? await compress(value, { level: 1 }) : value;
          const name = stem + suffix + (large ? '.gz' : '');
          await atomicWrite(file(name), stored);
          files.push({ path: name, sha256: hash(stored), bytes: Buffer.byteLength(stored) });
          if (suffix === '.json') snapshotPath = name;
        }
        savedSnapshots.set(snapshotKey, snapshotPath);
      }
      result.snapshots.push({ path: snapshotPath, url: sourceURL(snapshot.url), at: new Date().toISOString(), round });
      if (snapshot.title) result.title = snapshot.title;
      if (snapshot.presentation && (!result.presentation || snapshot.presentation.text_chars >= result.presentation.text_chars)) result.presentation = snapshot.presentation;
      if (snapshot.text.length >= result.text.length) result.text = snapshot.text;
      result.items = mergeItems(result.items, snapshot.items.map((item) => ({ ...item, url: item.url ? sourceURL(item.url) : '' })));
      result.media = uniq([...result.media, ...snapshot.media], (item) => item.url);
      result.links = uniq([...result.links, ...snapshot.links], (item) => item.url);
      result.article_links = [...new Set([...(result.article_links || []), ...(snapshot.article_links || [])])];
      result.transcript = mergeItems(result.transcript, snapshot.transcript.map((item) => ({ ...item, id: `${item.time}:${item.text}` })));
      firstTarget ||= snapshot.target_present;
      await report({
        stage: options.comments ? 'comments' : options.query ? 'candidates' : 'detail',
        query_count: options.query ? 1 : 0,
        candidate_count: options.query ? result.items.length : 0,
        verified_count: options.query ? 0 : firstTarget ? 1 : 0,
        comment_loaded: result.comments_coverage?.loaded ?? result.comments?.length ?? 0,
        stop_reason: snapshot.gate,
      });
      // An optional login dialog gets up to two dismissal attempts before the gate stops the read.
      if (loginBypass.attempts) loginBypass.status = snapshot.gate === 'login_required' ? 'still_gated' : 'bypassed';
      if (snapshot.gate === 'login_required' && loginBypass.attempts < 2) {
        loginBypass.attempts++;
        result.login_bypass = loginBypass;
        const acted = await operations.evaluate(dismissLoginGate, {}, { idempotent: false, label: 'dismiss_login_gate' });
        if (Array.isArray(acted) && acted.length) { loginBypass.actions.push(...acted); await pause(1200); continue; }
        loginBypass.status = 'no_dismiss_control';
      }
      const signature = hash(snapshot.text) + hash(JSON.stringify([result.items.length, result.media.length, snapshot.links.map(link => link.url), snapshot.scroll.height]));
      const waitingComments = options.comments && result.post?.engagement?.comments?.value > 0 && !result.comments?.length;
      lzSame = signature === fingerprint ? lzSame + 1 : 0;
      lzBottom = snapshot.scroll.at_bottom;
      stable = signature === fingerprint && snapshot.scroll.at_bottom && !snapshot.loading && !waitingComments ? stable + 1 : 0;
      fingerprint = signature;
      console.error(`[luz-crawl] Snapshot ${index}: ${snapshot.text.length} chars, ${result.items.length} items, stable=${stable}`);
      if (snapshot.gate) {
        result.stop_reason = snapshot.gate;
        if (snapshot.gate === 'rate_limited') {
          result.requires_user = true;
          result.cooldown_evidence = { source: 'platform_page', url: sourceURL(snapshot.url), observed_at: new Date().toISOString(), title: snapshot.title, notice: snapshot.gate_text || snapshot.text.slice(0, 400) };
          await operations.policy.noteFailure(resolvedURL, new OperationError('rate_limited', 'Page rate limit observed.'));
        }
        break;
      }
      const article = snapshot.presentation;
      // A GitHub repository can leave an aria-busy/progress element visible
      // even after its substantial README DOM stops changing. Three identical
      // repository snapshots are enough to finish that page safely while
      // preserving the normal bottom/stability rule for other sites.
      if (snapshot.github_repository_ready && lzSame >= 2 && !waitingComments) {
        result.stop_reason = 'repository_dom_complete';
        break;
      }
      if (!options.comments && article?.ready && !article.media_pending) {
        const current = hash(JSON.stringify([article.text_chars, snapshot.items.filter((item) => item.kind === 'article').map((item) => item.text), article.assets]));
        if (current === articleFingerprint) { result.stop_reason = 'article_dom_complete'; break; }
        articleFingerprint = current;
      } else articleFingerprint = '';
      if (social && options.comments) {
        if ((result.comments?.length || 0) >= commentHardLimit) { result.stop_reason = 'comment_budget'; break; }
        if (snapshot.scroll.at_bottom && !commentGrew) { result.stop_reason = 'page_end'; break; }
        if (commentNoGrowth >= 2) { result.stop_reason = 'no_new_comments'; break; }
      }
      // A fully loaded scriptless document must still match two complete observations at the bottom.
      const staticComplete = identical && snapshot.static_web === true && snapshot.target_present && !expanded.length && !snapshot.visible_expand_controls && !options.comments;
      if (!(social && options.comments) && stable >= (staticComplete ? 1 : options.query || options.comments || result.items.length > 5 ? 3 : 2)) { result.stop_reason = `stable_after_${stable}_scrolls`; break; }
      if (round === budget) break;
      // A complete X Article is already in the DOM; let deferred assets settle before scrolling.
      if (!options.comments && article?.ready && (round < 2 || !article.media_pending)) { await pause(350); continue; }
      // Content that stopped changing before the bottom jumps to the end instead of stepping.
      if (lzSame >= 2 && !lzBottom && !options.comments) {
        await operations.evaluate(() => {
          const element = document.scrollingElement || document.documentElement;
          element.scrollTo(0, element.scrollHeight);
          return true;
        }, {}, { idempotent: false, label: 'jump_to_end_once' });
      } else await operations.evaluate(scrollPage, { comments: Boolean(options.comments), platform: result.platform }, { idempotent: false, label: 'scroll_content_once' });
      scrollRounds++;
      await pause(Number(options.delay ?? (waitingComments ? 750 : 350)));
    }
    if (result.platform === 'x' && !firstTarget && /\/status\//.test(url)) result.stop_reason = lastSnapshot?.gate || 'target_post_not_found';
    if (!options.query && !firstTarget && result.platform !== 'x') result.stop_reason = lastSnapshot?.gate || 'target_body_not_found';
    const targetID = url.match(/\/status\/(\d+)/)?.[1];
    const target = result.items.find((item) => item.id === targetID);
    result.items = result.items.map((item) => result.platform === 'x' && item.kind === 'thread_or_reply' ? { ...item, kind: target?.author && item.author === target.author ? 'same_author_thread' : 'reply' } : item);
    if (result.platform === 'x' && !options.comments) result.items = result.items.filter((item) => item.kind !== 'reply');
    const blocked = ['login_required', 'verification_required', 'rate_limited', 'unavailable', 'access_denied', 'target_post_not_found', 'target_body_not_found'].includes(result.stop_reason);
    const targetArticle = result.items.find((item) => item.kind === 'article' && item.source_status_id === targetID);
    const substantive = result.platform === 'x' && targetID ? Boolean(target?.text?.trim() || targetArticle?.text?.trim() || result.post?.content_present) : firstTarget && (result.items.some((item) => item.kind !== 'page_shell' && item.text?.trim()) || result.post?.content_present);
    result.status = blocked ? (substantive ? 'partial' : 'blocked') : substantive && (/^stable_after_\d+_scrolls$/.test(result.stop_reason) || ['article_dom_complete', 'repository_dom_complete'].includes(result.stop_reason)) ? 'captured' : 'partial';
    result.title = result.items.find((item) => item.kind === 'article' && item.title)?.title || result.title || target?.text?.split('\n')[0] || new URL(url).hostname;
    if (!substantive) result.limitations.push('目标正文未确认，页面壳或搜索卡片不能作为正文成功证据');
    if (result.stop_reason === 'scroll_budget') result.limitations.push('达到滚动预算，后续内容尚未确认');
    if (result.items.some((item) => item.truncated)) { result.status = 'partial'; result.limitations.push('仍有未展开的正文'); }
    if (blocked) result.limitations.push(`页面限制：${result.stop_reason}`);
    if (lastSnapshot?.url && /^https?:\/\//.test(lastSnapshot.url)) result.resolved_url = sourceURL(lastSnapshot.url);
    if (options.search_form?.query_parameter && result.search_action) {
      result.search_action.effect_verified = new URL(result.resolved_url).searchParams.get(options.search_form.query_parameter) === options.query;
      if (result.search_action.dispatch_outcome_unknown) result.search_action.submitted = result.search_action.effect_verified;
      if (!result.search_action.effect_verified) result.limitations.push('搜索动作已发出，但落地地址未确认本次查询；不计为已执行搜索');
    }
    result.url_check = { requested: sourceURL(url), resolved: result.resolved_url, target_confirmed: firstTarget, valid_content: substantive && !blocked, entry_method: options.current_page ? 'clicked_search_result' : 'browser_navigation', reason: blocked ? result.stop_reason : undefined };
    if (options.search_form && !result.search_action?.submitted) result.limitations.push('当前页面未确认可操作的搜索控件，未把首页当作已执行搜索');
    const oldFolder = run.folder;
    result.primary_file = await nameRun(run, result.title);
    for (const item of result.related) for (const key of ['folder', 'html_file']) if (item[key]?.startsWith(oldFolder + path.sep)) item[key] = run.folder + item[key].slice(oldFolder.length);
    if (result.platform === 'x' && !options.related) {
      const shortLinkShell = target && target.text.replace(/https?:\/\/\S+/g, '').trim().length < 40;
      const links = [...(result.article_links || []), ...(shortLinkShell ? result.links.filter((link) => /^https:\/\/t\.co\//.test(link.url)).map((link) => link.url) : [])];
      const candidates = uniq(links.map((value) => ({ url: value })), (item) => canonicalURL(item.url));
      if (candidates.length > 2) { result.status = 'partial'; result.limitations.push('关联链接超过本次自动跟读上限 2 个，其余需继续打开'); }
      for (const link of candidates.slice(0, 2)) {
        if (canonicalURL(link.url) === canonicalURL(url)) continue;
        try {
          const previousRelated = result.related.find(item => canonicalURL(item.url) === canonicalURL(link.url));
          const related = await capture(page, { ...options, url: link.url, out: path.join(run.folder, run.prefix, 'related'), related: true }, operations);
          if (previousRelated?.folder) {
            const prefix = path.relative(run.folder, previousRelated.folder).split(path.sep).join('/') + '/';
            files = files.filter(entry => !entry.path.startsWith(prefix));
          }
          result.related.push({ url: link.url, folder: related.folder, html_file: related.html_file, status: related.status });
          const relatedManifest = await archiveFile(related.folder, 'manifest.json');
          const relatedFiles = JSON.parse(await fs.readFile(relatedManifest, 'utf8')).files;
          for (const entry of relatedFiles) files.push({ ...entry, path: path.relative(run.folder, path.join(related.folder, entry.path)).split(path.sep).join('/') });
          const bytes = await fs.readFile(relatedManifest);
          files.push({ path: path.relative(run.folder, relatedManifest).split(path.sep).join('/'), sha256: hash(bytes), bytes: bytes.length });
          if (related.status !== 'captured') { result.status = 'partial'; result.limitations.push(`关联正文尚未验证完整：${sourceURL(link.url)}`); }
        }
        catch (error) { result.related.push({ url: link.url, error: error.message }); result.status = 'partial'; }
      }
      if (target && target.text.replace(/https?:\/\/\S+/g, '').trim().length < 40 && result.links.some((link) => /^https:\/\/t\.co\//.test(link.url)) && !result.related.length) {
        result.status = 'partial'; result.limitations.push('原帖可能是长文或外链入口；需打开正文中的短链继续采集');
      }
    }
    if (['youtube', 'douyin', 'bilibili'].includes(result.platform)) result.limitations.push('正文/简介与页面可见字幕已归档；未转录未提供字幕的音视频，也未执行 OCR');
    if (options.comments) {
      result.limitations.push('评论范围仅限本次浏览器实际加载的条目，不代表平台全部评论');
      result.comments_coverage = mergeCommentCoverage(result.comments_coverage, { loaded: result.comments?.length || 0, displayed_total: result.post?.engagement?.comments?.value ?? null, all_comments_verified: false, batches: result.comments_coverage?.batches || 0, stop_reason: result.stop_reason === 'login_required' ? 'login_required' : result.stop_reason === 'verification_required' ? 'verification_required' : result.stop_reason === 'rate_limited' ? 'rate_limited' : undefined });
      if (result.comments_coverage.displayed_total > result.comments_coverage.loaded || (result.comments_coverage.stop_reason && result.comments_coverage.stop_reason !== 'page_end')) result.status = 'partial';
      if (!result.comments_coverage.loaded && result.comments_coverage.displayed_total > 0) { result.status = 'partial'; result.limitations.push('页面显示有评论，但本次未加载评论条目，需继续浏览器阅读'); }
    }
    for (const viewer of result.media.filter((item) => item.kind === 'media_viewer')) {
      const asset = result.media.find((item) => item.viewer_url === viewer.url && item.kind !== 'media_viewer');
      if (asset) { viewer.asset_url = asset.url; viewer.loaded = asset.loaded; viewer.resolved = true; }
    }
    const unresolvedMedia = result.media.filter((item) => item.kind === 'media_viewer' && !item.asset_url).length;
    if (unresolvedMedia) { result.status = 'partial'; result.limitations.push(`${unresolvedMedia} 个媒体查看链接已保留，页面只加载了占位区域，媒体文件地址尚未解析`); }
    if (options.screenshot !== false) {
      try {
        if (result.related.length) await operations.navigate(url);
        try { await operations.screenshot(file(inArchive('page.png')), true); result.screenshot_scope = 'full_page'; }
        catch { await operations.screenshot(file(inArchive('page.png')), false, 1); result.screenshot_scope = 'viewport'; result.limitations.push('整页截图超出浏览器能力，已保存当前视口截图'); }
        const screenshotPath = inArchive('page.png');
        files.push({ path: screenshotPath, sha256: await hashFile(file(screenshotPath)), bytes: (await fs.stat(file(screenshotPath))).size });
      }
      catch (error) { result.limitations.push(`截图失败：${error.message}`); }
    }
  } catch (error) {
    const failure = classifyFailure(error);
    result.status = result.snapshots.length ? 'partial' : 'failed'; result.stop_reason = failure.code; result.error = failure.message; result.failure = failure.toJSON(); result.limitations.push(failure.message);
    result.url_check ||= { requested: sourceURL(url), resolved: result.resolved_url, target_confirmed: firstTarget, valid_content: firstTarget && !['login_required', 'verification_required', 'rate_limited', 'access_denied'].includes(failure.code) };
  }
  try {
    result.execution = operations.summary(); result.browser_profile = operations.policy.profile;
    result.primary_file = await nameRun(run, result.title || new URL(url).hostname);
    if (run.rename_warning && !result.limitations.includes(run.rename_warning)) result.limitations.push(run.rename_warning);
    result.related = uniq(result.related, (item) => item.url);
    result.completeness = { scope: options.query ? 'search_candidates' : result.presentation?.kind === 'x_article' ? 'target_article_dom_and_already_loaded_replies' : result.platform === 'x' ? 'target_post_and_loaded_same_author_thread' : 'rendered_body_and_loaded_items', all_site_content: false, target_present: firstTarget, scroll_bottom: Boolean(lastSnapshot?.scroll?.at_bottom), snapshots: result.snapshots.length, scroll_rounds: scrollRounds, items: result.items.length, chars: result.items.filter((item) => item.kind !== 'page_shell').reduce((sum, item) => sum + (item.text?.length || 0), 0), media: result.media.length, media_assets: result.media.filter((item) => item.kind !== 'media_viewer').length, media_viewers_unresolved: result.media.filter((item) => item.kind === 'media_viewer' && !item.asset_url).length, stop_reason: result.stop_reason, budget };
    const fetchAsset = options.fetchAsset || (page.downloadMedia ? (url, settings) => { operations.browserCalls++; return fetchBrowserMedia(url, result.resolved_url || result.requested_url, page, settings); } : undefined);
    const html = await htmlDocument(result, result.requires_user ? undefined : fetchAsset, { executionPolicy: operations.policy, deferMedia: Boolean(options.download) });
    result.execution = operations.summary();
    result.elapsed_ms = Date.now() - started;
    // Keep the previous readable export as historical evidence during a format migration.
    for (const old of ['content.md']) {
      if (path.basename(old) !== old) throw new Error('Previous export path escapes archive.');
      try {
        const bytes = await fs.readFile(file(old));
        const legacy = inArchive(`legacy/${Date.now()}_${old}`);
        await atomicWrite(file(legacy), bytes);
        files.push({ path: legacy, sha256: hash(bytes), bytes: bytes.length });
        await fs.unlink(file(old));
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    for (const [name, value] of [[inArchive('content.json'), `${JSON.stringify(result, null, 2)}\n`]]) {
      await atomicWrite(file(name), value); files.push({ path: name, sha256: hash(value), bytes: Buffer.byteLength(value) });
    }
    // The readable HTML sits inside the archive; only an older archive that is being continued keeps it in its old delivery folder.
    const htmlFile = path.join(run.legacyOutput || run.folder, result.primary_file);
    await atomicWrite(htmlFile, html);
    const htmlRecord = { path: result.primary_file, sha256: hash(html), bytes: Buffer.byteLength(html) };
    if (!run.legacyOutput) files.push(htmlRecord);
    files = uniq(files, (item) => item.path);
    await atomicWrite(file(inArchive('manifest.json')), { schema_version: 2, output_layout: run.legacyOutput ? 'html_and_raw_v1' : ARCHIVE_LAYOUT, extractor_version: EXTRACTOR_VERSION, canonical_url: result.canonical_url, requested_url: result.requested_url, resolved_url: result.resolved_url, ...(run.recaptureOf ? { recapture_of: run.recaptureOf } : {}), primary_file: result.primary_file, ...(run.legacyOutput ? { delivery: { file: result.primary_file, bytes: htmlRecord.bytes, sha256: htmlRecord.sha256 }, related_deliveries: result.related.map(item => item.delivery).filter(Boolean) } : {}), captured_at: result.captured_at, platform: result.platform, route: result.route, browser_opened: result.browser_opened, status: result.status, layout_fidelity: result.layout_fidelity, offline: result.offline, elapsed_ms: result.elapsed_ms, screenshot_scope: result.screenshot_scope, stop_reason: result.stop_reason, completeness: result.completeness, limitations: result.limitations, files });
    // A continued archive whose title changed leaves its previous HTML behind: drop it (inside the archive, or in the old delivery folder).
    if (priorContent?.primary_file && priorContent.primary_file !== result.primary_file) {
      const previousHtml = run.legacyOutput ? path.join(run.legacyOutput, priorContent.primary_file) : file(priorContent.primary_file);
      await fs.unlink(previousHtml).catch((error) => { if (error.code !== 'ENOENT') throw error; });
    }
    try { if (!options.deferSummary) await recordReference(run, result); }
    catch (error) { result.limitations.push(`爬取总结生成失败：${error.message}`); }
    try { await recordExperience({ platform: result.platform, extractor_version: EXTRACTOR_VERSION, canonical_url: result.canonical_url, requested_url: result.requested_url, validated_url: result.url_check?.valid_content ? result.resolved_url : undefined, entry_method: result.url_check?.entry_method, query: result.query, status: result.status, stop_reason: result.stop_reason, chars: result.completeness.chars, folder: run.folder, lesson: result.limitations.join('; '), route: result.route }); }
    catch (error) { console.error(`[luz-crawl] Experience save failed: ${error.message}`); }
    return { folder: run.folder, html_file: htmlFile, status: result.status, stop_reason: result.stop_reason, browser_opened: result.browser_opened, resolved_url: result.resolved_url, url_check: result.url_check, elapsed_ms: result.elapsed_ms, offline: result.offline, search_action: result.search_action, login_notice: result.login_notice, completeness: result.completeness, post: result.post || null, comments: result.comments || [], comments_coverage: result.comments_coverage, limitations: result.limitations, execution: result.execution, requires_user: result.requires_user, cooldown_evidence: result.cooldown_evidence, ...(result.cooldown_evidence ? { handover_url: result.cooldown_evidence.url } : {}), ...(result.error ? { error: result.error, failure: result.failure } : {}) };
  } finally { await run.release(); }
}
