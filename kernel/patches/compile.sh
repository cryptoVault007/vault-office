#!/usr/bin/env bash
set -euo pipefail
cd /src
# Keep only the two bridge sources from the upstream SDK distribution.
mkdir /bridge
cp document/public/sdkjs/common/wasm/x2t/{x2t.worker.js,x2t_helper.js} /bridge/
rm -rf document/public/{sdkjs,web-apps} document/dist sdkjs/deploy web-apps/deploy
mkdir -p document/public/sdkjs/common/wasm/x2t
cp /bridge/*.js /converter/x2t.{js,wasm.br} document/public/sdkjs/common/wasm/x2t/
git apply --check /scripts/editor.patch
git apply /scripts/editor.patch

# Core's build scripts expect these three sibling source directories.
ln -s x2t/core core
ln -s ../build_tools x2t/build_tools
ln -s ../boost x2t/boost
(cd build_tools && python configure.py)
ln -s /emsdk core/Common/js/emsdk
engine() {
  local module=$1 config=$2 file=$3 target=$4
  rm -rf "core/$module/deploy"
  (cd core/Common/js && python make.py "/src/core/$module/$config.json")
  mkdir -p "sdkjs/$target"
  cp "core/$module/deploy/$file".{js,wasm} "sdkjs/$target/"
}
engine OfficeUtils/js zlib zlib common/zlib/engine
engine Common/3dParty/hunspell hunspell spell/spell common/spell/spell
engine DesktopEditor/fontengine/js libfont fonts common/libfont/engine
engine DesktopEditor/xmlsec/src/wasm/hash hash engine common/hash/hash
engine DesktopEditor/graphics/pro/js drawingfile drawingfile pdf/src/engine

cd /src/sdkjs/build
npm ci --offline --cache /cache/npm --ignore-scripts --no-audit --no-fund
# VaultOffice and the page access SDK properties directly across script bundles.
node node_modules/grunt/bin/grunt --level=SIMPLE clean-deploy compile-word compile-cell compile-slide copy-other
for app in word cell slide; do
  grep -Fq 'copyOutEnabled' "../deploy/sdkjs/$app/sdk-all-min.js"
  grep -Fq 'DocInfo' "../deploy/sdkjs/$app/sdk-all-min.js"
done
grep -Fq 'getFormulasInfo' ../deploy/sdkjs/cell/sdk-all.js
cd /src/web-apps/build
npm ci --offline --cache /cache/npm --ignore-scripts --no-audit --no-fund
for name in optipng jpegtran gifsicle; do
  install -D -m 755 "/usr/bin/$name" "node_modules/$name-bin/vendor/$name"
done
node node_modules/grunt/bin/grunt deploy-common-component \
  init-build-documenteditor deploy-app-main init-build-spreadsheeteditor deploy-app-main \
  init-build-presentationeditor deploy-app-main init-build-pdfeditor deploy-app-main

cd /src/document
cp -R ../sdkjs/deploy/sdkjs/. public/sdkjs/
cp -R ../web-apps/deploy/web-apps public/
cp LICENSE NOTICE public/
XDG_CACHE_HOME=/cache/policy pnpm install --offline --store-dir /cache/pnpm --frozen-lockfile --ignore-scripts
pnpm -r run prepare
node bin/prepare-docker-wasm.mjs public
bash bin/build.sh
