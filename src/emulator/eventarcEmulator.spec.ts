import { expect } from "chai";
import * as sinon from "sinon";
import * as supertest from "supertest";

import { EventarcEmulator, matchesPathPattern } from "./eventarcEmulator";
import { CloudEvent } from "./events/types";
import { EmulatorRegistry } from "./registry";
import { Emulators } from "./types";
import * as events from "../functions/events";

interface MutationEventPayload {
  "@type": string;
  payload: {
    data: Record<string, string>;
    variables?: Record<string, string>;
    errors: string[];
  };
}

const MUTATION_EVENT_DATA_TYPE =
  "type.googleapis.com/google.events.firebase.dataconnect.v1.MutationEventData";

function mutationData(data: Record<string, string>): MutationEventPayload {
  return { "@type": MUTATION_EVENT_DATA_TYPE, payload: { data, errors: [] } };
}

describe("EventarcEmulator", () => {
  let sandbox: sinon.SinonSandbox;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    sandbox.stub(EmulatorRegistry, "isRunning").withArgs(Emulators.FUNCTIONS).returns(true);
  });

  afterEach(() => {
    sandbox.restore();
  });

  it("delivers structured JSON CloudEvents published to /google/publishEvents when eventFilters match", async () => {
    const emulator = new EventarcEmulator({ host: "127.0.0.1", port: 9299 });
    const callStub = sandbox.stub(emulator, "callFunctionTrigger").resolves();
    const hub = emulator.createHubServer();

    await supertest(hub)
      .post("/emulator/v1/projects/my-project/triggers/us-central1-onMutate")
      .send(
        JSON.stringify({
          eventTrigger: {
            eventType: events.v2.DATACONNECT_EVENT,
            eventFilters: {
              service: "svc-alpha",
              connector: "conn-beta",
              operation: "CreateMovie",
            },
          },
        }),
      )
      .expect(200);

    const cloudEvent: CloudEvent<MutationEventPayload> = {
      specversion: "1.0",
      id: "evt-101",
      source:
        "//firebasedataconnect.googleapis.com/projects/my-project/locations/us-central1/services/svc-alpha/connectors/conn-beta",
      type: events.v2.DATACONNECT_EVENT,
      subject: "operations/CreateMovie",
      time: "2026-11-05T00:00:00Z",
      datacontenttype: "application/json",
      service: "svc-alpha",
      connector: "conn-beta",
      operation: "CreateMovie",
      project: "my-project",
      location: "us-central1",
      authid: "",
      data: mutationData({ title: "Inception" }),
    };

    await supertest(hub)
      .post("/google/publishEvents")
      .send(JSON.stringify({ events: [cloudEvent] }))
      .expect(200);

    expect(callStub.calledOnce).to.be.true;
    expect(callStub.firstCall.args[0]).to.deep.include({
      projectId: "my-project",
      triggerName: "us-central1-onMutate",
    });
    expect(callStub.firstCall.args[1]).to.deep.equal(cloudEvent);
  });

  it("skips triggers when structured JSON CloudEvent attributes do not match eventFilters", async () => {
    const emulator = new EventarcEmulator({ host: "127.0.0.1", port: 9299 });
    const callStub = sandbox.stub(emulator, "callFunctionTrigger").resolves();
    const hub = emulator.createHubServer();

    await supertest(hub)
      .post("/emulator/v1/projects/my-project/triggers/us-central1-onMutate")
      .send(
        JSON.stringify({
          eventTrigger: {
            eventType: events.v2.DATACONNECT_EVENT,
            eventFilters: {
              service: "svc-alpha",
              connector: "conn-beta",
              operation: "CreateMovie",
            },
          },
        }),
      )
      .expect(200);

    const cloudEvent: CloudEvent<MutationEventPayload> = {
      specversion: "1.0",
      id: "evt-102",
      source:
        "//firebasedataconnect.googleapis.com/projects/my-project/locations/us-central1/services/svc-alpha/connectors/conn-beta",
      type: events.v2.DATACONNECT_EVENT,
      time: "2026-11-05T00:00:00Z",
      service: "svc-alpha",
      connector: "conn-beta",
      operation: "DeleteMovie",
      authid: "",
      data: mutationData({ id: "movie-1" }),
    };

    await emulator.triggerEventFunction("google", cloudEvent);

    expect(callStub.called).to.be.false;
  });

  it("does not throw when a structured JSON CloudEvent omits both a filtered attribute and event.attributes", async () => {
    const emulator = new EventarcEmulator({ host: "127.0.0.1", port: 9299 });
    const callStub = sandbox.stub(emulator, "callFunctionTrigger").resolves();
    const hub = emulator.createHubServer();

    await supertest(hub)
      .post("/emulator/v1/projects/my-project/triggers/us-central1-onAuthMutate")
      .send(
        JSON.stringify({
          eventTrigger: {
            eventType: events.v2.DATACONNECT_EVENT,
            eventFilters: {
              service: "svc-alpha",
              authtype: "admin",
            },
          },
        }),
      )
      .expect(200);

    const cloudEventWithoutOptionalAttr: CloudEvent<MutationEventPayload> = {
      specversion: "1.0",
      id: "evt-103",
      source:
        "//firebasedataconnect.googleapis.com/projects/my-project/locations/us-central1/services/svc-alpha/connectors/conn-beta",
      type: events.v2.DATACONNECT_EVENT,
      time: "2026-11-05T00:00:00Z",
      service: "svc-alpha",
      authid: "",
      data: mutationData({ title: "AnonymousEdit" }),
    };

    await emulator.triggerEventFunction("google", cloudEventWithoutOptionalAttr);

    expect(callStub.called).to.be.false;
  });

  describe("eventFilterPathPatterns", () => {
    const baseEvent: CloudEvent<MutationEventPayload> = {
      specversion: "1.0",
      id: "evt-200",
      source:
        "//firebasedataconnect.googleapis.com/projects/my-project/locations/us-central1/services/svc-alpha/connectors/conn-beta",
      type: events.v2.DATACONNECT_EVENT,
      subject: "operations/CreateMovie",
      time: "2026-11-05T00:00:00Z",
      datacontenttype: "application/json",
      service: "svc-alpha",
      connector: "conn-beta",
      operation: "CreateMovie",
      project: "my-project",
      location: "us-central1",
      authid: "",
      data: mutationData({ title: "Inception" }),
    };

    async function registerTrigger(
      hub: ReturnType<EventarcEmulator["createHubServer"]>,
      triggerName: string,
      eventFilters: Record<string, string>,
      eventFilterPathPatterns: Record<string, string>,
    ): Promise<void> {
      await supertest(hub)
        .post(`/emulator/v1/projects/my-project/triggers/${triggerName}`)
        .send(
          JSON.stringify({
            eventTrigger: {
              eventType: events.v2.DATACONNECT_EVENT,
              eventFilters,
              eventFilterPathPatterns,
            },
          }),
        )
        .expect(200);
    }

    it("delivers to triggers whose wildcard path patterns match", async () => {
      const emulator = new EventarcEmulator({ host: "127.0.0.1", port: 9299 });
      const callStub = sandbox.stub(emulator, "callFunctionTrigger").resolves();
      const hub = emulator.createHubServer();

      await registerTrigger(
        hub,
        "us-central1-onAnyMutation",
        {},
        { service: "*", connector: "*", operation: "*" },
      );
      await registerTrigger(
        hub,
        "us-central1-onCreateAnything",
        { service: "svc-alpha" },
        { operation: "{thing=Create*}" },
      );

      await emulator.triggerEventFunction("google", baseEvent);

      expect(callStub.callCount).to.equal(2);
      const triggerNames = callStub.getCalls().map((c) => c.args[0].triggerName);
      expect(triggerNames).to.have.members([
        "us-central1-onAnyMutation",
        "us-central1-onCreateAnything",
      ]);
    });

    it("skips triggers whose path patterns do not match", async () => {
      const emulator = new EventarcEmulator({ host: "127.0.0.1", port: 9299 });
      const callStub = sandbox.stub(emulator, "callFunctionTrigger").resolves();
      const hub = emulator.createHubServer();

      await registerTrigger(hub, "us-central1-onDelete", {}, { operation: "Delete*" });
      await registerTrigger(
        hub,
        "us-central1-onOtherService",
        { connector: "conn-beta" },
        { service: "{other=svc-gamma}" },
      );

      await emulator.triggerEventFunction("google", baseEvent);

      expect(callStub.called).to.be.false;
    });

    it("skips triggers when a path-pattern attribute is missing from the event", async () => {
      const emulator = new EventarcEmulator({ host: "127.0.0.1", port: 9299 });
      const callStub = sandbox.stub(emulator, "callFunctionTrigger").resolves();
      const hub = emulator.createHubServer();

      await registerTrigger(hub, "us-central1-onSchema", {}, { schema: "*" });

      await emulator.triggerEventFunction("google", baseEvent);

      expect(callStub.called).to.be.false;
    });
  });

  it("filters custom-channel proto events on their converted JSON attributes", async () => {
    const emulator = new EventarcEmulator({ host: "127.0.0.1", port: 9299 });
    const callStub = sandbox.stub(emulator, "callFunctionTrigger").resolves();
    const hub = emulator.createHubServer();
    const channel = "projects/my-project/locations/us-central1/channels/my-channel";

    await supertest(hub)
      .post("/emulator/v1/projects/my-project/triggers/us-central1-onCustom")
      .send(
        JSON.stringify({
          eventTrigger: {
            eventType: "some.custom.event",
            channel,
            eventFilters: { customattr: "match-me" },
          },
        }),
      )
      .expect(200);

    // Proto-JSON wire format for custom channels; the extra top-level CloudEvent
    // fields only satisfy the TypeScript type and are ignored by the converter.
    const protoEvent = (customattr: string): CloudEvent<string> => ({
      "@type": "type.googleapis.com/io.cloudevents.v1.CloudEvent",
      attributes: {
        customattr: { ceString: customattr },
        datacontenttype: { ceString: "text/plain" },
        time: { ceTimestamp: "2026-12-23T00:00:00Z" },
      },
      id: `evt-${customattr}`,
      source: "/my/functions",
      specVersion: "1.0",
      textData: "hello",
      type: "some.custom.event",
      specversion: "1.0",
      time: "2026-12-23T00:00:00Z",
      data: "hello",
    });

    await emulator.triggerEventFunction(channel, protoEvent("other-value"));
    expect(callStub.called).to.be.false;

    await emulator.triggerEventFunction(channel, protoEvent("match-me"));
    expect(callStub.calledOnce).to.be.true;
    expect(callStub.firstCall.args[1]).to.deep.include({ customattr: "match-me" });
  });
});

describe("matchesPathPattern", () => {
  it("matches single-segment wildcards", () => {
    expect(matchesPathPattern("CreateMovie", "*")).to.be.true;
    expect(matchesPathPattern("CreateMovie", "Create*")).to.be.true;
    expect(matchesPathPattern("Create", "Create*")).to.be.true;
    expect(matchesPathPattern("CreateMovie", "*Movie")).to.be.true;
    expect(matchesPathPattern("CreateBigMovie", "Create*Movie")).to.be.true;
    expect(matchesPathPattern("CreateMovie", "Delete*")).to.be.false;
    expect(matchesPathPattern("a/b", "*")).to.be.false;
  });

  it("does not match empty values against single-segment wildcards", () => {
    expect(matchesPathPattern("", "*")).to.be.false;
    expect(matchesPathPattern("", "{id}")).to.be.false;
    expect(matchesPathPattern("", "**")).to.be.true;
  });

  it("matches multi-segment wildcards, including zero segments", () => {
    expect(matchesPathPattern("a/b/c", "**")).to.be.true;
    expect(matchesPathPattern("a/b/c", "a/**")).to.be.true;
    expect(matchesPathPattern("a/b/c", "a/**/c")).to.be.true;
    expect(matchesPathPattern("a", "a/**")).to.be.true;
    expect(matchesPathPattern("file.txt", "**/file.txt")).to.be.true;
    expect(matchesPathPattern("a/c", "a/**/c")).to.be.true;
    expect(matchesPathPattern("b/c", "a/**")).to.be.false;
  });

  it("matches named captures that span whole segments", () => {
    expect(matchesPathPattern("CreateMovie", "{op}")).to.be.true;
    expect(matchesPathPattern("CreateMovie", "{thing=Create*}")).to.be.true;
    expect(matchesPathPattern("DeleteMovie", "{thing=Create*}")).to.be.false;
    expect(matchesPathPattern("users/123/posts/456", "users/{uid}/posts/{pid}")).to.be.true;
    expect(matchesPathPattern("users/123/posts/456", "users/{uid}/comments/{cid}")).to.be.false;
    expect(matchesPathPattern("users/123/posts/456", "users/{rest=**}")).to.be.true;
    expect(matchesPathPattern("users/123/posts/456", "users/{uid=*}")).to.be.false;
  });

  it("rejects patterns Eventarc does not accept", () => {
    expect(matchesPathPattern("CreateMovie", "Create{thing}")).to.be.false;
    expect(matchesPathPattern("svc-gamma", "svc-{other=gamma}")).to.be.false;
    expect(matchesPathPattern("a/b/c", "**/b/**")).to.be.false;
    expect(matchesPathPattern("ab", "a**")).to.be.false;
    expect(matchesPathPattern("users/posts", "users/{uid=}/posts")).to.be.false;
    expect(matchesPathPattern("users/a/b", "users/{rest=a/b}")).to.be.false;
    expect(matchesPathPattern("file-1.txt", "file-*.*")).to.be.false;
  });

  it("rejects empty patterns", () => {
    expect(matchesPathPattern("/", "")).to.be.false;
    expect(matchesPathPattern("", "/")).to.be.false;
  });

  it("treats regex metacharacters in patterns literally", () => {
    expect(matchesPathPattern("a.b", "a.b")).to.be.true;
    expect(matchesPathPattern("axb", "a.b")).to.be.false;
    expect(matchesPathPattern("(executeGraphql)", "(executeGraphql)")).to.be.true;
    expect(matchesPathPattern("(executeGraphql)", "(*)")).to.be.true;
  });

  it("ignores leading, trailing, and repeated slashes", () => {
    expect(matchesPathPattern("/a/b/", "a/b")).to.be.true;
    expect(matchesPathPattern("a/b", "/a/b/")).to.be.true;
    expect(matchesPathPattern("a//b", "a/b")).to.be.true;
    expect(matchesPathPattern("a/b", "a//*")).to.be.true;
  });
});
