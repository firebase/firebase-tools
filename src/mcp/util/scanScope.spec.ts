import { expect } from "chai";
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
});
