#!/usr/bin/env python3
"""For a private repository: puts each asset's API URL (https://api.github.com/repos/<owner>/<repo>/releases/assets/<n>,
which the car downloads with its token) into dist/release/catalog.json, in place of the public release download that
release.py writes. The assets must already be uploaded to the `catalog` release.

  gh api repos/<owner>/<repo>/releases/tags/catalog > assets.json
  python3 tools/private_urls.py assets.json

Every artifact of catalog.json must be one of the release's assets with the same size, or nothing is written.
"""
import json, os, sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def main():
    if len(sys.argv) != 2:
        sys.exit('usage: private_urls.py <the release as gh api returns it>')
    rel = json.load(open(sys.argv[1], encoding='utf-8'))
    assets = {a['name']: a for a in rel.get('assets', [])}
    path = os.path.join(ROOT, 'dist', 'release', 'catalog.json')
    cat = json.load(open(path, encoding='utf-8'))
    for c in cat['components']:
        art = c['artifact']
        a = assets.get(art['name'])
        if not a:
            sys.exit('private_urls.py: %s is not an asset of the release' % art['name'])
        if a['size'] != art['size']:
            sys.exit('private_urls.py: %s: the asset has %d bytes, catalog.json says %d' % (art['name'], a['size'], art['size']))
        art['url'] = a['url']   # the API URL (browser_download_url is the public one)
        if c.get('icon') and c['icon'] not in assets:
            sys.exit('private_urls.py: icon %s is not an asset of the release' % c['icon'])
    with open(path, 'w', encoding='utf-8', newline='\n') as f:
        json.dump(cat, f, indent=2)
        f.write('\n')
    for c in cat['components']:
        print('%-24s %s' % (c['id'], c['artifact']['url']))


if __name__ == '__main__':
    main()
