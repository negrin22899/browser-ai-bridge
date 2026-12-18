# 🌉 Browser AI Bridge

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Node.js](https://img.shields.io/badge/Node.js-22.12+-green.svg)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.6+-blue.svg)](https://www.typescriptlang.org/)
[![GitHub Stars](https://img.shields.io/github/stars/negrin22899/browser-ai-bridge?style=social)](https://github.com/negrin22899/browser-ai-bridge)
[![GitHub Issues](https://img.shields.io/github/issues/negrin22899/browser-ai-bridge)](https://github.com/negrin22899/browser-ai-bridge/issues)

**Connect local models, official APIs and permitted browser chats to your code editor.**

Browser-session support depends on each service's terms; a working adapter does
not establish permission to automate that service. Official APIs, local compatible
servers, and configurable permitted browser interfaces are supported.
See [hybrid and custom provider setup (Russian)](./docs/ru/HYBRID.md).

[English](./docs/en/QUICK_START.md) | [Русский](./docs/ru/README.md)

---

## ✨ Features

| Feature | Description |
|---------|-------------|
| 🔑 No API Keys | Uses your browser session |
| 🆓 Free to Use | If you have free access to AI |
| 🔌 OpenAI Compatible | Works with VS Code, Cursor, JetBrains |
| 🤖 Multiple AI | Gemini, ChatGPT, Claude, DeepSeek |
| 🖥️ Desktop App | Easy GUI for beginners |
| ⌨️ CLI | For developers and automation |
| 🔒 Local bridge | Prompts are sent to your selected AI provider; use a local model for local inference |
| 🔧 Extensible | Plugin system for custom providers |

---

## 📥 Download

### For Beginners (Recommended)

[Release 1.2.5](https://github.com/negrin22899/browser-ai-bridge/releases/tag/v1.2.5)

**Just download and install — no command line needed!**

| Platform | Download |
|----------|----------|
| Windows x64 | [.exe](https://github.com/negrin22899/browser-ai-bridge/releases/download/v1.2.5/Browser-AI-Bridge-1.2.5-win-x64.exe) |
| macOS (Apple Silicon) | [.dmg](https://github.com/negrin22899/browser-ai-bridge/releases/download/v1.2.5/Browser-AI-Bridge-1.2.5-mac-arm64.dmg) |
| Linux x64 | [.AppImage](https://github.com/negrin22899/browser-ai-bridge/releases/download/v1.2.5/Browser-AI-Bridge-1.2.5-linux-x86_64.AppImage) |

**Installation:**
1. Download the installer for your OS
2. Run the installer
3. Open Browser AI Bridge
4. Sign in to your AI (Gemini, ChatGPT, Claude, or DeepSeek)
5. Start coding!

### For Developers

```bash
# Build the current development version
git clone https://github.com/negrin22899/browser-ai-bridge.git
cd browser-ai-bridge
npm ci
npm --prefix apps/desktop ci
npm run build
npm --prefix apps/desktop start
```

📖 [Developer Guide](./docs/en/QUICK_START.md)

---

## 🚀 Quick Start

### Step 1: Choose a connection method

In the desktop app, open **Providers → Connect AI** and choose an API/local server,
a dedicated browser login for background use, or an open browser tab via local CDP.
Select your project folder and use **Test response** to verify a reply.
See [setup and CLI commands](./docs/ru/HYBRID.md).

For a permitted browser connection:

Use **Open sign-in window**, sign in, leave the chat open, and choose **Check open chat**.
Examples of implemented site adapters (permission and live compatibility must be checked separately):
- **Gemini**: https://gemini.google.com
- **ChatGPT**: https://chatgpt.com
- **Claude**: https://claude.ai
- **DeepSeek**: https://chat.deepseek.com

### Step 2: Start the Server

**Desktop App:**
- Open Browser AI Bridge
- Click "Start Server"

**CLI:**
```bash
bab login --site gemini
bab serve --connection managed --site gemini --workspace /path/to/your/project
```

### Step 3: Configure Your IDE

**Cursor:**
```
Settings → AI → API
API URL: http://localhost:3000/v1/chat/completions
Model: gemini
```

**VS Code:**
1. Install AI extension (Continue, Cody, etc.)
2. Set API URL: `http://localhost:3000/v1/chat/completions`
3. Set Model: `gemini`

---

## 🛠️ CLI Commands

| Command | Description |
|---------|-------------|
| `bab init` | Quick setup |
| `bab setup` | Detailed setup wizard |
| `bab doctor` | Check system requirements |
| `bab test` | Run smoke test |
| `bab serve` | Start API server |
| `bab chat` | Quick chat message |
| `bab providers` | List available providers |

---

## 🤖 Supported AI Providers

| Provider | URL | Status |
|----------|-----|--------|
| 🟢 Gemini | gemini.google.com | ✅ Adapter implemented |
| 🟢 ChatGPT | chatgpt.com | ✅ Implemented |
| 🟢 Claude | claude.ai | ✅ Implemented |
| 🟢 DeepSeek | chat.deepseek.com | ✅ Implemented |

> CI tests all three connection methods against local fixtures. Live provider interfaces require separate verification and permission to automate them; these checks do not establish service availability or permitted use.

---

## 📖 Documentation

| Language | Quick Start | Full Guide |
|----------|-------------|------------|
| 🇺🇸 English | [Quick Start](./docs/en/QUICK_START.md) | [User Guide](./USER_GUIDE.md) |
| 🇷🇺 Русский | [Быстрый старт](./docs/ru/QUICK_START.md) | [Руководство](./docs/ru/ARCHITECTURE.md) |

---

## ❓ FAQ

**Q: Is it free?**
A: Yes! You just need free access to the AI service.

**Q: Do I need API keys?**
A: Official APIs generally need a key. Local compatible servers may work without one; permitted browser connections use a saved browser session.

**Q: Which AI should I use?**
A: Use a local compatible model or an official API for a documented programmatic connection. Browser adapters require permission and verification against the current interface.

**Q: Is my data safe?**
A: The bridge runs locally. Prompts and context are sent to the AI provider you select; use a local model if they must stay on your computer.

---

## 📞 Support

- 🐛 [Issues](https://github.com/negrin22899/browser-ai-bridge/issues)
- 💬 [Discussions](https://github.com/negrin22899/browser-ai-bridge/discussions)

---

## 📄 License

MIT

---

Made with ❤️ by Browser AI Bridge Team
