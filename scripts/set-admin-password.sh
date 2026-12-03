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
if len(password) < 12 or any(ord(char) < 32 for char in password):
    sys.exit("Enter a password of at least 12 characters on a single line.")

env = Path(".env")
config = env.read_bytes()
config = re.sub(rb"(?m)^[ \t]*(?:export[ \t]+)?UI_PASSWORD[ \t]*=.*(?:\n|$)", b"", config)
encoded = json.dumps(password, ensure_ascii=False).replace("$", "$$")
with tempfile.NamedTemporaryFile(mode="wb", dir=env.parent, delete=False) as out:
    out.write(config + (b"\n" if config and not config.endswith(b"\n") else b""))
    out.write(("UI_PASSWORD=" + encoded + "\n").encode())
os.replace(out.name, env)
'
unset password UI_PASSWORD

if $apply; then
  docker compose up -d --no-deps --force-recreate --wait litellm
fi
printf '%s\n' 'The admin password is saved in .env.'
