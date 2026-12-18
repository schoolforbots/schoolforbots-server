#!/usr/bin/env bash
# Checks deploy.sh --only (one service on its own) against a stand-in docker: it deploys the service when every other
# service's fingerprint, and the fingerprint of the deployment files in every image running, are the same in the new
# image; it refuses (changing nothing) when one differs, when a fingerprint cannot be read or when another service does
# not run the image .env names; and a full deploy takes the single tags out of .env again. No Docker needed.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd -P)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
fail() { echo "test-deploy-one: FAILED: $*" >&2; exit 1; }

mkdir "$work/bin" "$work/fp"
# The stand-in docker. `compose config` prints the images as compose would interpolate them (the shell's variables
# first, then .env); the containers run the image named in $work/running/<service> (by default the one .env names, not
# counting the shell's variables); `run ... cat` prints $work/fp/<image, : and / made _>.json, failing when there is
# none (an image ID, sha256:<that name>, names the same file). Every call is logged.
cat > "$work/bin/docker" <<'STUB'
#!/usr/bin/env bash
set -eu
log="$STUB_DIR/log"
echo "docker $*" >> "$log"
envval() { local line v=""; while IFS= read -r line || [ -n "$line" ]; do case "$line" in "$1"=*) v="${line#"$1"=}" ;; esac; done < .env; printf '%s' "$v"; }
tag_of() {
  local var="$1" v
  v="${!var:-}"; [ -n "$v" ] || v="$(envval "$var")"
  [ -n "$v" ] || v="${IMAGE_TAG:-}"; [ -n "$v" ] || v="$(envval IMAGE_TAG)"
  printf '%s' "$v"
}
image_named() { printf 'ghcr.io/schoolforbots/server:%s' "$(tag_of "$(echo "$1" | tr a-z A-Z)_TAG")"; }
# What runs: the tags in .env only, as the deploy has not changed anything yet.
image_running() {
  local v
  v="$(envval "$(echo "$1" | tr a-z A-Z)_TAG")"; [ -n "$v" ] || v="$(envval IMAGE_TAG)"
  printf 'ghcr.io/schoolforbots/server:%s' "$v"
}
id_of() { printf 'sha256:%s' "$(echo "$1" | tr ':/' '__')"; }
if [ "$1" = compose ]; then
  shift
  while [ "${1:-}" = -f ]; do shift 2; done
  cmd="$1"; shift
  case "$cmd" in
    config)
      echo "name: deploy"
      echo "services:"
      for s in class club registration gateway; do
        echo "  $s:"
        echo "    command:"
        echo "      - node"
        echo "    image: $(image_named "$s")"
      done
      echo "  postgres:"
      echo "    image: postgres:17-alpine"
      echo "volumes:"
      echo "  pgdata:"
      echo "    name: deploy_pgdata"
      ;;
    exec)
      case "$*" in
        "-T "*"/class-busy.js square "*) exit "$(cat "$STUB_DIR/square-exit")" ;;
        "-T gateway node -e "*) exit "$(cat "$STUB_DIR/snapshot-exit")" ;;
        "-T club node -e "*) exit "$(cat "$STUB_DIR/connections-exit")" ;;
        "-T registration node -p "*) cat "$STUB_DIR/checker" ;;
        "-T club node -p "*) cat "$STUB_DIR/probe" ;;
        "-T postgres psql "*) cat "$STUB_DIR/migrated" ;;
      esac ;;
    ps) s="${*: -1}"; [ -f "$STUB_DIR/gone-$s" ] || echo "container-$s" ;;
    up) echo "up ${*: -1} REGISTRATION_TAG=${REGISTRATION_TAG:-} CLASS_TAG=${CLASS_TAG:-} CLUB_TAG=${CLUB_TAG:-} IMAGE_TAG=${IMAGE_TAG:-}" >> "$log" ;;
    *) ;;
  esac
  exit 0
fi
case "$1" in
  inspect)
    s="${*: -1}"; s="${s#container-}"
    if [ -f "$STUB_DIR/running/$s" ]; then id_of "$(cat "$STUB_DIR/running/$s")"; else id_of "$(image_running "$s")"; fi
    echo
    ;;
  image) id_of "${*: -1}"; echo ;;
  run)
    image="${*: -2:1}"
    image="${image#sha256:}"
    f="$STUB_DIR/fp/$(echo "$image" | tr ':/' '__').json"
    [ -f "$f" ] || { echo "cat: /app/dist/fingerprints.json: No such file or directory" >&2; exit 1; }
    cat "$f"
    ;;
  *) ;;
esac
STUB
chmod +x "$work/bin/docker"

# fp <tag> <registration> <class> <club> [<deploy>]: the fingerprints in the image of that tag; each hash is the letter
# repeated, the deployment files' 9 unless given.
fp() {
  local h=() c
  for c in "${5:-9}" "$2" "$3" "$4" "${6:-8}"; do h+=("$(printf "%064d" 0 | tr 0 "$c")"); done
  printf '{\n  "format": 1,\n  "node": "24",\n  "deploy": "%s",\n  "services": {\n    "registration": "%s",\n    "class": "%s",\n    "club": "%s",\n    "gateway": "%s"\n  }\n}\n' \
    "${h[@]}" > "$work/fp/ghcr.io_schoolforbots_server_$1.json"
}

# A fresh deploy folder with the .env given.
setup() {
  rm -rf "$work/d" "$work/running" "$work"/gone-* "$work/log"
  mkdir -p "$work/d" "$work/running"
  cp "$here/deploy.sh" "$here/env-tag.sh" "$work/d/"
  printf '%b' "$1" > "$work/d/.env"
  : > "$work/d/backup.env"
  : > "$work/d/Caddyfile"
  : > "$work/log"
  echo count-v1 > "$work/probe"
  echo count-v1 > "$work/checker"
  echo t > "$work/migrated"
  echo 0 > "$work/square-exit"
  echo 0 > "$work/snapshot-exit"
  echo 0 > "$work/connections-exit"
}
# run <args>: deploy.sh with the stand-in, its output in $out and its exit code in $code.
run() {
  code=0
  out="$(cd "$work/d" && PATH="$work/bin:$PATH" STUB_DIR="$work" SKIP_BACKUP=1 ./deploy.sh "$@" 2>&1)" || code=$?
}
expect_refused() {
  [ "$code" -ne 0 ] || { echo "$out"; fail "$1: deploy.sh did not refuse"; }
  echo "$out" | grep -q 'deploy: refused' || { echo "$out"; fail "$1: no refusal"; }
  grep -q '^up ' "$work/log" && fail "$1: something was recreated"
  cmp -s "$work/d/.env" "$work/env-before" || fail "$1: .env changed"
  return 0
}

fp v1 a b c
fp v2 d b c   # registration changed
fp v3 d e c   # class changed too
printf '{"format":1,"services":{"registration":"x"}}\n' > "$work/fp/ghcr.io_schoolforbots_server_flat.json"

echo "test-deploy-one: --only registration is deployed when class and club are the same"
setup 'A=1\nIMAGE_TAG=v1\n'
cp "$work/d/.env" "$work/env-before"
run v2 --only registration
[ "$code" -eq 0 ] || { echo "$out"; fail "the deploy failed"; }
echo "$out" | grep -q 'deploy: class is the same' || fail "class was not compared"
echo "$out" | grep -q 'deploy: club is the same' || fail "club was not compared"
[ "$(grep '^up ' "$work/log" | grep -v '^up postgres')" = "up registration REGISTRATION_TAG=v2 CLASS_TAG= CLUB_TAG= IMAGE_TAG=" ] ||
  { cat "$work/log"; fail "not only registration was recreated, or not with its new tag"; }
grep -q 'compose.* pull registration$' "$work/log" || fail "the image was not pulled for registration"
grep -q 'caddy' "$work/log" && fail "the proxy was touched"
[ "$(cat "$work/d/.env")" = "$(printf 'A=1\nIMAGE_TAG=v1\nREGISTRATION_TAG=v2')" ] || fail "wrong .env: $(cat "$work/d/.env")"

echo "test-deploy-one: a second deploy of registration compares with what class and club run"
cp "$work/d/.env" "$work/env-before"
fp v2b d b c
run v2b --only registration --now
[ "$code" -eq 0 ] || { echo "$out"; fail "the second deploy failed"; }
[ "$(cat "$work/d/.env")" = "$(printf 'A=1\nIMAGE_TAG=v1\nREGISTRATION_TAG=v2b')" ] || fail "wrong .env after the second deploy"

echo "test-deploy-one: --only club (the others at different tags) waits for the square only and writes CLUB_TAG"
setup 'IMAGE_TAG=v1\nREGISTRATION_TAG=v2\n'
fp v4 d b f   # club changed against v2
run --now v4 --only club 2>/dev/null || true
[ "$code" -eq 2 ] || fail "a tag after an option was taken"
run v4 --only club
[ "$code" -eq 0 ] || { echo "$out"; fail "the club deploy failed"; }
grep -q 'exec -T club node dist/tools/class-busy.js square' "$work/log" || fail "the club deploy did not wait for the square"
[ "$(cat "$work/d/.env")" = "$(printf 'IMAGE_TAG=v1\nREGISTRATION_TAG=v2\nCLUB_TAG=v4')" ] || fail "wrong .env after the club deploy"

echo "test-deploy-one: --only class waits for the class service unless --now"
setup 'IMAGE_TAG=v1\n'
fp v5 a g c
run v5 --only class
[ "$code" -eq 0 ] || { echo "$out"; fail "the class deploy failed"; }
grep -q 'exec -T club node dist/tools/class-busy.js' "$work/log" || fail "the class deploy did not wait"

echo "test-deploy-one: a gateway-only upgrade never restarts producers or waits for the square"
setup 'IMAGE_TAG=v1\n'
fp vgw a b c 9 7
run vgw --only gateway
[ "$code" -eq 0 ] || { echo "$out"; fail "the gateway deploy failed"; }
grep -q '^up gateway ' "$work/log" || fail "gateway not recreated"
grep -Eq '^up (class|club|registration) |class-busy.js' "$work/log" && fail "unrelated service touched"
grep -qx 'GATEWAY_TAG=vgw' "$work/d/.env" || fail "wrong gateway tag"
setup 'IMAGE_TAG=v1\n'
cp "$work/d/.env" "$work/env-before"
run vgw --only registration
expect_refused 'gateway fingerprint changed'
echo 1 > "$work/snapshot-exit"
run vgw --only gateway
[ "$code" -ne 0 ] && cmp -s "$work/d/.env" "$work/env-before" || fail "incomplete snapshot recorded as deployed"
: > "$work/log"
: > "$work/gone-gateway"
run vgw --only gateway
expect_refused 'first install cannot be a single service deploy'

echo "test-deploy-one: refused when another service's fingerprint changed"
setup 'IMAGE_TAG=v1\n'
cp "$work/d/.env" "$work/env-before"
run v3 --only registration
expect_refused "class changed"
echo "$out" | grep -q 'changes class too' || { echo "$out"; fail "the refusal does not name class"; }
echo "$out" | grep -q 'deploy/deploy.sh v3$' || fail "the refusal does not say how to deploy all"

echo "test-deploy-one: refused when the running image has no fingerprints"
setup 'IMAGE_TAG=v0\n'
cp "$work/d/.env" "$work/env-before"
run v2 --only registration
expect_refused "old image without fingerprints"
echo "$out" | grep -q 'could not read the fingerprints of .*server.v0' || { echo "$out"; fail "wrong reason"; }

echo "test-deploy-one: refused when the new image has no fingerprints"
setup 'IMAGE_TAG=v1\n'
cp "$work/d/.env" "$work/env-before"
run v9 --only registration
expect_refused "new image without fingerprints"

echo "test-deploy-one: refused when the fingerprints are not in the format read"
setup 'IMAGE_TAG=v1\n'
cp "$work/d/.env" "$work/env-before"
run flat --only registration
expect_refused "fingerprints in another format"

echo "test-deploy-one: refused when a fingerprint is missing"
setup 'IMAGE_TAG=v1\n'
cp "$work/d/.env" "$work/env-before"
printf '{\n  "format": 1,\n  "deploy": "%s",\n  "services": {\n    "registration": "%064d",\n    "club": "%064d"\n  }\n}\n' \
  "$(printf "%064d" 0 | tr 0 9)" 1 2 \
  > "$work/fp/ghcr.io_schoolforbots_server_v7.json"
run v7 --only registration
expect_refused "no fingerprint of class"

echo "test-deploy-one: refused when the deployment files changed"
setup 'IMAGE_TAG=v1\n'
cp "$work/d/.env" "$work/env-before"
fp v8 d b c 8   # registration changed, and the deployment files
run v8 --only registration
expect_refused "deployment files changed"
echo "$out" | grep -q 'changes the deployment files too' || { echo "$out"; fail "the refusal does not name the deployment files"; }

echo "test-deploy-one: refused when the deployment files differ in the image the deployed service runs"
# class and club run v1; registration runs v6 (its own tag), whose deployment files are not those of v1 and the new v2.
setup 'IMAGE_TAG=v1\nREGISTRATION_TAG=v6\n'
cp "$work/d/.env" "$work/env-before"
fp v6 a b c 8
run v2 --only registration
expect_refused "the deployed service runs other deployment files"
echo "$out" | grep -q 'than in the image registration runs' || { echo "$out"; fail "wrong reason"; }

echo "test-deploy-one: refused when the fingerprint of the deployment files is missing"
setup 'IMAGE_TAG=v1\n'
cp "$work/d/.env" "$work/env-before"
grep -v '"deploy"' "$work/fp/ghcr.io_schoolforbots_server_v2.json" > "$work/fp/ghcr.io_schoolforbots_server_nodeploy.json"
run nodeploy --only registration
expect_refused "new image without the deployment files' fingerprint"
echo "$out" | grep -q 'has no fingerprint of the deployment files' || { echo "$out"; fail "wrong reason"; }
setup 'IMAGE_TAG=nodeploy\n'
cp "$work/d/.env" "$work/env-before"
run v2 --only registration
expect_refused "running image without the deployment files' fingerprint"

echo "test-deploy-one: refused when another service does not run the image .env names"
setup 'IMAGE_TAG=v1\n'
cp "$work/d/.env" "$work/env-before"
echo ghcr.io/schoolforbots/server:v3 > "$work/running/class"
run v2 --only registration
expect_refused "class runs another image"
echo "$out" | grep -q 'class does not run' || { echo "$out"; fail "wrong reason"; }

echo "test-deploy-one: refused when another service has no container"
setup 'IMAGE_TAG=v1\n'
cp "$work/d/.env" "$work/env-before"
: > "$work/gone-club"
run v2 --only registration
expect_refused "club has no container"

echo "test-deploy-one: wrong arguments"
setup 'IMAGE_TAG=v1\n'
for args in "v2 --only" "v2 --only caddy" "v2 --only registration --only class" "v2 --now --now" "v2 --force"; do
  # shellcheck disable=SC2086
  run $args
  [ "$code" -eq 2 ] || fail "deploy.sh $args exited ${code}, not 2"
done
[ ! -s "$work/log" ] || fail "wrong arguments reached docker"

echo "test-deploy-one: a full deploy runs every service at the tag and takes the single tags out of .env"
setup 'A=1\nIMAGE_TAG=v1\nREGISTRATION_TAG=v2\nCLUB_TAG=v4\nGATEWAY_TAG=v1\n'
run v5 --now
[ "$code" -eq 0 ] || { echo "$out"; fail "the full deploy failed"; }
for s in registration class club; do
  grep -qx "up ${s} REGISTRATION_TAG=v5 CLASS_TAG=v5 CLUB_TAG=v5 IMAGE_TAG=v5" "$work/log" || { cat "$work/log"; fail "${s} was not recreated at v5"; }
done
grep -q 'run --rm --network none' "$work/log" && fail "the full deploy read fingerprints"
[ "$(cat "$work/d/.env")" = "$(printf 'A=1\nIMAGE_TAG=v5')" ] || fail "wrong .env after the full deploy: $(cat "$work/d/.env")"
echo "test-deploy-one: detect the running club before changing registration"
setup 'IMAGE_TAG=v1\n'
echo count-v1 > "$work/probe"
run v5
[ "$code" -eq 0 ] || { echo "$out"; fail "counter probe was refused"; }
grep -q 'class-busy.js class count-v1' "$work/log" || fail "wrong probe used for the running club"
setup 'IMAGE_TAG=v1\n'
echo 1.18.0 > "$work/probe"
echo 1 > "$work/square-exit"
LEGACY_SQUARE_DRAINED=1 run v5
[ "$code" -ne 0 ] || fail "a failed second check was ignored"
grep -q '^up class ' "$work/log" || fail "the unmarked club was not recognized"
grep -q 'class-busy.js square club-live-v1' "$work/log" || fail "no new check after the class restart"
grep -q '^up club ' "$work/log" && fail "club was restarted after a failed check"
for unknown in unsupported 9.0.0 1.9.0 1.18.1; do
  setup 'IMAGE_TAG=v1\n'
  echo "$unknown" > "$work/probe"
  run v5
  [ "$code" -ne 0 ] || fail "unrecognized running club was accepted"
  grep -q '^up registration ' "$work/log" && fail "registration changed before detecting the probe"
done
setup 'IMAGE_TAG=v1\n'
echo 1.17.0 > "$work/probe"
run v5
[ "$code" -ne 0 ] && ! grep -q '^up registration ' "$work/log" || fail "legacy upgrade without independent drain confirmation"
run v5 --now
[ "$code" -ne 0 ] || fail "--now bypassed the first cutover check"
echo 1 > "$work/connections-exit"
LEGACY_SQUARE_DRAINED=1 run v5
[ "$code" -ne 0 ] && ! grep -q '^up registration ' "$work/log" || fail "old connections still open"
echo 0 > "$work/connections-exit"
LEGACY_SQUARE_DRAINED=1 run v5
grep -q 'class-busy.js class club-live-v1' "$work/log" || fail "the current club was not recognized"
setup 'IMAGE_TAG=v1\n'
: > "$work/gone-club"
run v5
[ "$code" -ne 0 ] || fail "missing club was assumed empty"
: > "$work/gone-class"
run v5
[ "$code" -ne 0 ] || fail "a migrated database with both services missing was taken for a new install"
echo f > "$work/migrated"
run v5
[ "$code" -ne 0 ] || fail "an existing gateway was ignored on a fresh install"
: > "$work/gone-gateway"
run v5
[ "$code" -eq 0 ] || { echo "$out"; fail "fresh installation failed"; }
grep -q 'class-busy.js class fresh' "$work/log" || fail "a fresh school must still check the class window"
echo "test-deploy-one: rollback must not delegate to a registration tool that ignores the probe"
setup 'IMAGE_TAG=v1\n'
echo count-v1 > "$work/probe"
: > "$work/checker"
run v5
[ "$code" -eq 0 ] || { echo "$out"; fail "rollback with a capable club failed"; }
grep -q 'exec -T club node dist/tools/class-busy.js class count-v1' "$work/log" || fail "rollback checked with the old tool"
grep -q 'exec -T club node dist/tools/class-busy.js square count-v1' "$work/log" || fail "second check used the old tool"
setup 'IMAGE_TAG=v1\n'
echo 1.17.0 > "$work/probe"
: > "$work/checker"
LEGACY_SQUARE_DRAINED=1 run v5
[ "$code" -ne 0 ] || fail "rollback without a capable checker was allowed"
grep -q '^up class ' "$work/log" && fail "class was restarted without a capable checker"
echo "test-deploy-one: all passed"
