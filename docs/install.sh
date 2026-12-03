#!/usr/bin/env bash
# Macify moved to the Macify OS organization. This runs the new installer.
set -euo pipefail
curl -fsSL --proto '=https' https://macifyos.github.io/macify/install.sh | bash
