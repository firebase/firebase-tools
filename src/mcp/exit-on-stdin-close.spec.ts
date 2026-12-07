import { expect } from "chai";
import * as sinon from "sinon";
import { PassThrough } from "stream";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { exitOnStdinClose } from "./exit-on-stdin-close";

describe("exitOnStdinClose", () => {
  let stdin: PassThrough;
  let server: Server;
  let exitStub: sinon.SinonStub;

  beforeEach(async () => {
    stdin = new PassThrough();
    server = new Server({ name: "test", version: "0.0.0" });
    server.onerror = () => undefined;
    await server.connect(new StdioServerTransport(stdin, new PassThrough()));
    exitStub = sinon.stub(process, "exit");
    exitOnStdinClose(stdin, server);
  });

  afterEach(() => {
    sinon.restore();
  });

  it("exits with code 0 once when the client closes stdin", async () => {
    const closed = new Promise((resolve) => stdin.once("close", resolve));
    stdin.end();
    await closed;

    expect(exitStub).to.have.been.calledOnceWithExactly(0);
  });

  it("exits with code 0 when stdin closes without ending", async () => {
    const closed = new Promise((resolve) => stdin.once("close", resolve));
    stdin.destroy();
    await closed;

    expect(exitStub).to.have.been.calledOnceWithExactly(0);
  });

  it("exits with code 0 when stdin errors and then closes", async () => {
    const closed = new Promise((resolve) => stdin.once("close", resolve));
    stdin.destroy(new Error("EPIPE"));
    await closed;

    expect(exitStub).to.have.been.calledOnceWithExactly(0);
  });

  it("exits with code 0 when stdin already ended before the call", async () => {
    exitStub.resetHistory();
    const ended = new PassThrough();
    const closed = new Promise((resolve) => ended.once("close", resolve));
    ended.resume();
    ended.end();
    await closed;

    exitOnStdinClose(ended, server);
    await new Promise((resolve) => setImmediate(resolve));

    expect(exitStub).to.have.been.calledOnceWithExactly(0);
  });

  it("exits with code 0 when stdin was destroyed before the call", async () => {
    exitStub.resetHistory();
    const destroyed = new PassThrough();
    destroyed.destroy();

    exitOnStdinClose(destroyed, server);
    await new Promise((resolve) => setImmediate(resolve));

    expect(exitStub).to.have.been.calledOnceWithExactly(0);
  });

  it("keeps running while stdin is open", async () => {
    stdin.write("");
    await new Promise((resolve) => setImmediate(resolve));

    expect(exitStub).to.not.have.been.called;
  });
});
