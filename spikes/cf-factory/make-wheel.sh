#!/bin/sh
# Build Phil's wheel into the Phil image's build context.
set -e
cd "$(dirname "$0")"
mkdir -p images/phil/wheels
find images/phil/wheels -name '*.whl' -delete
(cd ../.. && uv build --wheel --out-dir spikes/cf-factory/images/phil/wheels >/dev/null)
(cd ../.. && uv export --frozen --no-dev --no-hashes --no-emit-project > spikes/cf-factory/images/phil/wheels/requirements.txt)
ls images/phil/wheels
