#!/bin/sh

LUMINE_SCRIPT_PATH='/usr/bin/${executable}'

if [ -f "$LUMINE_SCRIPT_PATH" ]
then
  rm "$LUMINE_SCRIPT_PATH"
fi

if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database /usr/share/applications || true
fi
