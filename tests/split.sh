#!/bin/sh
# Runs two local origins, one for assets, one for WSS, using ephemeral localhost-only certs.
set -eu
cd "$(dirname "$0")/.."
temp=$(mktemp -d)
trap 'kill ${frontend:-} ${backend:-} 2>/dev/null || true; rm -rf "$temp"' EXIT
cp -R public "$temp/site"
echo "window.VOX_SIGNAL='wss://127.0.0.1:8843/signal';" > "$temp/site/config.js"
openssl req -x509 -newkey rsa:2048 -nodes -subj '/CN=127.0.0.1' -addext 'subjectAltName=IP:127.0.0.1' -days 1 -keyout "$temp/key" -out "$temp/cert" 2>/dev/null
export TLS_KEY="$temp/key" TLS_CERT="$temp/cert"
export TEST_KEY="$(openssl rand -hex 16)"
PORT=8843 CREATE_KEY="$TEST_KEY" ALLOWED_ORIGINS=https://127.0.0.1:8844 node server.mjs &
backend=$!
node --input-type=module - "$temp/site" <<'NODE' &
import https from 'node:https';
import fs from 'node:fs';
https.createServer({key:fs.readFileSync(process.env.TLS_KEY),cert:fs.readFileSync(process.env.TLS_CERT)},(req,res)=>{
  let path=req.url==='/'?'/index.html':req.url;
  if(!/^\/[\w-]+\.(js|html|css|svg)$/.test(path)||!fs.existsSync(process.argv[2]+path))return res.writeHead(404).end();
  res.writeHead(200,{'content-type':({html:'text/html',js:'text/javascript',css:'text/css',svg:'image/svg+xml'})[path.split('.')[1]]+'; charset=utf-8'});
  res.end(fs.readFileSync(process.argv[2]+path));
}).listen(8844,'127.0.0.1');
NODE
frontend=$!
sleep 1
SELF_SIGNED_TEST=1 TEST_URL=https://127.0.0.1:8844/ python3 tests/browser.py
