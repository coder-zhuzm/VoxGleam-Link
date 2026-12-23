#!/bin/sh
set -eu
trap 'exit 0' TERM INT
while true; do
  if ! certbot renew --cert-name voxgleam --non-interactive --deploy-hook 'sh /ops/export.sh'; then
    echo "Renewal failed. Check challenge routing on port 80." >&2
  fi
  sleep 28800 & wait $!
done
