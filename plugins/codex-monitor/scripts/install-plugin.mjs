import { copyFile, mkdir, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
if (args.length && (args.length !== 2 || args[0] !== "--target" || !args[1] || args[1].startsWith("--"))) {
  console.error("Usage: node scripts/install-plugin.mjs [--target <directory>]");
  process.exit(1);
}

const root = fileURLToPath(new URL("../", import.meta.url));
const target = args.length
  ? path.resolve(args[1])
  : path.join(os.homedir(), ".gemini", "config", "plugins", "codex-monitor");
const files = ["plugin.json", "mcp_config.json", "assets/logo.svg", "dist/server.mjs", "dist/app.html"];

try {
  for (const file of files) {
    const source = await stat(path.join(root, file));
    if (!source.isFile()) throw new Error(`Expected a regular file at ${file}.`);
  }
  for (const file of files) {
    const destination = path.join(target, file);
    await mkdir(path.dirname(destination), { recursive: true });
    await copyFile(path.join(root, file), destination);
  }
  console.log(`Installed Codex Monitor at ${target}`);
} catch (error) {
  console.error(`Could not install Codex Monitor. Run npm run build before installing. ${error.message}`);
  process.exitCode = 1;
}
