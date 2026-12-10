# SPDX-License-Identifier: GPL-3.0-or-later
"""apcat.py - the AntenaPlay catalog from the site's pages (from x5-termene/proto/antenaplay/apcatalog.py).

explore(s, which): the sections of an "Exploreaza" page (emisiuni|seriale|filme|sport), each with its shows.
show(s, path): a show's (season's, film's) episodes, newest first, with the "Mai multe..." pages.
search(s, q): the site's search, shows and episodes.
s: an object with req(path, data=None, headers=None) -> (final url, text), the session's cookies sent by it.
There is no public API: every card carries data-npaw-content-id / -title, sections data-npaw-section. Fragile.
"""
import html
import json
import re
import urllib.parse

BASE = 'https://antenaplay.ro'

EXPLORE = {'emisiuni': '/exploreaza_emisiuni', 'seriale': '/exploreaza_seriale', 'filme': '/exploreaza_filme',
           'sport': '/exploreaza_sport'}
CARD = re.compile(r'<(?:div|section)[^>]*\sdata-npaw-content-id="(show|episode):([^"]+)"[^>]*'
                  r'data-npaw-content-title="([^"]*)"[^>]*>')
SECTION = re.compile(r'data-npaw-section-id="([^"]*)"[^>]*data-npaw-section="([^"]*)"')


def text(s):
    return html.unescape(re.sub(r'\s+', ' ', s)).strip()


def cards(chunk):
    """cardurile dintr-o bucata de HTML -> [{kind, id, title, url, img}] (url = primul link dupa card)"""
    out = []
    ms = list(CARD.finditer(chunk))
    for i, m in enumerate(ms):
        end = ms[i + 1].start() if i + 1 < len(ms) else len(chunk)
        body = chunk[m.end():end]
        # „Mai multe...” pune spatii in jurul adresei; cautarea da adrese relative (href="conclave")
        href = re.search(r'href="\s*((?:https://antenaplay\.ro)?/?[a-z0-9][^"#\s:]*)\s*"', body)
        img = re.search(r'class="photoCover[^"]*"[^>]*?(?:data-src|src)="(https://[^"]+)"', body) or \
            re.search(r'(?:data-src|src)="(https://(?:assets|ivm)\.antenaplay\.ro/[^"]+\.(?:jpg|png|webp))"', body)
        date = re.search(r'class="publish">([^<]*)<', body)
        out.append({'kind': m.group(1), 'id': m.group(2), 'title': text(m.group(3)),
                    'url': urllib.parse.urlsplit(urllib.parse.urljoin(BASE + '/', href.group(1))).path if href else None,
                    'img': img.group(1) if img else None, 'date': text(date.group(1)) if date else None})
    return out


def explore(s, which):
    url, page = s.req(EXPLORE[which])
    secs = list(SECTION.finditer(page))
    out = []
    for i, m in enumerate(secs):
        end = secs[i + 1].start() if i + 1 < len(secs) else len(page)
        items = [c for c in cards(page[m.start():end]) if c['url']]
        if items:
            out.append({'section': text(m.group(2)), 'items': items})
    return out


def search(s, q):
    """cautarea site-ului: {'shows': [...], 'episodes': [...]} (cel mult ~30 din fiecare, cum le da site-ul)"""
    url, page = s.req('/search?' + urllib.parse.urlencode({'search': q}))
    out = {'shows': [], 'episodes': []}
    for c in cards(page):
        if c['url']:
            out['shows' if c['kind'] == 'show' else 'episodes'].append(c)
    return out


def show(s, path, max_pages=0):
    path = urllib.parse.urlsplit(urllib.parse.urljoin(BASE + '/', path)).path   # /x, x sau adresa completa
    url, page = s.req(path)
    title = re.search(r'<h1[^>]*>([^<]+)</h1>', page) or re.search(r'<title>([^<|–]+)', page)
    sid = re.search(r'id="showID"[^>]*value="(\d+)"', page) or re.search(r'data-show-id="(\d+)"', page)
    eps = [c for c in cards(page) if c['kind'] == 'episode' and c['url']]
    more = re.search(r'data-type="no-filter"\s+data-next-page="(\d+)"\s+data-total-pages="(\d+)"', page)
    total = int(more.group(2)) if more else 1
    feed = re.search(r'data-url="(/[^"]*/videos\?show=\d+)"', page)
    token = re.search(r'<meta name="csrf-token" content="([^"]+)"', page)
    pg = int(more.group(1)) if more else 0
    while more and feed and token and pg <= total and (not max_pages or pg <= max_pages):
        body = more_episodes(s, feed.group(1), path, token.group(1), pg)
        got = [c for c in cards(body) if c['kind'] == 'episode' and c['url']]
        if not got:
            break
        eps += got
        pg += 1
    seen, uniq = set(), []
    for e in eps:
        if e['id'] not in seen:
            seen.add(e['id'])
            uniq.append(e)
    return {'id': sid.group(1) if sid else None, 'title': text(title.group(1)) if title else path,
            'url': path, 'pages': total, 'episodes': uniq}


def more_episodes(s, feed, referer, token, page):
    """ce face butonul „Mai multe...”: POST cu antetele unei cereri XHR (fara ele serverul raspunde 400)"""
    h = {'X-Requested-With': 'XMLHttpRequest', 'X-CSRF-TOKEN': token,
         'Accept': 'application/json, text/javascript, */*; q=0.01',
         'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
         'Origin': BASE, 'Referer': BASE + referer}
    _, text = s.req(feed, {'datas[0][page]': page, '_token': token}, h)
    j = json.loads(text)
    return j.get('view', '') if j.get('status') == 'success' else ''
