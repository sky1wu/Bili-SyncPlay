#!/usr/bin/env bash
# Shared by all Ubuntu 24.04 x64 browser jobs. Avoid the large FFmpeg apt
# dependency tree that exhausted hosted jobs before the matrix could finish.
set -euo pipefail

dir=$(mktemp -d "${RUNNER_TEMP:?}/browser-tools.XXXXXXXX")
wheel="$dir/imageio_ffmpeg.whl"
curl --fail --silent --show-error --location --retry 2 --max-time 90 \
  https://files.pythonhosted.org/packages/a0/2d/43c8522a2038e9d0e7dbdf3a61195ecc31ca576fb1527a528c877e87d973/imageio_ffmpeg-0.6.0-py3-none-manylinux2014_x86_64.whl \
  --output "$wheel"
echo "c7e46fcec401dd990405049d2e2f475e2b397779df2519b544b8aab515195282  $wheel" | sha256sum --check
unzip -p "$wheel" imageio_ffmpeg/binaries/ffmpeg-linux-x86_64-v7.0.2 > "$dir/ffmpeg"
chmod +x "$dir/ffmpeg"
"$dir/ffmpeg" -version
echo "$dir" >> "${GITHUB_PATH:?}"
