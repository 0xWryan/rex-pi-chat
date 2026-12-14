#!/bin/sh
# Resolve the launcher symlink without changing the caller's working directory.
script=$(realpath "$0") || exit 1
root=$(dirname "$(dirname "$script")")

# A non-interactive Rex shell may miss the user's mise activation.
supported_node() {
  command -v "$1" >/dev/null 2>&1 || return 1
  "$1" -e 'const [major,minor] = process.versions.node.split(".").map(Number); process.exit(major > 22 || major === 22 && minor >= 19 ? 0 : 1)' 2>/dev/null
}
if ! supported_node node; then
  runtime=$(cd "$root" && mise which node 2>/dev/null) || runtime=
  if [ -n "$runtime" ] && [ -x "$runtime" ] && supported_node "$runtime"; then
    export PATH="${runtime%/*}:$PATH"
  else
    current=$(node -v 2>/dev/null) || current='未安装'
    echo "Pi Chat 需要 Node.js 22.19 或以上版本，当前为 ${current}。" >&2
    exit 1
  fi
fi

# Update only npm-managed installations. Never overwrite a source checkout or npm link.
if [ "${1:-}" = update ]; then
  if [ "$#" -ne 1 ]; then
    echo '用法  pi-chat update' >&2
    exit 1
  fi
  modules=$(npm root -g) || exit 1
  if [ -L "$modules/rex-pi-chat" ] || [ ! -d "$modules/rex-pi-chat" ] ||
     [ "$(realpath "$modules/rex-pi-chat")" != "$root" ]; then
    echo "当前命令不属于此 npm 全局安装。源码版请在 $root 中运行 git pull --ff-only && npm ci && npm run build。" >&2
    exit 1
  fi
  exec sh "$root/scripts/install.sh" update
fi

# Use the same Pi as npm start, even from a different project.
export PATH="$root/node_modules/.bin:$PATH"
if [ "${1:-}" = pi ]; then
  shift
  exec pi "$@"
fi
if [ ! -f "$root/dist/main.js" ]; then
  if [ -f "$root/tsconfig.json" ]; then
    (cd "$root" && npm run --silent build) || exit 1
  else
    echo 'Pi Chat 缺少构建产物。请按 README 中的安装步骤重新安装。' >&2
    exit 1
  fi
fi

# Rex chooses the pane icon from the foreground job. Replace this shell directly
# for normal launches so signals reach Node without an orphan wrapper; under
# `npm start`, isolate it in its own foreground group so Rex sees `pi` over npm.
if [ -n "${REX_BLOCK:-}" ] && [ -t 0 ] && [ -t 1 ]; then
  if [ -n "${npm_lifecycle_event:-}" ]; then
    set -m
    trap 'trap - TERM; kill -TERM $(jobs -p) 2>/dev/null || true' TERM
    trap 'trap - HUP; kill -HUP $(jobs -p) 2>/dev/null || true' HUP
    trap 'trap - INT; kill -INT $(jobs -p) 2>/dev/null || true' INT
    node "$root/scripts/pi" "$@"
  else
    exec node "$root/scripts/pi" "$@"
  fi
else
  exec node "$root/dist/main.js" "$@"
fi
