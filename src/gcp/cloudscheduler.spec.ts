import { expect } from "chai";
import nock from "../test/helpers/nock";

import { FirebaseError } from "../error";
import * as api from "../api";
import * as backend from "../deploy/functions/backend";
import * as cloudscheduler from "./cloudscheduler";
import { cloneDeep } from "../utils";

const VERSION = "v1";

const TEST_JOB: cloudscheduler.Job = {
  name: "projects/test-project/locations/us-east1/jobs/test",
  schedule: "every 5 minutes",
  timeZone: "America/Los_Angeles",
  pubsubTarget: {
    topicName: "projects/test-project/topics/test",
    attributes: {
      scheduled: "true",
    },
  },
  retryConfig: {},
};

describe("cloudscheduler", () => {
  describe("listJobs", () => {
    afterEach(() => {
      nock.cleanAll();
    });

    it("follows nextPageToken until every page is read", async () => {
      const job1: cloudscheduler.Job = {
        ...TEST_JOB,
        name: "projects/test-project/locations/us-east1/jobs/job-1",
      };
      const job2: cloudscheduler.Job = {
        name: "projects/test-project/locations/us-east1/jobs/job-2",
        schedule: "every 10 minutes",
      };
      nock(api.cloudschedulerOrigin())
        .get(`/${VERSION}/projects/test-project/locations/us-east1/jobs`)
        .reply(200, { jobs: [job1], nextPageToken: "page2" });
      nock(api.cloudschedulerOrigin())
        .get(`/${VERSION}/projects/test-project/locations/us-east1/jobs`)
        .query({ pageToken: "page2" })
        .reply(200, { jobs: [job2] });

      expect(await cloudscheduler.listJobs("test-project", "us-east1")).to.deep.equal([job1, job2]);
      expect(nock.isDone()).to.be.true;
    });

    it("returns an empty array when jobs is omitted", async () => {
      nock(api.cloudschedulerOrigin())
        .get(`/${VERSION}/projects/test-project/locations/us-east1/jobs`)
        .reply(200, {});

      expect(await cloudscheduler.listJobs("test-project", "us-east1")).to.deep.equal([]);
      expect(nock.isDone()).to.be.true;
    });

    it("wraps HTTP errors on later pages with region and status", async () => {
      nock(api.cloudschedulerOrigin())
        .get(`/${VERSION}/projects/test-project/locations/us-east1/jobs`)
        .reply(200, { jobs: [TEST_JOB], nextPageToken: "page2" });
      nock(api.cloudschedulerOrigin())
        .get(`/${VERSION}/projects/test-project/locations/us-east1/jobs`)
        .query({ pageToken: "page2" })
        .reply(403, { error: { message: "Permission denied" } });

      let caught: unknown;
      try {
        await cloudscheduler.listJobs("test-project", "us-east1");
      } catch (err: unknown) {
        caught = err;
      }

      expect(caught).to.be.instanceOf(FirebaseError);
      const fbErr = caught as FirebaseError;
      expect(fbErr.message).to.include(
        "Failed to list Cloud Scheduler jobs for test-project:",
      );
      expect(fbErr.status).to.equal(403);
      expect(fbErr.exit).to.equal(1);
      expect(fbErr.context).to.exist;
      expect(nock.isDone()).to.be.true;
    });
  });

  describe("createOrUpdateJob", () => {
    afterEach(() => {
      nock.cleanAll();
    });

    it("should create a job if none exists", async () => {
      nock(api.cloudschedulerOrigin())
        .get(`/${VERSION}/${TEST_JOB.name}`)
        .reply(404, { context: { response: { statusCode: 404 } } });
      nock(api.cloudschedulerOrigin())
        .post(`/${VERSION}/projects/test-project/locations/us-east1/jobs`)
        .reply(200, TEST_JOB);

      const response = await cloudscheduler.createOrReplaceJob(TEST_JOB);

      expect(response.body).to.deep.equal(TEST_JOB);
      expect(nock.isDone()).to.be.true;
    });

    it("should do nothing if a functionally identical job exists", async () => {
      const otherJob = cloneDeep(TEST_JOB);
      otherJob.name = "something-different";
      nock(api.cloudschedulerOrigin()).get(`/${VERSION}/${TEST_JOB.name}`).reply(200, otherJob);

      const response = await cloudscheduler.createOrReplaceJob(TEST_JOB);

      expect(response).to.be.undefined;
      expect(nock.isDone()).to.be.true;
    });

    it("should do nothing if a job exists with superset retry config.", async () => {
      const existingJob = cloneDeep(TEST_JOB);
      existingJob.retryConfig = { maxDoublings: 10, retryCount: 2 };
      const newJob = cloneDeep(existingJob);
      newJob.retryConfig = { maxDoublings: 10 };
      nock(api.cloudschedulerOrigin())
        .get(`/${VERSION}/${TEST_JOB.name}`)
        .query(true)
        .reply(200, existingJob);

      const response = await cloudscheduler.createOrReplaceJob(newJob);

      expect(response).to.be.undefined;
      expect(nock.isDone()).to.be.true;
    });

    it("should update if a job exists with the same name and a different schedule", async () => {
      const otherJob = cloneDeep(TEST_JOB);
      otherJob.schedule = "every 6 minutes";
      nock(api.cloudschedulerOrigin())
        .get(`/${VERSION}/${TEST_JOB.name}`)
        .query(true)
        .reply(200, otherJob);
      nock(api.cloudschedulerOrigin())
        .patch(`/${VERSION}/${TEST_JOB.name}`)
        .query(true)
        .reply(200, otherJob);

      const response = await cloudscheduler.createOrReplaceJob(TEST_JOB);

      expect(response.body).to.deep.equal(otherJob);
      expect(nock.isDone()).to.be.true;
    });

    it("should update if a job exists with the same name but a different timeZone", async () => {
      const otherJob = cloneDeep(TEST_JOB);
      otherJob.timeZone = "America/New_York";
      nock(api.cloudschedulerOrigin())
        .get(`/${VERSION}/${TEST_JOB.name}`)
        .query(true)
        .reply(200, otherJob);
      nock(api.cloudschedulerOrigin())
        .patch(`/${VERSION}/${TEST_JOB.name}`)
        .query(true)
        .reply(200, otherJob);

      const response = await cloudscheduler.createOrReplaceJob(TEST_JOB);

      expect(response.body).to.deep.equal(otherJob);
      expect(nock.isDone()).to.be.true;
    });

    it("should update if a job exists with the same name but a different retry config", async () => {
      const otherJob = cloneDeep(TEST_JOB);
      otherJob.retryConfig = { maxDoublings: 10 };
      nock(api.cloudschedulerOrigin())
        .get(`/${VERSION}/${TEST_JOB.name}`)
        .query(true)
        .reply(200, TEST_JOB);
      nock(api.cloudschedulerOrigin())
        .patch(`/${VERSION}/${TEST_JOB.name}`)
        .query(true)
        .reply(200, otherJob);

      const response = await cloudscheduler.createOrReplaceJob(otherJob);

      expect(response.body).to.deep.equal(otherJob);
      expect(nock.isDone()).to.be.true;
    });

    it("should error and exit if cloud resource location is not set", async () => {
      nock(api.cloudschedulerOrigin())
        .get(`/${VERSION}/${TEST_JOB.name}`)
        .reply(404, { context: { response: { statusCode: 404 } } });
      nock(api.cloudschedulerOrigin())
        .post(`/${VERSION}/projects/test-project/locations/us-east1/jobs`)
        .reply(404, { context: { response: { statusCode: 404 } } });

      await expect(cloudscheduler.createOrReplaceJob(TEST_JOB)).to.be.rejectedWith(
        FirebaseError,
        "Cloud resource location is not set",
      );

      expect(nock.isDone()).to.be.true;
    });

    it("should error and exit if cloud scheduler create request fail", async () => {
      nock(api.cloudschedulerOrigin())
        .get(`/${VERSION}/${TEST_JOB.name}`)
        .reply(404, { context: { response: { statusCode: 404 } } });
      nock(api.cloudschedulerOrigin())
        .post(`/${VERSION}/projects/test-project/locations/us-east1/jobs`)
        .reply(400, { context: { response: { statusCode: 400 } } });

      await expect(cloudscheduler.createOrReplaceJob(TEST_JOB)).to.be.rejectedWith(
        FirebaseError,
        "Failed to create scheduler job projects/test-project/locations/us-east1/jobs/test: Request to https://cloudscheduler.googleapis.com/v1/projects/test-project/locations/us-east1/jobs had HTTP Error: 400, Unknown Error",
      );

      expect(nock.isDone()).to.be.true;
    });
  });

  describe("listLocations", () => {
    afterEach(() => {
      nock.cleanAll();
    });

    it("returns the location IDs", async () => {
      nock(api.cloudschedulerOrigin())
        .get(`/${VERSION}/projects/test-project/locations`)
        .reply(200, {
          locations: [{ locationId: "us-central1" }, { locationId: "europe-west9" }],
        });

      expect(await cloudscheduler.listLocations("test-project")).to.deep.equal([
        "us-central1",
        "europe-west9",
      ]);
      expect(nock.isDone()).to.be.true;
    });

    it("follows nextPageToken until every page is read", async () => {
      nock(api.cloudschedulerOrigin())
        .get(`/${VERSION}/projects/test-project/locations`)
        .reply(200, { locations: [{ locationId: "us-central1" }], nextPageToken: "page2" });
      nock(api.cloudschedulerOrigin())
        .get(`/${VERSION}/projects/test-project/locations`)
        .query({ pageToken: "page2" })
        .reply(200, { locations: [{ locationId: "europe-west9" }] });

      expect(await cloudscheduler.listLocations("test-project")).to.deep.equal([
        "us-central1",
        "europe-west9",
      ]);
      expect(nock.isDone()).to.be.true;
    });

    it("returns an empty array when locations is omitted", async () => {
      nock(api.cloudschedulerOrigin())
        .get(`/${VERSION}/projects/test-project/locations`)
        .reply(200, {});

      expect(await cloudscheduler.listLocations("test-project")).to.deep.equal([]);
      expect(nock.isDone()).to.be.true;
    });
  });

  describe("jobFromEndpoint", () => {
    const V1_ENDPOINT: backend.Endpoint = {
      platform: "gcfv1",
      id: "id",
      region: "region",
      project: "project",
      entryPoint: "id",
      runtime: "nodejs16",
      scheduleTrigger: {
        schedule: "every 1 minutes",
      },
    };
    const V2_ENDPOINT: backend.Endpoint = {
      ...V1_ENDPOINT,
      platform: "gcfv2",
      uri: "https://my-uri.com",
    };

    it("should copy minimal fields for v1 endpoints", async () => {
      expect(
        await cloudscheduler.jobFromEndpoint(V1_ENDPOINT, "appEngineLocation", "1234567"),
      ).to.deep.equal({
        name: "projects/project/locations/appEngineLocation/jobs/firebase-schedule-id-region",
        schedule: "every 1 minutes",
        timeZone: "America/Los_Angeles",
        pubsubTarget: {
          topicName: "projects/project/topics/firebase-schedule-id-region",
          attributes: {
            scheduled: "true",
          },
        },
      });
    });

    it("should copy minimal fields for v2 endpoints", async () => {
      expect(
        await cloudscheduler.jobFromEndpoint(V2_ENDPOINT, V2_ENDPOINT.region, "1234567"),
      ).to.deep.equal({
        name: "projects/project/locations/region/jobs/firebase-schedule-id-region",
        schedule: "every 1 minutes",
        timeZone: "UTC",
        httpTarget: {
          uri: "https://my-uri.com",
          httpMethod: "POST",
          oidcToken: {
            serviceAccountEmail: "1234567-compute@developer.gserviceaccount.com",
          },
        },
      });
    });

    it("should copy optional fields for v1 endpoints", async () => {
      expect(
        await cloudscheduler.jobFromEndpoint(
          {
            ...V1_ENDPOINT,
            scheduleTrigger: {
              schedule: "every 1 minutes",
              timeZone: "America/Los_Angeles",
              retryConfig: {
                maxDoublings: 2,
                maxBackoffSeconds: 20,
                minBackoffSeconds: 1,
                maxRetrySeconds: 60,
              },
            },
          },
          "appEngineLocation",
          "1234567",
        ),
      ).to.deep.equal({
        name: "projects/project/locations/appEngineLocation/jobs/firebase-schedule-id-region",
        schedule: "every 1 minutes",
        timeZone: "America/Los_Angeles",
        retryConfig: {
          maxDoublings: 2,
          maxBackoffDuration: "20s",
          minBackoffDuration: "1s",
          maxRetryDuration: "60s",
        },
        pubsubTarget: {
          topicName: "projects/project/topics/firebase-schedule-id-region",
          attributes: {
            scheduled: "true",
          },
        },
      });
    });

    it("should copy optional fields for v2 endpoints", async () => {
      const ep: backend.Endpoint = {
        ...V2_ENDPOINT,
        scheduleTrigger: {
          schedule: "every 1 minutes",
          timeZone: "America/Los_Angeles",
          retryConfig: {
            maxDoublings: 2,
            maxBackoffSeconds: 20,
            minBackoffSeconds: 1,
            maxRetrySeconds: 60,
          },
        },
      };
      expect(await cloudscheduler.jobFromEndpoint(ep, "region", "1234567")).to.deep.equal({
        name: "projects/project/locations/region/jobs/firebase-schedule-id-region",
        schedule: "every 1 minutes",
        timeZone: "America/Los_Angeles",
        retryConfig: {
          maxDoublings: 2,
          maxBackoffDuration: "20s",
          minBackoffDuration: "1s",
          maxRetryDuration: "60s",
        },
        httpTarget: {
          uri: "https://my-uri.com",
          httpMethod: "POST",
          oidcToken: {
            serviceAccountEmail: "1234567-compute@developer.gserviceaccount.com",
          },
        },
      });
    });

    it("should sync attemptDeadline with timeoutSeconds for v2 endpoints", async () => {
      expect(
        await cloudscheduler.jobFromEndpoint(
          {
            ...V2_ENDPOINT,
            timeoutSeconds: 300,
          },
          V2_ENDPOINT.region,
          "1234567",
        ),
      ).to.deep.equal({
        name: "projects/project/locations/region/jobs/firebase-schedule-id-region",
        schedule: "every 1 minutes",
        timeZone: "UTC",
        attemptDeadline: "300s",
        httpTarget: {
          uri: "https://my-uri.com",
          httpMethod: "POST",
          oidcToken: {
            serviceAccountEmail: "1234567-compute@developer.gserviceaccount.com",
          },
        },
      });
    });

    it("should cap attemptDeadline at 1800s for v2 endpoints", async () => {
      expect(
        await cloudscheduler.jobFromEndpoint(
          {
            ...V2_ENDPOINT,
            // This is bad configuration.
            // Users are discouraged from setting timeout >1800s for scheduled functions.
            timeoutSeconds: 3600,
          },
          V2_ENDPOINT.region,
          "1234567",
        ),
      ).to.deep.equal({
        name: "projects/project/locations/region/jobs/firebase-schedule-id-region",
        schedule: "every 1 minutes",
        timeZone: "UTC",
        attemptDeadline: "1800s",
        httpTarget: {
          uri: "https://my-uri.com",
          httpMethod: "POST",
          oidcToken: {
            serviceAccountEmail: "1234567-compute@developer.gserviceaccount.com",
          },
        },
      });
    });

    it("should floor attemptDeadline at 180s for v2 endpoints", async () => {
      expect(
        await cloudscheduler.jobFromEndpoint(
          {
            ...V2_ENDPOINT,
            timeoutSeconds: 60,
          },
          V2_ENDPOINT.region,
          "1234567",
        ),
      ).to.deep.equal({
        name: "projects/project/locations/region/jobs/firebase-schedule-id-region",
        schedule: "every 1 minutes",
        timeZone: "UTC",
        attemptDeadline: "180s",
        httpTarget: {
          uri: "https://my-uri.com",
          httpMethod: "POST",
          oidcToken: {
            serviceAccountEmail: "1234567-compute@developer.gserviceaccount.com",
          },
        },
      });
    });
  });
});
