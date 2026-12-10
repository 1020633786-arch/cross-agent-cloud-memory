#!/usr/bin/env bash
set -euo pipefail

echo "============================================================"
echo "  跨Agent云端记忆系统 · Node.js 运行环境检测与安装向导"
echo "============================================================"
echo "[说明] 本工具依赖 Node.js 18+ 运行环境（零第三方 npm 包，无需 Python / Docker）。"
echo ""

if command -v node >/dev/null 2>&1; then
  VER="$(node -v)"
  MAJOR="${VER#v}"
  MAJOR="${MAJOR%%.*}"
  if [ "$MAJOR" -ge 18 ]; then
    echo "[通过] 已检测到 Node.js $VER，满足运行要求！"
    echo "       现在可以运行：node ui/server.js 或 node cmem.js init"
    exit 0
  else
    echo "[提示] 当前 Node.js 版本为 $VER，需要升级到 18+（推荐 22 LTS）。"
  fi
else
  echo "[提示] 未检测到 Node.js 运行环境，需要先安装 Node.js 18+。"
fi

echo ""
OS="$(uname -s)"
if [ "$OS" = "Darwin" ]; then
  echo "macOS 推荐安装方式（任选其一）："
  echo "  1) Homebrew：brew install node@22"
  echo "  2) 官方安装包：https://nodejs.org/ （或国内镜像 https://npmmirror.com/mirrors/node/latest-v22.x/）"
  echo "  3) nvm：curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash && nvm install --lts"
else
  echo "Linux 推荐安装方式（任选其一）："
  echo "  1) nvm（推荐，不污染系统包）："
  echo "     curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash"
  echo "     source ~/.bashrc && nvm install --lts"
  echo "  2) Ubuntu / Debian (NodeSource)："
  echo "     curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt-get install -y nodejs"
  echo "  3) 国内镜像二进制包：https://npmmirror.com/mirrors/node/latest-v22.x/"
fi
echo ""
echo "详细步骤见：docs/INSTALL-NODE.md"
