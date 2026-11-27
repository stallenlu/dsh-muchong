/**
 * M2b — literature metadata for the help post.
 *
 * The board's new-thread form carries eight structured fields (作者 / 文题 /
 * 期刊名 / 年份 / 卷期页 / DOI / 全文链接 / 数据库) plus a category and a
 * reward. Posting only subject+message is a rule-breaking post: the board rules
 * refuse "文献信息不全" threads and the moderators close them, so the fields are
 * resolved here before anything is sent to muchong.
 *
 * Resolution order, cheapest first:
 *   1. the caller already supplied the fields        -> no request at all
 *   2. a DOI in the input                            -> Crossref, then OpenAlex
 *   3. a publisher landing page URL                  -> read its citation_* meta
 *   4. a plain title                                 -> Crossref bibliographic search
 *
 * Everything here is read-only and unauthenticated: the muchong cookie is never
 * attached, so a wrong URL can never leak it.
 */
import { request, decodePage, errorMessage } from './http.mjs';

const CROSSREF_DEFAULT = 'https://api.crossref.org';
const OPENALEX_DEFAULT = 'https://api.openalex.org';
const ELSEVIER_DEFAULT = 'https://api.elsevier.com';
const JSON_ACCEPT = { accept: 'application/json' };

/** The new-thread category select's exact option values (live page, 2026-11-27). */
export const CATEGORY = Object.freeze({
	journal: '369',
	conference: '370',
	thesis: '371',
	other: '372',
});

/**
 * The 数据库 dropdown's exact option values, copied verbatim from the live post
 * page. The form posts the label, not an index, so these strings must match:
 * guessing one would silently fail the field.
 */
export const DATABASES = Object.freeze([
	'ScienceDirect(Elsevier)(Cell Press)',
	'John Wiley+Blackwell',
	'ACS',
	'SpringerLink',
	'RSC英国皇家化学会数据库',
	'Science',
	'Nature',
	'Informaworld',
	'Thieme',
	'EBSCOhost',
	'Scientific',
	'Ingentaconnect',
	'IEEE/IEE数据库',
	'JSTOR西文过刊数据库',
	'ProQuest学位论文全文',
	'Bentham Science Publishers',
	'IOP - Institute of Physics',
	'SPIE国际光学工程学会数字图书馆',
	'中国知网CNKI',
	'万方数据',
	'维普期刊',
	'其它中文期刊',
	'其它外文期刊',
]);

/** Strip a DOI of any URL wrapper and trailing sentence punctuation. */
function cleanDoi(raw) {
	return String(raw || '')
		.trim()
		.replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '')
		.replace(/^doi:\s*/i, '')
		.replace(/[.,;:)\]}>]+$/, '');
}

/** The first DOI in a piece of text, or null. */
export function extractDoi(text) {
	const m = /10\.\d{4,9}\/[^\s"'<>]+/i.exec(String(text || ''));
	return m ? cleanDoi(m[0]) : null;
}

/** The first http(s) URL in a piece of text, or null. */
export function extractUrl(text) {
	const m = /https?:\/\/[^\s"'<>]+/i.exec(String(text || ''));
	return m ? m[0].replace(/[.,;:)\]}>]+$/, '') : null;
}

/**
 * A ScienceDirect PII (e.g. S1359645426010724) from a link or bare text.
 * ScienceDirect's own page answers 403 to a plain HTTP client, so the PII is
 * the only usable handle on the article. Elsevier's public metadata endpoint
 * accepts it without a key and returns the DOI.
 */
export function extractPii(text) {
	const s = String(text || '');
	const inUrl = /(?:\/pii\/|[?&]pii=)([A-Z]\d{16,})/i.exec(s);
	if (inUrl) return inUrl[1].toUpperCase();
	const bare = /(?:^|[^A-Z0-9])(S\d{16,})(?:[^A-Z0-9]|$)/i.exec(s);
	return bare ? bare[1].toUpperCase() : null;
}

/** Map a publisher name onto the board's database dropdown value. */
export function databaseFor(publisher, journal) {
	const p = String(publisher || '').toLowerCase();
	const j = String(journal || '');
	const rules = [
		[/elsevier/, 'ScienceDirect(Elsevier)(Cell Press)'],
		[/wiley|blackwell/, 'John Wiley+Blackwell'],
		[/american chemical society|\bacs\b/, 'ACS'],
		[/springer/, 'SpringerLink'],
		[/royal society of chemistry|\brsc\b/, 'RSC英国皇家化学会数据库'],
		[/nature portfolio|nature publishing|macmillan/, 'Nature'],
		[/association for the advancement of science|\baaas\b/, 'Science'],
		[/taylor\s*(&|and)\s*francis|informa/, 'Informaworld'],
		[/thieme/, 'Thieme'],
		[/\bieee\b|\biet\b/, 'IEEE/IEE数据库'],
		[/jstor/, 'JSTOR西文过刊数据库'],
		[/proquest/, 'ProQuest学位论文全文'],
		[/bentham/, 'Bentham Science Publishers'],
		[/institute of physics|\biop\b/, 'IOP - Institute of Physics'],
		[/\bspie\b/, 'SPIE国际光学工程学会数字图书馆'],
		[/cnki|知网/, '中国知网CNKI'],
		[/wanfang|万方/, '万方数据'],
		[/cqvip|维普/, '维普期刊'],
	];
	for (const [re, value] of rules) if (re.test(p)) return value;
	if (/[\u4e00-\u9fff]/.test(j || p)) return '其它中文期刊';
	return p || j ? '其它外文期刊' : '';
}

/** Map a Crossref work type (plus what the record actually carries) onto a category. */
export function categoryFor(type, journal) {
	const t = String(type || '').toLowerCase();
	if (t === 'dissertation' || t === 'thesis') return CATEGORY.thesis;
	if (t === 'proceedings-article' || t === 'proceedings') return CATEGORY.conference;
	if (t === 'journal-article' || t === 'article-journal') return CATEGORY.journal;
	return journal ? CATEGORY.journal : CATEGORY.other;
}

/** "12(3), 45-67" from the parts Crossref splits them into. */
function volumePages(volume, issue, page) {
	const head = volume ? String(volume).trim() + (issue ? '(' + String(issue).trim() + ')' : '') : '';
	const tail = page ? String(page).trim() : '';
	return [head, tail].filter(Boolean).join(', ');
}

function datePartsYear(parts) {
	const year = parts && parts[0] && parts[0][0];
	return year ? String(year) : '';
}

/**
 * Crossref's work record -> the board's eight fields. Pure.
 * @param {any} message the "message" member of a Crossref work response
 */
export function fieldsFromCrossref(message) {
	const m = message || {};
	const title = Array.isArray(m.title) ? String(m.title[0] || '').trim() : String(m.title || '').trim();
	const journal = Array.isArray(m['container-title'])
		? String(m['container-title'][0] || '').trim()
		: String(m['container-title'] || '').trim();
	const authors = Array.isArray(m.author)
		? m.author
				.slice(0, 12)
				.map((a) => [a && a.given, a && a.family].filter(Boolean).join(' ').trim())
				.filter(Boolean)
				.join(', ')
		: '';
	const doi = cleanDoi(m.DOI || '');
	const year = datePartsYear(m.issued && m.issued['date-parts']) || datePartsYear(m.created && m.created['date-parts']);
	return {
		category: categoryFor(m.type, journal),
		authors,
		title,
		journal,
		year,
		volumePages: volumePages(m.volume, m.issue, m.page),
		doi,
		fulltext: doi ? 'https://doi.org/' + doi : String(m.URL || ''),
		database: databaseFor(m.publisher, journal),
		note: '',
	};
}

/** OpenAlex's work record -> the board's eight fields. Pure. Fallback for Crossref gaps. */
export function fieldsFromOpenAlex(work) {
	const w = work || {};
	const title = String(w.title || w.display_name || '').trim();
	const source = (w.primary_location && w.primary_location.source) || {};
	const journal = String(source.display_name || '').trim();
	const authors = Array.isArray(w.authorships)
		? w.authorships
				.slice(0, 12)
				.map((a) => (a && a.author && a.author.display_name) || '')
				.filter(Boolean)
				.join(', ')
		: '';
	const doi = cleanDoi(w.doi || '');
	const biblio = w.biblio || {};
	const year = w.publication_year ? String(w.publication_year) : '';
	return {
		category: categoryFor(w.type, journal),
		authors,
		title,
		journal,
		year,
		volumePages: volumePages(biblio.volume, biblio.issue, [biblio.first_page, biblio.last_page].filter(Boolean).join('-')),
		doi,
		fulltext: doi ? 'https://doi.org/' + doi : '',
		database: databaseFor(source.host_organization_name || '', journal),
		note: '',
	};
}

/**
 * Highwire citation_* meta tags, which publisher landing pages carry. This is
 * the only way to learn the DOI of a link that is not itself a doi.org address.
 * @returns {{doi:string, fields:object}|null}
 */
export function fieldsFromCitationMeta(html) {
	const s = String(html || '');
	const meta = (name) => {
		const re = new RegExp(
			'<meta[^>]+(?:name|property)\\s*=\\s*["\']' + name + '["\'][^>]*content\\s*=\\s*["\']([^"\']*)["\']',
			'i',
		);
		const m = re.exec(s);
		return m ? m[1].trim() : '';
	};
	const doi = cleanDoi(meta('citation_doi') || meta('dc.identifier'));
	const title = meta('citation_title') || meta('dc.title');
	const journal = meta('citation_journal_title') || meta('dc.source');
	const year = (meta('citation_publication_date') || meta('citation_date') || meta('dc.date')).match(/\d{4}/);
	const first = meta('citation_firstpage');
	const last = meta('citation_lastpage');
	const authors = [];
	const re = /<meta[^>]+name\s*=\s*["']citation_author["'][^>]*content\s*=\s*["']([^"']*)["']/gi;
	let m;
	while ((m = re.exec(s))) authors.push(m[1].trim());
	if (!doi && !title) return null;
	return {
		doi,
		fields: {
			category: CATEGORY.journal,
			authors: authors.join(', '),
			title,
			journal,
			year: year ? year[0] : '',
			volumePages: volumePages(meta('citation_volume'), meta('citation_issue'), [first, last].filter(Boolean).join('-')),
			doi,
			fulltext: doi ? 'https://doi.org/' + doi : '',
			database: databaseFor(meta('citation_publisher'), journal),
			note: '',
		},
	};
}

async function getJson(url, opts) {
	let res;
	try {
		res = await request(url, { headers: JSON_ACCEPT, timeoutMs: opts.timeoutMs ?? 20000 });
	} catch (err) {
		return { ok: false, status: 'network', message: '查询文献元数据失败（网络）：' + errorMessage(err) };
	}
	if (res.status === 404) return { ok: false, status: 'not_found', message: 'not found' };
	if (res.status < 200 || res.status >= 300) {
		return { ok: false, status: 'network', message: '查询文献元数据失败：服务返回 HTTP ' + res.status };
	}
	try {
		return { ok: true, data: JSON.parse(decodePage(res.body, res.headers)) };
	} catch {
		return { ok: false, status: 'failed', message: '查询文献元数据失败：返回的不是 JSON' };
	}
}

async function crossrefByDoi(doi, opts) {
	const base = opts.crossrefBase || CROSSREF_DEFAULT;
	const got = await getJson(base + '/works/' + encodeURIComponent(doi), opts);
	if (!got.ok) return got;
	const message = got.data && got.data.message;
	if (!message) return { ok: false, status: 'not_found', message: 'Crossref 没有这条记录' };
	return { ok: true, source: 'crossref', fields: fieldsFromCrossref(message) };
}

async function openalexByDoi(doi, opts) {
	const base = opts.openalexBase || OPENALEX_DEFAULT;
	const got = await getJson(base + '/works/https://doi.org/' + encodeURIComponent(doi), opts);
	if (!got.ok) return got;
	return { ok: true, source: 'openalex', fields: fieldsFromOpenAlex(got.data) };
}

/**
 * Elsevier's unauthenticated PII lookup. It returns the DOI in coredata; the
 * rest of the citation is deliberately taken from Crossref, which has the
 * structured author/volume fields this endpoint omits.
 */
async function elsevierDoiByPii(pii, opts) {
	const base = opts.elsevierBase || ELSEVIER_DEFAULT;
	const url = base + '/content/article/pii/' + encodeURIComponent(pii) + '?httpAccept=application/json';
	const got = await getJson(url, opts);
	if (!got.ok) return got;
	const response = got.data && got.data['full-text-retrieval-response'];
	const core = response && response.coredata;
	const doi = core && (core['prism:doi'] || cleanDoi(core['dc:identifier']));
	if (!doi) return { ok: false, status: 'not_found', message: 'Elsevier 没有给出这条 PII 的 DOI' };
	return { ok: true, doi, source: 'elsevier' };
}

/** Resolve a PII end-to-end: Elsevier gives the DOI, Crossref gives the fields. */
async function resolveByPii(pii, opts) {
	const found = await elsevierDoiByPii(pii, opts);
	if (!found.ok) return found;
	const cr = await crossrefByDoi(found.doi, opts);
	if (cr.ok) {
		return {
			ok: true,
			status: 'ok',
			source: 'elsevier+crossref',
			fields: cr.fields,
			message: '已按文章链接里的 PII（' + pii + '）反查 DOI，并从 Crossref 补全文献信息。',
		};
	}
	const oa = await openalexByDoi(found.doi, opts);
	if (oa.ok) {
		return {
			ok: true,
			status: 'ok',
			source: 'elsevier+openalex',
			fields: oa.fields,
			message: '已按 PII（' + pii + '）反查 DOI，并从 OpenAlex 补全文献信息。',
		};
	}
	return { ok: false, status: cr.status, message: 'PII ' + pii + ' 对应的 DOI ' + found.doi + ' 暂无可解析的文献记录：请手动填写作者、文题、期刊。' };
}

async function crossrefByQuery(query, opts) {
	const base = opts.crossrefBase || CROSSREF_DEFAULT;
	const got = await getJson(base + '/works?rows=5&query.bibliographic=' + encodeURIComponent(query), opts);
	if (!got.ok) return got;
	const items = (got.data && got.data.message && got.data.message.items) || [];
	if (!items.length) return { ok: false, status: 'not_found', message: 'Crossref 没有匹配的文献' };
	const first = fieldsFromCrossref(items[0]);
	if (!first.title) return { ok: false, status: 'not_found', message: 'Crossref 没有匹配的文献' };
	return { ok: true, source: 'crossref-search', fields: first, candidates: items.length };
}

/**
 * Resolve a reference — DOI, publisher link, or plain title — into the board's
 * structured fields. Read-only, unauthenticated, and it never throws.
 *
 * @param {string} ref
 * @param {{crossrefBase?:string, openalexBase?:string, fetchPage?:Function, timeoutMs?:number}} [opts]
 * @returns {Promise<{ok:boolean, status:string, source?:string, fields?:object, message:string}>}
 */
export async function lookupWork(ref, opts = {}) {
	const text = String(ref || '').trim();
	if (!text) return { ok: false, status: 'failed', message: '没有给出文献信息：请贴 DOI、文章链接或题名。' };

	const doi = extractDoi(text);
	if (doi) {
		const cr = await crossrefByDoi(doi, opts);
		if (cr.ok) return { ok: true, status: 'ok', source: cr.source, fields: cr.fields, message: '已按 DOI 补全文献信息（Crossref）。' };
		if (cr.status === 'network') return { ok: false, status: 'network', message: cr.message };
		const oa = await openalexByDoi(doi, opts);
		if (oa.ok) return { ok: true, status: 'ok', source: oa.source, fields: oa.fields, message: '已按 DOI 补全文献信息（OpenAlex）。' };
		return { ok: false, status: cr.status, fields: null, message: '没有查到 DOI ' + doi + ' 的文献记录：请核对 DOI，或手动填写作者、文题、期刊。' };
	}

	const url = extractUrl(text);
	if (url) {
		const fetchPage = opts.fetchPage || (async (u) => {
			const res = await request(u, { timeoutMs: opts.timeoutMs ?? 20000 });
			return { status: res.status, html: decodePage(res.body, res.headers) };
		});
		let page;
		try {
			page = await fetchPage(url);
		} catch (err) {
			return { ok: false, status: 'network', message: '打开这个链接失败：' + errorMessage(err) };
		}
		const found = page && page.html ? fieldsFromCitationMeta(page.html) : null;
		if (found && found.doi) {
			const cr = await crossrefByDoi(found.doi, opts);
			if (cr.ok) return { ok: true, status: 'ok', source: cr.source, fields: cr.fields, message: '已从页面读到 DOI 并补全文献信息。' };
		}
		if (found && found.fields && found.fields.title) {
			return { ok: true, status: 'ok', source: 'page-meta', fields: found.fields, message: '已从页面自带的文献元信息补全（未查到 DOI 记录，请核对）。' };
		}
		// ScienceDirect blocks plain HTTP clients (403, no citation meta), but its
		// URL carries a PII — Elsevier's public endpoint turns that into a DOI.
		const pii = extractPii(url);
		if (pii) {
			const byPii = await resolveByPii(pii, opts);
			if (byPii.ok) return byPii;
		}
		return {
			ok: false,
			status: 'not_found',
			message:
				(pii ? 'PII ' + pii + ' 没有查到 DOI；' : '') +
				'这个链接里也没有读到文献元信息：请直接贴 DOI 或题名。',
		};
	}

	const piiText = extractPii(text);
	if (piiText) {
		const byPii = await resolveByPii(piiText, opts);
		if (byPii.ok) return byPii;
	}

	const searched = await crossrefByQuery(text, opts);
	if (searched.ok) {
		return {
			ok: true,
			status: 'ok',
			source: searched.source,
			fields: searched.fields,
			message: '按题名检索到 ' + (searched.candidates || 1) + ' 条 Crossref 记录，取第一条：请核对作者与期刊是否就是你要的那篇。',
		};
	}
	return { ok: false, status: searched.status, message: searched.message + '：请改为贴 DOI 或文章链接。' };
}
