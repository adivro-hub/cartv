#!/bin/sh
# mgu-deploy "check": the fetchers' modules (CarTV: tvfetch) load in mgu-python and node22 loads the JPEG decoder; offline on purpose.
set -eu
d=$(cd "$(dirname "$0")" && pwd)
/var/opt/mgu-python/current/bin/python3 -I -c "import sys;sys.path.insert(0,'$d');import ytfetch,aphls,apcat,apfetch,tvfetch,apimport,apjf,apxt"
exec /var/opt/jap-node22/current/bin/node -e "require('$d/vendor/jpeg-js/decoder.js');require('$d/thumb.js')"
