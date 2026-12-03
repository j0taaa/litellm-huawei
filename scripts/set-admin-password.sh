#!/usr/bin/env bash
set -euo pipefail
umask 077
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."

if [[ ! -f .env ]]; then
  printf '%s\n' 'Create .env before setting the admin password.' >&2
  exit 1
fi

apply=true
if [[ ${1:-} == --prepare ]]; then
  apply=false
  shift
fi

if [[ $# == 2 && $1 == --password-file ]]; then
  password=$(<"$2")
elif [[ $# == 0 ]]; then
  IFS= read -rs -p 'New LiteLLM admin password: ' password </dev/tty
  printf '\n' >/dev/tty
  IFS= read -rs -p 'Confirm admin password: ' confirm </dev/tty
  printf '\n' >/dev/tty
  if [[ $password != "$confirm" ]]; then
    printf '%s\n' 'Passwords do not match.' >&2
    exit 1
  fi
else
  printf '%s\n' 'Usage: scripts/set-admin-password.sh [--prepare] [--password-file PATH]' >&2
  exit 2
fi

printf '%s' "$password" | python3 -c '
import json
import os
import re
import sys
import tempfile
from pathlib import Path

password = sys.stdin.read()
if not password or any(ord(char) < 32 for char in password):
    sys.exit("Enter a nonempty password on a single line.")

env = Path(".env")
config = env.read_text()
config = re.sub(r"(?m)^[ \t]*(?:export[ \t]+)?UI_PASSWORD[ \t]*=.*(?:\n|$)", "", config)
encoded = json.dumps(password, ensure_ascii=False).replace("$", r"\$")
with tempfile.NamedTemporaryFile(mode="w", dir=env.parent, delete=False) as out:
    out.write(config.rstrip("\n") + "\nUI_PASSWORD=" + encoded + "\n")
os.replace(out.name, env)
'
unset password UI_PASSWORD

if $apply; then
  docker compose up -d --no-deps --force-recreate --wait litellm
fi
printf '%s\n' 'The admin password is saved in .env.'
