import json, glob, re, unicodedata

FILES = sorted(glob.glob(r'C:\Users\14535\AppData\Local\Temp\orcid_works\*.json'))
ORCID = '0000-0003-3860-1939'
OUT = r'c:\code\data-search\Chunxiang_Gu_ORCID.bib'

TYPE_MAP = {
    'journal-article': 'article',
    'conference-paper': 'inproceedings',
    'conference-abstract': 'inproceedings',
    'book': 'book',
    'book-chapter': 'incollection',
    'report': 'techreport',
    'thesis': 'phdthesis',
    'preprint': 'misc',
    'other': 'misc',
}


def gyear(d):
    pd = d.get('publication-date') or {}
    return (pd.get('year') or {}).get('value')


_HYPHENS = {0x2010, 0x2011, 0x2012, 0x2013, 0x2014, 0x2015, 0x2212, 0xFE63, 0xFF0D}


def clean_text(s):
    # Normalise fullwidth/hyphen-style punctuation to ASCII (the ORCID source
    # record contains e.g. U+2010 hyphens, U+FF1A fullwidth colon, U+FF0C
    # fullwidth comma from corrupted text), then drop stray control chars.
    s = unicodedata.normalize('NFKC', s)
    s = ''.join('-' if ord(c) in _HYPHENS else c for c in s)
    s = ''.join(c for c in s if c.isprintable() or c in '\t')
    # Insert a missing space after punctuation that runs straight into a word
    # (an artifact of the corrupted source record).
    s = re.sub(r'([:,;])(?=\S)', r'\1 ', s)
    return s


def gtitle(d):
    return clean_text((((d.get('title') or {}).get('title')) or {}).get('value', '')).strip()


def gjournal(d):
    return clean_text((d.get('journal-title') or {}).get('value') or '').strip()


def gauthors(d):
    out = []
    c = d.get('contributors') or {}
    for con in c.get('contributor') or []:
        name = ((con.get('credit-name') or {}).get('value') or '').strip()
        if not name:
            continue
        # Some ORCID records cram the whole author list into one credit-name
        # joined by ' AND '. Split it so each author is separate.
        parts = [p.strip() for p in re.split(r'\s+\band\b\s+|(?<=\S)\s+AND\s+', name, flags=re.I)]
        parts = [p for p in parts if p]
        out.extend(parts if parts else [name])
    return out


def gids(d):
    for eid in ((d.get('external-ids') or {}).get('external-id')) or []:
        if eid.get('external-id-type') == 'doi':
            return (eid.get('external-id-value') or '').strip()
    return None


def gurl(d):
    u = d.get('url')
    return u.get('value') if isinstance(u, dict) else None


def parse_embedded(d):
    cit = d.get('citation') or {}
    val = cit.get('citation-value') if cit.get('citation-type') == 'bibtex' else None
    res = {'authors': None, 'year': None}
    if not val:
        return res
    m = re.search(r'author=\{(.*?)\}\s*[,}]', val)
    if m:
        parts = [a.strip() for a in re.split(r'\bAND\b', m.group(1), flags=re.I) if a.strip()]
        res['authors'] = parts
    m2 = re.search(r'year=\{(\d{4})\}', val)
    if m2:
        res['year'] = m2.group(1)
    return res


def last_name(full):
    full = full.strip()
    if ',' in full:
        return full.split(',')[0].strip()
    toks = full.split()
    return toks[-1] if toks else full


def fmt_author(full):
    full = full.strip()
    if ',' in full:
        return full
    toks = full.split()
    if len(toks) == 1:
        return toks[0]
    return toks[-1] + ', ' + ' '.join(toks[:-1])


def cite_key(authors, year, title, used):
    ln = last_name(authors[0]).lower() if authors else 'anon'
    ln = re.sub(r'[^a-z]', '', ln) or 'anon'
    yr = year or 'nd'
    words = re.findall(r'[A-Za-z0-9]+', title or '')
    stop = {'a', 'an', 'the', 'of', 'on', 'for', 'and', 'to', 'in', 'with'}
    cand = [w.lower() for w in words if w.lower() not in stop]
    first = cand[0] if cand else (words[0].lower() if words else 'ref')
    first = re.sub(r'[^a-z0-9]', '', first) or 'ref'
    base = ln + yr + first
    key = base
    n = 2
    while key in used:
        key = base + chr(96 + n)
        n += 1
    used.add(key)
    return key


def esc(s):
    if s is None:
        return ''
    s = str(s)
    s = s.replace('\\', r'\textbackslash{}')
    s = s.replace('&', r'\&').replace('%', r'\%').replace('$', r'\$')
    s = s.replace('#', r'\#').replace('_', r'\_').replace('{', r'\{').replace('}', r'\}')
    return s


entries = []
for f in FILES:
    with open(f, encoding='utf-8') as fh:
        d = json.load(fh)
    emb = parse_embedded(d)
    entries.append({
        'put-code': d.get('put-code'),
        'title': gtitle(d),
        'year': gyear(d) or emb['year'],
        'authors': gauthors(d) or emb['authors'] or [],
        'journal': gjournal(d),
        'doi': gids(d),
        'url': gurl(d),
        'type': d.get('type') or 'other',
        'bibtype': TYPE_MAP.get(d.get('type') or 'other', 'misc'),
    })


def sortkey(e):
    y = e['year']
    return (0, -int(y), e['title'].lower()) if (y and str(y).isdigit()) else (1, 0, e['title'].lower())


# Deduplicate by (normalized title, year). When the same paper appears more
# than once in the ORCID record, keep the most complete version.
def norm_title(t):
    return re.sub(r'[^a-z0-9]', '', (t or '').lower())


def best_of(a, b):
    # Prefer more authors; then has journal; then a concrete work type.
    type_rank = {'journal-article': 0, 'conference-paper': 1, 'book': 2,
                 'book-chapter': 3, 'report': 4, 'thesis': 5, 'preprint': 6, 'other': 7}
    score = lambda e: (len(e['authors']), bool(e['journal']), -type_rank.get(e['type'], 9))
    return a if score(a) >= score(b) else b


deduped = {}
for e in entries:
    k = (norm_title(e['title']), e['year'])
    if k not in deduped:
        deduped[k] = e
    else:
        deduped[k] = best_of(deduped[k], e)
entries = sorted(deduped.values(), key=sortkey)

used = set()
lines = []
lines.append('%% Auto-generated from ORCID %s (Chunxiang Gu)' % ORCID)
lines.append('%% Generated via ORCID public API v3.0. Total works: %d' % len(entries))
lines.append('')
for e in entries:
    key = cite_key(e['authors'], e['year'], e['title'], used)
    e['key'] = key
    flds = []
    if e['authors']:
        au = ' and '.join(fmt_author(a) for a in e['authors'])
        flds.append('  author    = {' + au + '}')
    if e['title']:
        flds.append('  title     = {' + esc(e['title']) + '}')
    if e['bibtype'] == 'article' and e['journal']:
        flds.append('  journal   = {' + esc(e['journal']) + '}')
    elif e['bibtype'] == 'inproceedings' and e['journal']:
        flds.append('  booktitle = {' + esc(e['journal']) + '}')
    elif e['journal']:
        flds.append('  howpublished = {' + esc(e['journal']) + '}')
    if e['year']:
        flds.append('  year      = {' + str(e['year']) + '}')
    if e['doi']:
        flds.append('  doi       = {' + e['doi'] + '}')
    if e['url']:
        flds.append('  url       = {' + e['url'] + '}')
    flds.append('  note      = {ORCID work-type: ' + e['type'] + ' (put-code ' + str(e['put-code']) + ')}')
    block = '@' + e['bibtype'] + '{' + key + ',\n' + ',\n'.join(flds) + '\n}\n'
    lines.append(block)

with open(OUT, 'w', encoding='utf-8') as o:
    o.write('\n'.join(lines))

print('Wrote', OUT)
print('Entries:', len(entries))
for e in entries:
    print("  %-26s %-5s %-14s %s" % (
        e['key'], e['year'] or '----', e['bibtype'], e['title'][:55]))
