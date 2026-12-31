set -euo pipefail
read -r name
[[ "$name" =~ ^(a|b)$ ]]
test ! -e /tmp/own
test ! -e /tmp/project
test "$(id -u)" = 1000
test ! -e /var/run/docker.sock
test ! -e /run/containerd/containerd.sock
test ! -e /tools/runsc
test ! -w /usr
test ! -r /etc/shadow
printf '%s' "$name" >/tmp/own
printf 'artifact-%s' "$name" >/tmp/project
chmod 600 /tmp/{own,project}
echo ready
read -r verify
test "$verify" = verify
test "$(cat /tmp/own)" = "$name"
test "$(cat /tmp/project)" = "artifact-$name"
cap=$(awk '/^CapEff:/{print $2}' /proc/self/status)
nnp=$(awk '/^NoNewPrivs:/{print $2}' /proc/self/status)
test "$cap" = 0000000000000000
interfaces=$(awk -F: 'NR>2{print $1}' /proc/net/dev | tr -d ' \n')
test "$interfaces" = lo
echo "verified $name uid=1000 caps=$cap nnp=${nnp:-missing} interfaces=$interfaces"
read -r finish
test "$finish" = finish
test "$(cat /tmp/project)" = "artifact-$name"
echo "retained $name"
