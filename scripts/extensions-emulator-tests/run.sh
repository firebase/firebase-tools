#!/bin/bash

if [ -z "${FBTOOLS_TARGET_PROJECT:-}" ]; then
  echo "Error: FBTOOLS_TARGET_PROJECT environment variable must be set (e.g., FBTOOLS_TARGET_PROJECT=demo-test npm run test:extensions-emulator)." >&2
  exit 1
fi

source scripts/set-default-credentials.sh
./scripts/clean-install.sh

(
  cd scripts/extensions-emulator-tests/functions
  npm install
)

mocha scripts/extensions-emulator-tests/tests.ts
