const fs = require("fs");
const path = require("path");
const packageJson = require("./package.json");

const vendorDir = path.join(__dirname, "vendor") + path.sep;

module.exports = {
  ...packageJson,
  pkg: {
    ...packageJson.pkg,
    // pkg rewrites "type": "module" to "type": "commonjs" in every package.json
    // it bundles. The vendored firebase-tools is copied to disk and run by
    // plain Node, so ship its package.json files unchanged.
    transform(file) {
      if (file.startsWith(vendorDir) && path.basename(file) === "package.json") {
        return fs.readFileSync(file);
      }
    },
  },
};
