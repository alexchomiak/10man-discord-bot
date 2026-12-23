set -eu
cp -r /opt/dot /tmp/test
cd /tmp/test
sed -i 's|https://chatgpt.com/dots/|file:///tmp/test/fixture.html|' server.py
sed -i "s/if uri.scheme .*/if uri.path != '\/tmp\/test\/fixture.html':/" controls.py
sh boot.sh
