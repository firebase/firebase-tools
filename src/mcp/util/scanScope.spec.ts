import { expect } from "chai";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as sinon from "sinon";
import { isTooBroadToScan } from "./scanScope";

describe("isTooBroadToScan", () => {
  const home = os.homedir();

  afterEach(() => {
    sinon.restore();
  });

  it("is true for the filesystem root", () => {
    expect(isTooBroadToScan(path.parse(home).root)).to.be.true;
  });

  it("is true for the home directory, with or without a trailing separator", () => {
    expect(isTooBroadToScan(home)).to.be.true;
    expect(isTooBroadToScan(home + path.sep)).to.be.true;
  });

  it("is true for a folder that contains the home directory", () => {
    expect(isTooBroadToScan(path.dirname(home))).to.be.true;
  });

  it("is false for a project inside the home directory", () => {
    expect(isTooBroadToScan(path.join(home, "code", "my-app"))).to.be.false;
  });

  it("is false for a project outside the home directory", () => {
    expect(isTooBroadToScan(path.join(path.parse(home).root, "srv", "my-app"))).to.be.false;
  });

  it("is true for a parent of a home path that has a folder starting with two dots", () => {
    const parent = path.join(path.parse(home).root, "srv");
    sinon.stub(os, "homedir").returns(path.join(parent, "..users", "me"));

    expect(isTooBroadToScan(parent)).to.be.true;
  });

  describe("with symlinks and case differences", () => {
    let tmp: string;

    beforeEach(() => {
      tmp = fs.mkdtempSync(path.join(os.tmpdir(), "scan-scope-"));
    });

    afterEach(() => {
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    it("is true for the real path of a home directory reached through a symlink", () => {
      const real = path.join(tmp, "real");
      const link = path.join(tmp, "link");
      fs.mkdirSync(path.join(real, "me"), { recursive: true });
      fs.symlinkSync(real, link, "junction");
      sinon.stub(os, "homedir").returns(path.join(link, "me"));

      expect(isTooBroadToScan(real)).to.be.true;
      expect(isTooBroadToScan(path.join(real, "me"))).to.be.true;
      expect(isTooBroadToScan(path.join(real, "me", "app"))).to.be.false;
    });

    it("is true for a symlink that points at the home directory", () => {
      const link = path.join(tmp, "link");
      fs.mkdirSync(path.join(tmp, "me"));
      fs.symlinkSync(path.join(tmp, "me"), link, "junction");
      sinon.stub(os, "homedir").returns(path.join(tmp, "me"));

      expect(isTooBroadToScan(link)).to.be.true;
    });

    it("is true for a parent of a missing home directory behind a symlink", () => {
      const real = path.join(tmp, "real");
      const link = path.join(tmp, "link");
      fs.mkdirSync(real);
      fs.symlinkSync(real, link, "junction");
      sinon.stub(os, "homedir").returns(path.join(link, "missing", "me"));

      expect(isTooBroadToScan(real)).to.be.true;
    });

    it("is true for the home directory spelled in a different case on a case insensitive disk", function (this) {
      fs.mkdirSync(path.join(tmp, "Me"));
      const upper = path.join(tmp, "ME");
      if (!fs.existsSync(upper)) {
        return this.skip();
      }
      sinon.stub(os, "homedir").returns(path.join(tmp, "Me"));

      expect(isTooBroadToScan(upper)).to.be.true;
    });

    it("is false for a sibling that differs only in case on a case sensitive disk", function (this) {
      fs.mkdirSync(path.join(tmp, "Me"));
      fs.mkdirSync(path.join(tmp, "me", "app"), { recursive: true });
      if (
        fs.realpathSync.native(path.join(tmp, "me")) ===
        fs.realpathSync.native(path.join(tmp, "Me"))
      ) {
        return this.skip();
      }
      sinon.stub(os, "homedir").returns(path.join(tmp, "Me"));

      expect(isTooBroadToScan(path.join(tmp, "me"))).to.be.false;
    });
  });
});
