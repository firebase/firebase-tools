import { expect } from "chai";
import * as sinon from "sinon";
import * as childProcess from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { Config } from "../config";
import { RC } from "../rc";
import { prepareFrameworks, WebFrameworks } from ".";
import { FrameworkType, FrameworksOptions, SupportLevel } from "./interfaces";

describe("Frameworks index", () => {
  describe("prepareFrameworks", () => {
    let sandbox: sinon.SinonSandbox;
    let tempDir: string;

    beforeEach(() => {
      sandbox = sinon.createSandbox();
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "firebase-frameworks-test-"));
      fs.writeFileSync(path.join(tempDir, "package.json"), JSON.stringify({ name: "test-app" }));
      fs.writeFileSync(
        path.join(tempDir, "firebase.json"),
        JSON.stringify({ hosting: { source: ".", site: "demo-project" } }),
      );
      sandbox.stub(childProcess, "execSync").returns(Buffer.from(""));
    });

    afterEach(() => {
      sandbox.restore();
      fs.rmSync(tempDir, { recursive: true, force: true });
    });

    async function runPrepareWithPackageJson(
      sourcePackageJson: Record<string, unknown>,
    ): Promise<Record<string, unknown>> {
      const site = "demo-project";
      const targetNames = ["hosting"];
      const options: FrameworksOptions = {
        cwd: tempDir,
        configPath: path.join(tempDir, "firebase.json"),
        only: "",
        except: "",
        config: new Config(
          {
            hosting: {
              source: ".",
              site,
            },
          },
          { projectDir: tempDir },
        ),
        filteredTargets: [],
        force: false,
        nonInteractive: true,
        debug: false,
        rc: new RC(),
        project: site,
        site,
      };

      for (const key of Object.keys(WebFrameworks)) {
        if (key === "next") {
          sandbox.stub(WebFrameworks, key).value({
            name: "Next.js",
            support: SupportLevel.Preview,
            type: FrameworkType.MetaFramework,
            discover: async () => ({ mayWantBackend: true }),
            build: async () => ({ wantsBackend: true }),
            ɵcodegenPublicDirectory: async () => undefined,
            ɵcodegenFunctionsDirectory: async () => ({
              packageJson: structuredClone(sourcePackageJson),
              frameworksEntry: "next.js",
            }),
          });
        } else {
          sandbox.stub(WebFrameworks, key).value({
            ...WebFrameworks[key],
            discover: async () => undefined,
          });
        }
      }

      await prepareFrameworks("deploy", targetNames, { projectId: site, site }, options);

      const generatedPackageJsonPath = path.join(
        tempDir,
        ".firebase",
        site,
        "functions",
        "package.json",
      );
      return JSON.parse(fs.readFileSync(generatedPackageJsonPath, "utf8")) as Record<
        string,
        unknown
      >;
    }

    it("should persist the gcp-build script while stripping other scripts", async () => {
      const generated = await runPrepareWithPackageJson({
        name: "my-next-app",
        scripts: {
          dev: "next dev",
          build: "next build",
          start: "next start",
          "gcp-build": "CI=1 && npx prisma generate",
        },
        devDependencies: {
          typescript: "^5.0.0",
        },
      });

      expect(generated.scripts).to.deep.equal({
        "gcp-build": "CI=1 && npx prisma generate",
      });
      expect(generated).to.not.have.property("devDependencies");
    });

    it("should strip scripts when gcp-build is not defined", async () => {
      const generated = await runPrepareWithPackageJson({
        name: "my-next-app",
        scripts: {
          dev: "next dev",
          build: "next build",
          start: "next start",
        },
      });

      expect(generated).to.not.have.property("scripts");
    });

    it("should ignore an empty or non-string gcp-build script", async () => {
      const emptyGenerated = await runPrepareWithPackageJson({
        name: "my-next-app",
        scripts: {
          build: "next build",
          "gcp-build": "   ",
        },
      });
      expect(emptyGenerated).to.not.have.property("scripts");

      const nonStringGenerated = await runPrepareWithPackageJson({
        name: "my-next-app",
        scripts: {
          build: "next build",
          "gcp-build": 123,
        },
      });
      expect(nonStringGenerated).to.not.have.property("scripts");
    });
  });
});
