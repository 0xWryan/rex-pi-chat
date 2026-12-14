#!/bin/sh
# Install a clean build of main. Keep the existing command intact until the build passes.
set -eu

install_pi_chat() {
  for tool in node npm git realpath; do
    command -v "$tool" >/dev/null || { echo "缺少命令 ${tool}，请先安装。" >&2; exit 1; }
  done
  node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 22 || major === 22 && minor >= 19 ? 0 : 1)' ||
    { echo "请升级到 Node.js 22.19 或更高版本，当前为 $(node -v)。" >&2; exit 1; }

  work=$(mktemp -d "${TMPDIR:-/tmp}/pi-chat.XXXXXXXX")
  trap 'rm -rf "$work"' EXIT
  trap 'exit 1' HUP INT TERM
  echo '正在获取 Pi Chat …'
  git clone --quiet --depth 1 --branch main --single-branch https://github.com/0xWryan/rex-pi-chat.git "$work/source"
  cd "$work/source"
  prefix=$(npm prefix -g)
  revision=$(git rev-parse HEAD)
  if [ "${1:-}" = update ] && [ -x "$prefix/bin/pi-chat" ] &&
     [ "$(node -p "require(process.argv[1]).gitHead" "$(npm root -g)/rex-pi-chat/package.json" 2>/dev/null)" = "$revision" ]; then
    echo 'Pi Chat 已是最新版本。'
    "$prefix/bin/pi-chat" --version
    exit 0
  fi
  npm ci --ignore-scripts --include=dev --no-audit --no-fund
  npm pkg set "gitHead=$revision"
  npm run --silent build
  node dist/main.js --version
  # Keep the tested dependency versions when npm installs the global package.
  cp package-lock.json npm-shrinkwrap.json
  archive=$(npm pack --ignore-scripts --silent)
  npm install --global --ignore-scripts --no-audit --no-fund "./$archive"
  "$prefix/bin/pi-chat" --version
  if [ "$(command -v pi-chat || true)" != "$prefix/bin/pi-chat" ]; then
    echo "请将 $prefix/bin 放在 PATH 前面，或直接运行 $prefix/bin/pi-chat。"
  else
    echo '安装完成。在目标项目目录运行 pi-chat 即可。'
  fi
}

install_pi_chat "$@"
