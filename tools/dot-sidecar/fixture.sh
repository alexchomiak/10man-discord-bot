set -eu
mkdir -p /tmp/test
cp -r /opt/dot/. /tmp/test/
cd /tmp/test
sed -i 's|https://chatgpt.com/dots/|file:///tmp/test/fixture.html|' server.py
sed -i "s/if uri.scheme .*/if uri.path != '\/tmp\/test\/fixture.html':/" controls.py
# Grant mic permission only in the disposable local fixture.
sed -i "s/'--disable-gpu'/'--disable-gpu','--use-fake-ui-for-media-stream'/" server.py
sh boot.sh
