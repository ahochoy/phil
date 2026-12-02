#!/bin/sh
# Trust the Worker's HTTPS interception (its CA exists only once the container runs), then run.
CA=/etc/cloudflare/certs/cloudflare-containers-ca.crt
if [ -f "$CA" ]; then
  cat "$CA" >> "$(python -c 'import certifi; print(certifi.where())')"
fi
export SSL_CERT_FILE="$(python -c 'import certifi; print(certifi.where())')"
mkdir -p /tmp/phil
python -m phil_spike.run > /tmp/phil/out.log 2>&1
echo $? > /tmp/phil/exit
