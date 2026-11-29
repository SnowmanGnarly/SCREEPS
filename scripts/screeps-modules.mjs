import { readFileSync, readdirSync, rmSync } from "node:fs";
import { posix, relative, resolve, sep } from "node:path";
import ts from "typescript";

const GENERATED = "/* screeps-bot module — generated */";
const MODULE_NAME = /^[A-Za-z][A-Za-z0-9_]*$/;
const moduleRoot = "modules";
const loaderName = "module_loader";

// Screeps refuses native circular require() calls. The native modules export initializers;
// this cache exposes partial CommonJS exports while an initializer is running.
const loaderCode = `
const cache = Object.create(null);

function load(name) {
  if (cache[name] !== undefined) return cache[name].exports;
  const initialize = require(name);
  const module = { exports: {} };
  cache[name] = module;
  try {
    initialize(load, module, module.exports);
    return module.exports;
  } catch (error) {
    delete cache[name];
    throw error;
  }
}

module.exports = { load };
`.trimStart();

export function screepsModuleName(source) {
  return source === "main" ? "bot_tick" : source.replaceAll("/", "_");
}

function diagnose(errors) {
  return ts.formatDiagnosticsWithColorAndContext(errors, {
    getCurrentDirectory: () => process.cwd(),
    getCanonicalFileName: (name) => name,
    getNewLine: () => "\n",
  });
}

function compileSources() {
  const config = ts.readConfigFile("tsconfig.json", ts.sys.readFile);
  if (config.error) throw new Error(diagnose([config.error]));
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, process.cwd());
  if (parsed.errors.length > 0) throw new Error(diagnose(parsed.errors));

  const output = resolve("dist", ".compiled");
  const program = ts.createProgram(parsed.fileNames, {
    ...parsed.options,
    module: ts.ModuleKind.CommonJS,
    moduleResolution: ts.ModuleResolutionKind.Node10,
    rootDir: resolve("src"),
    outDir: output,
    noEmitOnError: true,
  });
  const compiled = new Map();
  const result = program.emit(undefined, (path, code) => {
    if (!path.endsWith(".js")) return;
    const source = relative(output, path).split(sep).join("/").slice(0, -3);
    compiled.set(source, code);
  });
  if (result.emitSkipped) throw new Error(diagnose(result.diagnostics));
  if (!compiled.has("main")) throw new Error("TypeScript did not emit src/main.ts.");
  return compiled;
}

function rewriteRequireNames(source, code, names) {
  const ast = ts.createSourceFile(source + ".js", code, ts.ScriptTarget.ES2018, true, ts.ScriptKind.JS);
  const edits = [];
  function visit(node) {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "require") {
      const [arg] = node.arguments;
      if (node.arguments.length !== 1 || !arg || !ts.isStringLiteral(arg) || !arg.text.startsWith(".")) {
        throw new Error(source + ": expected a static relative import.");
      }
      const target = posix.normalize(posix.join(posix.dirname(source), arg.text));
      const name = names.get(target) ?? names.get(target + "/index");
      if (name === undefined) throw new Error(source + ": cannot resolve " + arg.text);
      edits.push({ start: arg.getStart(ast), end: arg.getEnd(), value: JSON.stringify(name) });
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
  for (const { start, end, value } of edits.reverse()) code = code.slice(0, start) + value + code.slice(end);
  return code;
}

/** Emit a flat set of named modules alongside the single-file bundle. */
export function screepsModules() {
  let written = new Set();
  return {
    name: "screeps-modules",
    generateBundle() {
      const sources = compileSources();
      const names = new Map();
      const output = new Map([
        ["main", 'module.exports = require("' + loaderName + '").load("bot_tick");\n'],
        [loaderName, loaderCode],
      ]);
      const reserved = new Set(output.keys());
      for (const source of sources.keys()) {
        const name = screepsModuleName(source);
        if (!MODULE_NAME.test(name) || reserved.has(name.toLowerCase())) throw new Error("Invalid or duplicate Screeps module: " + name);
        names.set(source, name);
        reserved.add(name.toLowerCase());
      }
      for (const [source, name] of names) {
        const code = rewriteRequireNames(source, sources.get(source), names);
        output.set(name, "module.exports = function (require, module, exports) {\n" + code + "};\n");
      }
      written = new Set([...output.keys()].map((name) => name + ".js"));
      for (const [name, code] of output) {
        this.emitFile({ type: "asset", fileName: moduleRoot + "/" + name + ".js", source: GENERATED + "\n" + code });
      }
    },
    writeBundle(options) {
      const dir = resolve(options.dir, moduleRoot);
      for (const file of readdirSync(dir, { withFileTypes: true })) {
        if (!file.isFile() || !file.name.endsWith(".js") || written.has(file.name)) continue;
        const path = resolve(dir, file.name);
        if (!readFileSync(path, "utf8").startsWith(GENERATED)) {
          throw new Error("Unexpected JavaScript file in the generated modules directory: " + file.name);
        }
        rmSync(path);
      }
    },
  };
}

/** Read exactly the flat JavaScript files Screeps will receive. */
export function deploymentModules(dist, single = false) {
  if (single) return { main: readFileSync(new URL("main.js", dist), "utf8") };
  const dir = new URL(moduleRoot + "/", dist);
  const entries = readdirSync(dir, { withFileTypes: true }).filter((file) => file.isFile() && file.name.endsWith(".js"));
  const modules = Object.fromEntries(entries.sort((a, b) => a.name.localeCompare(b.name)).map(({ name: file }) => {
    const name = file.slice(0, -3);
    const code = readFileSync(new URL(file, dir), "utf8");
    if (!MODULE_NAME.test(name) || !code.startsWith(GENERATED)) throw new Error("Unexpected Screeps module: " + file);
    return [name, code];
  }));
  if (!modules.main || !modules[loaderName] || !modules.bot_tick) throw new Error("Incomplete Screeps module build. Run npm run build.");
  return modules;
}
