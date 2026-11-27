// M2b: literature metadata -> the board's eight fields.
// Run: node test-meta.mjs   (offline; local fake Crossref/OpenAlex)
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

const M = await import('./lib/meta.mjs');

// A real Crossref work, trimmed to the members fieldsFromCrossref reads.
const CROSSREF = {
  status: 'ok',
  message: {
    DOI: '10.1080/10408398.2024.2448768',
    type: 'journal-article',
    title: ['Exploring the health benefits of food bioactive compounds from a perspective of NLRP3 inflammasome'],
    'container-title': ['Critical Reviews in Food Science and Nutrition'],
    publisher: 'Informa UK Limited',
    author: [
      { given: 'Wei', family: 'Zhang' },
      { given: 'Li', family: 'Chen' },
    ],
    volume: '64',
    issue: '12',
    page: '3456-3478',
    issued: { 'date-parts': [[2024, 5, 1]] },
    URL: 'https://doi.org/10.1080/10408398.2024.2448768',
  },
};

const OPENALEX = {
  doi: 'https://doi.org/10.1080/10408398.2024.2448768',
  type: 'article',
  title: 'Exploring the health benefits of food bioactive compounds',
  publication_year: 2024,
  biblio: { volume: '64', issue: '12', first_page: '3456', last_page: '3478' },
  authorships: [{ author: { display_name: 'Wei Zhang' } }, { author: { display_name: 'Li Chen' } }],
  primary_location: { source: { display_name: 'Critical Reviews in Food Science and Nutrition', host_organization_name: 'Elsevier' } },
};

// A publisher landing page: the DOI only appears in the citation_* meta tags.
// Elsevier's unauthenticated PII endpoint: only coredata.prism:doi carries the
// DOI; the structured authors/volume come from Crossref afterwards.
const PII = 'S1359645426010724';
const PII_DOI = '10.1016/j.actamat.2026.122975';
const ELSEVIER_RESPONSE = {
  'full-text-retrieval-response': {
    coredata: {
      'prism:doi': PII_DOI,
      'dc:identifier': 'doi:' + PII_DOI,
      pii: 'S1359-6454(26)01072-4',
      'dc:title': 'Carbon diffusion drives post-solidification BCC/FCC interface migration',
    },
  },
};
const PII_CROSSREF = {
  status: 'ok',
  message: {
    DOI: PII_DOI,
    type: 'journal-article',
    title: ['Carbon diffusion drives post-solidification BCC/FCC interface migration'],
    'container-title': ['Acta Materialia'],
    publisher: 'Elsevier BV',
    author: [{ given: 'Siyuan', family: 'Wei' }, { given: 'Jinliang', family: 'Du' }],
    volume: '323',
    page: '122975',
    issued: { 'date-parts': [[2026, 11, 1]] },
  },
};

const LANDING = '<html><head>'
  + '<meta name="citation_doi" content="10.1016/j.foodchem.2023.135001">'
  + '<meta name="citation_title" content="A landing page paper">'
  + '<meta name="citation_journal_title" content="Food Chemistry">'
  + '<meta name="citation_publication_date" content="2023/07/15">'
  + '<meta name="citation_volume" content="410">'
  + '<meta name="citation_firstpage" content="135001">'
  + '<meta name="citation_author" content="Ana Silva">'
  + '<meta name="citation_author" content="Bo Li">'
  + '<meta name="citation_publisher" content="Elsevier BV">'
  + '</head><body>x</body></html>';

let hits = { crossref: 0, landing: 0, openalex: 0, search: 0 };
let crossrefStatus = 200;
let crossrefBody = CROSSREF;
const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const send = (code, obj) => {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
    res.end(typeof obj === 'string' ? obj : JSON.stringify(obj));
  };
  if (url.pathname.startsWith('/works/')) {
    // A DOI nobody has: both providers must miss, or the fixture tests nothing.
    if (url.pathname.includes('10.9999')) return send(404, { status: 'error' });
    if (url.pathname.includes('doi.org/')) {
      hits.openalex += 1;
      return send(200, OPENALEX);
    }
    hits.crossref += 1;
    if (crossrefStatus !== 200) return send(crossrefStatus, { status: 'error' });
    return send(200, crossrefBody);
  }
  if (url.pathname === '/works') {
    hits.search += 1;
    return send(200, { message: { items: [CROSSREF.message] } });
  }
  if (url.pathname === '/elsevier/content/article/pii/' + PII) {
    hits.elsevier = (hits.elsevier || 0) + 1;
    const send = (code, obj) => {
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(obj));
    };
    return send(200, ELSEVIER_RESPONSE);
  }
  if (url.pathname === '/piicr/works/' + encodeURIComponent(PII_DOI)) {
    hits.piicr = (hits.piicr || 0) + 1;
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify(PII_CROSSREF));
  }
  if (url.pathname === '/landing') {
    hits.landing += 1;
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    return res.end(LANDING);
  }
  send(404, { status: 'error' });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = 'http://127.0.0.1:' + server.address().port;
const opts = { crossrefBase: base, openalexBase: base };

try {
  // ── a DOI is recognised in every shape the user might paste ────────────
  {
    for (const raw of [
      '10.1080/10408398.2024.2448768',
      'https://doi.org/10.1080/10408398.2024.2448768',
      'http://dx.doi.org/10.1080/10408398.2024.2448768',
      'doi: 10.1080/10408398.2024.2448768.',
      '见 10.1080/10408398.2024.2448768 这篇',
    ]) {
      assert.equal(M.extractDoi(raw), '10.1080/10408398.2024.2448768', 'extracts the DOI from: ' + raw);
    }
    assert.equal(M.extractDoi('没有 DOI 的一句话'), null);
  }

  // ── Crossref fields land in the form's exact slots ─────────────────────
  {
    const f = M.fieldsFromCrossref(CROSSREF.message);
    assert.equal(f.category, '369', 'a journal article is 期刊论文');
    assert.equal(f.authors, 'Wei Zhang, Li Chen');
    assert.match(f.title, /NLRP3 inflammasome/);
    assert.equal(f.journal, 'Critical Reviews in Food Science and Nutrition');
    assert.equal(f.year, '2024');
    assert.equal(f.volumePages, '64(12), 3456-3478', 'volume(issue), pages');
    assert.equal(f.doi, '10.1080/10408398.2024.2448768');
    assert.equal(f.fulltext, 'https://doi.org/10.1080/10408398.2024.2448768');
    assert.equal(f.database, 'Informaworld', 'Taylor & Francis maps to Informaworld');
  }

  // ── category and database are values the live select really offers ─────
  {
    assert.equal(M.categoryFor('dissertation', ''), '371');
    assert.equal(M.categoryFor('proceedings-article', ''), '370');
    assert.equal(M.categoryFor('journal-article', ''), '369');
    assert.equal(M.categoryFor('', ''), '372');
    for (const value of [
      M.categoryFor('journal-article', ''),
      M.categoryFor('proceedings-article', ''),
      M.categoryFor('dissertation', ''),
      M.categoryFor('', ''),
    ]) {
      assert.ok(M.CATEGORY && typeof M.CATEGORY === 'object');
      assert.ok(Object.values(M.CATEGORY).includes(value));
    }
    assert.equal(M.databaseFor('American Chemical Society', ''), 'ACS');
    assert.equal(M.databaseFor('Springer Nature', ''), 'SpringerLink');
    assert.equal(M.databaseFor('中国知网', ''), '中国知网CNKI');
    assert.equal(M.databaseFor('', '某中文期刊'), '其它中文期刊', 'a Chinese title with no known publisher');
    assert.equal(M.databaseFor('', 'Some Journal'), '其它外文期刊');
    // Every value it can return must be a label the live dropdown really has.
    for (const value of [
      M.databaseFor('Elsevier', ''),
      M.databaseFor('Wiley-Blackwell', ''),
      M.databaseFor('IEEE', ''),
      M.databaseFor('', '某中文期刊'),
      M.databaseFor('', 'Some Journal'),
    ]) {
      assert.ok(M.DATABASES.includes(value), 'not a live dropdown value: ' + value);
    }
  }

  // ── the landing page's citation_* meta is a full fallback ──────────────
  {
    const found = M.fieldsFromCitationMeta(LANDING);
    assert.ok(found, 'a page with citation meta is read');
    assert.equal(found.doi, '10.1016/j.foodchem.2023.135001');
    assert.equal(found.fields.authors, 'Ana Silva, Bo Li');
    assert.equal(found.fields.journal, 'Food Chemistry');
    assert.equal(found.fields.year, '2023');
    assert.equal(found.fields.volumePages, '410, 135001');
    assert.equal(found.fields.database, 'ScienceDirect(Elsevier)(Cell Press)');
    assert.equal(M.fieldsFromCitationMeta('<html><body>没有元信息</body></html>'), null);
  }

  // ── lookupWork: DOI -> Crossref ────────────────────────────────────────
  {
    hits = { crossref: 0, landing: 0, openalex: 0, search: 0 };
    const r = await M.lookupWork('10.1080/10408398.2024.2448768', opts);
    assert.equal(r.ok, true);
    assert.equal(r.source, 'crossref');
    assert.equal(r.fields.title.length > 10, true);
    assert.equal(hits.landing, 0, 'no page is fetched when the DOI resolves');
    assert.equal(hits.search, 0, 'no search when the DOI resolves');
  }

  // ── lookupWork: Crossref miss falls through to OpenAlex ────────────────
  {
    hits = { crossref: 0, landing: 0, openalex: 0, search: 0 };
    crossrefStatus = 404;
    try {
      const r = await M.lookupWork('10.1080/10408398.2024.2448768', opts);
      assert.equal(r.ok, true);
      assert.equal(r.source, 'openalex', 'a Crossref miss still resolves through OpenAlex');
      assert.equal(r.fields.journal, 'Critical Reviews in Food Science and Nutrition');
      assert.equal(hits.openalex, 1);
    } finally {
      crossrefStatus = 200;
    }
  }

  // ── lookupWork: a landing page gives up its DOI ────────────────────────
  {
    hits = { crossref: 0, landing: 0, openalex: 0, search: 0 };
    const r = await M.lookupWork(base + '/landing', opts);
    assert.equal(r.ok, true);
    assert.equal(hits.landing, 1, 'the landing page is read once');
    assert.equal(r.source, 'crossref', 'the DOI found in the meta is then resolved properly');
  }

  // ── lookupWork: a bare title searches Crossref ─────────────────────────
  {
    hits = { crossref: 0, landing: 0, openalex: 0, search: 0 };
    const r = await M.lookupWork('Exploring the health benefits of food bioactive compounds', opts);
    assert.equal(r.ok, true);
    assert.equal(hits.search, 1);
    assert.match(r.message, /核对/, 'a title search says the match must be checked');
  }

  // ── a ScienceDirect URL with no citation meta falls back to its PII ────
  {
    hits = { crossref: 0, landing: 0, openalex: 0, search: 0, elsevier: 0, piicr: 0 };
    const r = await M.lookupWork('https://www.sciencedirect.com/science/article/abs/pii/' + PII, {
      ...opts,
      elsevierBase: base + '/elsevier',
      crossrefBase: base + '/piicr',
      fetchPage: async () => ({ status: 403, html: '<html><body>Access denied</body></html>' }),
    });
    assert.equal(r.ok, true, 'a 403 ScienceDirect page is still resolvable through its PII');
    assert.match(r.source, /elsevier/, 'the PII lookup is what resolved it');
    assert.equal(r.fields.doi, PII_DOI);
    assert.equal(r.fields.journal, 'Acta Materialia');
    assert.equal(r.fields.authors, 'Siyuan Wei, Jinliang Du');
    assert.equal(hits.elsevier, 1, 'the Elsevier endpoint is called once');
    assert.equal(hits.piicr, 1, 'Crossref is called once to fill the fields');
  }

  // ── a bare PII pasted without a URL resolves the same way ──────────────
  {
    assert.equal(M.extractPii(PII), PII);
    assert.equal(M.extractPii('https://www.sciencedirect.com/science/article/pii/' + PII.toLowerCase()), PII);
    const r = await M.lookupWork(PII, {
      ...opts,
      elsevierBase: base + '/elsevier',
      crossrefBase: base + '/piicr',
    });
    assert.equal(r.ok, true, 'a bare PII is resolved without a link');
    assert.equal(r.fields.doi, PII_DOI);
  }

  // ── lookupWork: nothing found is a plain failure, not an exception ─────
  {
    hits = { crossref: 0, landing: 0, openalex: 0, search: 0 };
    const r = await M.lookupWork('', opts);
    assert.equal(r.ok, false);
    const bad = await M.lookupWork('10.9999/does-not-exist-at-all', { ...opts, openalexBase: base + '/nothing' });
    assert.equal(bad.ok, false, 'a DOI nobody has is a failure, not a throw');
    assert.equal(typeof bad.message, 'string');
  }
} finally {
  await new Promise((r) => server.close(r));
}

console.log('ok test-meta');
