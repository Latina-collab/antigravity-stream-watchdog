import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, "..");
const UI_DIR = path.join(PROJECT_ROOT, "ui");
const VENDOR_FILE = path.join(UI_DIR, "vendor", "mcp-ext-apps.bundle.js");
const SRC_DIR = path.join(UI_DIR, "src");
const OUT_HTML = path.join(UI_DIR, "app.html");

function ensureVendorSdk() {
  if (fs.existsSync(VENDOR_FILE) && fs.statSync(VENDOR_FILE).size > 50_000) {
    return fs.readFileSync(VENDOR_FILE, "utf8");
  }
  const sourceHtml = path.join(os.homedir(), ".gemini", "config", "plugins", "dsh-pet", "ui", "app.html");
  if (!fs.existsSync(sourceHtml)) {
    throw new Error(`Cannot locate vendored @modelcontextprotocol/ext-apps source at ${sourceHtml}`);
  }
  const raw = fs.readFileSync(sourceHtml, "utf8");
  const start = raw.indexOf("const __MCP_EXT_APPS__=");
  const endMarker = "\nconst { App, applyDocumentTheme, applyHostStyleVariables } = __MCP_EXT_APPS__;";
  const end = raw.indexOf(endMarker, start);
  if (start < 0 || end < 0) {
    throw new Error("Failed to locate __MCP_EXT_APPS__ bundle markers");
  }
  const sdkCode = raw.slice(start, end).trim() + "\n";
  fs.mkdirSync(path.dirname(VENDOR_FILE), { recursive: true });
  fs.writeFileSync(VENDOR_FILE, sdkCode, "utf8");
  return sdkCode;
}

function build() {
  const sdkJs = ensureVendorSdk();
  const template = fs.readFileSync(path.join(SRC_DIR, "index.html"), "utf8");
  const css = fs.readFileSync(path.join(SRC_DIR, "styles.css"), "utf8");
  const appJs = fs.readFileSync(path.join(SRC_DIR, "main.js"), "utf8");

  // Basic syntax sanity check on main.js (wrap inside async function since it uses top-level await)
  new Function(`return (async () => {\n${appJs}\n});`);

  const html = template
    .replace("/*__INLINE_CSS__*/", () => css)
    .replace("/*__VENDOR_SDK__*/", () => sdkJs)
    .replace("/*__INLINE_JS__*/", () => appJs);

  const bytes = Buffer.byteLength(html, "utf8");
  if (bytes > 9 * 1024 * 1024) {
    throw new Error(`Built app.html exceeds 9 MiB safety budget (${bytes} bytes)`);
  }

  fs.writeFileSync(OUT_HTML, html, "utf8");
  console.log(`Built ${OUT_HTML} (${(bytes / 1024).toFixed(1)} KB)`);
}

build();
