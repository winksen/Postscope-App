#!/bin/sh
# Any CI system: one scan, every report, and the exit code of the policy. Run it from the repository root after building
# or installing the CLI (npm run build:node, then node dist-node/cli.js). The reports are written even when the scan fails.
#   0 policy passed, 1 policy failed, 2 usage error
set -u
node "${POSTSCOPE_CLI:-dist-node/cli.js}" scan collections --fail-on critical \
  --report junit=postscope-junit.xml --report html=postscope-report.html --report sarif=postscope.sarif
code=$?
echo "PostScope exit code: $code"
exit "$code"
