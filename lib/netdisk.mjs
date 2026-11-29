/**
 * dsh-muchong — pan.baidu.com shared-link delivery.
 *
 * No third-party dependencies. Only node: builtins plus the plugin's own
 * request() transport. Credentials are NEVER logged or echoed: they are read
 * from bduss.key (three lines: BDUSS, STOKEN, BAIDUID) inside the private
 * data directory, the same directory that holds cookie.key.
 *
 * Protocol (mirrors the browser's logged-in flow, no captcha bypass):
 *   GET  /s/<token>            -> 302 /share/init -> page with shareid + share_uk
 *   POST /share/verify?surl=<token without leading 1>   pwd=<code> -> randsk + BDCLND
 *   GET  /share/list?shareid=..&uk=<share_uk>           -> fs_id / size / path
 *   GET  /share/tplconfig?surl=<token>                  -> sign / timestamp
 *   POST /api/sharedownload?clienttype=0&sign=..        -> dlink
 *   GET  <dlink> with Range: bytes=a-b                  -> 206 chunk
 *
 * A dlink fetched without a Range header returns 403 error_code 31360
 * ("expire time out error") on the current web client — every chunk therefore
 * carries Range, and full files are reassembled from 1 MB serial chunks.
 */
import { readFile, mkdir, access, writeFile } from 'node:fs/promises';
import { join, basename } from 'node:path';
import { request } from './http.mjs';
import { readState, writeState, resolveDataDir, loadBaiduCredentials as loadStoredBaiduCredentials } from './store.mjs';
import { lookupWork } from './meta.mjs';

const DEFAULT_BASE = 'https://pan.baidu.com';
const DEFAULT_CHUNK = 1024 * 1024;
const UA_LOGSTATISTIC = 'LogStatistic/1.0 (Linux; U; Android 9; zh-CN; ONEPLUS A6010 Build/PKQ1)';

function fail(status, message) {
  return { ok: false, status, message };
}

/** Recognise a pan.baidu.com share link and its 提取码 inside arbitrary reply text. */
export function parseBaiduLink(text) {
  const s = String(text || '');
  const m = /https?:\/\/pan\.baidu\.com\/s\/(1?[A-Za-z0-9_-]+)(?:\?pwd=([A-Za-z0-9]+))?/i.exec(s);
  if (!m) return null;
  const raw = m[1];
  const surl = raw.startsWith('1') ? raw.slice(1) : raw;
  if (!surl) return null;
  let code = m[2] || '';
  if (!code) {
    const cm = /(?:提取码|密码|pwd)[^A-Za-z0-9]{0,4}([A-Za-z0-9]{4})/i.exec(s);
    code = cm ? cm[1] : '';
  }
  return { surl, code, fullToken: raw };
}

/** Read credentials from the private key file. Values are never echoed. */
export async function loadBaiduCredentials(dir, credPath) {
  // The panel writes an encrypted bduss.bin; prefer it over the legacy
  // plaintext file so users no longer have to hand-edit three lines.
  const stored = await loadStoredBaiduCredentials(dir);
  if (stored && stored.BDUSS && stored.STOKEN) return stored;
  const file = credPath || join(resolveDataDir(dir), 'bduss.key');
  let raw;
  try {
    raw = await readFile(file, 'utf8');
  } catch {
    return null;
  }
  const lines = raw.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  if (lines.length < 2) return null;
  return { BDUSS: lines[0], STOKEN: lines[1], BAIDUID: lines[2] || '' };
}

function cookieOf(creds, extra) {
  const parts = ['BDUSS=' + creds.BDUSS, 'STOKEN=' + creds.STOKEN];
  if (creds.BAIDUID) parts.push('BAIDUID=' + creds.BAIDUID);
  if (extra) parts.push(extra);
  return parts.join('; ');
}

function jsonOf(res) {
  try {
    return JSON.parse(res.body.toString('utf8'));
  } catch {
    return {};
  }
}

function endpoint(apiBase, pathname) {
  return new URL(pathname, apiBase).toString();
}

const ILLEGAL_NAME_RE = /[\\/:*?"<>|\x00-\x1f\x7f]/g;
const MAX_NAME_BYTES = 230;

function surnameOf(authors) {
  const s = String(authors || '').trim();
  if (!s) return '';
  if (s.includes(',')) return s.split(',')[0].trim();
  const parts = s.split(/\s+/);
  return parts[parts.length - 1] || '';
}

function safeStem(text) {
  let s = String(text || '').replace(ILLEGAL_NAME_RE, ' ').replace(/\s+/g, ' ').trim();
  while (Buffer.byteLength(s, 'utf8') > MAX_NAME_BYTES && s.length) s = s.slice(0, -1);
  return s.replace(/\s+$/, '');
}

/** PII such as S1359645426010724 inside a ScienceDirect share filename. */
export function piiFromName(name) {
  const m = /(?:^|[^A-Z0-9])(S\d{16,})(?:[^A-Z0-9]|$)/.exec(String(name || ''));
  return m ? m[1] : '';
}

/**
 * dsh-scihub style: `Wei (2027) Carbon diffusion drives ...pdf`.
 * Falls back to a cleaned share name when no usable metadata is available.
 */
export function friendlyFileName(shareName, fields) {
  const fallback = basename(String(shareName || 'file.pdf')).replace(/[^A-Za-z0-9._一-龥 ()+-]/g, '_') || 'file.pdf';
  const f = fields || {};
  const author = surnameOf(f.authors ? String(f.authors).split(',')[0] : '');
  const year = /^\d{4}$/.test(String(f.year || '')) ? String(f.year) : '';
  const title = String(f.title || '').trim();
  if (!author && !year && !title) return fallback;
  const extMatch = /\.[A-Za-z0-9]+$/.exec(fallback);
  const ext = extMatch ? extMatch[0] : '.pdf';
  const core = [year ? '(' + year + ')' : '', title].filter(Boolean).join(' ');
  const stem = safeStem([author, core].filter(Boolean).join(' '));
  return (stem || 'file') + ext;
}

/** Extract shareid and the SHARER's uk from an /share/init landing page. */
export function parseSharePage(html) {
  const s = String(html || '');
  const sid = /shareid\s*[:=]\s*["']?(\d{6,})["']?/.exec(s);
  const suk = /share_uk\s*[:=]\s*["']?(\d{6,})["']?/.exec(s);
  return { shareid: sid ? sid[1] : '', share_uk: suk ? suk[1] : '' };
}

async function writeUniqueFile(outDir, name, bytes) {
  await mkdir(outDir, { recursive: true });
  const clean = basename(String(name || 'file.pdf')).replace(ILLEGAL_NAME_RE, '_').replace(/^\s+|\s+$/g, '') || 'file.pdf';
  const dot = clean.lastIndexOf('.');
  const stem = dot > 0 ? clean.slice(0, dot) : clean;
  const ext = dot > 0 ? clean.slice(dot) : '';
  for (let n = 1; n < 1000; n += 1) {
    const candidate = join(outDir, n === 1 ? clean : stem + ' (' + n + ')' + ext);
    try {
      await access(candidate);
      continue;
    } catch {
      await writeFile(candidate, bytes, { flag: 'wx' });
      return candidate;
    }
  }
  throw new Error('无法为网盘文件生成不重名的文件名');
}

/**
 * Download one pan.baidu.com share link into outDir.
 * @returns {Promise<{ok:boolean,status:string,files:Array,message:string}>}
 */
export async function downloadBaiduLink(dir, link, opts = {}) {
  const parsed = parseBaiduLink(link);
  if (!parsed) return fail('invalid_link', '没有识别到百度网盘分享链接');

  const creds = opts.credentials || await loadBaiduCredentials(dir, opts.credPath);
  if (!creds || !creds.BDUSS || !creds.STOKEN) {
    return fail('not_configured', '未找到百度网盘登录凭据：请在数据目录的 bduss.key 中写入 BDUSS、STOKEN 两行；不会在对话中传递凭据。');
  }

  const apiBase = opts.apiBase || DEFAULT_BASE;
  const chunkSize = Number.isFinite(opts.chunkSize) && opts.chunkSize > 0 ? opts.chunkSize : DEFAULT_CHUNK;
  const outDir = opts.outDir || join(process.cwd(), 'muchong');
  const ledgerKey = 'netdisk:' + parsed.surl;

  // Idempotency: a landed file is never fetched twice.
  const state = await readState(dir);
  const downloaded = Array.isArray(state.downloaded) ? state.downloaded : [];
  if (downloaded.some((d) => d && d.aid === ledgerKey && d.path)) {
    return { ok: true, status: 'already_downloaded', files: [], message: '这份网盘文件已下载过，不重复下载：' + ledgerKey };
  }

  const cookie = cookieOf(creds);
  const t = String(Date.now());
  let res;

  // 1) landing page -> shareid + sharer's uk
  try {
    res = await request(endpoint(apiBase, '/s/' + parsed.fullToken), {
      cookie, timeoutMs: 60000, maxBytes: 8 * 1024 * 1024,
      headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36' },
    });
  } catch (err) {
    return fail('network', '打开网盘分享页失败：' + (err && err.message ? err.message : String(err)));
  }
  const share = parseSharePage(res.body.toString('utf8'));
  if (!share.shareid || !share.share_uk) {
    return fail('site_changed', '分享页里没有找到 shareid / share_uk：百度页面结构可能已变更');
  }

  // 2) verify the extraction code
  let randsk = '', bdclnd = '';
  try {
    res = await request(endpoint(apiBase, '/share/verify?surl=' + encodeURIComponent(parsed.surl)
      + '&t=' + t + '&channel=chunlei&web=1&app_id=250528&clienttype=0'), {
      method: 'POST', cookie, timeoutMs: 60000,
      headers: { 'user-agent': 'Mozilla/5.0', referer: endpoint(apiBase, '/s/' + parsed.fullToken) },
      body: 'pwd=' + encodeURIComponent(parsed.code) + '&vcode=&vcode_str=',
    });
  } catch (err) {
    return fail('network', '网盘提取码校验请求失败：' + (err && err.message ? err.message : String(err)));
  }
  const verified = jsonOf(res);
  if (verified.errno !== 0) {
    return fail('failed', '网盘提取码校验失败（errno ' + verified.errno + '）：请确认链接与提取码是否正确、是否过期');
  }
  randsk = String(verified.randsk || '');
  const setCookie = res.headers && res.headers['set-cookie'];
  const cookies = Array.isArray(setCookie) ? setCookie : (setCookie ? [setCookie] : []);
  for (const c of cookies) {
    const m = /(?:^|;\s*)BDCLND=([^;]+)/.exec(c);
    if (m) bdclnd = m[1];
  }
  const authCookie = cookieOf(creds, bdclnd ? 'BDCLND=' + bdclnd : '');

  // 3) file list
  try {
    res = await request(endpoint(apiBase, '/share/list?app_id=250528&channel=chunlei&clienttype=0'
      + '&desc=0&num=100&order=name&page=1&root=1&shareid=' + encodeURIComponent(share.shareid)
      + '&showempty=0&uk=' + encodeURIComponent(share.share_uk) + '&web=1'), {
      cookie: authCookie, timeoutMs: 60000, headers: { 'user-agent': 'Mozilla/5.0' },
    });
  } catch (err) {
    return fail('network', '获取网盘文件列表失败：' + (err && err.message ? err.message : String(err)));
  }
  const listed = jsonOf(res);
  if (listed.errno !== 0 || !Array.isArray(listed.list) || listed.list.length === 0) {
    return fail('failed', '网盘文件列表为空或返回错误（errno ' + listed.errno + '）');
  }
  const candidates = listed.list.filter((f) => String(f.isdir) === '0');
  const file = candidates[0] || listed.list[0];
  const fsId = String(file.fs_id || '');
  const total = Number(file.size || 0);
  if (!fsId || !Number.isFinite(total) || total <= 0) {
    return fail('site_changed', '文件列表缺少 fs_id 或文件大小');
  }

  // 4) sign + timestamp
  try {
    res = await request(endpoint(apiBase, '/share/tplconfig?surl=' + encodeURIComponent(parsed.fullToken)
      + '&fields=sign,timestamp&channel=chunlei&web=1&app_id=250528&clienttype=0'), {
      cookie: authCookie, timeoutMs: 60000, headers: { 'user-agent': 'Mozilla/5.0' },
    });
  } catch (err) {
    return fail('network', '获取下载签名失败：' + (err && err.message ? err.message : String(err)));
  }
  const cfg = jsonOf(res);
  // Real pan.baidu.com nests sign/timestamp under `data`; the offline fixture
  // deliberately mirrors that shape so a flat-only parser fails in CI.
  const sign = String((cfg.data && cfg.data.sign) || cfg.sign || '');
  const ts = String((cfg.data && cfg.data.timestamp) || cfg.timestamp || '');
  if (cfg.errno !== 0 || !sign || !ts) {
    return fail('site_changed', '下载签名缺失（errno ' + cfg.errno + '）');
  }

  // 5) dlink (clienttype MUST be 0; 1/12 demand a captcha)
  const form = new URLSearchParams({
    encrypt: '0',
    extra: JSON.stringify({ sekey: decodeURIComponent(randsk) }),
    fid_list: '[' + fsId + ']',
    primaryid: share.shareid,
    uk: share.share_uk,
    product: 'share',
    type: 'nolimit',
  }).toString();
  try {
    res = await request(endpoint(apiBase, '/api/sharedownload?app_id=250528&channel=chunlei'
      + '&clienttype=0&sign=' + encodeURIComponent(sign)
      + '&timestamp=' + encodeURIComponent(ts) + '&web=1'), {
      method: 'POST', cookie: authCookie, timeoutMs: 60000, body: form,
      headers: { 'user-agent': 'Mozilla/5.0', referer: endpoint(apiBase, '/s/' + parsed.fullToken) },
    });
  } catch (err) {
    return fail('network', '获取下载地址失败：' + (err && err.message ? err.message : String(err)));
  }
  const dl = jsonOf(res);
  if (dl.errno !== 0 || !Array.isArray(dl.list) || !dl.list[0] || !dl.list[0].dlink) {
    return fail('failed', '下载地址获取失败（errno ' + dl.errno + '）');
  }
  const dlink = dl.list[0].dlink;

  // 6) serial 1 MB ranged chunks; a plain GET returns 403 31360.
  const parts = [];
  for (let start = 0; start < total; start += chunkSize) {
    const end = Math.min(start + chunkSize, total) - 1;
    let chunk;
    try {
      chunk = await request(dlink, {
        cookie: 'BDUSS=' + creds.BDUSS + '; STOKEN=' + creds.STOKEN,
        timeoutMs: 180000, maxBytes: chunkSize + 4096,
        headers: { 'user-agent': UA_LOGSTATISTIC, range: 'bytes=' + start + '-' + end },
      });
    } catch (err) {
      return fail('network', '下载分块 ' + start + '-' + end + ' 失败：' + (err && err.message ? err.message : String(err)));
    }
    if (chunk.status !== 206 && chunk.status !== 200) {
      let msg = '';
      try { msg = jsonOf(chunk).error_msg || ''; } catch {}
      return fail('failed', '下载地址已失效（HTTP ' + chunk.status + (msg ? '：' + msg : '') + '），请到网页重新生成分享链接');
    }
    if (chunk.body.length !== end - start + 1) {
      return fail('network', '分块长度不符：期望 ' + (end - start + 1) + ' 字节，实得 ' + chunk.body.length);
    }
    parts.push(chunk.body);
  }
  const bytes = Buffer.concat(parts, total);
  const shareName = String(file.path || file.filename || 'file.pdf').split('/').pop() || 'file.pdf';
  let name = shareName;
  const doLookup = typeof opts.lookup === 'function' ? opts.lookup : lookupWork;
  const pii = piiFromName(shareName);
  if (pii && doLookup) {
    try {
      const work = await doLookup(pii);
      if (work && work.ok && work.fields) name = friendlyFileName(shareName, work.fields);
    } catch {
      // Metadata lookup is best-effort; keep the original share name.
    }
  }
  const path = await writeUniqueFile(outDir, name, bytes);
  await writeState(dir, {
    downloaded: [...downloaded, { tid: opts.tid || null, aid: ledgerKey, path, name: basename(path), bytes: total, at: Date.now() }],
  });
  return {
    ok: true, status: 'downloaded',
    files: [{ aid: ledgerKey, path, bytes: total, name: basename(path) }],
    message: '已代下百度网盘文件到 ' + path + '（' + total + ' 字节）',
  };
}
