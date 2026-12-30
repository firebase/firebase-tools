#!/bin/bash
set -e # Immediately exit on failure

if [ -z "${GCLOUD_PROJECT:-}" ]; then
  echo "Error: GCLOUD_PROJECT environment variable must be set (e.g., GCLOUD_PROJECT=my-disposable-test-project npm run test:functions-deploy)." >&2
  echo "Warning: This test deploys with --force and can delete existing functions (see scripts/functions-deploy-tests/README.md)." >&2
  exit 1
fi

# Globally link the CLI for the testing framework
./scripts/clean-install.sh

# Create a secret for testing if it doesn't exist
firebase functions:secrets:get TOP --project $GCLOUD_PROJECT || (echo secret | firebase functions:secrets:set --data-file=- TOP --project $GCLOUD_PROJECT -f)

(cd scripts/functions-deploy-tests/functions && npm i)

mocha scripts/functions-deploy-tests/tests.ts