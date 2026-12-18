#!/usr/bin/env bash
# Smoke test of the packaged school, on this machine or in CI: builds the image, starts everything with
# compose.yml + compose.local.yml, checks the health checks, that only the backup service sees backup.env, and the
# proxy, runs deploy.sh (in full, and for registration and gateway alone), checks the watchdog, and removes everything
# it made. Needs Docker and curl; no sudo. Ports 80 and 443 must be free, or set HTTP_PORT and HTTPS_PORT.
#   deploy/smoke-test.sh
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd -P)"
project="sfb-smoke-$$"
https_port="${HTTPS_PORT:-443}"
base="https://localhost"
[ "$https_port" = 443 ] || base="https://localhost:${https_port}"
work="$(mktemp -d)"
work="$(cd "$work" && pwd -P)"
canary="${project}-canary"

step() { echo; echo "smoke: $*"; }
fail() { echo "smoke: FAILED: $*" >&2; exit 1; }

compose() { docker compose -p "$project" -f "$work/compose.yml" -f "$work/compose.local.yml" "$@"; }

cleanup() {
  status=$?
  if [ "$status" -ne 0 ] && [ -f "$work/compose.yml" ]; then
    echo "smoke: the last log lines of each service:" >&2
    compose logs --tail 20 >&2 || true
  fi
  step "cleaning up"
  docker rm -f "$canary" >/dev/null 2>&1 || true
  if [ -f "$work/compose.yml" ]; then compose down --volumes --remove-orphans --rmi local --timeout 5 || true; fi
  docker image rm schoolforbots-server:local >/dev/null 2>&1 || true
  rm -rf "$work"
  exit "$status"
}
trap cleanup EXIT

# A working copy of deploy/, so that the .env and the private folder made here never touch the checkout.
step "preparing a working copy of deploy/ in $work"
cp "$here"/compose.yml "$here"/compose.local.yml "$here"/Caddyfile "$here"/watchdog.sh "$here"/deploy.sh "$here"/env-tag.sh "$work"/
cp "$here"/init-live.sh "$here"/live-grants.sql "$work"/
bash "$work/init-live.sh"
bash "$work/init-live.sh"
cp -R "$here"/backup "$work"/backup
mkdir -p "$work/private"
cat > "$work/.env" <<ENV
IMAGE_TAG=local
SCHOOL_DOMAIN=localhost
SCHOOL_PRIVATE_DIR=$work/private
POSTGRES_PASSWORD=smoke-test-only
DATABASE_URL=postgres://school:smoke-test-only@postgres:5432/school
MAIL_FROM=School <no-reply@school.example.org>
HTTPS_PORT=$https_port
BUILD_CONTEXT=$(cd "$here/.." && pwd -P)
ENV
[ -z "${HTTP_PORT:-}" ] || echo "HTTP_PORT=$HTTP_PORT" >> "$work/.env"
# Only the backup service may see it (checked below). Its storage is left unset: the smoke test runs no backup.
cat > "$work/backup.env" <<ENV
BACKUP_S3_SECRET_ACCESS_KEY=smoke-test-canary
ENV

step "checking the scripts parse"
sh -n "$here/watchdog.sh"
bash -n "$here/deploy.sh"
bash -n "$here/smoke-test.sh"
bash -n "$here/env-tag.sh"
bash -n "$here/test-env-tag.sh"
bash -n "$here/test-deploy-one.sh"
sh -n "$here/backup/backup.sh"
sh -n "$here/backup/restore.sh"
sh -n "$here/backup/entrypoint.sh"
bash -n "$here/backup/drill.sh"

step "checking the .env tag rewrite"
"$here/test-env-tag.sh"

step "checking deploy.sh --only (one service on its own) and its gate, with a stand-in docker"
"$here/test-deploy-one.sh"

step "1/5 building the image and starting everything"
compose build
compose up -d

step "2/5 waiting for the four services to be healthy"
wait_healthy() {
  local service="$1" id state
  for _ in $(seq 1 60); do
    id="$(compose ps -q "$service")"
    state="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$id" 2>/dev/null || echo missing)"
    echo "smoke: $service is $state"
    [ "$state" = healthy ] && return 0
    sleep 3
  done
  fail "$service did not become healthy"
}
wait_healthy registration
wait_healthy class
wait_healthy club
wait_healthy gateway

step "a long migration has time: the registration service's start period, and how long deploy.sh waits for it"
# In nanoseconds (json); the plain format would print 10m0s.
start_period="$(docker inspect --format '{{json .Config.Healthcheck.StartPeriod}}' "$(compose ps -q registration)")"
start_period=$((start_period / 1000000000))
deploy_wait="$(sed -n 's/^registration_wait_timeout=\([0-9]*\)$/\1/p' "$here/deploy.sh")"
echo "smoke: the start period is ${start_period} seconds, deploy.sh waits ${deploy_wait:-?} seconds"
[ "$start_period" -ge 600 ] || fail "the registration service's start period is shorter than 10 minutes"
[ -n "$deploy_wait" ] && [ "$deploy_wait" -ge "$start_period" ] || fail "deploy.sh waits for registration less than its start period"

step "the backup settings reach the backup service, and not the services that face the internet"
env_in() { compose exec -T "$1" sh -c "printf %s \"\${$2:-}\""; }
[ "$(env_in backup BACKUP_S3_SECRET_ACCESS_KEY)" = smoke-test-canary ] || fail "the backup service did not get backup.env"
[ -n "$(env_in backup DATABASE_URL)" ] || fail "the backup service has no DATABASE_URL"
for service in registration class club gateway; do
  [ -z "$(env_in "$service" BACKUP_S3_SECRET_ACCESS_KEY)" ] || fail "$service can see the backup storage key"
done
echo "smoke: only the backup service sees backup.env"

step "checking live service isolation"
for key in POSTGRES_PASSWORD MAIL_FROM SQUARE_COUNT_TOKEN PROMPTS_DIR; do
  [ -z "$(env_in gateway "$key")" ] || fail "gateway received $key"
done
for service in registration class; do
  [ -z "$(env_in "$service" SQUARE_COUNT_TOKEN)" ] || fail "$service received the counter key"
done
[ -z "$(env_in registration LIVE_POSITIONS_TOKEN)" ] || fail "registration received the positions key"
compose exec -T gateway node --input-type=module -e '
  import pg from "pg"
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL })
  await client.connect()
  for (const sql of ["SELECT * FROM students", "DELETE FROM students WHERE false"]) {
    try { await client.query(sql); throw Error("excessive live privileges") }
    catch (err) { if (err.code !== "42501") throw err }
  }
  await client.end()
  const url = process.env.CLUB_LIVE_URL + "/internal/v1/square-count"
  const headers = { authorization: "Bearer " + process.env.LIVE_POSITIONS_TOKEN }
  if ((await fetch(url, {headers})).status !== 401) throw Error("counter accepted positions credential")
'
compose exec -T club node dist/tools/class-busy.js square count-v1
if compose exec -T -e SQUARE_COUNT_TOKEN=wrong club node dist/tools/class-busy.js square count-v1; then
  fail "an invalid count credential allowed a restart"
fi

step "3/5 asking through the proxy"
expect_status() {
  local want="$1" path="$2" got
  # The proxy needs a moment after the services are up to have its certificate.
  for _ in $(seq 1 30); do
    got="$(curl -ksS -o /dev/null -w '%{http_code}' "$base$path" || true)"
    [ "$got" = "$want" ] && { echo "smoke: GET $path -> $got"; return 0; }
    sleep 2
  done
  fail "GET $path answered $got, wanted $want"
}
expect_status 200 /healthz
expect_status 200 /healthz/class
expect_status 200 /healthz/club
expect_status 200 /healthz/mail
expect_status 200 /healthz/gateway
expect_status 404 /internal/v1/positions
expect_status 404 /internal/v1/square-count
expect_status 410 /v1/class/live
expect_status 410 /v1/club/live
expect_status 503 /v1/live
touch "$work/.env.live-state/enabled"
expect_status 200 /v1/live
for path in /v1/live /v1/class/live /v1/club/live; do
  headers="$(curl -ksS -D - -o /dev/null "$base$path")"
  grep -iq '^cache-control: no-store' <<<"$headers" || fail "$path may be cached"
done
touch "$work/.env.live-state/draining"
expect_status 503 /v1/square
rm "$work/.env.live-state/draining"
expect_status 200 /v1/school-calendar
# The poetry club's public routes reach the club service; the registration service has no such path (404).
expect_status 200 /v1/clubs/poetry/chain

# A WebSocket upgrade without a key is turned away by the class or club service itself (401 with its own error), not
# by the proxy (502 or 404), nor by the registration service behind it (404 for a path it does not serve). HTTP/1.1 is
# forced: over HTTP/2 curl sends no Upgrade header at all.
expect_refused_upgrade() {
  local path="$1" service="$2" reply
  reply="$(curl -ksS -i --http1.1 --max-time 10 "$base$path" \
    -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' \
    -H 'Sec-WebSocket-Key: c21va2UtdGVzdC1rZXktMTY=' || true)"
  echo "smoke: upgrade of $path -> $(echo "$reply" | head -1)"
  echo "$reply" | head -1 | grep -q '^HTTP/1.1 401' \
    || fail "the upgrade of $path without a key was not refused with HTTP/1.1 401"
  echo "$reply" | grep -q 'unauthorized' || fail "the refusal of $path does not come from the $service service"
}
expect_refused_upgrade /v1/class class
expect_refused_upgrade /v1/club club
expect_refused_upgrade /v1/square club

step "deploy.sh backs the database up before migrating it, and stops there when the backup fails"
# backup.env here has no storage, so the backup fails: the registration service must not be recreated.
before="$(compose ps -q registration)"
if out="$(cd "$work" && COMPOSE_FILES="compose.yml compose.local.yml" SKIP_PULL=1 COMPOSE_PROJECT_NAME="$project" ./deploy.sh local --now 2>&1)"; then
  echo "$out"
  fail "deploy.sh went on although the backup failed"
fi
echo "$out"
echo "$out" | grep -q 'deploy: the backup failed' || fail "deploy.sh did not stop at the backup"
echo "$out" | grep -q 'to go back to the version before' && fail "deploy.sh told how to go back although nothing was changed"
[ "$(compose ps -q registration)" = "$before" ] || fail "deploy.sh recreated registration although the backup failed"
echo "smoke: a failed backup stopped the deploy before the migration"

step "running deploy.sh on the local files, with a new Caddyfile put in place of the old one"
# As a deployment that unpacks new files does it: a new file with an extra route, not the old one edited in place.
expect_status 404 /smoke-caddyfile
awk '/# Everything else/ { print "\thandle /smoke-caddyfile {\n\t\trespond \"new\" 200\n\t}\n" } { print }' \
  "$work/Caddyfile" > "$work/Caddyfile.new"
mv "$work/Caddyfile.new" "$work/Caddyfile"
(cd "$work" && COMPOSE_FILES="compose.yml compose.local.yml" SKIP_PULL=1 SKIP_BACKUP=1 COMPOSE_PROJECT_NAME="$project" ./deploy.sh local --now)
expect_status 200 /healthz
expect_status 200 /healthz/class
expect_status 200 /healthz/club
expect_status 200 /smoke-caddyfile
echo "smoke: the proxy took the new Caddyfile"

step "running deploy.sh again with the same files: the proxy keeps its config"
(cd "$work" && COMPOSE_FILES="compose.yml compose.local.yml" SKIP_PULL=1 SKIP_BACKUP=1 COMPOSE_PROJECT_NAME="$project" ./deploy.sh local --now)
expect_status 200 /smoke-caddyfile

step "deploy.sh --only registration reads the fingerprints of the real image, and recreates registration alone"
before_registration="$(compose ps -q registration)"
before_class="$(compose ps -q class)"
before_club="$(compose ps -q club)"
(cd "$work" && COMPOSE_FILES="compose.yml compose.local.yml" SKIP_PULL=1 SKIP_BACKUP=1 COMPOSE_PROJECT_NAME="$project" ./deploy.sh local --only registration --now)
[ "$(compose ps -q registration)" != "$before_registration" ] || fail "registration was not recreated"
[ "$(compose ps -q class)" = "$before_class" ] || fail "class was recreated"
[ "$(compose ps -q club)" = "$before_club" ] || fail "club was recreated"
grep -qx 'REGISTRATION_TAG=local' "$work/.env" || fail "REGISTRATION_TAG was not written to .env"
expect_status 200 /healthz
expect_status 200 /healthz/class

step "updating the gateway alone keeps the producers running"
before_registration="$(compose ps -q registration)"
before_gateway="$(compose ps -q gateway)"
(cd "$work" && COMPOSE_FILES="compose.yml compose.local.yml" SKIP_PULL=1 SKIP_BACKUP=1 COMPOSE_PROJECT_NAME="$project" ./deploy.sh local --only gateway)
[ "$(compose ps -q gateway)" != "$before_gateway" ] || fail "gateway was not recreated"
for service in registration class club; do
  before_var="before_$service"
  [ "$(compose ps -q "$service")" = "${!before_var}" ] || fail "$service was recreated"
done
grep -qx 'GATEWAY_TAG=local' "$work/.env" || fail "missing gateway tag"
expect_status 200 /v1/live

step "4/5 the watchdog restarts an unhealthy container, and leaves a stopped one alone"
started_at() { docker inspect --format '{{.State.StartedAt}}' "$1"; }
docker run -d --name "$canary" --label school.watchdog=true \
  --health-cmd false --health-interval 2s --health-retries 1 busybox sleep 3600 >/dev/null
first="$(started_at "$canary")"
for _ in $(seq 1 30); do
  [ "$(started_at "$canary")" != "$first" ] && break
  sleep 2
done
[ "$(started_at "$canary")" != "$first" ] || fail "the unhealthy container was not restarted"
echo "smoke: the unhealthy container was restarted"
# Through a file: under pipefail, grep -q leaving early could fail the pipe with SIGPIPE.
compose logs watchdog > "$work/watchdog.log"
grep -q "watchdog: $canary is unhealthy" "$work/watchdog.log" || fail "the watchdog did not log the restart"

compose stop class
sleep 15 # three rounds of the watchdog, which looks every 5 seconds here
class_id="$(compose ps -a -q class)"
running="$(docker inspect --format '{{.State.Running}}' "$class_id")"
[ "$running" = false ] || fail "the watchdog started the stopped class service again"
echo "smoke: the stopped class service stayed stopped"

step "5/5 everything passed"
