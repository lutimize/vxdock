#!/bin/sh
# Builds vxinit and writes it into src/vxinit.ts. Needs gcc on x86-64 Linux.
set -eu
cd "$(dirname "$0")"
gcc -Os -Wall -Wextra -Werror -static -nostdlib -ffreestanding -fno-stack-protector -fno-asynchronous-unwind-tables \
  -fcf-protection=none -fno-tree-loop-distribute-patterns -Wl,--build-id=none,-z,noseparate-code,-z,noexecstack -s -o vxinit vxinit.c
{
  echo '// Made by guest/build.sh from guest/vxinit.c. Do not edit.'
  printf 'export const VXINIT = "%s";\n' "$(gzip -9n < vxinit | base64 -w0)"
} > ../src/vxinit.ts
ls -l vxinit
