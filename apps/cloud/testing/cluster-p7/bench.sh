set -euo pipefail
id=$1
shift
[[ "$id" =~ ^sp7-[a-z0-9]+$ ]]
test "$(docker image inspect -f '{{index .Config.Labels "shadow.p7"}}' "$id:runner")" = "$id"
for spec in "$@";do
  rt=${spec%:*}
  n=${spec#*:}
  echo "$rt $n" >&2
  ./p7 "$id" "$rt" "$n"
  sleep 1
done
