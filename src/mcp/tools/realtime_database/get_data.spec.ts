import { expect } from "chai";
import * as sinon from "sinon";
import { Readable } from "node:stream";
import { get_data } from "./get_data";
import { Client } from "../../../apiv2";
import { McpContext } from "../../types";

describe("get_data tool", () => {
  let requestStub: sinon.SinonStub;

  beforeEach(() => {
    requestStub = sinon
      .stub(Client.prototype, "request")
      .resolves({ body: Readable.from(["{}"]) } as never);
  });

  afterEach(() => {
    sinon.restore();
  });

  it("sends the emulator ?ns= query along with the data path", async () => {
    const ctx = {
      projectId: "demo",
      host: { logger: { debug: sinon.stub() } },
    } as unknown as McpContext;
    await get_data.fn({ databaseUrl: "http://127.0.0.1:9000/?ns=demo", path: "/users" }, ctx);
    const opts = requestStub.firstCall.args[0];
    expect(opts.path).to.equal("/users.json");
    expect(opts.queryParams.get("ns")).to.equal("demo");
  });
});
