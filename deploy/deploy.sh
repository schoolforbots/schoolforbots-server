#!/usr/bin/env bash
# Updates the school to an image tag:
#   deploy/deploy.sh <image-tag> [--now]
# Pulls the image, starts postgres (a no-op when it runs; on a new server this is what creates it) and waits until it
# is healthy, backs the database up (stopping there if the backup fails; a new database with nothing in it yet is not
# backed up), recreates the registration service (it upgrades the database when it starts) and waits until it is
# healthy, waits for the class service to be free (no class on, none opening within 15 minutes, nobody on the square,
# which the club service serves and restarts with it; --now skips the wait),
# recreates it and waits until it is healthy, checks the square again before recreating the club service, waits
# until it is healthy, brings up the rest, and makes the proxy use
# this folder's Caddyfile (nothing changes when it is the same). Then IMAGE_TAG in .env is the tag, and the tags of
# single services (below) are taken out of it. Stops with a non-zero exit code at the first step that fails.
#
# One service on its own (registration, class, club or gateway):
#   deploy/deploy.sh <image-tag> --only <service> [--now]
# Pulls the image, and checks that the new image changes that service only: every other service's fingerprint (a hash
# of all the code and files it runs, dist/fingerprints.json in the image, see src/tools/fingerprints.ts) must be the
# same in the new image as in the image it runs now, and it must run the image .env names; and the fingerprint of the
# deployment files (compose.yml, the Caddyfile, the scripts, backup/), which every service runs under, must be the same
# in the new image as in every image running, the deployed service's too. Otherwise, or when a fingerprint cannot be
# read (an image from before fingerprints, say), it refuses and changes nothing: deploy all with the command above.
# Then it starts postgres and backs up as above, waits for the class service to be free when that is
# the one deployed, recreates the service and waits until it is healthy, and writes its own tag to .env
# (REGISTRATION_TAG, CLASS_TAG, CLUB_TAG or GATEWAY_TAG; compose.yml runs it instead of IMAGE_TAG). Nothing else is touched.
#
# For a trial on one machine, with no backup storage:
#   COMPOSE_FILES="compose.yml compose.local.yml" SKIP_PULL=1 SKIP_BACKUP=1 deploy/deploy.sh <tag> --now
set -euo pipefail

usage() {
  echo "usage: $0 <image-tag> [--only registration|class|club|gateway] [--now]" >&2
  exit 2
}

# The services of the image, and the variable in .env that holds the tag of each when it is deployed on its own.
services=(registration class club gateway)
tag_var() {
  case "$1" in
    registration) echo REGISTRATION_TAG ;;
    class) echo CLASS_TAG ;;
    club) echo CLUB_TAG ;;
    gateway) echo GATEWAY_TAG ;;
    *) return 1 ;;
  esac
}

[ $# -ge 1 ] || usage
tag="$1"
shift
# Docker's grammar of a tag; it also keeps the value safe to write into .env.
[[ "$tag" =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$ ]] || { echo "deploy: not a valid image tag: ${tag}" >&2; exit 2; }
now=0
only=""
while [ $# -gt 0 ]; do
  case "$1" in
    --now) [ "$now" = 0 ] || usage; now=1 ;;
    --only)
      [ -z "$only" ] && [ $# -ge 2 ] || usage
      only="$2"
      tag_var "$only" >/dev/null || { echo "deploy: --only takes registration, class, club or gateway, not ${only}" >&2; exit 2; }
      shift
      ;;
    *) usage ;;
  esac
  shift
done

cd "$(dirname "$0")"
# shellcheck source=env-tag.sh
. ./env-tag.sh
[ -f .env ] || { echo "deploy: there is no .env next to this script (see env.example)" >&2; exit 1; }
[ -f backup.env ] || { echo "deploy: there is no backup.env next to this script (see backup.env.example)" >&2; exit 1; }

files=()
for f in ${COMPOSE_FILES:-compose.yml}; do files+=(-f "$f"); done
compose() { docker compose "${files[@]}" "$@"; }

# What runs before this deploy, to go back to if a later step fails.
previous="$(read_env .env IMAGE_TAG)"
wait_timeout=240
# The registration service migrates the database before it is healthy: its start period in compose.yml (10 minutes),
# then three failed checks 30 seconds apart before it counts as unhealthy.
registration_wait_timeout=720

step_no=0
if [ -z "$only" ]; then steps=9; else steps=5; case "$only" in class|club) steps=6 ;; esac; fi
step() {
  step_no=$((step_no + 1))
  echo "deploy: step ${step_no}/${steps}: $*"
}

if [ -z "$only" ]; then
  # Every service runs the tag, whatever single tags .env still holds; they are taken out of it at the end.
  export IMAGE_TAG="$tag"
  for s in "${services[@]}"; do export "$(tag_var "$s")=$tag"; done
  back="restore the matching Compose, proxy and website for ${previous:-<previous tag>}; see the rollback instructions"
  singles=""
  for s in "${services[@]}"; do
    v="$(read_env .env "$(tag_var "$s")")"
    [ -z "$v" ] || singles+=", then ${s} back to ${v} with --only ${s}"
  done
  back+="$singles"
else
  only_var="$(tag_var "$only")"
  only_previous="$(read_env .env "$only_var")"
  [ -n "$only_previous" ] || only_previous="$previous"
  export "$only_var=$tag"
  back="deploy/deploy.sh ${only_previous:-<previous tag>} --only ${only}"
fi

if [ -z "$only" ]; then
  step "pulling the image (tag ${tag})"
else
  step "pulling the image for ${only} (tag ${tag})"
fi
if [ "${SKIP_PULL:-0}" = 1 ]; then
  echo "deploy: SKIP_PULL is set, not pulling"
elif [ -z "$only" ]; then
  compose pull "${services[@]}"
else
  compose pull "$only"
fi

# The gate of a single service. Each check that fails, or cannot be made, refuses: nothing has changed yet.
refuse() {
  echo "deploy: refused: $*" >&2
  echo "deploy: nothing was changed; deploy every service with: deploy/deploy.sh ${tag}" >&2
  exit 1
}
# image_of <service>: the image compose.yml gives it, from `compose config` (the new tag for the one deployed, the
# tag in .env for the others).
image_of() {
  awk -v s="$1" '
    /^[^ ]/ { top = $0 }
    top == "services:" && /^  [^ ]/ { cur = $0; sub(/^  /, "", cur); sub(/:.*$/, "", cur) }
    top == "services:" && cur == s && /^    image: / { sub(/^    image: /, ""); gsub(/["\047]/, ""); print; exit }
  ' <<<"$config"
}
# fingerprints_of <image>: the image's dist/fingerprints.json, checked to be the format this script reads.
fingerprints_of() {
  local out
  out="$(docker run --rm --network none --entrypoint cat "$1" /app/dist/fingerprints.json)" || return 1
  grep -qx '  "format": 1,' <<<"$out" || return 1
  printf '%s\n' "$out"
}
# fingerprint_in <fingerprints> <service>: the service's hash, which must be there exactly once.
fingerprint_in() {
  local hashes
  hashes="$(sed -n "s/^    \"$2\": \"\([0-9a-f]\{64\}\)\",\{0,1\}\$/\1/p" <<<"$1")"
  [ -n "$hashes" ] && [ "$(grep -c . <<<"$hashes")" -eq 1 ] || return 1
  printf '%s' "$hashes"
}
# deploy_in <fingerprints>: the hash of the deployment files (compose.yml, Caddyfile, the scripts, backup/), which
# must be there exactly once.
deploy_in() {
  local hashes
  hashes="$(sed -n 's/^  "deploy": "\([0-9a-f]\{64\}\)",\{0,1\}$/\1/p' <<<"$1")"
  [ -n "$hashes" ] && [ "$(grep -c . <<<"$hashes")" -eq 1 ] || return 1
  printf '%s' "$hashes"
}

if [ -n "$only" ]; then
  step "checking that the new image changes ${only} only"
  config="$(compose config)" || refuse "compose could not read its configuration"
  new_image="$(image_of "$only")"
  [ -n "$new_image" ] || refuse "compose.yml gives ${only} no image"
  new_fingerprints="$(fingerprints_of "$new_image")" || refuse "could not read the fingerprints of ${new_image}"
  new_deploy="$(deploy_in "$new_fingerprints")" || refuse "${new_image} has no fingerprint of the deployment files"
  declare -A old_fingerprints=()
  changed=()
  for s in "${services[@]}"; do
    containers="$(compose ps -a -q "$s")" || refuse "could not find the container of ${s}"
    [ -n "$containers" ] && [ "$(grep -c . <<<"$containers")" -eq 1 ] || refuse "${s} has no single container"
    running="$(docker inspect --format '{{.Image}}' "$containers")" || refuse "could not inspect the container of ${s}"
    [ -n "$running" ] || refuse "could not inspect the container of ${s}"
    if [ "$s" = "$only" ]; then
      # The one deployed: only its deployment files are compared, in the image it runs now.
      image="$running"
    else
      image="$(image_of "$s")"
      [ -n "$image" ] || refuse "compose.yml gives ${s} no image"
      # It must run the image .env names: that is the one compared, and the one a later `compose up` starts.
      named="$(docker image inspect --format '{{.Id}}' "$image")" || refuse "could not inspect ${image}, which .env names for ${s}"
      [ "$running" = "$named" ] || refuse "${s} does not run ${image}, the image .env names for it"
    fi
    if [ -z "${old_fingerprints[$image]+set}" ]; then
      old_fingerprints[$image]="$(fingerprints_of "$image")" || refuse "could not read the fingerprints of ${image}, which ${s} runs"
    fi
    # Every service runs under the deployment files: they must be the same in every image running as in the new one,
    # or this is not a change of one service (and the server's deploy/ would not match the new image).
    old="$(deploy_in "${old_fingerprints[$image]}")" || refuse "${image}, which ${s} runs, has no fingerprint of the deployment files"
    if [ "$old" != "$new_deploy" ]; then
      echo "deploy: the deployment files are different in ${new_image} than in the image ${s} runs" >&2
      changed+=("the deployment files")
      continue
    fi
    [ "$s" != "$only" ] || continue
    old="$(fingerprint_in "${old_fingerprints[$image]}" "$s")" || refuse "${image} has no fingerprint of ${s}"
    new="$(fingerprint_in "$new_fingerprints" "$s")" || refuse "${new_image} has no fingerprint of ${s}"
    if [ "$old" = "$new" ]; then
      echo "deploy: ${s} is the same in ${new_image}"
    else
      echo "deploy: ${s} is different in ${new_image}" >&2
      changed+=("$s")
    fi
  done
  [ ${#changed[@]} -eq 0 ] || refuse "the new image changes $(printf '%s\n' "${changed[@]}" | sort -u | paste -sd, - | sed 's/,/, /g') too, not only ${only}"
fi

step "starting postgres if it is not running, and waiting until it is healthy"
compose up -d --wait --wait-timeout "$wait_timeout" postgres

step "backing up the database before it is migrated"
# Asked apart, so that a failure to ask stops the script (`set -e`) rather than reading as a new database.
migrated=unknown
if [ "${SKIP_BACKUP:-0}" != 1 ] || [ -z "$only" ]; then
  migrated="$(compose exec -T postgres psql -U school -d school -tAc "select to_regclass('public.kysely_migration') is not null")"
fi
if [ "${SKIP_BACKUP:-0}" = 1 ]; then
  echo "deploy: SKIP_BACKUP is set, not backing up"
elif [ "$migrated" != t ]; then
  # A new server: the registration service has never migrated it, so there is nothing to keep.
  echo "deploy: the database has never been migrated, nothing to back up"
else
  compose run --rm backup backup.sh || {
    echo "deploy: the backup failed; nothing was changed, the version before is still running" >&2
    exit 1
  }
fi

# The new registration container checks the OLD club. Discover its contract before replacing anything.
# An unreachable container is not evidence of an empty square.
probe=""
contract=""
if [ "$only" != gateway ] && [ "$only" != registration ]; then
  clubs="$(compose ps -a -q club)"
  if [ -z "$clubs" ]; then
    classes="$(compose ps -a -q class)"
    gateways="$(compose ps -a -q gateway)"
    if [ -n "$only" ] || [ -n "$classes" ] || [ -n "$gateways" ] || [ "$migrated" != f ]; then
      echo "deploy: cannot verify the square without the club container" >&2
      exit 1
    fi
    probe=fresh
  else
    [ "$(grep -c . <<<"$clubs")" -eq 1 ] || { echo "deploy: expected one club container" >&2; exit 1; }
    contract="$(compose exec -T club node -p 'require("./package.json").squareProbe ?? require("./package.json").version')"
    case "$contract" in
      club-live-v1|count-v1) probe="$contract" ;;
      *)
        # Releases from the square move through the last unmarked club.
        [[ "$contract" =~ ^1\.(1[0-7]\.[0-9]+|18\.0)$ ]] || { echo "deploy: unknown square probe" >&2; exit 1; }
        probe=club-live-v1 ;;
    esac
  fi
fi

# From here on the database may be migrated: a failure says how to go back. On exit, as `set -e` stops the script from
# inside the compose function too, where an ERR trap would not run.
# A legacy roster hides students who also hold table seats. Require the proxy to be
# draining new square connections and independently verify the old club's TCP sockets.
legacy_empty() {
  [ "$probe" = club-live-v1 ] || return 0
  [ -z "$only" ] && [ "$now" = 0 ] && [ "${LEGACY_SQUARE_DRAINED:-0}" = 1 ] &&
    compose exec -T caddy test -f /etc/live-state/draining &&
    compose exec -T caddy test ! -e /etc/live-state/enabled ||
    { echo "deploy: block new square connections and verify the legacy drain before a full deploy" >&2; exit 1; }
  compose exec -T club node -e '
    const fs = require("node:fs")
    const port = Number(process.env.CLUB_PORT || 8082)
    if (!Number.isInteger(port) || port < 1 || port > 65535) process.exit(1)
    const sockets = ["/proc/net/tcp", "/proc/net/tcp6"].flatMap(file =>
      fs.readFileSync(file, "utf8").trim().split("\n").slice(1).map(line => line.trim().split(/\s+/)))
    const states = sockets.filter(row => parseInt(row[1].split(":")[1], 16) === port).map(row => row[3])
    process.exit(states.includes("0A") && !states.includes("01") ? 0 : 1)
  ' || { echo "deploy: could not confirm that the old club has no established connections" >&2; exit 1; }
}
legacy_empty

trap 'code=$?; [ "$code" -eq 0 ] || echo "deploy: failed; to go back to the version before: ${back} (the backup of this deploy is in the storage)" >&2' EXIT

wait_for_class() {
  if [ "$now" = 1 ]; then
    echo "deploy: --now, not waiting"
    return
  fi
  # During a rollback registration may already be too old to understand the selected probe.
  # A marked club runs the same multi-service image, including the probe-aware check tool.
  local checker=registration capability
  # Only the club holds the counter credential. Never fall back to a public roster.
  if [ "$probe" = count-v1 ]; then
    checker=club
  else
    capability="$(compose exec -T registration node -p 'require("./package.json").squareProbe ?? ""')"
    case "$capability" in
      club-live-v1|count-v1) ;;
      "")
        if [ -z "$contract" ] || [ "$contract" != "$probe" ]; then
          echo "deploy: no service has a compatible busy check" >&2
          exit 1
        fi
        checker=club ;;
      *) echo "deploy: unknown busy check" >&2; exit 1 ;;
    esac
  fi
  while true; do
    # 0 free, 3 busy (a class, or someone on the square); anything else is a failure and `set -e` stops here.
    # With "square", for the club service alone, only the square counts.
    code=0
    compose exec -T "$checker" node dist/tools/class-busy.js "${1:-class}" "$probe" || code=$?
    [ "$code" -eq 0 ] && break
    [ "$code" -eq 3 ] || { echo "deploy: the busy check failed (exit code ${code})" >&2; exit 1; }
    echo "deploy: checking again in a minute"
    sleep 60
  done
}

check_gateway() {
  compose exec -T gateway node -e '
    fetch("http://127.0.0.1:8083/v1/live", {signal: AbortSignal.timeout(5000), redirect: "error"})
      .then(async r => {
        if (!r.ok) throw Error()
        const body = await r.json()
        if (body.schemaVersion !== 1 || body.sources.class.state !== "ok" || body.sources.club.state !== "ok" ||
            !Number.isSafeInteger(body.activeCount) || !Array.isArray(body.dorm)) throw Error()
      }).catch(() => { console.error("deploy: incomplete live snapshot"); process.exitCode = 1 })
  '
}

if [ -n "$only" ]; then
  if [ "$only" = class ]; then
    step "waiting for the class service to be free"
    wait_for_class
  fi
  if [ "$only" = club ]; then
    step "waiting for the square to be empty"
    wait_for_class square
  fi
  timeout="$wait_timeout"
  [ "$only" != registration ] || timeout="$registration_wait_timeout"
  step "recreating ${only} and waiting until it is healthy"
  compose up -d --no-deps --force-recreate --wait --wait-timeout "$timeout" "$only"
  # Remembered, so that a later `docker compose up` does not go back to the old tag. A failure here stops the script.
  if [ "$only" = gateway ]; then check_gateway; fi
  update_env .env "${only_var}=${tag}" || { echo "deploy: could not write ${only_var} to .env" >&2; exit 1; }
  echo "deploy: done, ${only} runs ${tag}"
  exit 0
fi

step "recreating registration (migrates the database) and waiting until it is healthy"
compose up -d --no-deps --force-recreate --wait --wait-timeout "$registration_wait_timeout" registration

step "waiting for the class service to be free"
wait_for_class
if [ "$probe" = club-live-v1 ]; then
  sleep 6
  legacy_empty
fi

step "recreating class and waiting until it is healthy"
compose up -d --no-deps --force-recreate --wait --wait-timeout "$wait_timeout" class

# Class startup can take minutes. Do not use the count from before it to stop the club.
if [ "$probe" != fresh ] && [ "$now" != 1 ]; then
  wait_for_class square
  legacy_empty
fi
step "recreating club and waiting until it is healthy"
compose up -d --no-deps --force-recreate --wait --wait-timeout "$wait_timeout" club

# gateway depends on the one-shot live-grants job. Compose waits for its successful exit.
step "granting limited database access and starting the gateway and other services"
compose up -d --build --wait --wait-timeout "$wait_timeout"
check_gateway

step "having the proxy use this folder's Caddyfile"
# The Caddyfile is mounted as a single file. A new copy put in its place (tar, git, an editor that writes a new file)
# is a new file, which the running container does not see: then the proxy is recreated, which mounts and loads it.
# Otherwise it is told to load the file again, which is graceful, and changes nothing when the file is the same.
mounted="$(compose exec -T caddy cat /etc/caddy/Caddyfile | cksum)"
if [ "$mounted" != "$(cksum < Caddyfile)" ]; then
  echo "deploy: the proxy does not see this Caddyfile, recreating it"
  compose up -d --no-deps --force-recreate --wait --wait-timeout "$wait_timeout" caddy
else
  compose exec -T caddy caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile
fi

# Remembered, so that a later `docker compose up` does not go back to the old tag, and every service runs it from now
# on: the tags of single services go. A failure here stops the script.
[ "$(compose exec -T caddy cat /etc/caddy/Caddyfile | cksum)" = "$(cksum < Caddyfile)" ] ||
  { echo "deploy: proxy mount still differs from Caddyfile" >&2; exit 1; }
update_env .env "IMAGE_TAG=${tag}" -REGISTRATION_TAG -CLASS_TAG -CLUB_TAG -GATEWAY_TAG ||
  { echo "deploy: could not write IMAGE_TAG to .env" >&2; exit 1; }
echo "deploy: done, running ${tag}"
