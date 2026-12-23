#!/bin/sh
set -eu
umask 077
src=/etc/letsencrypt/live/voxgleam
for f in fullchain.pem privkey.pem; do
  cp -L "$src/$f" "/out/.$f.tmp"
  chown 1000:1000 "/out/.$f.tmp"
  chmod 400 "/out/.$f.tmp"
  mv "/out/.$f.tmp" "/out/$f"
done
