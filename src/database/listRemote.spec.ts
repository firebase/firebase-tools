import { expect } from "chai";
import nock from "../test/helpers/nock";

import * as utils from "../utils";
import { realtimeOrigin } from "../api";
import { RTDBListRemote } from "./listRemote";
const HOST = "https://firebaseio.com";

describe("ListRemote", () => {
  const instance = "fake-db";
  const remote = new RTDBListRemote(instance, HOST);
  const serverUrl = utils.addSubdomain(realtimeOrigin(), instance);

  afterEach(() => {
    nock.cleanAll();
  });

  it("should return subpaths from shallow get request", async () => {
    nock(serverUrl).get("/.json").query({ shallow: true, limitToFirst: "1234" }).reply(200, {
      a: true,
      x: true,
      f: true,
    });
    await expect(remote.listPath("/", 1234)).to.eventually.eql(["a", "x", "f"]);
  });

  it("should preserve emulator namespace query param for shallow get request", async () => {
    const emulatorHost = "http://localhost:9000";
    const emulatorRemote = new RTDBListRemote(instance, emulatorHost);
    nock(emulatorHost)
      .get("/a/b.json")
      .query({
        ns: instance,
        shallow: "true",
        limitToFirst: "50",
        startAfter: "c",
        timeout: "100ms",
      })
      .reply(200, {
        d: true,
        e: true,
      });
    await expect(emulatorRemote.listPath("/a/b", 50, "c", 100)).to.eventually.eql(["d", "e"]);
  });
});
