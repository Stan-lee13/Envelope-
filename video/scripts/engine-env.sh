# Source this before a render: `source video/scripts/engine-env.sh`
ENGINE_ROOT=${ENGINE_ROOT:-/tmp/envelope-engine}
export LD_LIBRARY_PATH="$ENGINE_ROOT/libs/usr/lib/x86_64-linux-gnu:$ENGINE_ROOT/libs/lib/x86_64-linux-gnu${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
export FONTCONFIG_PATH="$ENGINE_ROOT/libs/etc/fonts"
export CHROME="$ENGINE_ROOT/chrome"
