import { expect } from "chai";
import { serviceForEndpoint } from "./index";
import * as backend from "../backend";

const BASE_ENDPOINT = {
  id: "testFn",
  entryPoint: "testFn",
  region: "us-central1",
  project: "my-project",
  runtime: "nodejs22" as const,
};

describe("serviceForEndpoint", () => {
  it("returns eventarc service for v2 custom event triggers with a channel", () => {
    const endpoint: backend.Endpoint = {
      ...BASE_ENDPOINT,
      platform: "gcfv2",
      eventTrigger: {
        eventType: "com.example.test.v1",
        channel: "projects/my-project/locations/us-central1/channels/firebase",
        eventFilters: {},
        retry: false,
      },
    };

    const service = serviceForEndpoint(endpoint);
    expect(service.name).to.equal("eventarc");
    expect(service.requiredProjectBindings).to.not.be.undefined;
  });

  it("returns eventarc service for v2 event triggers with an unmapped eventType", () => {
    const endpoint: backend.Endpoint = {
      ...BASE_ENDPOINT,
      platform: "gcfv2",
      eventTrigger: {
        eventType: "google.cloud.audit.log.v1.written",
        eventFilters: {},
        retry: false,
      },
    };

    const service = serviceForEndpoint(endpoint);
    expect(service.name).to.equal("eventarc");
    expect(service.requiredProjectBindings).to.not.be.undefined;
  });

  it("returns noop service for v1 event triggers", () => {
    const endpoint: backend.Endpoint = {
      ...BASE_ENDPOINT,
      platform: "gcfv1",
      eventTrigger: {
        eventType: "google.storage.object.create",
        eventFilters: { resource: "projects/_/buckets/my-bucket" },
        retry: false,
      },
    };

    const service = serviceForEndpoint(endpoint);
    expect(service.name).to.equal("noop");
    expect(service.requiredProjectBindings).to.be.undefined;
  });

  it("returns noop service for unrecognized blocking triggers", () => {
    const endpoint: backend.Endpoint = {
      ...BASE_ENDPOINT,
      platform: "gcfv2",
      blockingTrigger: {
        eventType: "unknown.blocking.event",
      },
    };

    const service = serviceForEndpoint(endpoint);
    expect(service.name).to.equal("noop");
  });
});
