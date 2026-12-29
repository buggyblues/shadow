set -euo pipefail
export GIT_AUTHOR_NAME=Test GIT_AUTHOR_EMAIL=test@example.invalid
export GIT_COMMITTER_NAME=Test GIT_COMMITTER_EMAIL=test@example.invalid
test "$(id -u)" = 1000
test ! -e /var/run/docker.sock
test ! -e /tools/runsc
test ! -e /tmp/owner
test ! -w /usr
test ! -w /etc
test ! -r /etc/shadow
test ! -e /run/containerd/containerd.sock
echo "ready $(uname -r)"
read -r owner
[[ $owner =~ ^[ab][0-9]+$ ]]
echo "$owner" >/tmp/owner
chmod 600 /tmp/owner
echo "bound $owner"
while read -r i; do
 [[ $i =~ ^[0-9]+$ ]]
 test "$(cat /tmp/owner)" = "$owner"
 mkdir "$i";cd "$i"
 cp -r /usr/local/lib/node_modules/npm/node_modules/semver project
 cd project
 git init -q
 git add .
 git commit -qm clean
 test "$(rg -l -F 'return v ? v.version : null' functions/valid.js)" = functions/valid.js
 sed -i 's/return v ? v.version : null/return v?.version ?? null/' functions/valid.js
 cat > agent.test.cjs <<'TEST'
const test = require('node:test')
const assert = require('node:assert/strict')
const semver = require('./')
test('release and invalid input',()=>{
 assert.equal(semver.valid('v1.2.3'), '1.2.3')
 assert.equal(semver.valid('bad'),null)
 assert.equal(semver.valid('2.0.0-alpha+build'), '2.0.0-alpha')
 for(let i=0;i<500;i++) assert(semver.satisfies('1.4.'+i, '^1.3.0'))
})
TEST
 node --test --test-concurrency=1 agent.test.cjs >../tap
 grep -q 'pass 1' ../tap
 git diff --check
 git diff >../changes.patch
 git apply --reverse --check ../changes.patch
 tar czf ../source.tar.gz --exclude=.git .
 tar tzf ../source.tar.gz |grep -F agent.test.cjs >/dev/null
 cd ..
 echo "code $owner $i"
 ffmpeg -loglevel error -nostdin -f lavfi -i testsrc2=size=640x360:rate=24:duration=2 -filter_threads 1 -vf 'scale=320:180,format=yuv420p' -c:v libx264 -threads 1 -preset veryfast -metadata comment="$owner" preview.mp4
 test "$(ffprobe -v error -show_entries stream=nb_frames -of csv=p=0 preview.mp4)" = 48
 test "$(ffprobe -v error -show_entries format_tags=comment -of csv=p=0 preview.mp4)" = "$owner"
 test "$(cat /tmp/owner)" = "$owner"
 echo "done $owner $i $(sha256sum changes.patch |cut -c1-16)"
 cd /tmp
done
