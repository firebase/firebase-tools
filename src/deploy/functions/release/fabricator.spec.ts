import { expect } from "chai";
import * as sinon from "sinon";

import { FirebaseError } from "../../../error";
import * as fabricator from "./fabricator";
import * as reporter from "./reporter";
import * as executor from "./executor";
import * as gcfNSV2 from "../../../gcp/cloudfunctionsv2";
import * as gcfNS from "../../../gcp/cloudfunctions";
import * as eventarcNS from "../../../gcp/eventarc";
import * as pollerNS from "../../../operation-poller";
import * as pubsubNS from "../../../gcp/pubsub";
import * as schedulerNS from "../../../gcp/cloudscheduler";
import * as runNS from "../../../gcp/run";
import * as runV2NS from "../../../gcp/runv2";
import * as cloudtasksNS from "../../../gcp/cloudtasks";
import * as backend from "../backend";
import * as scraper from "./sourceTokenScraper";
import * as planner from "./planner";
import * as v2events from "../../../functions/events/v2";
import * as v1events from "../../../functions/events/v1";
import * as servicesNS from "../services";
import * as identityPlatformNS from "../../../gcp/identityPlatform";
import { AuthBlockingService } from "../services/auth";
import { deepCopy } from "@angular-devkit/core";
import * as gce from "../../../gcp/computeEngine";
import * as iam from "../../../gcp/iam";
import * as resourcemanager from "../../../gcp/resourceManager";

describe("Fabricator", () => {
  // Stub all GCP APIs to make sure this test is hermetic
  let gcf: sinon.SinonStubbedInstance<typeof gcfNS>;
  let gcfv2: sinon.SinonStubbedInstance<typeof gcfNSV2>;
  let eventarc: sinon.SinonStubbedInstance<typeof eventarcNS>;
  let poller: sinon.SinonStubbedInstance<typeof pollerNS>;
  let pubsub: sinon.SinonStubbedInstance<typeof pubsubNS>;
  let scheduler: sinon.SinonStubbedInstance<typeof schedulerNS>;
  let run: sinon.SinonStubbedInstance<typeof runNS>;
  let runv2: sinon.SinonStubbedInstance<typeof runV2NS>;
  let tasks: sinon.SinonStubbedInstance<typeof cloudtasksNS>;
  let services: sinon.SinonStubbedInstance<typeof servicesNS>;
  let identityPlatform: sinon.SinonStubbedInstance<typeof identityPlatformNS>;

  beforeEach(() => {
    gcf = sinon.stub(gcfNS);
    gcfv2 = sinon.stub(gcfNSV2);
    eventarc = sinon.stub(eventarcNS);
    poller = sinon.stub(pollerNS);
    pubsub = sinon.stub(pubsubNS);
    scheduler = sinon.stub(schedulerNS);
    run = sinon.stub(runNS);
    runv2 = sinon.stub(runV2NS);
    tasks = sinon.stub(cloudtasksNS);
    services = sinon.stub(servicesNS);
    identityPlatform = sinon.stub(identityPlatformNS);

    gcf.functionFromEndpoint.restore();
    gcfv2.functionFromEndpoint.restore();
    scheduler.jobFromEndpoint.restore();
    tasks.queueFromEndpoint.restore();
    tasks.queueNameForEndpoint.restore();
    tasks.isValidQueueId.restore();
    runv2.serviceFromEndpoint.restore();
    runv2.functionNameToServiceName.restore();
    eventarc.triggerMatches.restore();
    eventarc.triggerRequiresReplacement.restore();
    eventarc.triggerForCreate.restore();
    gcf.createFunction.rejects(new Error("unexpected gcf.createFunction"));
    gcf.updateFunction.rejects(new Error("unexpected gcf.updateFunction"));
    gcf.deleteFunction.rejects(new Error("unexpected gcf.deleteFunction"));
    gcf.getIamPolicy.rejects(new Error("unexpected gcf.getIamPolicy"));
    gcf.setIamPolicy.rejects(new Error("unexpected gcf.setIamPolicy"));
    gcf.setInvokerCreate.rejects(new Error("unexpected gcf.setInvokerCreate"));
    gcf.setInvokerUpdate.rejects(new Error("unexpected gcf.setInvokerUpdate"));
    gcfv2.createFunction.rejects(new Error("unexpected gcfv2.createFunction"));
    gcfv2.updateFunction.rejects(new Error("unexpected gcfv2.updateFunction"));
    gcfv2.deleteFunction.rejects(new Error("unexpected gcfv2.deleteFunction"));
    eventarc.getChannel.rejects(new Error("unexpected eventarc.getChannel"));
    eventarc.createChannel.rejects(new Error("unexpected eventarc.createChannel"));
    eventarc.deleteChannel.rejects(new Error("unexpected eventarc.deleteChannel"));
    eventarc.getChannel.rejects(new Error("unexpected eventarc.getChannel"));
    eventarc.updateChannel.rejects(new Error("unexpected eventarc.updateChannel"));
    eventarc.getTrigger.rejects(new Error("unexpected eventarc.getTrigger"));
    eventarc.createTrigger.rejects(new Error("unexpected eventarc.createTrigger"));
    eventarc.updateTrigger.rejects(new Error("unexpected eventarc.updateTrigger"));
    eventarc.deleteTrigger.rejects(new Error("unexpected eventarc.deleteTrigger"));
    run.getIamPolicy.rejects(new Error("unexpected run.getIamPolicy"));
    run.setIamPolicy.rejects(new Error("unexpected run.setIamPolicy"));
    run.setInvokerCreate.rejects(new Error("unexpected run.setInvokerCreate"));
    run.setInvokerUpdate.rejects(new Error("unexpected run.setInvokerUpdate"));
    run.replaceService.rejects(new Error("unexpected run.replaceService"));
    run.updateService.rejects(new Error("Unexpected run.updateService"));
    runv2.createService.rejects(new Error("unexpected runv2.createService"));
    runv2.updateService.rejects(new Error("unexpected runv2.updateService"));
    runv2.deleteService.rejects(new Error("unexpected runv2.deleteService"));
    runv2.getService.rejects(new Error("unexpected runv2.getService"));
    poller.pollOperation.rejects(new Error("unexpected poller.pollOperation"));
    pubsub.createTopic.rejects(new Error("unexpected pubsub.createTopic"));
    pubsub.deleteTopic.rejects(new Error("unexpected pubsub.deleteTopic"));
    scheduler.createOrReplaceJob.rejects(new Error("unexpected scheduler.createOrReplaceJob"));
    scheduler.deleteJob.rejects(new Error("unexpected scheduler.deleteJob"));
    tasks.upsertQueue.rejects(new Error("unexpected tasks.upsertQueue"));
    tasks.createQueue.rejects(new Error("unexpected tasks.createQueue"));
    tasks.updateQueue.rejects(new Error("unexpected tasks.updateQueue"));
    tasks.disableQueue.rejects(new Error("unexpected tasks.disableQueue"));
    tasks.setEnqueuer.rejects(new Error("unexpected tasks.setEnqueuer"));
    tasks.setIamPolicy.rejects(new Error("unexpected tasks.setIamPolicy"));
    tasks.getIamPolicy.rejects(new Error("unexpected tasks.getIamPolicy"));
    services.serviceForEndpoint.throws("unexpected services.serviceForEndpoint");
    identityPlatform.getBlockingFunctionsConfig.rejects(
      new Error("unexpected identityPlatform.getBlockingFunctionsConfig"),
    );
    identityPlatform.setBlockingFunctionsConfig.rejects(
      new Error("unexpected identityPlatform.setBlockingFunctionsConfig"),
    );
  });

  afterEach(() => {
    sinon.verifyAndRestore();
  });

  const storage: gcfNSV2.StorageSource = {
    bucket: "bucket",
    object: "object",
    generation: "42",
  };
  const ctorArgs: fabricator.FabricatorArgs = {
    executor: new executor.InlineExecutor(),
    functionExecutor: new executor.InlineExecutor(),
    runFunctionExecutor: new executor.InlineExecutor(),
    sources: {
      default: {
        sourceUrl: "https://example.com",
        storage: storage,
      },
    },
    appEngineLocation: "us-central1",
    projectNumber: "1234567",
    projectId: "test-project",
  };

  let fab: fabricator.Fabricator;
  beforeEach(() => {
    fab = new fabricator.Fabricator(ctorArgs);
  });

  afterEach(() => {
    sinon.verifyAndRestore();
  });

  function endpoint(
    trigger: backend.Triggered = { httpsTrigger: {} },
    base: Partial<backend.Endpoint> = {},
  ): backend.Endpoint {
    return {
      platform: "gcfv1",
      id: "id",
      region: "us-central1",
      entryPoint: "entrypoint",
      runtime: "nodejs16",
      availableMemoryMb: 256,
      cpu: backend.memoryToGen1Cpu(256),
      codebase: "default",
      ...JSON.parse(JSON.stringify(base)),
      ...trigger,
    } as backend.Endpoint;
  }

  describe("createV1Function", () => {
    it("throws on create function failure", async () => {
      gcf.createFunction.rejects(new Error("Server failure"));

      await expect(
        fab.createV1Function(endpoint(), new scraper.SourceTokenScraper()),
      ).to.be.rejectedWith(reporter.DeploymentError, "create");

      gcf.createFunction.resolves({ name: "op", type: "create", done: false });
      poller.pollOperation.rejects(new Error("Fail whale"));
      await expect(
        fab.createV1Function(endpoint(), new scraper.SourceTokenScraper()),
      ).to.be.rejectedWith(reporter.DeploymentError, "create");
    });

    it("throws on set invoker failure", async () => {
      gcf.createFunction.resolves({ name: "op", type: "create", done: false });
      poller.pollOperation.resolves();
      gcf.setInvokerCreate.rejects(new Error("Boom"));

      await expect(
        fab.createV1Function(endpoint(), new scraper.SourceTokenScraper()),
      ).to.be.rejectedWith(reporter.DeploymentError, "set invoker");
    });

    describe("httpsTrigger", () => {
      it("enforces SECURE_ALWAYS HTTPS policies", async () => {
        gcf.createFunction.resolves({ name: "op", type: "create", done: false });
        poller.pollOperation.resolves();
        gcf.setInvokerCreate.resolves();
        const ep = endpoint();

        await fab.createV1Function(ep, new scraper.SourceTokenScraper());
        expect(gcf.createFunction).to.have.been.calledWithMatch({
          httpsTrigger: {
            securityLevel: "SECURE_ALWAYS",
          },
        });
      });

      it("sets public invoker by default", async () => {
        gcf.createFunction.resolves({ name: "op", type: "create", done: false });
        poller.pollOperation.resolves();
        gcf.setInvokerCreate.resolves();
        const ep = endpoint();

        await fab.createV1Function(ep, new scraper.SourceTokenScraper());
        expect(gcf.setInvokerCreate).to.have.been.calledWith(ep.project, backend.functionName(ep), [
          "public",
        ]);
      });

      it("sets explicit invoker", async () => {
        gcf.createFunction.resolves({ name: "op", type: "create", done: false });
        poller.pollOperation.resolves();
        gcf.setInvokerCreate.resolves();
        const ep = endpoint({
          httpsTrigger: {
            invoker: ["custom@"],
          },
        });

        await fab.createV1Function(ep, new scraper.SourceTokenScraper());
        expect(gcf.setInvokerCreate).to.have.been.calledWith(ep.project, backend.functionName(ep), [
          "custom@",
        ]);
      });

      it("doesn't set private invoker on create", async () => {
        gcf.createFunction.resolves({ name: "op", type: "create", done: false });
        poller.pollOperation.resolves();
        gcf.setInvokerCreate.resolves();
        const ep = endpoint({
          httpsTrigger: {
            invoker: ["private"],
          },
        });

        await fab.createV1Function(ep, new scraper.SourceTokenScraper());
        expect(gcf.setInvokerCreate).to.not.have.been.called;
      });
    });

    describe("callableTrigger", () => {
      it("enforces SECURE_ALWAYS HTTPS policies", async () => {
        gcf.createFunction.resolves({ name: "op", type: "create", done: false });
        poller.pollOperation.resolves();
        gcf.setInvokerCreate.resolves();
        const ep = endpoint({ callableTrigger: {} });

        await fab.createV1Function(ep, new scraper.SourceTokenScraper());
        expect(gcf.createFunction).to.have.been.calledWithMatch({
          httpsTrigger: {
            securityLevel: "SECURE_ALWAYS",
          },
        });
      });

      it("always sets invoker to public", async () => {
        gcf.createFunction.resolves({ name: "op", type: "create", done: false });
        poller.pollOperation.resolves();
        gcf.setInvokerCreate.resolves();
        const ep = endpoint({ callableTrigger: {} });

        await fab.createV1Function(ep, new scraper.SourceTokenScraper());
        expect(gcf.setInvokerCreate).to.have.been.calledWith(ep.project, backend.functionName(ep), [
          "public",
        ]);
      });
    });

    describe("taskQueueTrigger", () => {
      it("enforces SECURE_ALWAYS HTTPS policies", async () => {
        gcf.createFunction.resolves({ name: "op", type: "create", done: false });
        poller.pollOperation.resolves();
        gcf.setInvokerCreate.resolves();
        const ep = endpoint({ taskQueueTrigger: {} });

        await fab.createV1Function(ep, new scraper.SourceTokenScraper());
        expect(gcf.createFunction).to.have.been.calledWithMatch({
          httpsTrigger: {
            securityLevel: "SECURE_ALWAYS",
          },
        });
      });

      it("doesn't set invoker by default", async () => {
        gcf.createFunction.resolves({ name: "op", type: "create", done: false });
        poller.pollOperation.resolves();
        gcf.setInvokerCreate.resolves();
        const ep = endpoint({ taskQueueTrigger: {} });

        await fab.createV1Function(ep, new scraper.SourceTokenScraper());
        expect(gcf.setInvokerCreate).to.not.have.been.called;
      });

      it("sets explicit invoker", async () => {
        gcf.createFunction.resolves({ name: "op", type: "create", done: false });
        poller.pollOperation.resolves();
        gcf.setInvokerCreate.resolves();
        const ep = endpoint({
          httpsTrigger: {
            invoker: ["custom@"],
          },
        });

        await fab.createV1Function(ep, new scraper.SourceTokenScraper());
        expect(gcf.setInvokerCreate).to.have.been.calledWith(ep.project, backend.functionName(ep), [
          "custom@",
        ]);
      });
    });

    describe("blockingTrigger", () => {
      it("sets the invoker to public", async () => {
        gcf.createFunction.resolves({ name: "op", type: "create", done: false });
        poller.pollOperation.resolves();
        gcf.setInvokerCreate.resolves();
        const ep = endpoint({ blockingTrigger: { eventType: v1events.BEFORE_CREATE_EVENT } });

        await fab.createV1Function(ep, new scraper.SourceTokenScraper());

        expect(gcf.setInvokerCreate).to.have.been.calledWith(ep.project, backend.functionName(ep), [
          "public",
        ]);
      });
    });

    it("doesn't set invoker on non-http functions", async () => {
      gcf.createFunction.resolves({ name: "op", type: "create", done: false });
      poller.pollOperation.resolves();
      gcf.setInvokerCreate.resolves();
      const ep0 = endpoint({
        scheduleTrigger: {},
      });
      const ep1 = endpoint({
        eventTrigger: {
          eventType: "some.event",
          eventFilters: { resource: "some-resource" },
          retry: false,
        },
      });

      await fab.createV1Function(ep0, new scraper.SourceTokenScraper());
      await fab.createV1Function(ep1, new scraper.SourceTokenScraper());
      expect(gcf.setInvokerCreate).to.not.have.been.called;
    });
  });

  describe("updateV1Function", () => {
    it("throws on update function failure", async () => {
      gcf.updateFunction.rejects(new Error("Server failure"));

      await expect(
        fab.updateV1Function(endpoint(), new scraper.SourceTokenScraper()),
      ).to.be.rejectedWith(reporter.DeploymentError, "update");

      gcf.updateFunction.resolves({ name: "op", type: "update", done: false });
      poller.pollOperation.rejects(new Error("Fail whale"));
      await expect(
        fab.updateV1Function(endpoint(), new scraper.SourceTokenScraper()),
      ).to.be.rejectedWith(reporter.DeploymentError, "update");
    });

    it("throws on set invoker failure", async () => {
      gcf.updateFunction.resolves({ name: "op", type: "update", done: false });
      poller.pollOperation.resolves();
      gcf.setInvokerUpdate.rejects(new Error("Boom"));

      const ep = endpoint({
        httpsTrigger: {
          invoker: ["private"],
        },
      });
      await expect(fab.updateV1Function(ep, new scraper.SourceTokenScraper())).to.be.rejectedWith(
        reporter.DeploymentError,
        "set invoker",
      );
    });

    it("sets explicit invoker", async () => {
      gcf.updateFunction.resolves({ name: "op", type: "create", done: false });
      poller.pollOperation.resolves();
      gcf.setInvokerUpdate.resolves();
      const ep0 = endpoint({
        httpsTrigger: {
          invoker: ["custom@"],
        },
      });
      const ep1 = endpoint({
        taskQueueTrigger: {
          invoker: ["custom@"],
        },
      });
      const ep2 = endpoint({
        blockingTrigger: {
          eventType: v1events.BEFORE_CREATE_EVENT,
        },
      });

      await fab.updateV1Function(ep0, new scraper.SourceTokenScraper());
      await fab.updateV1Function(ep1, new scraper.SourceTokenScraper());
      await fab.updateV1Function(ep2, new scraper.SourceTokenScraper());
      expect(gcf.setInvokerUpdate).to.have.been.calledWith(ep0.project, backend.functionName(ep0), [
        "custom@",
      ]);
      expect(gcf.setInvokerUpdate).to.have.been.calledWith(ep1.project, backend.functionName(ep1), [
        "custom@",
      ]);
      expect(gcf.setInvokerUpdate).to.have.been.calledWith(ep2.project, backend.functionName(ep2), [
        "public",
      ]);
    });

    it("does not set invoker by default", async () => {
      gcf.updateFunction.resolves({ name: "op", type: "update", done: false });
      poller.pollOperation.resolves();
      gcf.setInvokerUpdate.resolves();
      const ep = endpoint();

      await fab.updateV1Function(ep, new scraper.SourceTokenScraper());
      expect(gcf.setInvokerUpdate).to.not.have.been.called;
    });

    it("doesn't set invoker on non-http functions", async () => {
      gcf.updateFunction.resolves({ name: "op", type: "update", done: false });
      poller.pollOperation.resolves();
      gcf.setInvokerUpdate.resolves();
      const ep = endpoint({
        scheduleTrigger: {},
      });

      await fab.updateV1Function(ep, new scraper.SourceTokenScraper());
      expect(gcf.setInvokerUpdate).to.not.have.been.called;
    });
  });

  describe("deleteV1Function", () => {
    it("throws on delete function failure", async () => {
      gcf.deleteFunction.rejects(new Error("404"));
      const ep = endpoint();

      await expect(fab.deleteV1Function(ep)).to.be.rejectedWith(reporter.DeploymentError, "delete");

      gcf.deleteFunction.resolves({ name: "op", type: "delete", done: false });
      poller.pollOperation.rejects(new Error("5xx"));

      await expect(fab.deleteV1Function(ep)).to.be.rejectedWith(reporter.DeploymentError, "delete");
    });
  });

  describe("createV2Function", () => {
    it("handles topics that already exist", async () => {
      pubsub.createTopic.callsFake(() => {
        const err = new Error("Already exists");
        (err as any).status = 409;
        return Promise.reject(err);
      });
      gcfv2.createFunction.resolves({ name: "op", done: false });
      poller.pollOperation.resolves({ serviceConfig: { service: "service" } });

      const ep = endpoint(
        {
          eventTrigger: {
            eventType: v2events.PUBSUB_PUBLISH_EVENT,
            eventFilters: { topic: "topic" },
            retry: false,
          },
        },
        {
          platform: "gcfv2",
        },
      );

      await fab.createV2Function(ep, new scraper.SourceTokenScraper());
      expect(pubsub.createTopic).to.have.been.called;
      expect(gcfv2.createFunction).to.have.been.called;
    });

    it("handles failures to create a topic", async () => {
      pubsub.createTopic.rejects(new Error("🤷‍♂️"));

      const ep = endpoint(
        {
          eventTrigger: {
            eventType: v2events.PUBSUB_PUBLISH_EVENT,
            eventFilters: { topic: "topic" },
            retry: false,
          },
        },
        {
          platform: "gcfv2",
        },
      );

      await expect(fab.createV2Function(ep, new scraper.SourceTokenScraper())).to.be.rejectedWith(
        reporter.DeploymentError,
        "create topic",
      );
    });

    it("handles already existing eventarc channels", async () => {
      eventarc.getChannel.resolves({ name: "channel" });
      gcfv2.createFunction.resolves({ name: "op", done: false });
      poller.pollOperation.resolves({ serviceConfig: { service: "service" } });

      const ep = endpoint(
        {
          eventTrigger: {
            eventType: "custom.test.event",
            channel: "channel",
            retry: false,
          },
        },
        {
          platform: "gcfv2",
        },
      );

      await fab.createV2Function(ep, new scraper.SourceTokenScraper());
      expect(eventarc.getChannel).to.have.been.called;
      expect(eventarc.createChannel).to.not.have.been.called;
      expect(gcfv2.createFunction).to.have.been.called;
    });

    it("handles already existing eventarc channels (createChannel return 409)", async () => {
      eventarc.getChannel.resolves(undefined);
      eventarc.createChannel.callsFake(({ name }) => {
        expect(name).to.equal("channel");
        const err = new Error("Already exists");
        (err as any).status = 409;
        return Promise.reject(err);
      });
      gcfv2.createFunction.resolves({ name: "op", done: false });
      poller.pollOperation.resolves({ serviceConfig: { service: "service" } });

      const ep = endpoint(
        {
          eventTrigger: {
            eventType: "custom.test.event",
            channel: "channel",
            retry: false,
          },
        },
        {
          platform: "gcfv2",
        },
      );

      await fab.createV2Function(ep, new scraper.SourceTokenScraper());
      expect(eventarc.createChannel).to.have.been.called;
      expect(gcfv2.createFunction).to.have.been.called;
    });

    it("creates channels if necessary", async () => {
      const channelName = "channel";
      eventarc.getChannel.resolves(undefined);
      eventarc.createChannel.callsFake(({ name }) => {
        expect(name).to.equal(channelName);
        return Promise.resolve({
          name: "op-resource-name",
          metadata: {
            createTime: "",
            target: "",
            verb: "",
            requestedCancellation: false,
            apiVersion: "",
          },
          done: false,
        });
      });
      gcfv2.createFunction.resolves({ name: "op", done: false });
      poller.pollOperation.resolves({ serviceConfig: { service: "service" } });

      const ep = endpoint(
        {
          eventTrigger: {
            eventType: "custom.test.event",
            channel: channelName,
            retry: false,
          },
        },
        {
          platform: "gcfv2",
        },
      );

      await fab.createV2Function(ep, new scraper.SourceTokenScraper());
      expect(eventarc.createChannel).to.have.been.calledOnceWith({ name: channelName });
      expect(poller.pollOperation).to.have.been.called;
    });

    it("wraps errors thrown while creating channels", async () => {
      eventarc.getChannel.resolves(undefined);
      eventarc.createChannel.callsFake(() => {
        const err = new Error("🤷‍♂️");
        (err as any).status = 400;
        return Promise.reject(err);
      });

      const ep = endpoint(
        {
          eventTrigger: {
            eventType: "custom.test.event",
            channel: "channel",
            retry: false,
          },
        },
        {
          platform: "gcfv2",
        },
      );

      await expect(
        fab.createV2Function(ep, new scraper.SourceTokenScraper()),
      ).to.eventually.be.rejectedWith(reporter.DeploymentError, "upsert eventarc channel");
    });

    it("throws on create function failure", async () => {
      gcfv2.createFunction.rejects(new Error("Server failure"));

      const ep = endpoint({ httpsTrigger: {} }, { platform: "gcfv2" });
      await expect(fab.createV2Function(ep, new scraper.SourceTokenScraper())).to.be.rejectedWith(
        reporter.DeploymentError,
        "create",
      );

      gcfv2.createFunction.resolves({ name: "op", done: false });
      poller.pollOperation.rejects(new Error("Fail whale"));

      await expect(fab.createV2Function(ep, new scraper.SourceTokenScraper())).to.be.rejectedWith(
        reporter.DeploymentError,
        "create",
      );
    });

    it("tries to grab new token on abort", async () => {
      const sc = new scraper.SourceTokenScraper();
      sc.poller({
        metadata: {
          sourceToken: "magic token",
          target: "projects/p/locations/l/functions/f",
        },
      });

      gcfv2.createFunction.onFirstCall().rejects({ message: "unknown" });
      gcfv2.createFunction.resolves({ name: "op", done: true });

      const ep1 = endpoint({ httpsTrigger: {} }, { platform: "gcfv2" });
      const ep2 = endpoint({ httpsTrigger: {} }, { platform: "gcfv2" });
      const fn1 = fab.createV2Function(ep1, sc);
      const fn2 = fab.createV2Function(ep2, sc);
      try {
        await Promise.all([fn1, fn2]);
      } catch (err) {
        // do nothing, error is expected
      }
      await expect(sc.withToken(async (t) => t)).to.eventually.equal("magic token");
    });

    it("deletes broken function and retries on cloud run quota exhaustion", async () => {
      gcfv2.createFunction.onFirstCall().rejects({ message: "Cloud Run quota exhausted", code: 8 });
      gcfv2.createFunction.resolves({ name: "op", done: false });

      gcfv2.deleteFunction.resolves({ name: "op", done: false });
      poller.pollOperation.resolves({ name: "op" });

      const ep = endpoint({ httpsTrigger: {} }, { platform: "gcfv2" });
      await fab.createV2Function(ep, new scraper.SourceTokenScraper());

      expect(gcfv2.createFunction).to.have.been.calledTwice;
      expect(gcfv2.deleteFunction).to.have.been.called;
    });

    it("retries createV2Function and succeeds when service account 404 occurs", async () => {
      const queueExec = new executor.QueueExecutor({
        retries: 5,
        backoff: 1,
        maxBackoff: 1,
      });
      const fabWithQueue = new fabricator.Fabricator({
        ...ctorArgs,
        functionExecutor: queueExec,
      });

      const saError = new FirebaseError(
        "Service account firebase-fn-123@proj.iam.gserviceaccount.com was not found",
        { status: 404 },
      );

      gcfv2.createFunction.onFirstCall().rejects(saError);
      gcfv2.createFunction.onSecondCall().resolves({ name: "op", done: false });
      poller.pollOperation.resolves({ serviceConfig: { service: "service" } });
      run.setInvokerCreate.resolves();

      const ep = endpoint({ httpsTrigger: {} }, { platform: "gcfv2" });
      const sc = new scraper.SourceTokenScraper();
      await fabWithQueue.createV2Function(ep, sc);

      expect(gcfv2.createFunction).to.have.been.calledTwice;
    });

    it("retries createV2Function and succeeds when service account 400 propagation error occurs", async () => {
      const queueExec = new executor.QueueExecutor({
        retries: 5,
        backoff: 1,
        maxBackoff: 1,
      });
      const fabWithQueue = new fabricator.Fabricator({
        ...ctorArgs,
        functionExecutor: queueExec,
      });

      const saError = new FirebaseError(
        "Validation failed for trigger: The request was invalid: invalid service account firebase-fn-123@proj.iam.gserviceaccount.com provided",
        { status: 400 },
      );

      gcfv2.createFunction.onFirstCall().rejects(saError);
      gcfv2.createFunction.onSecondCall().resolves({ name: "op", done: false });
      poller.pollOperation.resolves({ serviceConfig: { service: "service" } });
      run.setInvokerCreate.resolves();

      const ep = endpoint({ httpsTrigger: {} }, { platform: "gcfv2" });
      const sc = new scraper.SourceTokenScraper();
      await fabWithQueue.createV2Function(ep, sc);

      expect(gcfv2.createFunction).to.have.been.calledTwice;
    });

    it("retries createV2Function and succeeds when service account 403 propagation error occurs", async () => {
      const queueExec = new executor.QueueExecutor({
        retries: 5,
        backoff: 1,
        maxBackoff: 1,
      });
      const fabWithQueue = new fabricator.Fabricator({
        ...ctorArgs,
        functionExecutor: queueExec,
      });

      const saError = new FirebaseError(
        "Could not create Cloud Run service projects/p/locations/l/services/s. Permission 'iam.serviceaccounts.actAs' denied on service account firebase-fn-456@proj.iam.gserviceaccount.com (or it may not exist).",
        { status: 403 },
      );

      gcfv2.createFunction.onFirstCall().rejects(saError);
      gcfv2.createFunction.onSecondCall().resolves({ name: "op", done: false });
      poller.pollOperation.resolves({ serviceConfig: { service: "service" } });
      run.setInvokerCreate.resolves();

      const ep = endpoint({ httpsTrigger: {} }, { platform: "gcfv2" });
      const sc = new scraper.SourceTokenScraper();
      await fabWithQueue.createV2Function(ep, sc);

      expect(gcfv2.createFunction).to.have.been.calledTwice;
    });

    it("throws on set invoker failure", async () => {
      gcfv2.createFunction.resolves({ name: "op", done: false });
      poller.pollOperation.resolves({ serviceConfig: { service: "service" } });
      run.setInvokerCreate.rejects(new Error("Boom"));

      const ep = endpoint({ httpsTrigger: {} }, { platform: "gcfv2" });
      await expect(fab.createV2Function(ep, new scraper.SourceTokenScraper())).to.be.rejectedWith(
        reporter.DeploymentError,
        "set invoker",
      );
    });

    describe("httpsTrigger", () => {
      it("sets invoker to public by default", async () => {
        gcfv2.createFunction.resolves({ name: "op", done: false });
        poller.pollOperation.resolves({ serviceConfig: { service: "service" } });
        run.setInvokerCreate.resolves();
        const ep = endpoint({ httpsTrigger: {} }, { platform: "gcfv2" });

        await fab.createV2Function(ep, new scraper.SourceTokenScraper());
        expect(run.setInvokerCreate).to.have.been.calledWith(ep.project, "service", ["public"]);
      });

      it("sets explicit invoker", async () => {
        gcfv2.createFunction.resolves({ name: "op", done: false });
        poller.pollOperation.resolves({ serviceConfig: { service: "service" } });
        run.setInvokerCreate.resolves();
        const ep = endpoint(
          {
            httpsTrigger: {
              invoker: ["custom@"],
            },
          },
          { platform: "gcfv2" },
        );

        await fab.createV2Function(ep, new scraper.SourceTokenScraper());
        expect(run.setInvokerCreate).to.have.been.calledWith(ep.project, "service", ["custom@"]);
      });

      it("doesn't set private invoker on create", async () => {
        gcfv2.createFunction.resolves({ name: "op", done: false });
        poller.pollOperation.resolves({ serviceConfig: { service: "service" } });
        run.setInvokerCreate.resolves();
        const ep = endpoint({ httpsTrigger: { invoker: ["private"] } }, { platform: "gcfv2" });

        await fab.createV2Function(ep, new scraper.SourceTokenScraper());
        expect(run.setInvokerCreate).to.not.have.been.called;
      });
    });

    describe("dataConnectGraphqlTrigger", () => {
      it("sets FDC P4SA invoker by default", async () => {
        gcfv2.createFunction.resolves({ name: "op", done: false });
        poller.pollOperation.resolves({ serviceConfig: { service: "service" } });
        run.setInvokerCreate.resolves();
        const ep = endpoint({ dataConnectGraphqlTrigger: {} }, { platform: "gcfv2" });

        await fab.createV2Function(ep, new scraper.SourceTokenScraper());
        expect(run.setInvokerCreate).to.have.been.calledWith(ep.project, "service", [
          `service-${fab.projectNumber}@gcp-sa-firebasedataconnect.iam.gserviceaccount.com`,
        ]);
      });

      it("sets explicit invoker", async () => {
        gcfv2.createFunction.resolves({ name: "op", done: false });
        poller.pollOperation.resolves({ serviceConfig: { service: "service" } });
        run.setInvokerCreate.resolves();
        const ep = endpoint(
          {
            dataConnectGraphqlTrigger: {
              invoker: ["custom@"],
            },
          },
          { platform: "gcfv2" },
        );

        await fab.createV2Function(ep, new scraper.SourceTokenScraper());
        expect(run.setInvokerCreate).to.have.been.calledWith(ep.project, "service", [
          "custom@",
          `service-${fab.projectNumber}@gcp-sa-firebasedataconnect.iam.gserviceaccount.com`,
        ]);
      });

      it("doesn't set private invoker on create", async () => {
        gcfv2.createFunction.resolves({ name: "op", done: false });
        poller.pollOperation.resolves({ serviceConfig: { service: "service" } });
        run.setInvokerCreate.resolves();
        const ep = endpoint(
          { dataConnectGraphqlTrigger: { invoker: ["private"] } },
          { platform: "gcfv2" },
        );

        await fab.createV2Function(ep, new scraper.SourceTokenScraper());
        expect(run.setInvokerCreate).to.not.have.been.called;
      });
    });

    describe("callableTrigger", () => {
      it("always sets invoker to public", async () => {
        gcfv2.createFunction.resolves({ name: "op", done: false });
        poller.pollOperation.resolves({ serviceConfig: { service: "service" } });
        run.setInvokerCreate.resolves();
        const ep = endpoint({ callableTrigger: {} }, { platform: "gcfv2" });

        await fab.createV2Function(ep, new scraper.SourceTokenScraper());
        expect(run.setInvokerCreate).to.have.been.calledWith(ep.project, "service", ["public"]);
      });
    });

    describe("taskQueueTrigger", () => {
      it("doesn't set invoker by default", async () => {
        gcfv2.createFunction.resolves({ name: "op", done: false });
        poller.pollOperation.resolves({ serviceConfig: { service: "service" } });
        run.setInvokerCreate.resolves();
        const ep = endpoint({ taskQueueTrigger: {} }, { platform: "gcfv2" });

        await fab.createV2Function(ep, new scraper.SourceTokenScraper());
        expect(run.setInvokerCreate).to.not.have.been.called;
      });

      it("sets explicit invoker", async () => {
        gcfv2.createFunction.resolves({ name: "op", done: false });
        poller.pollOperation.resolves({ serviceConfig: { service: "service" } });
        run.setInvokerCreate.resolves();
        const ep = endpoint(
          {
            taskQueueTrigger: {
              invoker: ["custom@"],
            },
          },
          { platform: "gcfv2" },
        );
        await fab.createV2Function(ep, new scraper.SourceTokenScraper());
        expect(run.setInvokerCreate).to.have.been.calledWith(ep.project, "service", ["custom@"]);
      });
    });

    describe("blockingTrigger", () => {
      it("always sets invoker to public", async () => {
        gcfv2.createFunction.resolves({ name: "op", done: false });
        poller.pollOperation.resolves({ serviceConfig: { service: "service" } });
        run.setInvokerCreate.resolves();
        const ep = endpoint(
          { blockingTrigger: { eventType: v1events.BEFORE_CREATE_EVENT } },
          { platform: "gcfv2" },
        );

        await fab.createV2Function(ep, new scraper.SourceTokenScraper());
        expect(run.setInvokerCreate).to.have.been.calledWith(ep.project, "service", ["public"]);
      });
    });

    describe("scheduledTrigger", () => {
      it("sets the default compute service account by default", async () => {
        gcfv2.createFunction.resolves({ name: "op", done: false });
        poller.pollOperation.resolves({ serviceConfig: { service: "service" } });
        run.setInvokerCreate.resolves();
        const ep = endpoint(
          { scheduleTrigger: { schedule: "every 5 minutes" } },
          { platform: "gcfv2" },
        );

        await fab.createV2Function(ep, new scraper.SourceTokenScraper());
        expect(run.setInvokerCreate).to.have.been.calledWith(ep.project, "service", [
          await gce.getDefaultServiceAccount(fab.projectNumber),
        ]);
      });

      it("sets the an explicit service account", async () => {
        gcfv2.createFunction.resolves({ name: "op", done: false });
        poller.pollOperation.resolves({ serviceConfig: { service: "service" } });
        run.setInvokerCreate.resolves();
        const ep = endpoint(
          { scheduleTrigger: { schedule: "every 5 minutes" } },
          { platform: "gcfv2", serviceAccount: "sa@" },
        );

        await fab.createV2Function(ep, new scraper.SourceTokenScraper());
        expect(run.setInvokerCreate).to.have.been.calledWith(ep.project, "service", ["sa@"]);
      });
    });

    it("doesn't set invoker on non-http functions", async () => {
      gcfv2.createFunction.resolves({ name: "op", done: false });
      poller.pollOperation.resolves({ serviceConfig: { service: "service" } });
      run.setInvokerCreate.resolves();
      const ep = endpoint(
        { eventTrigger: { eventType: "event", eventFilters: {}, retry: false } },
        { platform: "gcfv2" },
      );

      await fab.createV2Function(ep, new scraper.SourceTokenScraper());
      expect(run.setInvokerCreate).to.not.have.been.called;
      expect(gcfv2.createFunction).to.have.been.calledWithMatch({
        buildConfig: {
          source: {
            storageSource: storage,
          },
        },
      });
    });
  });

  describe("updateV2Function", () => {
    it("throws on update function failure", async () => {
      gcfv2.updateFunction.rejects(new Error("Server failure"));

      const ep = endpoint({ httpsTrigger: {} }, { platform: "gcfv2" });
      await expect(fab.updateV2Function(ep, new scraper.SourceTokenScraper())).to.be.rejectedWith(
        reporter.DeploymentError,
        "update",
      );

      gcfv2.updateFunction.resolves({ name: "op", done: false });
      poller.pollOperation.rejects(new Error("Fail whale"));
      await expect(fab.updateV2Function(ep, new scraper.SourceTokenScraper())).to.be.rejectedWith(
        reporter.DeploymentError,
        "update",
      );
    });

    it("throws on set invoker failure", async () => {
      gcfv2.updateFunction.resolves({ name: "op", done: false });
      poller.pollOperation.resolves({ serviceConfig: { service: "service" } });
      run.setInvokerUpdate.rejects(new Error("Boom"));

      const ep = endpoint({ httpsTrigger: { invoker: ["private"] } }, { platform: "gcfv2" });
      await expect(fab.updateV2Function(ep, new scraper.SourceTokenScraper())).to.be.rejectedWith(
        reporter.DeploymentError,
        "set invoker",
      );
    });

    it("sets explicit invoker on httpsTrigger", async () => {
      gcfv2.updateFunction.resolves({ name: "op", done: false });
      poller.pollOperation.resolves({ serviceConfig: { service: "service" } });
      run.setInvokerUpdate.resolves();
      const ep = endpoint(
        {
          httpsTrigger: {
            invoker: ["custom@"],
          },
        },
        { platform: "gcfv2" },
      );

      await fab.updateV2Function(ep, new scraper.SourceTokenScraper());
      expect(run.setInvokerUpdate).to.have.been.calledWith(ep.project, "service", ["custom@"]);
    });

    it("sets invoker to private on Node updates when explicitly configured as private", async () => {
      gcfv2.updateFunction.resolves({ name: "op", done: false });
      poller.pollOperation.resolves({ serviceConfig: { service: "service" } });
      run.setInvokerUpdate.resolves();
      const ep = endpoint({ httpsTrigger: { invoker: ["private"] } }, { platform: "gcfv2" });

      await fab.updateV2Function(ep, new scraper.SourceTokenScraper());
      expect(run.setInvokerUpdate).to.have.been.calledWith(ep.project, "service", ["private"]);
    });

    it("sets explicit invoker on dataConnectGraphqlTrigger", async () => {
      gcfv2.updateFunction.resolves({ name: "op", done: false });
      poller.pollOperation.resolves({ serviceConfig: { service: "service" } });
      run.setInvokerUpdate.resolves();
      const ep = endpoint(
        {
          dataConnectGraphqlTrigger: {
            invoker: ["custom@"],
          },
        },
        { platform: "gcfv2" },
      );

      await fab.updateV2Function(ep, new scraper.SourceTokenScraper());
      expect(run.setInvokerUpdate).to.have.been.calledWith(ep.project, "service", [
        "custom@",
        `service-${fab.projectNumber}@gcp-sa-firebasedataconnect.iam.gserviceaccount.com`,
      ]);
    });

    it("sets explicit invoker on taskQueueTrigger", async () => {
      gcfv2.updateFunction.resolves({ name: "op", done: false });
      poller.pollOperation.resolves({ serviceConfig: { service: "service" } });
      run.setInvokerUpdate.resolves();
      const ep = endpoint(
        {
          taskQueueTrigger: {
            invoker: ["custom@"],
          },
        },
        { platform: "gcfv2" },
      );

      await fab.updateV2Function(ep, new scraper.SourceTokenScraper());
      expect(run.setInvokerUpdate).to.have.been.calledWith(ep.project, "service", ["custom@"]);
    });

    it("sets explicit invoker on blockingTrigger", async () => {
      gcfv2.updateFunction.resolves({ name: "op", done: false });
      poller.pollOperation.resolves({ serviceConfig: { service: "service" } });
      run.setInvokerUpdate.resolves();
      const ep = endpoint(
        {
          blockingTrigger: {
            eventType: v1events.BEFORE_CREATE_EVENT,
          },
        },
        { platform: "gcfv2" },
      );

      await fab.updateV2Function(ep, new scraper.SourceTokenScraper());
      expect(run.setInvokerUpdate).to.have.been.calledWith(ep.project, "service", ["public"]);
    });

    it("does not set invoker by default", async () => {
      gcfv2.updateFunction.resolves({ name: "op", done: false });
      poller.pollOperation.resolves({ serviceConfig: { service: "service" } });
      run.setInvokerUpdate.resolves();
      const ep = endpoint({ httpsTrigger: {} }, { platform: "gcfv2" });

      await fab.updateV2Function(ep, new scraper.SourceTokenScraper());
      expect(run.setInvokerUpdate).to.not.have.been.called;
      expect(gcfv2.updateFunction).to.have.been.calledWithMatch({
        buildConfig: {
          source: {
            storageSource: storage,
          },
        },
      });
    });

    it("sets the create-time public invoker when finishing a failed create", async () => {
      gcfv2.updateFunction.resolves({ name: "op", done: false });
      poller.pollOperation.resolves({ serviceConfig: { service: "service" } });
      run.setInvokerCreate.resolves();
      const ep = endpoint({ httpsTrigger: {} }, { platform: "gcfv2" });

      await fab.updateV2Function(ep, new scraper.SourceTokenScraper(), true);
      expect(run.setInvokerCreate).to.have.been.calledOnceWithExactly(ep.project, "service", [
        "public",
      ]);
      expect(run.setInvokerUpdate).to.not.have.been.called;
    });

    it("leaves a private function private when finishing a failed create", async () => {
      gcfv2.updateFunction.resolves({ name: "op", done: false });
      poller.pollOperation.resolves({ serviceConfig: { service: "service" } });
      const ep = endpoint({ httpsTrigger: { invoker: ["private"] } }, { platform: "gcfv2" });

      await fab.updateV2Function(ep, new scraper.SourceTokenScraper(), true);
      expect(run.setInvokerCreate).to.not.have.been.called;
      expect(run.setInvokerUpdate).to.not.have.been.called;
    });

    it("makes a callable public when finishing a failed create", async () => {
      gcfv2.updateFunction.resolves({ name: "op", done: false });
      poller.pollOperation.resolves({ serviceConfig: { service: "service" } });
      run.setInvokerCreate.resolves();
      const ep = endpoint({ callableTrigger: {} }, { platform: "gcfv2" });

      await fab.updateV2Function(ep, new scraper.SourceTokenScraper(), true);
      expect(run.setInvokerCreate).to.have.been.calledOnceWithExactly(ep.project, "service", [
        "public",
      ]);
    });

    it("updates invoker to public on Node updates when explicitly null", async () => {
      gcfv2.updateFunction.resolves({ name: "op", done: false });
      poller.pollOperation.resolves({ serviceConfig: { service: "service" } });
      run.setInvokerUpdate.resolves();
      const ep = endpoint({ httpsTrigger: { invoker: null } }, { platform: "gcfv2" });

      await fab.updateV2Function(ep, new scraper.SourceTokenScraper());
      expect(run.setInvokerUpdate).to.have.been.calledWith(ep.project, "service", ["public"]);
    });

    it("doesn't set invoker on non-http functions", async () => {
      gcfv2.updateFunction.resolves({ name: "op", done: false });
      poller.pollOperation.resolves({ serviceConfig: { service: "service" } });
      run.setInvokerUpdate.resolves();
      const ep = endpoint(
        { eventTrigger: { eventType: "event", eventFilters: {}, retry: false } },
        { platform: "gcfv2" },
      );

      await fab.updateV2Function(ep, new scraper.SourceTokenScraper());
      expect(run.setInvokerUpdate).to.not.have.been.called;
      expect(gcfv2.updateFunction).to.have.been.calledWithMatch({
        buildConfig: {
          source: {
            storageSource: storage,
          },
        },
      });
    });

    it("tries to grab new token on abort", async () => {
      const sc = new scraper.SourceTokenScraper();
      sc.poller({
        metadata: {
          sourceToken: "magic token",
          target: "projects/p/locations/l/functions/f",
        },
      });

      gcfv2.updateFunction.onFirstCall().rejects({ message: "unknown" });
      gcfv2.updateFunction.resolves({ name: "op", done: true });

      const ep1 = endpoint({ httpsTrigger: {} }, { platform: "gcfv2" });
      const ep2 = endpoint({ httpsTrigger: {} }, { platform: "gcfv2" });
      const fn1 = fab.updateV2Function(ep1, sc);
      const fn2 = fab.updateV2Function(ep2, sc);
      try {
        await Promise.all([fn1, fn2]);
      } catch (err) {
        // do nothing, error is expected
      }
      await expect(sc.withToken(async (t) => t)).to.eventually.equal("magic token");
    });
  });

  describe("deleteV2Function", () => {
    it("throws on delete function failure", async () => {
      gcfv2.deleteFunction.rejects(new Error("404"));
      const ep = endpoint({ httpsTrigger: {} }, { platform: "gcfv2" });

      await expect(fab.deleteV2Function(ep)).to.be.rejectedWith(reporter.DeploymentError, "delete");

      gcfv2.deleteFunction.resolves({ name: "op", done: false });
      poller.pollOperation.rejects(new Error("5xx"));

      await expect(fab.deleteV2Function(ep)).to.be.rejectedWith(reporter.DeploymentError, "delete");
    });
  });

  describe("upsertScheduleV1", () => {
    const ep = endpoint({
      scheduleTrigger: {
        schedule: "every 5 minutes",
      },
    }) as backend.Endpoint & backend.ScheduleTriggered;

    it("upserts schedules", async () => {
      scheduler.createOrReplaceJob.resolves();
      await fab.upsertScheduleV1(ep);
      expect(scheduler.createOrReplaceJob).to.have.been.called;
    });

    it("wraps errors", async () => {
      scheduler.createOrReplaceJob.rejects(new Error("Fail"));
      await expect(fab.upsertScheduleV1(ep)).to.eventually.be.rejectedWith(
        reporter.DeploymentError,
        "upsert schedule",
      );
    });
  });

  describe("upsertScheduleV2", () => {
    const ep = {
      ...endpoint({
        scheduleTrigger: {
          schedule: "every 5 minutes",
        },
      }),
      platform: "gcfv2",
    } as backend.Endpoint & backend.ScheduleTriggered;

    it("upserts schedules", async () => {
      scheduler.createOrReplaceJob.resolves();
      await fab.upsertScheduleV2(ep);
      expect(scheduler.createOrReplaceJob).to.have.been.called;
    });

    it("upserts schedules with explicit service account", async () => {
      const withSA = deepCopy(ep);
      withSA.serviceAccount = "sa@iam.googleservices.com";
      scheduler.createOrReplaceJob.resolves();
      await fab.upsertScheduleV2(withSA);
      expect(scheduler.createOrReplaceJob).to.have.been.called;
      const schedule = scheduler.createOrReplaceJob.firstCall.args[0];
      expect(schedule.httpTarget?.oidcToken?.serviceAccountEmail).to.equal(withSA.serviceAccount);
    });

    it("wraps errors", async () => {
      scheduler.createOrReplaceJob.rejects(new Error("Fail"));
      await expect(fab.upsertScheduleV2(ep)).to.eventually.be.rejectedWith(
        reporter.DeploymentError,
        "upsert schedule",
      );
    });
  });

  describe("deleteScheduleV1", () => {
    const ep = endpoint({
      scheduleTrigger: {
        schedule: "every 5 minutes",
      },
    }) as backend.Endpoint & backend.ScheduleTriggered;

    it("deletes schedules and topics", async () => {
      scheduler.deleteJob.resolves();
      pubsub.deleteTopic.resolves();
      await fab.deleteScheduleV1(ep);
      expect(scheduler.deleteJob).to.have.been.called;
      expect(pubsub.deleteTopic).to.have.been.called;
    });

    it("wraps errors", async () => {
      scheduler.deleteJob.rejects(new Error("Fail"));
      await expect(fab.deleteScheduleV1(ep)).to.eventually.be.rejectedWith(
        reporter.DeploymentError,
        "delete schedule",
      );

      scheduler.deleteJob.resolves();
      pubsub.deleteTopic.rejects(new Error("Fail"));
      await expect(fab.deleteScheduleV1(ep)).to.eventually.be.rejectedWith(
        reporter.DeploymentError,
        "delete topic",
      );
    });

    it("ignores a 404 when the schedule or topic is already deleted", async () => {
      scheduler.deleteJob.rejects(new FirebaseError("Job not found.", { status: 404 }));
      pubsub.deleteTopic.rejects(new FirebaseError("Topic not found.", { status: 404 }));
      await expect(fab.deleteScheduleV1(ep)).to.eventually.be.fulfilled;
      expect(scheduler.deleteJob).to.have.been.called;
      expect(pubsub.deleteTopic).to.have.been.called;
    });

    it("ignores a raw GCP 404 where the status is on err.code", async () => {
      scheduler.deleteJob.rejects(Object.assign(new Error("Job not found."), { code: 404 }));
      pubsub.deleteTopic.rejects(Object.assign(new Error("Topic not found."), { code: 404 }));
      await expect(fab.deleteScheduleV1(ep)).to.eventually.be.fulfilled;
      expect(scheduler.deleteJob).to.have.been.called;
      expect(pubsub.deleteTopic).to.have.been.called;
    });

    it("still wraps non-404 errors", async () => {
      scheduler.deleteJob.rejects(new FirebaseError("Permission denied.", { status: 403 }));
      await expect(fab.deleteScheduleV1(ep)).to.eventually.be.rejectedWith(
        reporter.DeploymentError,
        "delete schedule",
      );
    });
  });

  describe("deleteScheduleV2", () => {
    const ep = {
      ...endpoint({
        scheduleTrigger: {
          schedule: "every 5 minutes",
        },
      }),
      platform: "gcfv2",
    } as backend.Endpoint & backend.ScheduleTriggered;

    it("deletes schedules and topics", async () => {
      scheduler.deleteJob.resolves();
      await fab.deleteScheduleV2(ep);
      expect(scheduler.deleteJob).to.have.been.called;
    });

    it("wraps errors", async () => {
      scheduler.deleteJob.rejects(new Error("Fail"));
      await expect(fab.deleteScheduleV2(ep)).to.eventually.be.rejectedWith(
        reporter.DeploymentError,
        "delete schedule",
      );
    });

    it("ignores a 404 when the schedule is already deleted", async () => {
      scheduler.deleteJob.rejects(new FirebaseError("Job not found.", { status: 404 }));
      await expect(fab.deleteScheduleV2(ep)).to.eventually.be.fulfilled;
      expect(scheduler.deleteJob).to.have.been.called;
    });

    it("still wraps non-404 errors", async () => {
      scheduler.deleteJob.rejects(new FirebaseError("Permission denied.", { status: 403 }));
      await expect(fab.deleteScheduleV2(ep)).to.eventually.be.rejectedWith(
        reporter.DeploymentError,
        "delete schedule",
      );
    });

    describe("when Cloud Scheduler rejects the region", () => {
      const northEp = { ...ep, project: "project", region: "europe-north1" };
      const invalidLocation = new FirebaseError(
        "Location 'europe-north1' is not a valid location. Use ListLocations to list valid locations.",
        { status: 400 },
      );

      it("ignores the 400 when Cloud Scheduler does not support the region", async () => {
        scheduler.deleteJob.rejects(invalidLocation);
        scheduler.listLocations.resolves(["us-central1", "europe-west9"]);

        await expect(fab.deleteScheduleV2(northEp)).to.eventually.be.fulfilled;
        expect(scheduler.listLocations).to.have.been.calledOnceWithExactly("project");
      });

      it("wraps the 400 when Cloud Scheduler supports the region", async () => {
        scheduler.deleteJob.rejects(invalidLocation);
        scheduler.listLocations.resolves(["us-central1", "europe-north1"]);

        await expect(fab.deleteScheduleV2(northEp)).to.eventually.be.rejectedWith(
          reporter.DeploymentError,
          "delete schedule",
        );
      });

      it("wraps the 400 when the regions can't be listed", async () => {
        scheduler.deleteJob.rejects(invalidLocation);
        scheduler.listLocations.rejects(new FirebaseError("Permission denied.", { status: 403 }));

        await expect(fab.deleteScheduleV2(northEp)).to.eventually.be.rejectedWith(
          reporter.DeploymentError,
          "delete schedule",
        );
      });

      it("wraps the 400 when no regions are listed", async () => {
        scheduler.deleteJob.rejects(invalidLocation);
        scheduler.listLocations.resolves([]);

        await expect(fab.deleteScheduleV2(northEp)).to.eventually.be.rejectedWith(
          reporter.DeploymentError,
          "delete schedule",
        );
      });

      it("does not list regions for errors other than 400", async () => {
        scheduler.deleteJob.rejects(new FirebaseError("Permission denied.", { status: 403 }));

        await expect(fab.deleteScheduleV2(northEp)).to.eventually.be.rejected;
        expect(scheduler.listLocations).to.not.have.been.called;
      });
    });
  });

  describe("upsertTaskQueue", () => {
    it("upserts task queues", async () => {
      const ep = endpoint({
        taskQueueTrigger: {},
      }) as backend.Endpoint & backend.TaskQueueTriggered;
      tasks.upsertQueue.resolves();
      await fab.upsertTaskQueue(ep);
      expect(tasks.upsertQueue).to.have.been.called;
      expect(tasks.setEnqueuer).to.not.have.been.called;
    });

    it("sets enqueuer", async () => {
      const ep = endpoint({
        taskQueueTrigger: {
          invoker: ["public"],
        },
      }) as backend.Endpoint & backend.TaskQueueTriggered;
      tasks.upsertQueue.resolves();
      tasks.setEnqueuer.resolves();
      await fab.upsertTaskQueue(ep);
      expect(tasks.upsertQueue).to.have.been.called;
      expect(tasks.setEnqueuer).to.have.been.calledWithMatch(tasks.queueNameForEndpoint(ep), [
        "public",
      ]);
    });

    it("wraps errors", async () => {
      const ep = endpoint({
        taskQueueTrigger: {
          invoker: ["public"],
        },
      }) as backend.Endpoint & backend.TaskQueueTriggered;
      tasks.upsertQueue.rejects(new Error("oh no"));
      await expect(fab.upsertTaskQueue(ep)).to.eventually.be.rejectedWith(
        reporter.DeploymentError,
        "upsert task queue",
      );

      tasks.upsertQueue.resolves();
      tasks.setEnqueuer.rejects(new Error("nope"));
      await expect(fab.upsertTaskQueue(ep)).to.eventually.be.rejectedWith(
        reporter.DeploymentError,
        "set invoker",
      );
    });
  });

  describe("disableTaskQueue", () => {
    it("disables task queues", async () => {
      const ep = endpoint({
        taskQueueTrigger: {},
      }) as backend.Endpoint & backend.TaskQueueTriggered;
      tasks.disableQueue.resolves();
      await fab.disableTaskQueue(ep);
      expect(tasks.disableQueue).to.have.been.calledWith(tasks.queueNameForEndpoint(ep));
    });

    it("skips ids that cannot be queue ids", async () => {
      const ep = endpoint({ taskQueueTrigger: {} }, { id: "dummy_function" }) as backend.Endpoint &
        backend.TaskQueueTriggered;
      await fab.disableTaskQueue(ep);
      expect(tasks.disableQueue).to.not.have.been.called;
    });

    it("wraps errors", async () => {
      const ep = endpoint({
        taskQueueTrigger: {},
      }) as backend.Endpoint & backend.TaskQueueTriggered;
      tasks.disableQueue.rejects(new Error("Not today"));
      await expect(fab.disableTaskQueue(ep)).to.eventually.be.rejectedWith(
        reporter.DeploymentError,
        "disable task queue",
      );
    });
  });

  describe("registerBlockingTrigger", () => {
    const ep = endpoint(
      {
        blockingTrigger: {
          eventType: v1events.BEFORE_CREATE_EVENT,
        },
      },
      { uri: "myuri.net" },
    ) as backend.Endpoint & backend.BlockingTriggered;
    const authBlockingService = new AuthBlockingService();

    it("registers auth blocking trigger", async () => {
      services.serviceForEndpoint.returns(authBlockingService);
      identityPlatform.getBlockingFunctionsConfig.resolves({});
      identityPlatform.setBlockingFunctionsConfig.resolves({});
      await fab.registerBlockingTrigger(ep);
      expect(identityPlatform.getBlockingFunctionsConfig).to.have.been.called;
      expect(identityPlatform.setBlockingFunctionsConfig).to.have.been.called;
    });

    it("wraps errors", async () => {
      services.serviceForEndpoint.returns(authBlockingService);
      identityPlatform.getBlockingFunctionsConfig.rejects(new Error("Fail"));
      await expect(fab.registerBlockingTrigger(ep)).to.eventually.be.rejectedWith(
        reporter.DeploymentError,
        "register blocking trigger",
      );
    });
  });

  describe("unregisterBlockingTrigger", () => {
    const ep = endpoint(
      {
        blockingTrigger: {
          eventType: v1events.BEFORE_CREATE_EVENT,
        },
      },
      { uri: "myuri.net" },
    ) as backend.Endpoint & backend.BlockingTriggered;
    const authBlockingService = new AuthBlockingService();

    it("unregisters auth blocking trigger", async () => {
      services.serviceForEndpoint.returns(authBlockingService);
      identityPlatform.getBlockingFunctionsConfig.resolves({
        triggers: { beforeCreate: { functionUri: "myuri.net" } },
      });
      identityPlatform.setBlockingFunctionsConfig.resolves({});
      await fab.unregisterBlockingTrigger(ep);
      expect(identityPlatform.getBlockingFunctionsConfig).to.have.been.called;
      expect(identityPlatform.setBlockingFunctionsConfig).to.have.been.called;
    });

    it("wraps errors", async () => {
      services.serviceForEndpoint.returns(authBlockingService);
      identityPlatform.getBlockingFunctionsConfig.rejects(new Error("Fail"));
      await expect(fab.unregisterBlockingTrigger(ep)).to.eventually.be.rejectedWith(
        reporter.DeploymentError,
        "unregister blocking trigger",
      );
    });
  });

  describe("setTrigger", () => {
    it("does nothing for HTTPS functions", async () => {
      // all APIs throw by default
      await fab.setTrigger(endpoint({ httpsTrigger: {} }));
    });

    it("does nothing for event triggers without channels", async () => {
      // all APIs throw by default
      const ep = endpoint({
        eventTrigger: {
          eventType: v2events.PUBSUB_PUBLISH_EVENT,
          eventFilters: { topic: "topic" },
          retry: false,
        },
      });
      await fab.setTrigger(ep);
    });

    it("sets schedule triggers", async () => {
      const ep = endpoint({
        scheduleTrigger: {
          schedule: "every 5 minutes",
        },
      });
      const upsertScheduleV1 = sinon.stub(fab, "upsertScheduleV1");
      upsertScheduleV1.resolves();

      await fab.setTrigger(ep);
      expect(upsertScheduleV1).to.have.been.called;
      upsertScheduleV1.restore();

      ep.platform = "gcfv2";
      const upsertScheduleV2 = sinon.stub(fab, "upsertScheduleV2");
      upsertScheduleV2.resolves();

      await fab.setTrigger(ep);
      expect(upsertScheduleV2).to.have.been.called;
    });

    it("sets schedule triggers for Cloud Run functions", async () => {
      const ep = endpoint(
        { scheduleTrigger: { schedule: "every 5 minutes" } },
        { platform: "run" },
      );
      const upsertScheduleV2 = sinon.stub(fab, "upsertScheduleV2");
      upsertScheduleV2.resolves();

      await fab.setTrigger(ep);
      expect(upsertScheduleV2).to.have.been.calledWith(ep);
    });

    it("registers blocking triggers for Cloud Run functions", async () => {
      const ep = endpoint(
        { blockingTrigger: { eventType: v1events.BEFORE_CREATE_EVENT } },
        { platform: "run" },
      );
      const registerBlockingTrigger = sinon.stub(fab, "registerBlockingTrigger");
      registerBlockingTrigger.resolves();

      await fab.setTrigger(ep);
      expect(registerBlockingTrigger).to.have.been.calledWith(ep);
    });

    it("sets task queue triggers", async () => {
      const ep = endpoint({
        taskQueueTrigger: {},
      });
      const upsertTaskQueue = sinon.stub(fab, "upsertTaskQueue");
      upsertTaskQueue.resolves();

      await fab.setTrigger(ep);
      expect(upsertTaskQueue).to.have.been.called;
    });
  });

  describe("deleteTrigger", () => {
    it("does nothing for HTTPS functions", async () => {
      // all APIs throw by default
      await fab.deleteTrigger(endpoint({ httpsTrigger: {} }));
    });

    it("does nothing for event triggers", async () => {
      // all APIs throw by default
      const ep = endpoint({
        eventTrigger: {
          eventType: v2events.PUBSUB_PUBLISH_EVENT,
          eventFilters: { topic: "topic" },
          retry: false,
        },
      });
      await fab.deleteTrigger(ep);
    });

    it("deletes schedule triggers", async () => {
      const ep = endpoint({
        scheduleTrigger: {
          schedule: "every 5 minutes",
        },
      });
      const deleteScheduleV1 = sinon.stub(fab, "deleteScheduleV1");
      deleteScheduleV1.resolves();

      await fab.deleteTrigger(ep);
      expect(deleteScheduleV1).to.have.been.called;
      deleteScheduleV1.restore();

      ep.platform = "gcfv2";
      const deleteScheduleV2 = sinon.stub(fab, "deleteScheduleV2");
      deleteScheduleV2.resolves();

      await fab.deleteTrigger(ep);
      expect(deleteScheduleV2).to.have.been.called;
    });

    it("deletes schedule triggers for Cloud Run functions", async () => {
      const ep = endpoint(
        { scheduleTrigger: { schedule: "every 5 minutes" } },
        { platform: "run" },
      );
      const deleteScheduleV2 = sinon.stub(fab, "deleteScheduleV2");
      deleteScheduleV2.resolves();

      await fab.deleteTrigger(ep);
      expect(deleteScheduleV2).to.have.been.calledWith(ep);
    });

    it("unregisters blocking triggers for Cloud Run functions", async () => {
      const ep = endpoint(
        { blockingTrigger: { eventType: v1events.BEFORE_CREATE_EVENT } },
        { platform: "run" },
      );
      const unregisterBlockingTrigger = sinon.stub(fab, "unregisterBlockingTrigger");
      unregisterBlockingTrigger.resolves();

      await fab.deleteTrigger(ep);
      expect(unregisterBlockingTrigger).to.have.been.calledWith(ep);
    });

    it("deletes task queue triggers", async () => {
      const ep = endpoint({
        taskQueueTrigger: {},
      });
      const disableTaskQueue = sinon.stub(fab, "disableTaskQueue");

      await fab.deleteTrigger(ep);
      expect(disableTaskQueue).to.have.been.called;
    });
  });

  describe("createEndpoint", () => {
    it("creates v1 functions", async () => {
      const ep = endpoint();
      const setTrigger = sinon.stub(fab, "setTrigger");
      setTrigger.resolves();
      const createV1Function = sinon.stub(fab, "createV1Function");
      createV1Function.resolves();

      await fab.createEndpoint(
        ep,
        new scraper.SourceTokenScraper(),
        new scraper.SourceTokenScraper(),
      );
      expect(createV1Function).is.calledOnce;
      expect(setTrigger).is.calledOnce;
      expect(setTrigger).is.calledAfter(createV1Function);
    });

    it("creates v2 functions", async () => {
      const ep = endpoint({ httpsTrigger: {} }, { platform: "gcfv2" });
      const setTrigger = sinon.stub(fab, "setTrigger");
      setTrigger.resolves();
      const createV2Function = sinon.stub(fab, "createV2Function");
      createV2Function.resolves();

      await fab.createEndpoint(
        ep,
        new scraper.SourceTokenScraper(),
        new scraper.SourceTokenScraper(),
      );
      expect(createV2Function).is.calledOnce;
      expect(setTrigger).is.calledOnce;
      expect(setTrigger).is.calledAfter(createV2Function);
    });

    it("aborts for failures midway", async () => {
      const ep = endpoint();
      const setTrigger = sinon.stub(fab, "setTrigger");
      const createV1Function = sinon.stub(fab, "createV1Function");
      createV1Function.rejects(new reporter.DeploymentError(ep, "set invoker", undefined));

      await expect(
        fab.createEndpoint(ep, new scraper.SourceTokenScraper(), new scraper.SourceTokenScraper()),
      ).to.be.rejectedWith(reporter.DeploymentError, "set invoker");
      expect(createV1Function).is.calledOnce;
      expect(setTrigger).is.not.called;
    });
  });

  describe("updateEndpoint", () => {
    it("updates v1 functions", async () => {
      const ep = endpoint();
      const setTrigger = sinon.stub(fab, "setTrigger");
      setTrigger.resolves();
      const updateV1Function = sinon.stub(fab, "updateV1Function");
      updateV1Function.resolves();

      await fab.updateEndpoint(
        { endpoint: ep },
        new scraper.SourceTokenScraper(),
        new scraper.SourceTokenScraper(),
      );
      expect(updateV1Function).is.calledOnce;
      expect(setTrigger).is.calledOnce;
      expect(setTrigger).is.calledAfter(updateV1Function);
    });

    it("updates v2 functions", async () => {
      const ep = endpoint({ httpsTrigger: {} }, { platform: "gcfv2" });
      const setTrigger = sinon.stub(fab, "setTrigger");
      setTrigger.resolves();
      const updateV2Function = sinon.stub(fab, "updateV2Function");
      updateV2Function.resolves();

      await fab.updateEndpoint(
        { endpoint: ep },
        new scraper.SourceTokenScraper(),
        new scraper.SourceTokenScraper(),
      );
      expect(updateV2Function).is.calledOnce;
      expect(setTrigger).is.calledOnce;
      expect(setTrigger).is.calledAfter(updateV2Function);
    });

    it("tells updateV2Function when it is finishing a failed create", async () => {
      const ep = endpoint({ httpsTrigger: {} }, { platform: "gcfv2" });
      sinon.stub(fab, "setTrigger").resolves();
      const updateV2Function = sinon.stub(fab, "updateV2Function");
      updateV2Function.resolves();
      const scraperV2 = new scraper.SourceTokenScraper();

      await fab.updateEndpoint(
        { endpoint: ep, failedCreate: true },
        new scraper.SourceTokenScraper(),
        scraperV2,
      );
      expect(updateV2Function).to.have.been.calledOnceWithExactly(ep, scraperV2, true);
    });

    it("aborts for failures midway", async () => {
      const ep = endpoint();
      const setTrigger = sinon.stub(fab, "setTrigger");
      const updateV1Function = sinon.stub(fab, "updateV1Function");
      updateV1Function.rejects(new reporter.DeploymentError(ep, "set invoker", undefined));

      await expect(
        fab.updateEndpoint(
          { endpoint: ep },
          new scraper.SourceTokenScraper(),
          new scraper.SourceTokenScraper(),
        ),
      ).to.be.rejectedWith(reporter.DeploymentError, "set invoker");
      expect(updateV1Function).is.calledOnce;
      expect(setTrigger).is.not.called;
    });

    it("can delete and create", async () => {
      const target = endpoint(
        { scheduleTrigger: { schedule: "every 5 minutes" } },
        { platform: "gcfv2" },
      );
      const before = endpoint(
        { scheduleTrigger: { schedule: "every 5 minutes" } },
        { platform: "gcfv1" },
      );
      const update = {
        endpoint: target,
        deleteAndRecreate: before,
      };

      const deleteTrigger = sinon.stub(fab, "deleteTrigger");
      deleteTrigger.resolves();
      const setTrigger = sinon.stub(fab, "setTrigger");
      setTrigger.resolves();
      const deleteV1Function = sinon.stub(fab, "deleteV1Function");
      deleteV1Function.resolves();
      const createV2Function = sinon.stub(fab, "createV2Function");
      createV2Function.resolves();

      await fab.updateEndpoint(
        update,
        new scraper.SourceTokenScraper(),
        new scraper.SourceTokenScraper(),
      );

      expect(deleteTrigger).to.have.been.called;
      expect(deleteV1Function).to.have.been.calledImmediatelyAfter(deleteTrigger);
      expect(createV2Function).to.have.been.calledImmediatelyAfter(deleteV1Function);
      expect(setTrigger).to.have.been.calledImmediatelyAfter(createV2Function);
    });
  });

  describe("deleteEndpoint", () => {
    it("deletes v1 functions", async () => {
      const ep = endpoint();
      const deleteTrigger = sinon.stub(fab, "deleteTrigger");
      deleteTrigger.resolves();
      const deleteV1Function = sinon.stub(fab, "deleteV1Function");
      deleteV1Function.resolves();

      await fab.deleteEndpoint(ep);
      expect(deleteTrigger).to.have.been.called;
      expect(deleteV1Function).to.have.been.calledImmediatelyAfter(deleteTrigger);
    });

    it("deletes v2 functions", async () => {
      const ep = endpoint({ httpsTrigger: {} }, { platform: "gcfv2" });
      const deleteTrigger = sinon.stub(fab, "deleteTrigger");
      deleteTrigger.resolves();
      const deleteV2Function = sinon.stub(fab, "deleteV2Function");
      deleteV2Function.resolves();

      await fab.deleteEndpoint(ep);
      expect(deleteTrigger).to.have.been.called;
      expect(deleteV2Function).to.have.been.calledImmediatelyAfter(deleteTrigger);
    });

    it("does not delete functions with triggers outstanding", async () => {
      const ep = endpoint({ httpsTrigger: {} }, { platform: "gcfv2" });
      const deleteV2Function = sinon.stub(fab, "deleteV2Function");
      const deleteTrigger = sinon.stub(fab, "deleteTrigger");
      deleteTrigger.rejects(new reporter.DeploymentError(ep, "delete schedule", undefined));
      deleteV2Function.resolves();

      await expect(fab.deleteEndpoint(ep)).to.eventually.be.rejected;
      expect(deleteV2Function).to.not.have.been.called;
    });
  });

  describe("applyRegionalUpdates", () => {
    it("shares source token scrapers across upserts", async () => {
      const ep1 = endpoint({ httpsTrigger: {} }, { id: "A" });
      const ep2 = endpoint({ httpsTrigger: {} }, { id: "B" });
      const ep3 = endpoint({ httpsTrigger: {} }, { id: "C" });
      const changes: planner.Changeset = {
        endpointsToCreate: [ep1, ep2],
        endpointsToUpdate: [{ endpoint: ep3 }],
        endpointsToDelete: [],
        endpointsToSkip: [],
      };

      let sourceTokenScraper: scraper.SourceTokenScraper | undefined;
      let callCount = 0;
      const fakeUpsert = (
        unused: backend.Endpoint | planner.EndpointUpdate,
        s: scraper.SourceTokenScraper,
      ): Promise<void> => {
        callCount++;
        if (!sourceTokenScraper) {
          expect(callCount).to.equal(1);
          sourceTokenScraper = s;
        }
        expect(s).to.equal(sourceTokenScraper);
        return Promise.resolve();
      };

      const createEndpoint = sinon.stub(fab, "createEndpoint");
      createEndpoint.callsFake(fakeUpsert);
      const updateEndpoint = sinon.stub(fab, "updateEndpoint");
      updateEndpoint.callsFake(fakeUpsert);

      await fab.applyPlan({
        default: {
          plannedBackend: backend.of(ep1, ep2, ep3),
          regionalChangesets: { "us-central1": changes },
        },
      });
    });

    it("handles errors and wraps them in results", async () => {
      // when it hits a real API it will fail.
      const ep = endpoint();
      const changes: planner.Changeset = {
        endpointsToCreate: [ep],
        endpointsToUpdate: [],
        endpointsToDelete: [],
        endpointsToSkip: [],
      };

      const summary = await fab.applyPlan({
        default: {
          plannedBackend: backend.of(ep),
          regionalChangesets: { "us-central1": changes },
        },
      });

      const results = summary.results;
      expect(results[0].error).to.be.instanceOf(reporter.DeploymentError);
      expect(results[0].error?.message).to.match(/create function/);
    });
  });

  describe("getLogSuccessMessage", () => {
    it("should return appropriate messaging for create case", () => {
      const ep = endpoint({ httpsTrigger: {} }, { id: "potato" });

      const message = fab.getLogSuccessMessage("create", ep);

      expect(message).to.contain(`functions[potato(us-central1)]`);
      expect(message).to.contain(`Successful create operation`);
    });

    it("should return appropriate messaging for skip case", () => {
      const ep = endpoint({ httpsTrigger: {} }, { id: "tomato" });
      ep.hash = "hashyhash";

      const message = fab.getLogSuccessMessage("skip", ep);

      expect(message).to.contain(`functions[tomato(us-central1)]`);
      expect(message).to.contain(`Skipped (No changes detected)`);
    });
  });

  describe("getSkippedDeployingNopOpMessage", () => {
    it("should return appropriate messaging", () => {
      const ep1 = endpoint({ httpsTrigger: {} }, { id: "function1" });
      const ep2 = endpoint({ httpsTrigger: {} }, { id: "function2" });

      const message = fab.getSkippedDeployingNopOpMessage([ep1, ep2]);

      expect(message).to.contain(`functions:`);
      expect(message).to.contain(`You can re-deploy skipped functions with:`);
      expect(message).to.contain(`firebase deploy --only functions:function1,function2`);
      expect(message).to.contain(`FUNCTIONS_DEPLOY_UNCHANGED=true firebase deploy`);
    });
  });

  it("does not delete if there are upsert errors", async () => {
    // when it hits a real API it will fail.
    const createEP = endpoint({ httpsTrigger: {} }, { id: "A" });
    const deleteEP = endpoint({ httpsTrigger: {} }, { id: "B" });
    const changes: planner.Changeset = {
      endpointsToCreate: [createEP],
      endpointsToUpdate: [],
      endpointsToDelete: [deleteEP],
      endpointsToSkip: [],
    };

    const summary = await fab.applyPlan({
      default: {
        plannedBackend: backend.of(createEP),
        regionalChangesets: { "us-central1": changes },
      },
    });

    const results = summary.results;
    const result = results.find((r) => r.endpoint.id === deleteEP.id);
    expect(result?.error).to.be.instanceOf(reporter.AbortedDeploymentError);
    expect(result?.durationMs).to.equal(0);
  });

  it("applies all kinds of changes", async () => {
    const createEP = endpoint({ httpsTrigger: {} }, { id: "A" });
    const updateEP = endpoint({ httpsTrigger: {} }, { id: "B" });
    const deleteEP = endpoint({ httpsTrigger: {} }, { id: "C" });
    const skipEP = endpoint({ httpsTrigger: {} }, { id: "D" });
    const update: planner.EndpointUpdate = { endpoint: updateEP };
    const changes: planner.Changeset = {
      endpointsToCreate: [createEP],
      endpointsToUpdate: [update],
      endpointsToDelete: [deleteEP],
      endpointsToSkip: [skipEP],
    };

    const createEndpoint = sinon.stub(fab, "createEndpoint");
    createEndpoint.resolves();
    const updateEndpoint = sinon.stub(fab, "updateEndpoint");
    updateEndpoint.resolves();
    const deleteEndpoint = sinon.stub(fab, "deleteEndpoint");
    deleteEndpoint.resolves();

    const summary = await fab.applyPlan({
      default: {
        plannedBackend: backend.of(createEP, updateEP, skipEP),
        regionalChangesets: { "us-central1": changes },
      },
    });

    const results = summary.results;
    expect(createEndpoint).to.have.been.calledWithMatch(createEP);
    expect(updateEndpoint).to.have.been.calledWithMatch(update);
    expect(deleteEndpoint).to.have.been.calledWith(deleteEP);

    // We can't actually verify that the timing isn't zero because tests
    // have run in <1ms and failed.
    expect(results[0].error).to.be.undefined;
    expect(results[1].error).to.be.undefined;
    expect(results[2].error).to.be.undefined;
  });

  describe("applyPlan", () => {
    it("fans out to regions", async () => {
      const ep1 = endpoint({ httpsTrigger: {} }, { region: "us-central1" });
      const ep2 = endpoint({ httpsTrigger: {} }, { region: "us-west1" });
      const plan: planner.DeploymentPlan = {
        default: {
          plannedBackend: backend.of(ep1),
          regionalChangesets: {
            "us-central1": {
              endpointsToCreate: [ep1],
              endpointsToUpdate: [],
              endpointsToDelete: [],
              endpointsToSkip: [],
            },
            "us-west1": {
              endpointsToCreate: [],
              endpointsToUpdate: [],
              endpointsToDelete: [ep2],
              endpointsToSkip: [],
            },
          },
        },
      };

      // Will fail when it hits actual API calls
      const summary = await fab.applyPlan(plan);
      const ep1Result = summary.results.find((r) => r.endpoint.region === ep1.region);
      expect(ep1Result?.error).to.be.instanceOf(reporter.DeploymentError);
      expect(ep1Result?.error?.message).to.match(/create function/);

      const ep2Result = summary.results.find((r) => r.endpoint.region === ep2.region);
      expect(ep2Result?.error).to.be.instanceOf(reporter.DeploymentError);
      expect(ep2Result?.error?.message).to.match(/delete function/);
    });

    it("waits for all creates/updates to complete before doing deletes", async () => {
      const ep1 = endpoint({ httpsTrigger: {} }, { region: "us-central1", id: "A" });
      const ep2 = endpoint({ httpsTrigger: {} }, { region: "us-west1", id: "B" });
      const plan: planner.DeploymentPlan = {
        default: {
          plannedBackend: backend.of(ep1),
          regionalChangesets: {
            "us-central1": {
              endpointsToCreate: [ep1],
              endpointsToUpdate: [],
              endpointsToDelete: [],
              endpointsToSkip: [],
            },
            "us-west1": {
              endpointsToCreate: [],
              endpointsToUpdate: [],
              endpointsToDelete: [ep2],
              endpointsToSkip: [],
            },
          },
        },
      };

      let resolveCreate: () => void;
      const createPromise = new Promise<void>((resolve) => {
        resolveCreate = resolve;
      });

      let createFinished = false;
      const createEndpoint = sinon.stub(fab, "createEndpoint").callsFake(async () => {
        await createPromise;
        createFinished = true;
      });

      const deleteEndpoint = sinon.stub(fab, "deleteEndpoint").callsFake(async () => {
        expect(createFinished).to.be.true;
      });

      const applyPlanPromise = fab.applyPlan(plan);

      // At this point, create should be pending, and delete should NOT have run yet.
      expect(deleteEndpoint).to.not.have.been.called;

      // Resolve the create operation
      resolveCreate!();

      await applyPlanPromise;

      expect(createEndpoint).to.have.been.calledOnce;
      expect(deleteEndpoint).to.have.been.calledOnce;
    });

    it("isolates source token scrapers across changesets", async () => {
      const ep1 = endpoint({ httpsTrigger: {} }, { id: "A", region: "us-central1" });
      const ep2 = endpoint({ httpsTrigger: {} }, { id: "B", region: "us-west1" });
      const plan: planner.DeploymentPlan = {
        default: {
          plannedBackend: backend.of(ep1, ep2),
          regionalChangesets: {
            "us-central1": {
              endpointsToCreate: [ep1],
              endpointsToUpdate: [],
              endpointsToDelete: [],
              endpointsToSkip: [],
            },
            "us-west1": {
              endpointsToCreate: [ep2],
              endpointsToUpdate: [],
              endpointsToDelete: [],
              endpointsToSkip: [],
            },
          },
        },
      };

      const scrapers: scraper.SourceTokenScraper[] = [];
      sinon
        .stub(fab, "createEndpoint")
        .callsFake((unused: backend.Endpoint, s: scraper.SourceTokenScraper) => {
          scrapers.push(s);
          return Promise.resolve();
        });

      await fab.applyPlan(plan);
      expect(scrapers).to.have.lengthOf(2);
      expect(scrapers[0]).to.not.equal(scrapers[1]);
    });

    it("throws FirebaseError and skips deletes when applyUpserts rejects unexpectedly", async () => {
      const ep1 = endpoint({ httpsTrigger: {} }, { id: "createFn", region: "us-central1" });
      const ep2 = endpoint({ httpsTrigger: {} }, { id: "deleteFn", region: "us-west1" });
      const plan: planner.DeploymentPlan = {
        default: {
          plannedBackend: backend.of(ep1),
          regionalChangesets: {
            "us-central1": {
              endpointsToCreate: [ep1],
              endpointsToUpdate: [],
              endpointsToDelete: [],
              endpointsToSkip: [],
            },
            "us-west1": {
              endpointsToCreate: [],
              endpointsToUpdate: [],
              endpointsToDelete: [ep2],
              endpointsToSkip: [],
            },
          },
        },
      };

      const upsertCause = new Error("Unexpected upsert crash");
      const applyUpsertsStub = sinon.stub(fab, "applyUpserts");
      applyUpsertsStub.onFirstCall().rejects(upsertCause);
      applyUpsertsStub.onSecondCall().resolves([]);
      const applyDeletesSpy = sinon.spy(fab, "applyDeletes");

      const err = (await expect(fab.applyPlan(plan)).to.be.rejectedWith(
        FirebaseError,
        "Fabricator.applyUpserts encountered an unhandled exception: Unexpected upsert crash",
      )) as FirebaseError;
      expect(err.original).to.equal(upsertCause);
      expect(applyDeletesSpy).to.not.have.been.called;
    });

    it("throws FirebaseError with children and skips role removals when applyDeletes rejects across regions", async () => {
      const ep1 = endpoint({ httpsTrigger: {} }, { id: "deleteFnCentral", region: "us-central1" });
      const ep2 = endpoint({ httpsTrigger: {} }, { id: "deleteFnWest", region: "us-west1" });
      const plan: planner.DeploymentPlan = {
        default: {
          plannedBackend: backend.empty(),
          regionalChangesets: {
            "us-central1": {
              endpointsToCreate: [],
              endpointsToUpdate: [],
              endpointsToDelete: [ep1],
              endpointsToSkip: [],
            },
            "us-west1": {
              endpointsToCreate: [],
              endpointsToUpdate: [],
              endpointsToDelete: [ep2],
              endpointsToSkip: [],
            },
          },
        },
      };

      const applyDeletesStub = sinon.stub(fab, "applyDeletes");
      applyDeletesStub.onFirstCall().rejects(new Error("Unexpected delete crash central"));
      applyDeletesStub.onSecondCall().rejects(new Error("Unexpected delete crash west"));
      const removeOldRolesSpy = sinon.spy(fab, "removeOldRoles");

      const err = (await expect(fab.applyPlan(plan)).to.be.rejectedWith(
        FirebaseError,
        "Fabricator.applyDeletes encountered unhandled exceptions",
      )) as FirebaseError;
      expect(err.children).to.have.lengthOf(2);
      expect((err.children[0] as Error).message).to.equal("Unexpected delete crash central");
      expect((err.children[1] as Error).message).to.equal("Unexpected delete crash west");
      expect(removeOldRolesSpy).to.not.have.been.called;
    });

    it("isolates logOpStart errors to the failing endpoint and handles unknown runtimes", async () => {
      const epUnknownRuntime = endpoint(
        { httpsTrigger: {} },
        {
          id: "unknownRuntimeFn",
          region: "us-central1",
          runtime: "custom-future-runtime" as backend.Endpoint["runtime"],
        },
      );
      const epFailingLog = endpoint(
        { httpsTrigger: {} },
        { id: "failingLogFn", region: "us-central1" },
      );
      const changes: planner.Changeset = {
        endpointsToCreate: [epUnknownRuntime, epFailingLog],
        endpointsToUpdate: [],
        endpointsToDelete: [],
        endpointsToSkip: [],
      };

      sinon.stub(fab, "createEndpoint").resolves();
      const origLogOpStart = fab.logOpStart.bind(fab);
      sinon.stub(fab, "logOpStart").callsFake((op: string, ep: backend.Endpoint) => {
        if (ep.id === "failingLogFn") {
          throw new Error("logOpStart failure");
        }
        origLogOpStart(op, ep);
      });

      const results = await fab.applyUpserts(
        changes,
        new scraper.SourceTokenScraper(),
        new scraper.SourceTokenScraper(),
      );

      expect(results).to.have.lengthOf(2);
      expect(results[0].endpoint.id).to.equal("unknownRuntimeFn");
      expect(results[0].error).to.be.undefined;
      expect(results[1].endpoint.id).to.equal("failingLogFn");
      expect(results[1].error?.message).to.equal("logOpStart failure");
    });
  });

  describe("Cloud Run Eventarc triggers", () => {
    const firestoreTrigger: backend.EventTrigger = {
      eventType: "google.cloud.firestore.document.v1.written",
      eventFilters: {
        database: "(default)",
        namespace: "(default)",
      },
      eventFilterPathPatterns: {
        document: "users/{userId}",
      },
      retry: false,
      region: "nam5",
      serviceAccount: "eventarc@test-project.iam.gserviceaccount.com",
    };

    function firestoreEndpoint(): backend.Endpoint & backend.EventTriggered {
      return endpoint(
        { eventTrigger: JSON.parse(JSON.stringify(firestoreTrigger)) },
        {
          platform: "run",
          project: "test-project",
          runtime: "dart3",
          id: "Firestore_Handler",
        },
      ) as backend.Endpoint & backend.EventTriggered;
    }

    it("converts a Firestore endpoint to an Eventarc trigger", async () => {
      const trigger = await fab.eventarcTriggerFromEndpoint(firestoreEndpoint());

      expect(trigger).to.deep.equal({
        name: "projects/test-project/locations/nam5/triggers/firebase-firestore-handler-us-central1",
        eventFilters: [
          {
            attribute: "type",
            value: "google.cloud.firestore.document.v1.written",
          },
          {
            attribute: "database",
            value: "(default)",
          },
          {
            attribute: "namespace",
            value: "(default)",
          },
          {
            attribute: "document",
            value: "users/{userId}",
            operator: "match-path-pattern",
          },
        ],
        serviceAccount: "eventarc@test-project.iam.gserviceaccount.com",
        destination: {
          cloudRun: {
            service: "firestore-handler",
            region: "us-central1",
          },
        },
        labels: {
          "deployment-tool": "cli-firebase",
          runtime: "dart3",
        },
        eventDataContentType: "application/protobuf",
        retryPolicy: { maxAttempts: 1 },
      });
    });

    it("leaves Eventarc's default retry policy when retry is enabled", async () => {
      const ep = firestoreEndpoint();
      ep.eventTrigger.retry = true;

      const trigger = await fab.eventarcTriggerFromEndpoint(ep);

      expect(trigger.retryPolicy).to.be.undefined;
    });

    it("resolves the project's default compute service account", async () => {
      const ep = firestoreEndpoint();
      ep.eventTrigger.serviceAccount = null;
      ep.serviceAccount = null;
      const getDefaultServiceAccount = sinon
        .stub(gce, "getDefaultServiceAccount")
        .resolves("custom-default@test-project.iam.gserviceaccount.com");

      const trigger = await fab.eventarcTriggerFromEndpoint(ep);

      expect(getDefaultServiceAccount).to.have.been.calledOnceWith("1234567");
      expect(trigger.serviceAccount).to.equal(
        "custom-default@test-project.iam.gserviceaccount.com",
      );
    });

    it("expands shorthand service accounts and scopes Run invoker access", async () => {
      const ep = firestoreEndpoint();
      ep.eventTrigger.serviceAccount = "eventarc@";
      ep.runServiceId = "firestore-handler";
      run.setInvokerUpdate.resolves();

      const trigger = await fab.eventarcTriggerFromEndpoint(ep);
      await fab.setEventarcInvoker(ep, [trigger.serviceAccount]);

      expect(trigger.serviceAccount).to.equal("eventarc@test-project.iam.gserviceaccount.com");
      expect(run.setInvokerUpdate).to.have.been.calledOnceWith(
        "test-project",
        "projects/test-project/locations/us-central1/services/firestore-handler",
        ["eventarc@test-project.iam.gserviceaccount.com"],
      );
    });

    it("creates a missing Firestore trigger and polls its operation", async () => {
      eventarc.getTrigger.resolves(undefined);
      eventarc.createTrigger.resolves({ name: "operations/create-trigger" } as any);
      poller.pollOperation.resolves();
      run.setInvokerUpdate.resolves();
      const ep = firestoreEndpoint();

      await fab.setTrigger(ep);

      expect(eventarc.createTrigger).to.have.been.calledOnceWith(
        sinon.match({
          name: "projects/test-project/locations/nam5/triggers/firebase-firestore-handler-us-central1",
        }),
      );
      expect(poller.pollOperation).to.have.been.calledOnceWith(
        sinon.match({
          operationResourceName: "operations/create-trigger",
        }),
      );
    });

    it("treats a matching trigger as created after a create conflict", async () => {
      const ep = firestoreEndpoint();
      const desired = await fab.eventarcTriggerFromEndpoint(ep);
      const conflict = new Error("already exists");
      (conflict as any).status = 409;
      eventarc.getTrigger.onFirstCall().resolves(undefined);
      eventarc.getTrigger.onSecondCall().resolves(desired);
      eventarc.createTrigger.rejects(conflict);
      run.setInvokerUpdate.resolves();

      await fab.setTrigger(ep);

      expect(eventarc.createTrigger).to.have.been.calledOnce;
      expect(poller.pollOperation).not.to.have.been.called;
    });

    it("does not recreate an existing Firestore trigger", async () => {
      const ep = firestoreEndpoint();
      eventarc.getTrigger.resolves(await fab.eventarcTriggerFromEndpoint(ep));
      run.setInvokerUpdate.resolves();

      await fab.setTrigger(ep);

      expect(eventarc.createTrigger).not.to.have.been.called;
      expect(eventarc.updateTrigger).not.to.have.been.called;
      expect(eventarc.deleteTrigger).not.to.have.been.called;
    });

    it("patches mutable trigger fields without deleting the trigger", async () => {
      const ep = firestoreEndpoint();
      const existing = await fab.eventarcTriggerFromEndpoint(ep);
      existing.labels = {
        "deployment-tool": "cli-firebase",
        runtime: "dart2",
        owner: "customer",
      };
      eventarc.getTrigger.resolves(existing);
      eventarc.updateTrigger.resolves({ name: "operations/update-trigger" } as any);
      poller.pollOperation.resolves();
      run.setInvokerUpdate.resolves();

      await fab.setTrigger(ep);

      expect(eventarc.updateTrigger).to.have.been.calledOnceWith(
        sinon.match({
          labels: {
            "deployment-tool": "cli-firebase",
            runtime: "dart3",
            owner: "customer",
          },
        }),
      );
      expect(eventarc.deleteTrigger).not.to.have.been.called;
      expect(eventarc.createTrigger).not.to.have.been.called;
    });

    it("keeps both Run invokers when a trigger PATCH outcome is uncertain", async () => {
      const ep = firestoreEndpoint();
      ep.eventTrigger.serviceAccount = "new@test-project.iam.gserviceaccount.com";
      const existing = await fab.eventarcTriggerFromEndpoint(ep);
      existing.serviceAccount = "old@test-project.iam.gserviceaccount.com";
      eventarc.getTrigger.resolves(existing);
      eventarc.updateTrigger.resolves({ name: "operations/update-trigger" } as any);
      poller.pollOperation.rejects(new Error("operation status unavailable"));
      run.setInvokerUpdate.resolves();

      await expect(fab.setTrigger(ep)).to.be.rejectedWith(reporter.DeploymentError);

      expect(run.setInvokerUpdate.firstCall.args[2]).to.have.members([
        "old@test-project.iam.gserviceaccount.com",
        "new@test-project.iam.gserviceaccount.com",
      ]);
      expect(run.setInvokerUpdate.lastCall.args[2]).to.have.members([
        "old@test-project.iam.gserviceaccount.com",
        "new@test-project.iam.gserviceaccount.com",
      ]);
    });

    it("replaces a Firestore trigger when its immutable routing changes", async () => {
      const ep = firestoreEndpoint();
      const existing = await fab.eventarcTriggerFromEndpoint(ep);
      existing.eventFilters = existing.eventFilters.map((filter) =>
        filter.attribute === "document" ? { ...filter, value: "posts/{postId}" } : filter,
      );
      eventarc.getTrigger.resolves(existing);
      eventarc.deleteTrigger.resolves({ name: "operations/delete-trigger" } as any);
      eventarc.createTrigger.resolves({ name: "operations/create-trigger" } as any);
      poller.pollOperation.resolves();
      run.setInvokerUpdate.resolves();

      await fab.setTrigger(ep);

      expect(eventarc.deleteTrigger).to.have.been.calledOnceWith(
        "projects/test-project/locations/nam5/triggers/firebase-firestore-handler-us-central1",
      );
      expect(eventarc.createTrigger).to.have.been.calledOnce;
      expect(poller.pollOperation).to.have.been.calledTwice;
    });

    it("restores the previous trigger when replacement creation fails", async () => {
      const ep = firestoreEndpoint();
      const existing = await fab.eventarcTriggerFromEndpoint(ep);
      existing.eventFilters = existing.eventFilters.map((filter) =>
        filter.attribute === "document" ? { ...filter, value: "posts/{postId}" } : filter,
      );
      eventarc.getTrigger.onFirstCall().resolves(existing);
      eventarc.getTrigger.onSecondCall().resolves(undefined);
      eventarc.deleteTrigger.resolves({ name: "operations/delete-trigger" } as any);
      eventarc.createTrigger.onFirstCall().rejects(new Error("create failed"));
      eventarc.createTrigger
        .onSecondCall()
        .resolves({ name: "operations/rollback-trigger" } as any);
      poller.pollOperation.resolves();
      run.setInvokerUpdate.resolves();

      await expect(fab.setTrigger(ep)).to.be.rejectedWith(reporter.DeploymentError);

      expect(eventarc.createTrigger).to.have.been.calledTwice;
      expect(eventarc.createTrigger.secondCall).to.have.been.calledWith(
        sinon.match({
          name: "projects/test-project/locations/nam5/triggers/firebase-firestore-handler-us-central1",
          eventFilters: existing.eventFilters,
        }),
      );
    });

    it("restores the previous trigger when delete operation polling fails", async () => {
      const ep = firestoreEndpoint();
      const existing = await fab.eventarcTriggerFromEndpoint(ep);
      existing.eventFilters = existing.eventFilters.map((filter) =>
        filter.attribute === "document" ? { ...filter, value: "posts/{postId}" } : filter,
      );
      eventarc.getTrigger.onFirstCall().resolves(existing);
      eventarc.getTrigger.onSecondCall().resolves(undefined);
      eventarc.deleteTrigger.resolves({ name: "operations/delete-trigger" } as any);
      eventarc.createTrigger.resolves({ name: "operations/rollback-trigger" } as any);
      poller.pollOperation.onFirstCall().rejects(new Error("delete poll failed"));
      poller.pollOperation.onSecondCall().resolves();
      run.setInvokerUpdate.resolves();

      await expect(fab.setTrigger(ep)).to.be.rejectedWith(reporter.DeploymentError);

      expect(eventarc.createTrigger).to.have.been.calledOnceWith(
        sinon.match({
          eventFilters: existing.eventFilters,
        }),
      );
    });

    it("restores the previous Run invoker when replacement fails", async () => {
      const ep = firestoreEndpoint();
      ep.eventTrigger.serviceAccount = "new@test-project.iam.gserviceaccount.com";
      const existing = await fab.eventarcTriggerFromEndpoint(ep);
      existing.serviceAccount = "old@test-project.iam.gserviceaccount.com";
      existing.eventFilters = existing.eventFilters.map((filter) =>
        filter.attribute === "document" ? { ...filter, value: "posts/{postId}" } : filter,
      );
      eventarc.getTrigger.onFirstCall().resolves(existing);
      eventarc.getTrigger.onSecondCall().resolves(undefined);
      eventarc.deleteTrigger.resolves({ name: "operations/delete-trigger" } as any);
      eventarc.createTrigger.onFirstCall().rejects(new Error("create failed"));
      eventarc.createTrigger
        .onSecondCall()
        .resolves({ name: "operations/rollback-trigger" } as any);
      poller.pollOperation.resolves();
      run.setInvokerUpdate.resolves();

      await expect(fab.setTrigger(ep)).to.be.rejectedWith(reporter.DeploymentError);

      expect(run.setInvokerUpdate.firstCall.args[2]).to.have.members([
        "old@test-project.iam.gserviceaccount.com",
        "new@test-project.iam.gserviceaccount.com",
      ]);
      expect(run.setInvokerUpdate.lastCall.args[2]).to.deep.equal([
        "old@test-project.iam.gserviceaccount.com",
      ]);
    });

    it("deletes an existing Firestore trigger and polls its operation", async () => {
      eventarc.deleteTrigger.resolves({ name: "operations/delete-trigger" } as any);
      poller.pollOperation.resolves();
      const ep = firestoreEndpoint();

      await fab.deleteTrigger(ep);

      expect(eventarc.deleteTrigger).to.have.been.calledOnceWith(
        "projects/test-project/locations/nam5/triggers/firebase-firestore-handler-us-central1",
      );
      expect(poller.pollOperation).to.have.been.calledOnceWith(
        sinon.match({
          operationResourceName: "operations/delete-trigger",
        }),
      );
    });

    it("deletes a legacy direct Run trigger with unknown event metadata", async () => {
      eventarc.deleteTrigger.resolves({ name: "operations/delete-trigger" } as any);
      poller.pollOperation.resolves();
      const ep = firestoreEndpoint();
      ep.eventTrigger.eventType = "unknown";

      await fab.deleteTrigger(ep);

      expect(eventarc.deleteTrigger).to.have.been.calledOnce;
    });

    it("treats a missing trigger as already deleted", async () => {
      eventarc.deleteTrigger.rejects(new FirebaseError("Trigger not found.", { status: 404 }));
      const ep = firestoreEndpoint();

      await fab.deleteTrigger(ep);

      expect(eventarc.getTrigger).not.to.have.been.called;
      expect(poller.pollOperation).not.to.have.been.called;
    });
  });

  describe("createRunFunction", () => {
    it("grants run.invoker to the default compute service account for schedule triggers", async () => {
      runv2.createService.resolves({ uri: "https://service", name: "service" } as any);
      run.setInvokerCreate.resolves();
      const getDefaultServiceAccount = sinon
        .stub(gce, "getDefaultServiceAccount")
        .resolves("default@test-project.iam.gserviceaccount.com");

      const ep = endpoint(
        { scheduleTrigger: { schedule: "every 5 minutes" } },
        { platform: "run" },
      );
      await fab.createRunFunction(ep);

      expect(getDefaultServiceAccount).to.have.been.calledOnceWith("1234567");
      expect(run.setInvokerCreate).to.have.been.calledWith(
        ep.project,
        `projects/${ep.project}/locations/${ep.region}/services/${ep.id}`,
        ["default@test-project.iam.gserviceaccount.com"],
      );
      expect(ep.uri).to.equal("https://service");
    });

    it("sets blocking triggers to public on creation", async () => {
      runv2.createService.resolves({ uri: "https://service", name: "service" } as any);
      run.setInvokerCreate.resolves();

      const ep = endpoint(
        { blockingTrigger: { eventType: v1events.BEFORE_CREATE_EVENT } },
        { platform: "run" },
      );
      await fab.createRunFunction(ep);

      expect(run.setInvokerCreate).to.have.been.calledWith(ep.project, sinon.match.string, [
        "public",
      ]);
      expect(ep.uri).to.equal("https://service");
    });

    it("creates a Cloud Run service with correct configuration", async () => {
      runv2.createService.resolves({ uri: "https://service", name: "service" } as any);
      run.setInvokerCreate.resolves();

      const ep = endpoint(
        { httpsTrigger: {} },
        {
          platform: "run",
          baseImageUri: "gcr.io/base",
          command: ["cmd"],
          args: ["arg"],
        },
      );
      await fab.createRunFunction(ep);

      expect(runv2.createService).to.have.been.calledWith(
        ep.project,
        ep.region,
        ep.id,
        sinon.match({
          template: {
            containers: [
              sinon.match({
                image: "scratch",
                baseImageUri: "gcr.io/base",
                command: ["cmd"],
                args: ["arg"],
                sourceCode: {
                  cloudStorageSource: {
                    bucket: "bucket",
                    object: "object",
                    generation: "42",
                  },
                },
              }),
            ],
          },
        }),
      );
    });

    it("always sets callable triggers to public on creation", async () => {
      runv2.createService.resolves({ uri: "https://service", name: "service" } as any);
      run.setInvokerCreate.resolves();

      const ep = endpoint(
        { callableTrigger: {} },
        {
          platform: "run",
          baseImageUri: "gcr.io/base",
          command: ["cmd"],
          args: ["arg"],
        },
      );
      await fab.createRunFunction(ep);

      expect(run.setInvokerCreate).to.have.been.calledWith(ep.project, sinon.match.string, [
        "public",
      ]);
    });

    it("does not set invoker on creation when HTTPS configuration is private", async () => {
      runv2.createService.resolves({ uri: "https://service", name: "service" } as any);
      run.setInvokerCreate.resolves();

      const ep = endpoint(
        { httpsTrigger: { invoker: ["private"] } },
        {
          platform: "run",
          baseImageUri: "gcr.io/base",
          command: ["cmd"],
          args: ["arg"],
        },
      );
      await fab.createRunFunction(ep);

      expect(run.setInvokerCreate).to.not.have.been.called;
    });

    it("omits generation from cloudStorageSource when absent", async () => {
      runv2.createService.resolves({ uri: "https://service", name: "service" } as any);
      run.setInvokerCreate.resolves();
      const fabWithoutGeneration = new fabricator.Fabricator({
        ...ctorArgs,
        sources: {
          default: {
            sourceUrl: "https://example.com",
            storage: { bucket: "bucket", object: "object" },
          },
        },
      });

      const ep = endpoint({ httpsTrigger: {} }, { platform: "run" });
      await fabWithoutGeneration.createRunFunction(ep);

      const serviceArg = runv2.createService.firstCall.args[3];
      const cloudStorageSource =
        serviceArg.template.containers?.[0]?.sourceCode?.cloudStorageSource;
      expect(cloudStorageSource).to.deep.equal({
        bucket: "bucket",
        object: "object",
      });
      expect(cloudStorageSource).to.not.have.property("generation");
    });

    it("normalizes the Cloud Run service ID consistently", async () => {
      runv2.createService.resolves({ uri: "https://service", name: "service" } as any);
      run.setInvokerCreate.resolves();
      const ep = endpoint(
        { httpsTrigger: {} },
        {
          platform: "run",
          id: "My_Function",
        },
      );

      await fab.createRunFunction(ep);

      expect(runv2.createService).to.have.been.calledWith(
        ep.project,
        ep.region,
        "my-function",
        sinon.match.any,
      );
      expect(ep.runServiceId).to.equal("my-function");
    });
  });

  describe("updateRunFunction", () => {
    it("grants run.invoker to the endpoint service account for schedule triggers", async () => {
      runv2.updateService.resolves({ uri: "https://service", name: "service" } as any);
      run.setInvokerUpdate.resolves();

      const ep = endpoint(
        { scheduleTrigger: { schedule: "every 5 minutes" } },
        { platform: "run", serviceAccount: "scheduler@" },
      );
      await fab.updateRunFunction({ endpoint: ep });

      expect(run.setInvokerUpdate).to.have.been.calledWith(
        ep.project,
        `projects/${ep.project}/locations/${ep.region}/services/${ep.id}`,
        [`scheduler@${ep.project}.iam.gserviceaccount.com`],
      );
      expect(ep.uri).to.equal("https://service");
    });

    it("sets blocking triggers to public on update", async () => {
      runv2.updateService.resolves({ uri: "https://service", name: "service" } as any);
      run.setInvokerUpdate.resolves();

      const ep = endpoint(
        { blockingTrigger: { eventType: v1events.BEFORE_CREATE_EVENT } },
        { platform: "run" },
      );
      await fab.updateRunFunction({ endpoint: ep });

      expect(run.setInvokerUpdate).to.have.been.calledWith(ep.project, sinon.match.string, [
        "public",
      ]);
      expect(ep.uri).to.equal("https://service");
    });

    it("updates a Cloud Run service with correct configuration", async () => {
      runv2.updateService.resolves({ uri: "https://service", name: "service" } as any);
      run.setInvokerUpdate.resolves();

      const ep = endpoint(
        { httpsTrigger: {} },
        {
          platform: "run",
          baseImageUri: "gcr.io/base-v2",
        },
      );
      // Mock update to include the endpoint
      const update: planner.EndpointUpdate = {
        endpoint: ep,
      };

      await fab.updateRunFunction(update);

      expect(runv2.updateService).to.have.been.calledWith(
        sinon.match({
          name: `projects/${ep.project}/locations/${ep.region}/services/${ep.id}`,
          template: {
            containers: [
              sinon.match({
                baseImageUri: "gcr.io/base-v2",
                sourceCode: {
                  cloudStorageSource: {
                    bucket: "bucket",
                    object: "object",
                    generation: "42",
                  },
                },
              }),
            ],
          },
        }),
      );
    });

    it("does not update invoker for callable functions", async () => {
      runv2.updateService.resolves({ uri: "https://service", name: "service" } as any);
      run.setInvokerUpdate.resolves();

      const ep = endpoint({ callableTrigger: {} }, { platform: "run" });
      const update = { endpoint: ep };

      await fab.updateRunFunction(update);

      expect(run.setInvokerUpdate).to.not.have.been.called;
    });

    it("updates invoker to public for HTTPS functions when explicitly null", async () => {
      runv2.updateService.resolves({ uri: "https://service", name: "service" } as any);
      run.setInvokerUpdate.resolves();

      const ep = endpoint({ httpsTrigger: { invoker: null } }, { platform: "run" });
      const update = { endpoint: ep };

      await fab.updateRunFunction(update);

      expect(run.setInvokerUpdate).to.have.been.calledWith(ep.project, sinon.match.string, [
        "public",
      ]);
    });

    it("does not update invoker for HTTPS functions when invoker is omitted (undefined)", async () => {
      runv2.updateService.resolves({ uri: "https://service", name: "service" } as any);
      run.setInvokerUpdate.resolves();

      const ep = endpoint({ httpsTrigger: {} }, { platform: "run" });
      const update = { endpoint: ep };

      await fab.updateRunFunction(update);

      expect(run.setInvokerUpdate).to.not.have.been.called;
    });

    it("updates invoker for HTTPS functions to private when explicitly configured as private", async () => {
      runv2.updateService.resolves({ uri: "https://service", name: "service" } as any);
      run.setInvokerUpdate.resolves();

      const ep = endpoint({ httpsTrigger: { invoker: ["private"] } }, { platform: "run" });
      const update = { endpoint: ep };

      await fab.updateRunFunction(update);

      expect(run.setInvokerUpdate).to.have.been.calledWith(ep.project, sinon.match.string, [
        "private",
      ]);
    });

    it("omits generation from cloudStorageSource when absent", async () => {
      runv2.updateService.resolves({ uri: "https://service", name: "service" } as any);
      run.setInvokerUpdate.resolves();
      const fabWithoutGeneration = new fabricator.Fabricator({
        ...ctorArgs,
        sources: {
          default: {
            sourceUrl: "https://example.com",
            storage: { bucket: "bucket", object: "object" },
          },
        },
      });

      const ep = endpoint({ httpsTrigger: {} }, { platform: "run" });
      await fabWithoutGeneration.updateRunFunction({ endpoint: ep });

      const serviceArg = runv2.updateService.firstCall.args[0];
      const cloudStorageSource =
        serviceArg.template.containers?.[0]?.sourceCode?.cloudStorageSource;
      expect(cloudStorageSource).to.deep.equal({
        bucket: "bucket",
        object: "object",
      });
      expect(cloudStorageSource).to.not.have.property("generation");
    });
  });

  describe("deleteRunFunction", () => {
    it("deletes the Cloud Run service", async () => {
      runv2.deleteService.resolves();
      const ep = endpoint({ httpsTrigger: {} }, { platform: "run" });

      await fab.deleteRunFunction(ep);

      expect(runv2.deleteService).to.have.been.calledWith(ep.project, ep.region, ep.id);
    });

    it("ignores 404s", async () => {
      const err = new Error("Not Found");
      (err as any).status = 404;
      runv2.deleteService.rejects(err);
      const ep = endpoint({ httpsTrigger: {} }, { platform: "run" });

      await fab.deleteRunFunction(ep);

      expect(runv2.deleteService).to.have.been.called;
    });

    it("normalizes the Cloud Run service ID before deletion", async () => {
      runv2.deleteService.resolves();
      const ep = endpoint(
        { httpsTrigger: {} },
        {
          platform: "run",
          id: "My_Function",
        },
      );

      await fab.deleteRunFunction(ep);

      expect(runv2.deleteService).to.have.been.calledWith(ep.project, ep.region, "my-function");
    });
  });

  describe("declarative security phases", () => {
    let createServiceAccountStub: sinon.SinonStub;
    let addServiceAccountRolesStub: sinon.SinonStub;
    let removeServiceAccountRolesStub: sinon.SinonStub;
    let deleteServiceAccountStub: sinon.SinonStub;

    beforeEach(() => {
      createServiceAccountStub = sinon.stub(iam, "createServiceAccount").resolves();
      addServiceAccountRolesStub = sinon.stub(resourcemanager, "addServiceAccountRoles").resolves();
      removeServiceAccountRolesStub = sinon
        .stub(resourcemanager, "removeServiceAccountRoles")
        .resolves();
      deleteServiceAccountStub = sinon.stub(iam, "deleteServiceAccount").resolves();
      sinon.stub(iam, "testIamPermissions").resolves({ passed: true } as any);
    });

    it("should create SA and grant roles in grantNewRoles", async () => {
      const plan: planner.CodebasePlan = {
        plannedBackend: backend.empty(),
        regionalChangesets: {},
        serviceAccountToCreate: "firebase-fn-123@my-proj.iam.gserviceaccount.com",
        managedServiceAccount: "firebase-fn-123@my-proj.iam.gserviceaccount.com",
        rolesToAdd: ["roles/viewer"],
      };

      await fab.grantNewRoles(plan, "default");

      expect(createServiceAccountStub).to.have.been.calledWith(
        "test-project",
        "firebase-fn-123",
        "Managed by Firebase CLI for codebase default",
        "Firebase Functions default",
      );
      expect(addServiceAccountRolesStub).to.have.been.calledWith(
        "test-project",
        "firebase-fn-123@my-proj.iam.gserviceaccount.com",
        ["roles/viewer"],
        true,
      );
    });

    it("should remove roles or delete SA in removeOldRoles", async () => {
      const plan: planner.CodebasePlan = {
        plannedBackend: backend.empty(),
        regionalChangesets: {},
        managedServiceAccount: "firebase-fn-123@my-proj.iam.gserviceaccount.com",
        rolesToRemove: ["roles/oldRole"],
      };

      await fab.removeOldRoles(plan, "default");

      expect(removeServiceAccountRolesStub).to.have.been.calledWith(
        "test-project",
        "firebase-fn-123@my-proj.iam.gserviceaccount.com",
        ["roles/oldRole"],
      );
    });

    it("should delete SA if serviceAccountToDelete is set in removeOldRoles", async () => {
      const plan: planner.CodebasePlan = {
        plannedBackend: backend.empty(),
        regionalChangesets: {},
        serviceAccountToDelete: "firebase-fn-123@my-proj.iam.gserviceaccount.com",
      };

      await fab.removeOldRoles(plan, "default");

      expect(deleteServiceAccountStub).to.have.been.calledWith(
        "test-project",
        "firebase-fn-123@my-proj.iam.gserviceaccount.com",
      );
    });

    it("should clean up newly created SA if role assignment fails in grantNewRoles", async () => {
      addServiceAccountRolesStub.rejects(new Error("Permission denied"));

      const plan: planner.CodebasePlan = {
        plannedBackend: backend.empty(),
        regionalChangesets: {},
        serviceAccountToCreate: "firebase-fn-123@my-proj.iam.gserviceaccount.com",
        managedServiceAccount: "firebase-fn-123@my-proj.iam.gserviceaccount.com",
        rolesToAdd: ["roles/viewer"],
      };

      await expect(fab.grantNewRoles(plan, "default")).to.be.rejectedWith(FirebaseError);
      expect(deleteServiceAccountStub).to.have.been.calledWith(
        "test-project",
        "firebase-fn-123@my-proj.iam.gserviceaccount.com",
      );
    });

    it("should clean up newly created SA on 100% deployment failure", async () => {
      const endpoint: backend.Endpoint = {
        id: "fn1",
        region: "us-central1",
        project: "test-project",
        platform: "gcfv1",
        runtime: "nodejs18",
        entryPoint: "fn1",
        httpsTrigger: {},
        codebase: "default",
      };

      const deploymentPlan: planner.DeploymentPlan = {
        default: {
          plannedBackend: backend.of(endpoint),
          regionalChangesets: {
            "us-central1": {
              endpointsToCreate: [endpoint],
              endpointsToUpdate: [],
              endpointsToDelete: [],
              endpointsToSkip: [],
            },
          },
          serviceAccountToCreate: "firebase-fn-123@my-proj.iam.gserviceaccount.com",
          managedServiceAccount: "firebase-fn-123@my-proj.iam.gserviceaccount.com",
        },
      };

      // Stub applyUpserts to simulate a failed deployment for fn1
      sinon.stub(fab, "applyUpserts").resolves([
        {
          endpoint,
          durationMs: 100,
          error: new Error("Deploy failed"),
        },
      ]);

      const summary = await fab.applyPlan(deploymentPlan);

      expect(summary.results.some((r) => r.error)).to.be.true;
      expect(deleteServiceAccountStub).to.have.been.calledWith(
        "test-project",
        "firebase-fn-123@my-proj.iam.gserviceaccount.com",
      );
    });

    it("should NOT clean up SA on partial deployment success", async () => {
      const endpoint1: backend.Endpoint = {
        id: "fn1",
        region: "us-central1",
        project: "test-project",
        platform: "gcfv1",
        runtime: "nodejs18",
        entryPoint: "fn1",
        httpsTrigger: {},
        codebase: "default",
      };
      const endpoint2: backend.Endpoint = {
        id: "fn2",
        region: "us-central1",
        project: "test-project",
        platform: "gcfv1",
        runtime: "nodejs18",
        entryPoint: "fn2",
        httpsTrigger: {},
        codebase: "default",
      };

      const deploymentPlan: planner.DeploymentPlan = {
        default: {
          plannedBackend: backend.of(endpoint1, endpoint2),
          regionalChangesets: {
            "us-central1": {
              endpointsToCreate: [endpoint1, endpoint2],
              endpointsToUpdate: [],
              endpointsToDelete: [],
              endpointsToSkip: [],
            },
          },
          serviceAccountToCreate: "firebase-fn-123@my-proj.iam.gserviceaccount.com",
          managedServiceAccount: "firebase-fn-123@my-proj.iam.gserviceaccount.com",
        },
      };

      // Stub applyUpserts so endpoint1 succeeds and endpoint2 fails
      sinon.stub(fab, "applyUpserts").resolves([
        { endpoint: endpoint1, durationMs: 100 },
        { endpoint: endpoint2, durationMs: 100, error: new Error("Deploy failed") },
      ]);

      await fab.applyPlan(deploymentPlan);

      expect(deleteServiceAccountStub).to.not.have.been.calledWith(
        "test-project",
        "firebase-fn-123@my-proj.iam.gserviceaccount.com",
      );
    });
  });
});
