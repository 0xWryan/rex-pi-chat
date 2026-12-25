#!/bin/sh
# Resolve the launcher symlink without changing the caller's working directory.
script=$(realpath "$0") || exit 1
root=$(dirname "$(dirname "$script")")

# A non-interactive Rex shell may miss the user's mise activation.
supported_node() {
  command -v "$1" >/dev/null 2>&1 || return 1
  version=$("$1" -v 2>/dev/null) || return 1
  case "$version" in
    v*.*) version=${version#v} ;;
    *) return 1 ;;
  esac
  major=${version%%.*}
  rest=${version#*.}
  minor=${rest%%.*}
  minor=${minor%%-*}
  case "$major:$minor" in
    ''|*:|:*|*[!0-9:]*) return 1 ;;
  esac
  [ "$major" -gt 22 ] || { [ "$major" -eq 22 ] && [ "$minor" -ge 19 ]; }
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
  channel=$(node -p 'require(process.argv[1]).piChatChannel || "main"' "$root/package.json") || exit 1
  case "$channel" in
    main) exec sh "$root/scripts/install.sh" update ;;
    stable) exec npm install --global --ignore-scripts --no-audit --no-fund rex-pi-chat@latest ;;
    *) echo '无法识别更新渠道，请检查安装来源。' >&2; exit 1 ;;
  esac
fi

# Use the same Pi as npm start, even from a different project.
export PATH="$root/node_modules/.bin:$PATH"
if [ "${1:-}" = login ]; then
  shift
  usage='pi-chat login PROVIDER [--api-key|--no-browser] [--lang en|zh-CN]'
  case "${1:-}" in
    -h|--help|'') echo "$usage"; exit 0 ;;
    -*|*[!a-zA-Z0-9._-]*) echo 'Invalid provider name' >&2; exit 1 ;;
  esac
  provider=$1
  shift
  auth_flag=
  language=
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --api-key|--no-browser)
        [ -z "$auth_flag" ] || { echo "$usage" >&2; exit 1; }
        auth_flag=$1 ;;
      --lang|--lang=*)
        [ -z "$language" ] || { echo "$usage" >&2; exit 1; }
        if [ "$1" = --lang ]; then shift; language=${1:-}; else language=${1#--lang=}; fi
        case "$language" in en|zh-CN) ;; *) echo "$usage" >&2; exit 1 ;; esac ;;
      *) echo "$usage" >&2; exit 1 ;;
    esac
    shift
  done
  set -- "$provider"
  if [ -n "$auth_flag" ]; then set -- "$@" "$auth_flag"; fi
  pi auth login "$@" || exit 1
  set --
  if [ -n "$language" ]; then set -- --lang "$language"; fi
fi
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

# Share compiled modules with the bundled Pi across launches. Respect Node overrides.
if [ -z "${NODE_COMPILE_CACHE+x}" ] && [ "${NODE_DISABLE_COMPILE_CACHE:-}" != 1 ] && [ -n "${HOME:-}" ]; then
  export NODE_COMPILE_CACHE="${XDG_CACHE_HOME:-$HOME/.cache}/rex-pi-chat/node"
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
