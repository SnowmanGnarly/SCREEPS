// Uploads the Screeps module build, or the single-file fallback with --single.
// Credentials: screeps.json (if present) takes priority, otherwise screeps.env.
// Usage: npm run push            -> uploads to the configured branch
//        npm run push -- sim     -> uploads to branch "sim"
import { readFileSync, existsSync } from "node:fs";
import { deploymentModules } from "./screeps-modules.mjs";

function loadConfig() {
  if (existsSync("screeps.json")) {
    const j = JSON.parse(readFileSync("screeps.json", "utf8"));
    return {
      token: j.token,
      protocol: j.protocol ?? "https",
      hostname: j.hostname ?? "screeps.com",
      port: j.port,
      path: j.path ?? "/",
      branch: j.branch ?? "default",
    };
  }
  if (existsSync("screeps.env")) {
    const env = Object.fromEntries(
      readFileSync("screeps.env", "utf8")
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith("#") && l.includes("="))
        .map((l) => [l.slice(0, l.indexOf("=")).trim(), l.slice(l.indexOf("=") + 1).trim()]),
    );
    return {
      token: env.SCREEPS_TOKEN,
      protocol: "https",
      hostname: env.SCREEPS_HOST ?? "screeps.com",
      port: undefined,
      path: "/",
      branch: env.SCREEPS_BRANCH ?? "default",
    };
  }
  throw new Error("No screeps.json or screeps.env found — cannot upload.");
}

const args = process.argv.slice(2);
const branches = args.filter((arg) => !arg.startsWith("-"));
if (branches.length > 1 || args.some((arg) => arg.startsWith("-") && arg !== "--single")) {
  throw new Error("Usage: npm run push -- [branch] [--single]");
}
const cfg = loadConfig();
if (!cfg.token) throw new Error("No API token configured.");
const branch = branches[0] ?? cfg.branch;
const modules = deploymentModules(new URL("../dist/", import.meta.url), args.includes("--single"));

const base = `${cfg.protocol}://${cfg.hostname}${cfg.port ? `:${cfg.port}` : ""}${cfg.path.replace(/\/$/, "")}`;
const res = await fetch(`${base}/api/user/code`, {
  method: "POST",
  headers: { "Content-Type": "application/json; charset=utf-8", "X-Token": cfg.token },
  body: JSON.stringify({ branch, modules }),
});
const body = await res.text();
if (!res.ok || !body.includes('"ok":1')) {
  console.error(`Upload failed (${res.status}): ${body}`);
  process.exit(1);
}
const total = Object.values(modules).reduce((sum, code) => sum + Buffer.byteLength(code), 0);
console.log(`Uploaded ${Object.keys(modules).length} module(s) (${(total / 1024).toFixed(1)} KB) to branch "${branch}" on ${cfg.hostname}.`);
