import { expect } from "chai";
import * as fs from "fs";
import * as path from "path";
import { resources } from "./index";

const UI_RESOURCE_PREFIX = "ui://core/";
const UI_RESOURCE_SUFFIX = "/mcp-app.html";
const LIB_DIR = path.resolve(__dirname, "../../../lib");

describe("MCP UI resources", () => {
  before(function (this: Mocha.Context) {
    if (!fs.existsSync(path.join(LIB_DIR, "mcp/resources/index.js"))) {
      if (process.env.CI) {
        expect.fail("Expected lib/ to be built before running unit tests in CI");
      }
      this.skip();
    }
  });

  const uiResources = resources.filter((r) => r.mcp.uri.startsWith("ui://"));

  it("includes at least one UI resource", () => {
    expect(uiResources).to.not.be.empty;
  });

  for (const res of uiResources) {
    it(`ships bundled HTML for ${res.mcp.uri} in lib/`, () => {
      expect(res.mcp.uri.startsWith(UI_RESOURCE_PREFIX)).to.be.true;
      expect(res.mcp.uri.endsWith(UI_RESOURCE_SUFFIX)).to.be.true;
      const appName = res.mcp.uri.slice(UI_RESOURCE_PREFIX.length, -UI_RESOURCE_SUFFIX.length);
      const htmlPath = path.join(LIB_DIR, "mcp/apps", appName, "mcp-app.html");

      expect(fs.existsSync(htmlPath), `Missing built UI bundle: ${htmlPath}`).to.be.true;
      const html = fs.readFileSync(htmlPath, "utf8");
      expect(html).to.include("<!DOCTYPE html>");
      expect(html).to.not.include('src="mcp-app.ts"');
    });
  }
});
