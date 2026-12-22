import { expect } from "chai";
import nock from "../test/helpers/nock";

import * as utils from "../utils";
import { RTDBRemoveRemote } from "./removeRemote";

describe("RemoveRemote", () => {
  const instance = "fake-db";
  const host = "https://firebaseio.com";
  const remote = new RTDBRemoveRemote(instance, host, /* disableTriggers= */ false);
  const serverUrl = utils.getDatabaseUrl(host, instance, "");

  afterEach(() => {
    nock.cleanAll();
  });

  it("should return true when patch is small", () => {
    nock(serverUrl)
      .patch("/a/b.json")
      .query({ print: "silent", writeSizeLimit: "tiny", disableTriggers: "false" })
      .reply(200, {});
    return expect(remote.deletePath("/a/b")).to.eventually.eql(true);
  });

  it("should return false whem patch is large", () => {
    nock(serverUrl)
      .patch("/a/b.json")
      .query({ print: "silent", writeSizeLimit: "tiny", disableTriggers: "false" })
      .reply(400, {
        error:
          "Data requested exceeds the maximum size that can be accessed with a single request.",
      });
    return expect(remote.deleteSubPath("/a/b", ["1", "2", "3"])).to.eventually.eql(false);
  });

  it("should return true when multi-path patch is small", () => {
    nock(serverUrl)
      .patch("/a/b.json")
      .query({ print: "silent", writeSizeLimit: "tiny", disableTriggers: "false" })
      .reply(200, {});
    return expect(remote.deleteSubPath("/a/b", ["1", "2", "3"])).to.eventually.eql(true);
  });

  it("should return false when multi-path patch is large", () => {
    nock(serverUrl)
      .patch("/a/b.json")
      .query({ print: "silent", writeSizeLimit: "tiny", disableTriggers: "false" })
      .reply(400, {
        error:
          "Data requested exceeds the maximum size that can be accessed with a single request.",
      });
    return expect(remote.deleteSubPath("/a/b", ["1", "2", "3"])).to.eventually.eql(false);
  });

  it("should send disableTriggers param", () => {
    const remoteWithDisableTriggers = new RTDBRemoveRemote(
      instance,
      host,
      /* disableTriggers= */ true,
    );
    nock(serverUrl)
      .patch("/a/b.json")
      .query({ print: "silent", writeSizeLimit: "tiny", disableTriggers: "true" })
      .reply(200, {});
    return expect(remoteWithDisableTriggers.deletePath("/a/b")).to.eventually.eql(true);
  });

  it("should preserve emulator namespace query param when deleting a path", () => {
    const emulatorHost = "http://localhost:9000";
    const emulatorRemote = new RTDBRemoveRemote(
      instance,
      emulatorHost,
      /* disableTriggers= */ false,
    );
    nock(emulatorHost)
      .patch("/a/b.json")
      .query({ ns: instance, print: "silent", writeSizeLimit: "tiny", disableTriggers: "false" })
      .reply(204);
    return expect(emulatorRemote.deletePath("/a/b")).to.eventually.eql(true);
  });

  it("should preserve emulator namespace query param when deleting subpaths", () => {
    const emulatorHost = "http://localhost:9000";
    const emulatorRemote = new RTDBRemoveRemote(
      instance,
      emulatorHost,
      /* disableTriggers= */ false,
    );
    nock(emulatorHost)
      .patch("/a/b.json")
      .query({ ns: instance, print: "silent", writeSizeLimit: "tiny", disableTriggers: "false" })
      .reply(204);
    return expect(emulatorRemote.deleteSubPath("/a/b", ["1", "2"])).to.eventually.eql(true);
  });
});
