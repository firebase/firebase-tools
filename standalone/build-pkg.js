const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

// @yao-pkg/pkg rewrites every package.json in its snapshot (including raw files
// under pkg.assets whose JS is never transpiled to CJS), changing "type": "module"
// to "type": "commonjs" and adding synthetic "main" fields. Temporarily rename
// vendored package.json files during packaging so pkg copies them verbatim;
// firepit.js renames them back after extracting vendor/.
const RAW_PACKAGE_JSON_NAME = "package.json.firepit-raw";
const vendorDir = path.join(__dirname, "vendor");

function renamePackageJsons(dir, fromName, toName) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      renamePackageJsons(fullPath, fromName, toName);
    } else if (entry.isFile() && entry.name === fromName) {
      fs.renameSync(fullPath, path.join(dir, toName));
    }
  }
}

const pkgPackagePath = require.resolve("@yao-pkg/pkg/package.json");
const pkgBin = path.resolve(path.dirname(pkgPackagePath), require(pkgPackagePath).bin.pkg);

const hasVendor = fs.existsSync(vendorDir);
if (hasVendor) {
  renamePackageJsons(vendorDir, "package.json", RAW_PACKAGE_JSON_NAME);
}

try {
  const result = spawnSync(
    process.execPath,
    [pkgBin, "-c", "package.json", "firepit.js", "--out-path", "dist/", ...process.argv.slice(2)],
    { stdio: "inherit", cwd: __dirname },
  );
  if (result.error) {
    throw result.error;
  }
  process.exitCode = result.status ?? 1;
} finally {
  if (hasVendor) {
    renamePackageJsons(vendorDir, RAW_PACKAGE_JSON_NAME, "package.json");
  }
}
