import { expect } from "chai";

import * as api from "../api";
import { FirebaseError } from "../error";
import nock from "../test/helpers/nock";
import * as pubsub from "./pubsub";

const API_VERSION = "v1";

describe("pubsub", () => {
  describe("listTopics", () => {
    afterEach(() => {
      nock.cleanAll();
    });

    it("follows nextPageToken until every page is read", async () => {
      const topic1: pubsub.Topic = { name: "projects/test-project/topics/topic-1" };
      const topic2: pubsub.Topic = {
        name: "projects/test-project/topics/topic-2",
        labels: { "goog-firebase-ext-iid": "my-ext" },
      };
      nock(api.pubsubOrigin())
        .get(`/${API_VERSION}/projects/test-project/topics`)
        .reply(200, { topics: [topic1], nextPageToken: "page2" });
      nock(api.pubsubOrigin())
        .get(`/${API_VERSION}/projects/test-project/topics`)
        .query({ pageToken: "page2" })
        .reply(200, { topics: [topic2] });

      expect(await pubsub.listTopics("test-project")).to.deep.equal([topic1, topic2]);
      expect(nock.isDone()).to.be.true;
    });

    it("returns an empty array when topics is omitted", async () => {
      nock(api.pubsubOrigin()).get(`/${API_VERSION}/projects/test-project/topics`).reply(200, {});

      expect(await pubsub.listTopics("test-project")).to.deep.equal([]);
      expect(nock.isDone()).to.be.true;
    });

    it("wraps HTTP errors and preserves status, exit, and context", async () => {
      nock(api.pubsubOrigin())
        .get(`/${API_VERSION}/projects/test-project/topics`)
        .reply(500, { error: { message: "Backend failure" } });

      let caught: unknown;
      try {
        await pubsub.listTopics("test-project");
      } catch (err: unknown) {
        caught = err;
      }

      expect(caught).to.be.instanceOf(FirebaseError);
      const fbErr = caught as FirebaseError;
      expect(fbErr.message).to.include("Failed to list Pub/Sub topics for test-project:");
      expect(fbErr.message).to.include("Backend failure");
      expect(fbErr.status).to.equal(500);
      expect(fbErr.exit).to.equal(2);
      expect(fbErr.context).to.exist;
      expect(nock.isDone()).to.be.true;
    });
  });
});
