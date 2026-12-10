# Node.js 运行环境安装指南

本记忆系统完全基于 **Node.js 原生标准库** 编写（**零第三方 npm 依赖**，无需执行 `npm install`，也无需安装 Python、Docker 或向量数据库），但**运行本身依赖 Node.js 18 及以上环境**。

如果你电脑里还没有装过 Node.js，按下面对应系统花 1 分钟装好即可。

---

## 一、快速自检：先看电脑里有没有装

打开终端（Windows 按 `Win + R` 输入 `cmd` 回车；macOS / Linux 打开 Terminal），运行：

```bash
node -v
```

- 如果输出 `v18.x.x`、`v20.x.x`、`v22.x.x` 或更高版本 → **环境已就绪**，直接跳过本文，双击 `start-console.cmd`（或运行 `node ui/server.js`）即可使用。
- 如果提示「不是内部或外部命令 / command not found」或版本号低于 `v18` → 按下方步骤安装。

---

## 二、Windows 安装方式（推荐 3 选 1）

### 方式 1：双击项目自带的 `setup-env.cmd` 一键安装（最省事）

1. 在解压后的项目根目录，直接双击 **`setup-env.cmd`**。
2. 工具会自动检测本机 Node.js 版本；如果未安装，输入 `1` 回车，自动调用 Windows 内置 `winget` 安装 **Node.js LTS 长期支持版**。
3. 安装完成后，**关闭旧窗口**，直接双击 **`start-console.cmd`** 即可启动本地 Web 控制台。

### 方式 2：国内高速镜像下载 `.msi` 安装包（无外网 / 没装 winget 推荐）

1. 浏览器打开国内镜像站：`https://npmmirror.com/mirrors/node/latest-v22.x/`
2. 下载 **`node-v22.x.x-x64.msi`**（64 位 Windows 选 `x64`，ARM 设备选 `arm64`）。
3. 双击 `.msi` 安装包，一路点 **Next / 下一步** 即可（默认已勾选 `Add to PATH`，不要取消）。
4. 装完后**重新打开**命令提示符或双击 `start-console.cmd`。

### 方式 3：官方安装包

访问 `https://nodejs.org/`，点击下载 **LTS（长期支持版）** 安装包，一路下一步安装即可。

---

## 三、macOS 安装方式（任选其一）

- **使用 Homebrew（推荐）**：
  ```bash
  brew install node@22
  ```
- **直接下载安装包**：
  打开 `https://nodejs.org/` 或国内镜像 `https://npmmirror.com/mirrors/node/latest-v22.x/`，下载 `.pkg` 文件双击安装。
- **使用项目自检脚本**：
  ```bash
  bash setup-env.sh
  ```

---

## 四、Linux 安装方式（任选其一）

- **使用 nvm（推荐，免 root 权限）**：
  ```bash
  curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash
  source ~/.bashrc
  nvm install --lts
  ```
- **Ubuntu / Debian（APT）**：
  ```bash
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
  sudo apt-get install -y nodejs
  ```

---

## 五、常见问题

1. **刚装完 Node.js，在原终端里还是提示找不到 `node`？**
   - 因为环境变量 PATH 需要新开的终端窗口才会生效。**关闭当前终端或重启一次 Agent 客户端**后再试即可。
2. **需要跑 `npm install` 吗？**
   - **完全不需要！** 本项目 0 第三方依赖，装好 Node.js 就能直接运行 `node ui/server.js` 和 `node cmem.js`。
