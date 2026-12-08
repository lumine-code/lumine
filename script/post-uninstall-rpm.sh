#!/bin/sh

# https://github.com/lumine-code/lumine/issues/544
# This check works only for RPMs
if [ $1 -ge 1 ]; then
    # Package upgrade, do not uninstall
    exit 0
fi

LUMINE_SCRIPT_PATH='/usr/bin/${executable}'

if [ -f "$LUMINE_SCRIPT_PATH" ]
then
  rm "$LUMINE_SCRIPT_PATH"
fi

if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database /usr/share/applications || true
fi
