import { expect } from "chai";

import { FakeRemoveRemote } from "./testing/fakeRemoveRemote";

describe("FakeRemoveRemote", () => {
  it("should failed to delete large path /", async () => {
    const data = { 1: 11 };
    const fakeDb = new FakeRemoveRemote(data);
    await expect(fakeDb.deletePath("/")).to.eventually.eql(false);
    expect(fakeDb.data).eql(data);
  });

  it("should sucessfully delete large path /", async () => {
    const fakeDb = new FakeRemoveRemote({ 1: 9 });
    await expect(fakeDb.deletePath("/")).to.eventually.eql(true);
    expect(fakeDb.data).eql(null);
  });

  it("should failed to delete large path /1", async () => {
    const data = { 1: { a: 3, b: 9, c: 2, d: 3 } };
    const fakeDb = new FakeRemoveRemote(data);
    await expect(fakeDb.deletePath("/1")).to.eventually.eql(false);
    expect(fakeDb.data).eql(data);
  });

  it("should successfully delete path /1/a", async () => {
    const fakeDb = new FakeRemoveRemote({ 1: { a: 3, b: 9, c: 2, d: 3 } });
    await expect(fakeDb.deletePath("/1/a")).to.eventually.eql(true);
    expect(fakeDb.data).eql({ 1: { b: 9, c: 2, d: 3 } });
  });

  it("should failed to delete large paths /1/a /1/b", async () => {
    const data = { 1: { a: 3, b: 9, c: 2, d: 3 } };
    const fakeDb = new FakeRemoveRemote(data);
    await expect(fakeDb.deleteSubPath("/1", ["a", "b"])).to.eventually.eql(false);
    expect(fakeDb.data).eql(data);
  });

  it("should successfully delete multi paths /1/c /1/d", async () => {
    const fakeDb = new FakeRemoveRemote({ 1: { a: 3, b: 9, c: 2, d: 3 } });
    await expect(fakeDb.deleteSubPath("/1", ["c", "d"])).to.eventually.eql(true);
    expect(fakeDb.data).eql({ 1: { a: 3, b: 9 } });
  });
});
