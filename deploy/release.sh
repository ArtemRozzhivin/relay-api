#!/usr/bin/env bash
# Runs one release on the server: the images CI built from a commit of main.
# The relay-release command document (deploy/ssm-release.yml) first fast-forwards
# this checkout to that commit, so compose.yml and the Caddyfile match its images.
# The deploy workflow runs it through AWS Systems Manager; by hand it is:
#
#   cd ~/relay-api && git pull && deploy/release.sh "$(git rev-parse HEAD)"
set -euo pipefail

main() {
  local sha=${1:?the commit to release}

  cd "$(dirname "$0")"

  # Written into .env, so a reboot or a compose command typed later keeps to
  # this release instead of whatever :main points at by then. Back to an
  # earlier one: run this with that commit.
  if grep -q '^RELAY_TAG=' .env; then
    sed -i "s/^RELAY_TAG=.*/RELAY_TAG=${sha}/" .env
  else
    echo "RELAY_TAG=${sha}" >>.env
  fi

  docker compose pull --quiet
  # migrate runs first; if it fails, the API and the worker are left as they
  # were, and so is the exit status.
  docker compose up -d --wait --remove-orphans
  # Images no container uses: earlier releases, which the registry still has.
  docker image prune -af >/dev/null

  echo "released ${sha:0:7}: $(git log -1 --format=%s "$sha" | cut -c1-72)"
}

main "$@"
