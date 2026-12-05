#!/bin/sh
# Scheduled run: retrieve one Postman collection, scan it, keep the reports. Run it from a job that your own CI schedules
# (see scheduled-fetch.yml and scheduled-fetch.gitlab-ci.yml). PostScope never schedules anything itself.
#
# Credential scope: the job needs POSTMAN_API_KEY and nothing else. Store it as a CI secret, give it to this one job and
# use a key that belongs to a service account that can only read the workspace holding the collection. Never print it.
#
# Exit codes (the same as postscope):
#   0 scan passed   1 policy failed   2 usage error
#   10 the key was refused   11 collection not found   12 rate limited   13 source unavailable   14 unusable response
# A fetch problem never reaches the scan: no scan, no report and no success is produced from input that was not retrieved.
# 12 and 13 are retried a few times; if they persist the job fails (it is not skipped and it does not pass) so that a
# source that stays unreachable is visible. The retrieved collection stays in $POSTSCOPE_SOURCE_DIR and is not a report:
# publish only the files listed under REPORTS below.
set -u
CLI="${POSTSCOPE_CLI:-dist-node/cli.js}"
COLLECTION_ID="${POSTSCOPE_COLLECTION_ID:?Set POSTSCOPE_COLLECTION_ID to the collection id}"
SOURCE_DIR="${POSTSCOPE_SOURCE_DIR:-postscope-source}"
ATTEMPTS="${POSTSCOPE_FETCH_ATTEMPTS:-3}"
WAIT="${POSTSCOPE_FETCH_WAIT_SECONDS:-30}"
MAX_AGE="${POSTSCOPE_MAX_AGE_HOURS:-24}"
FILE="$SOURCE_DIR/collection.postman_collection.json"
mkdir -p "$SOURCE_DIR"

attempt=1
while :; do
  node "$CLI" fetch postman --collection "$COLLECTION_ID" --output "$FILE"
  code=$?
  case "$code" in
    0) break ;;
    12 | 13)
      if [ "$attempt" -lt "$ATTEMPTS" ]; then
        echo "PostScope: source not available now (exit $code), attempt $attempt of $ATTEMPTS. Waiting $WAIT seconds."
        attempt=$((attempt + 1))
        sleep "$WAIT"
        continue
      fi
      echo "PostScope: the source stayed unavailable after $ATTEMPTS attempts. Nothing was scanned and nothing is published."
      exit "$code"
      ;;
    *)
      echo "PostScope: the collection was not retrieved (exit $code). Nothing was scanned and nothing is published."
      exit "$code"
      ;;
  esac
done

# The scan only runs on a file that is still exactly what was downloaded and was checked recently.
node "$CLI" fetch status "$FILE" --max-age-hours "$MAX_AGE" || {
  echo "PostScope: the retrieved file is not a current copy of the source. Nothing was scanned."
  exit 2
}

# REPORTS: the only files to publish. The collection itself is not uploaded by default.
node "$CLI" scan "$FILE" --fail-on critical \
  --report junit=postscope-junit.xml --report html=postscope-report.html --report sarif=postscope.sarif
code=$?
echo "PostScope exit code: $code"
exit "$code"
