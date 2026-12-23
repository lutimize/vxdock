#!/usr/bin/env bash
# The session in the video. It types each command and runs it: nothing is replayed.
# Needs . ~/virtax/env, vxdock on unix:///tmp/vxdock.sock, the images pulled, and
# in $TESTLOG the output of the last full `npm run test:e2e`.
set -u
cd "$(dirname "$0")/.."
export DOCKER_HOST=unix:///tmp/vxdock.sock COMPOSE_PROGRESS=quiet
type_() { local n; for ((n = 0; n < ${#1}; n++)); do printf '%s' "${1:n:1}"; sleep "${SLOW:-0.022}"; done; }
say() { printf '\033[36m'; type_ "# $1"; printf '\033[0m\n'; sleep "${2:-0.8}"; }
run() { printf '\033[32m$\033[0m '; type_ "$1"; printf '\n'; eval "$1"; sleep "${2:-1}"; }
page() { sleep "${1:-1.5}"; printf '\033[2J\033[H'; }
TIMEFORMAT=$'\033[33m%3R s\033[0m'

page 0
say "vxdock: the Docker Engine API on virtax. This is the ordinary docker CLI."
run "docker version --format '{{.Client.Version}} -> {{.Server.Platform.Name}}, API {{.Server.APIVersion}}'"
say "Every container is a microVM: each run has a kernel of its own."
run "docker run --rm busybox:1.37 cat /proc/sys/kernel/random/boot_id"
run "docker run --rm busybox:1.37 cat /proc/sys/kernel/random/boot_id" 2
page

say "Compose, unchanged: Postgres with a health check and a volume, then nginx."
run "cat demo/compose.yaml" 2
run "docker compose -f demo/compose.yaml up -d --wait"
run "docker compose -f demo/compose.yaml ps --format 'table {{.Service}}\t{{.Status}}\t{{.Ports}}'" 2
run "docker compose -f demo/compose.yaml down -v"
page

say "Docker's own commit keeps files only. Here is a Postgres, started and loaded:"
run "docker run -d --name origin -e POSTGRES_PASSWORD=pw postgres:17-alpine"
until docker exec origin psql -h 127.0.0.1 -U postgres -qtAc 'select 1' >/dev/null 2>&1; do sleep 0.2; done
run "docker exec origin psql -U postgres -c 'create table orders as select n, md5(n::text) ref from generate_series(1, 300000) n'"
say "On vxdock, commit of a running container keeps its memory too:"
run "time docker commit origin warm" 2
say "So these do not start Postgres. They go on from that moment:"
for n in 1 2 3; do run "time docker run -d --name fork$n warm" 0.6; done
page 2

say "One server process, now in four machines: the same start time, the same rows."
q="select pg_postmaster_start_time(), count(*) from orders"
for each in origin fork1 fork2 fork3; do run "docker exec $each psql -U postgres -tAc '$q'" 0.3; done
say "They share nothing. Break one:"
run "docker exec fork1 psql -U postgres -c 'drop table orders'"
run "docker exec fork1 psql -U postgres -tAc 'select count(*) from orders'"
run "docker exec fork2 psql -U postgres -tAc 'select count(*) from orders'" 2
page

say "The daemon keeps no state: it is all in the cluster. Kill it."
run "kill -9 \$(pgrep -f src/main.ts); docker ps"
run "node src/main.ts --host unix:///tmp/vxdock.sock 2>/tmp/vxdock.log & sleep 2"
run "docker ps --format 'table {{.Names}}\t{{.Image}}\t{{.Status}}'"
run "docker exec fork3 psql -U postgres -tAc 'select count(*) from orders'" 2
page

say "The last full run of the tests: the real docker CLI, Compose and Testcontainers,"
say "against this cluster (virtax in a nested VM on a desktop PC)."
run "grep -E '^(✔|✖|ℹ (tests|pass|fail))' $TESTLOG | cut -c1-102" 5
