import { expect } from "chai";
import { getRtdbRequestUrl } from "./url";

describe("getRtdbRequestUrl", () => {
  it("keeps the emulator ?ns= query and puts the data path in the pathname", () => {
    const url = getRtdbRequestUrl("http://127.0.0.1:9000/?ns=demo", undefined, "/users");
    expect(url.origin).to.equal("http://127.0.0.1:9000");
    expect(url.pathname).to.equal("/users.json");
    expect(url.searchParams.get("ns")).to.equal("demo");
  });

  it("appends the data path to a databaseUrl that has a path", () => {
    const url = getRtdbRequestUrl(
      "https://demo-default-rtdb.europe-west1.firebasedatabase.app/",
      "demo",
      "/a/b",
    );
    expect(url.origin).to.equal("https://demo-default-rtdb.europe-west1.firebasedatabase.app");
    expect(url.pathname).to.equal("/a/b.json");
    expect(url.search).to.equal("");
  });

  it("falls back to the project's default instance", () => {
    const url = getRtdbRequestUrl(undefined, "demo", "/users");
    expect(url.toString()).to.equal(
      "https://demo-default-rtdb.us-central1.firebasedatabase.app/users.json",
    );
  });
});
