import { execSync } from "child_process";
import { copy, pathExists } from "fs-extra";
import { mkdir, readFile } from "fs/promises";
import { join, resolve } from "path";
import { pathToFileURL } from "url";
import { BuildResult, FrameworkType, SupportLevel } from "../interfaces";

interface ExpressPackageJson {
  name: string;
  type?: string;
  main?: string;
  exports?: unknown;
  directories?: {
    serve?: string;
  };
  dependencies?: Record<string, string>;
}

interface ExpressApp {
  (req: unknown, res: unknown): unknown;
  render?: unknown;
}

interface ExpressModule {
  default?: ExpressModule | Promise<ExpressModule>;
  app?: (() => ExpressApp | Promise<ExpressApp>) | ExpressApp;
  handle?: (req: unknown, res: unknown) => unknown;
}

interface NpmPackResult {
  name: string;
  filename: string;
}

// Built with `new Function` so neither tsc nor ts-node (under mocha) rewrites import() into require().
// eslint-disable-next-line @typescript-eslint/no-implied-eval
const importModule = new Function("url", "return import(url)") as (
  url: string,
) => Promise<ExpressModule>;

export const name = "Express.js";
export const support = SupportLevel.Preview;
export const type = FrameworkType.Custom;
export const docsUrl = "https://firebase.google.com/docs/hosting/frameworks/express";

async function getConfig(root: string): Promise<{
  serveDir: string | undefined;
  packageJson: ExpressPackageJson;
}> {
  const packageJsonBuffer = await readFile(join(root, "package.json"));
  const packageJson = JSON.parse(packageJsonBuffer.toString()) as ExpressPackageJson;
  const serve = packageJson.directories?.serve;
  const serveDir = serve ? join(root, serve) : undefined;
  return { serveDir, packageJson };
}

function resolveExportTarget(exportsField: unknown): string | undefined {
  if (typeof exportsField === "string") {
    return exportsField;
  }
  if (!exportsField || typeof exportsField !== "object" || Array.isArray(exportsField)) {
    return undefined;
  }
  const record = exportsField as Record<string, unknown>;
  if ("." in record) {
    return resolveExportTarget(record["."]);
  }
  for (const key of ["import", "node", "default"]) {
    if (key in record) {
      const target = resolveExportTarget(record[key]);
      if (target) return target;
    }
  }
  return undefined;
}

function isPromiseLike<T>(val: T | PromiseLike<T>): val is PromiseLike<T> {
  return typeof (val as PromiseLike<T>).then === "function";
}

function resolvePackageEntry(root: string, packageJson: ExpressPackageJson): string | undefined {
  const exportTarget = resolveExportTarget(packageJson.exports);
  if (exportTarget) {
    return resolve(root, exportTarget);
  }
  try {
    return require.resolve(resolve(root));
  } catch {
    return typeof packageJson.main === "string" ? resolve(root, packageJson.main) : undefined;
  }
}

export async function discover(dir: string) {
  if (!(await pathExists(join(dir, "package.json")))) return;
  const { serveDir: publicDirectory } = await getConfig(dir);
  if (!publicDirectory) return;
  return { mayWantBackend: true, publicDirectory };
}

export async function build(cwd: string): Promise<BuildResult> {
  execSync(`npm run build`, { stdio: "inherit", cwd });
  const wantsBackend = !!(await getBootstrapScript(cwd));
  return { wantsBackend };
}

export async function ɵcodegenPublicDirectory(root: string, dest: string) {
  const { serveDir } = await getConfig(root);
  await copy(serveDir!, dest);
}

/**
 * Generates the bootstrap script for an Express.js package, or undefined if no
 * supported server entry (`handle` or `app`) is exported.
 */
export async function getBootstrapScript(
  root: string,
  _bootstrapScript = "",
  _entry?: ExpressModule,
  _isEsmPackage?: boolean,
): Promise<string | undefined> {
  let entry = _entry;
  let bootstrapScript = _bootstrapScript;
  let isEsmPackage = _isEsmPackage;
  const allowRecursion = !entry;
  if (!entry) {
    const { packageJson } = await getConfig(root);
    const { name: packageName, type: packageType } = packageJson;
    isEsmPackage = packageType === "module";
    const moduleSpecifier = JSON.stringify(packageName);
    if (isEsmPackage) {
      const entryPath = resolvePackageEntry(root, packageJson);
      if (!entryPath) return undefined;
      entry = await importModule(pathToFileURL(entryPath).href).catch(() => undefined);
      bootstrapScript = `const bootstrap = import(${moduleSpecifier})`;
    } else {
      try {
        entry = require(resolve(root)) as ExpressModule;
        bootstrapScript = `const bootstrap = Promise.resolve(require(${moduleSpecifier}))`;
      } catch {
        const entryPath = resolvePackageEntry(root, packageJson);
        if (!entryPath) return undefined;
        entry = await importModule(pathToFileURL(entryPath).href).catch(() => undefined);
        bootstrapScript = `const bootstrap = import(${moduleSpecifier})`;
      }
    }
  }
  if (!entry) return undefined;
  const exportPrefix = isEsmPackage ? "export const handle" : "exports.handle";
  const { default: defaultExport, app, handle } = entry;
  if (typeof handle === "function") {
    return `${bootstrapScript};\n${exportPrefix} = async (req, res) => (await bootstrap).handle(req, res);`;
  }
  if (typeof app === "function") {
    if (typeof (app as ExpressApp).render === "function") {
      return `${bootstrapScript};\n${exportPrefix} = async (req, res) => (await bootstrap).app(req, res);`;
    }
    try {
      const expressApp = await (app as () => ExpressApp | Promise<ExpressApp>)();
      if (expressApp && typeof expressApp.render === "function") {
        return (
          `${bootstrapScript};\n` +
          `let appPromise;\n` +
          `${exportPrefix} = async (req, res) => {\n` +
          `  appPromise ||= bootstrap.then((it) => it.app());\n` +
          `  return (await appPromise)(req, res);\n` +
          `};`
        );
      }
    } catch {
      // continue, failure here is expected
    }
  }
  if (!allowRecursion) return undefined;
  if (defaultExport && typeof defaultExport === "object") {
    bootstrapScript += ".then(({ default }) => default)";
    const resolvedDefault = isPromiseLike(defaultExport) ? await defaultExport : defaultExport;
    return getBootstrapScript(root, bootstrapScript, resolvedDefault, isEsmPackage);
  }
  return undefined;
}

export async function ɵcodegenFunctionsDirectory(root: string, dest: string) {
  const bootstrapScript = await getBootstrapScript(root);
  if (!bootstrapScript) throw new Error("Cloud not find bootstrapScript");
  await mkdir(dest, { recursive: true });

  const { packageJson } = await getConfig(root);

  const packResults = execSync(`npm pack ${root} --json`, { cwd: dest });
  const npmPackResults = JSON.parse(packResults.toString()) as NpmPackResult[];
  const matchingPackResult = npmPackResults.find((it) => it.name === packageJson.name);
  if (!matchingPackResult) {
    throw new Error(`Could not find npm pack output for ${packageJson.name}`);
  }
  const { filename } = matchingPackResult;
  packageJson.dependencies ||= {};
  packageJson.dependencies[packageJson.name] = `file:${filename}`;
  return { bootstrapScript, packageJson };
}
