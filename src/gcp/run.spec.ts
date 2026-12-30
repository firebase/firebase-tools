import { expect } from "chai";
import * as sinon from "sinon";
import * as run from "./run";
import { Client } from "../apiv2";
import { FirebaseError } from "../error";
import * as iam from "./iam";

describe("run", () => {
  describe("setInvokerCreate", () => {
    let sandbox: sinon.SinonSandbox;
    let apiRequestStub: sinon.SinonStub;
    let client: Client;

    beforeEach(() => {
      client = new Client({
        urlPrefix: "origin",
        auth: true,
        apiVersion: "v1",
      });
      sandbox = sinon.createSandbox();
      apiRequestStub = sandbox.stub(client, "post").throws("Unexpected API post call");
    });

    afterEach(() => {
      sandbox.restore();
    });

    it("should reject on emtpy invoker array", async () => {
      await expect(run.setInvokerCreate("project", "service", [], client)).to.be.rejected;
    });

    it("should reject if the setting the IAM policy fails", async () => {
      apiRequestStub.onFirstCall().throws("Error calling set api.");

      await expect(
        run.setInvokerCreate("project", "service", ["public"], client),
      ).to.be.rejectedWith("Failed to set the IAM Policy on the Service service");
      expect(apiRequestStub).to.be.calledOnce;
    });

    it("should set a private policy on a function", async () => {
      apiRequestStub.onFirstCall().callsFake((path: string, json: any) => {
        expect(json.policy).to.deep.eq({
          bindings: [
            {
              role: "roles/run.invoker",
              members: [],
            },
          ],
          etag: "",
          version: 3,
        });

        return Promise.resolve();
      });

      await expect(run.setInvokerCreate("project", "service", ["private"], client)).to.not.be
        .rejected;
      expect(apiRequestStub).to.be.calledOnce;
    });

    it("should set a public policy on a function", async () => {
      apiRequestStub.onFirstCall().callsFake((path: string, json: any) => {
        expect(json.policy).to.deep.eq({
          bindings: [
            {
              role: "roles/run.invoker",
              members: ["allUsers"],
            },
          ],
          etag: "",
          version: 3,
        });

        return Promise.resolve();
      });

      await expect(run.setInvokerCreate("project", "service", ["public"], client)).to.not.be
        .rejected;
      expect(apiRequestStub).to.be.calledOnce;
    });

    it("should set the policy with a set of invokers with active policies", async () => {
      apiRequestStub.onFirstCall().callsFake((path: string, json: any) => {
        json.policy.bindings[0].members.sort();
        expect(json.policy.bindings[0].members).to.deep.eq([
          "serviceAccount:service-account1@project.iam.gserviceaccount.com",
          "serviceAccount:service-account2@project.iam.gserviceaccount.com",
          "serviceAccount:service-account3@project.iam.gserviceaccount.com",
        ]);

        return Promise.resolve();
      });

      await expect(
        run.setInvokerCreate(
          "project",
          "service",
          [
            "service-account1@",
            "service-account2@project.iam.gserviceaccount.com",
            "service-account3@",
          ],
          client,
        ),
      ).to.not.be.rejected;
      expect(apiRequestStub).to.be.calledOnce;
    });
  });

  describe("setInvokerUpdate", () => {
    describe("setInvokerCreate", () => {
      let sandbox: sinon.SinonSandbox;
      let apiPostStub: sinon.SinonStub;
      let apiGetStub: sinon.SinonStub;
      let client: Client;

      beforeEach(() => {
        client = new Client({
          urlPrefix: "origin",
          auth: true,
          apiVersion: "v1",
        });
        sandbox = sinon.createSandbox();
        apiPostStub = sandbox.stub(client, "post").throws("Unexpected API post call");
        apiGetStub = sandbox.stub(client, "get").throws("Unexpected API get call");
      });

      afterEach(() => {
        sandbox.restore();
      });

      it("should reject on emtpy invoker array", async () => {
        await expect(run.setInvokerUpdate("project", "service", [])).to.be.rejected;
      });

      it("should reject if the getting the IAM policy fails", async () => {
        apiGetStub.onFirstCall().throws("Error calling get api.");

        await expect(
          run.setInvokerUpdate("project", "service", ["public"], client),
        ).to.be.rejectedWith("Failed to get the IAM Policy on the Service service");

        expect(apiGetStub).to.be.called;
      });

      it("should reject if the setting the IAM policy fails", async () => {
        apiGetStub.resolves({ body: {} });
        apiPostStub.throws("Error calling set api.");

        await expect(
          run.setInvokerUpdate("project", "service", ["public"], client),
        ).to.be.rejectedWith("Failed to set the IAM Policy on the Service service");
        expect(apiGetStub).to.be.calledOnce;
        expect(apiPostStub).to.be.calledOnce;
      });

      it("should set a basic policy on a function without any polices", async () => {
        apiGetStub.onFirstCall().resolves({ body: {} });
        apiPostStub.onFirstCall().callsFake((path: string, json: any) => {
          expect(json.policy).to.deep.eq({
            bindings: [
              {
                role: "roles/run.invoker",
                members: ["allUsers"],
              },
            ],
            etag: "",
            version: 3,
          });

          return Promise.resolve();
        });

        await expect(run.setInvokerUpdate("project", "service", ["public"], client)).to.not.be
          .rejected;
        expect(apiGetStub).to.be.calledOnce;
        expect(apiPostStub).to.be.calledOnce;
      });

      it("should set the policy with private invoker with active policies", async () => {
        apiGetStub.onFirstCall().resolves({
          body: {
            bindings: [
              { role: "random-role", members: ["user:pineapple"] },
              { role: "roles/run.invoker", members: ["some-service-account"] },
            ],
            etag: "1234",
            version: 3,
          },
        });
        apiPostStub.onFirstCall().callsFake((path: string, json: any) => {
          expect(json.policy).to.deep.eq({
            bindings: [
              { role: "random-role", members: ["user:pineapple"] },
              { role: "roles/run.invoker", members: [] },
            ],
            etag: "1234",
            version: 3,
          });

          return Promise.resolve();
        });

        await expect(run.setInvokerUpdate("project", "service", ["private"], client)).to.not.be
          .rejected;
        expect(apiGetStub).to.be.calledOnce;
        expect(apiPostStub).to.be.calledOnce;
      });

      it("should set the policy with a set of invokers with active policies", async () => {
        apiGetStub.onFirstCall().resolves({ body: {} });
        apiPostStub.onFirstCall().callsFake((path: string, json: any) => {
          json.policy.bindings[0].members.sort();
          expect(json.policy.bindings[0].members).to.deep.eq([
            "serviceAccount:service-account1@project.iam.gserviceaccount.com",
            "serviceAccount:service-account2@project.iam.gserviceaccount.com",
            "serviceAccount:service-account3@project.iam.gserviceaccount.com",
          ]);

          return Promise.resolve();
        });

        await expect(
          run.setInvokerUpdate(
            "project",
            "service",
            [
              "service-account1@",
              "service-account2@project.iam.gserviceaccount.com",
              "service-account3@",
            ],
            client,
          ),
        ).to.not.be.rejected;
        expect(apiGetStub).to.be.calledOnce;
        expect(apiPostStub).to.be.calledOnce;
      });

      it("should not set the policy if the set of invokers is the same as the current invokers", async () => {
        apiGetStub.onFirstCall().resolves({
          body: {
            bindings: [
              {
                role: "roles/run.invoker",
                members: [
                  "serviceAccount:service-account1@project.iam.gserviceaccount.com",
                  "serviceAccount:service-account3@project.iam.gserviceaccount.com",
                  "serviceAccount:service-account2@project.iam.gserviceaccount.com",
                ],
              },
            ],
            etag: "1234",
            version: 3,
          },
        });

        await expect(
          run.setInvokerUpdate(
            "project",
            "service",
            [
              "service-account2@project.iam.gserviceaccount.com",
              "service-account3@",
              "service-account1@",
            ],
            client,
          ),
        ).to.not.be.rejected;
        expect(apiGetStub).to.be.calledOnce;
        expect(apiPostStub).to.not.be.called;
      });

      it("should request IAM policy version 3 and preserve conditional invoker bindings", async () => {
        const conditionalBinding = {
          role: "roles/run.invoker",
          members: ["user:conditional@example.com"],
          condition: {
            title: "temp",
            expression: "request.time < timestamp('2030-01-01T00:00:00Z')",
          },
        };
        apiGetStub.onFirstCall().resolves({
          body: {
            bindings: [
              { role: "roles/run.viewer", members: ["user:viewer@example.com"] },
              conditionalBinding,
              {
                role: "roles/run.invoker",
                members: ["serviceAccount:old@project.iam.gserviceaccount.com"],
              },
            ],
            etag: "etag-42",
            version: 3,
          },
        });
        apiPostStub.onFirstCall().callsFake((path: string, json: { policy: iam.Policy }) => {
          expect(json.policy).to.deep.eq({
            bindings: [
              { role: "roles/run.viewer", members: ["user:viewer@example.com"] },
              conditionalBinding,
              {
                role: "roles/run.invoker",
                members: [
                  "allUsers",
                  "serviceAccount:service-123@gcp-sa-firebasedataconnect.iam.gserviceaccount.com",
                ],
              },
            ],
            etag: "etag-42",
            version: 3,
          });
          return Promise.resolve();
        });

        await run.setInvokerUpdate(
          "project",
          "service",
          ["public", "service-123@gcp-sa-firebasedataconnect.iam.gserviceaccount.com"],
          client,
        );
        expect(apiGetStub).to.be.calledOnceWithExactly("service:getIamPolicy", {
          queryParams: { "options.requestedPolicyVersion": 3 },
        });
        expect(apiPostStub).to.be.calledOnce;
      });

      it("should no-op when unconditional invoker binding already matches alongside conditional binding", async () => {
        const conditionalBinding = {
          role: "roles/run.invoker",
          members: ["user:conditional@example.com"],
          condition: {
            title: "temp",
            expression: "request.time < timestamp('2030-01-01T00:00:00Z')",
          },
        };
        apiGetStub.onFirstCall().resolves({
          body: {
            bindings: [
              conditionalBinding,
              {
                role: "roles/run.invoker",
                members: [
                  "serviceAccount:service-123@gcp-sa-firebasedataconnect.iam.gserviceaccount.com",
                  "allUsers",
                ],
              },
            ],
            etag: "etag-42",
            version: 3,
          },
        });

        await run.setInvokerUpdate(
          "project",
          "service",
          ["public", "service-123@gcp-sa-firebasedataconnect.iam.gserviceaccount.com"],
          client,
        );
        expect(apiGetStub).to.be.calledOnce;
        expect(apiPostStub).to.not.be.called;
      });

      it("should add unconditional invoker binding when only conditional invoker bindings exist", async () => {
        const conditionalBinding = {
          role: "roles/run.invoker",
          members: ["user:conditional@example.com"],
          condition: {
            title: "temp",
            expression: "request.time < timestamp('2030-01-01T00:00:00Z')",
          },
        };
        apiGetStub.onFirstCall().resolves({
          body: {
            bindings: [conditionalBinding],
            etag: "etag-99",
            version: 3,
          },
        });
        apiPostStub.onFirstCall().callsFake((path: string, json: { policy: iam.Policy }) => {
          expect(json.policy).to.deep.eq({
            bindings: [
              conditionalBinding,
              {
                role: "roles/run.invoker",
                members: [
                  "serviceAccount:service-123@gcp-sa-firebasedataconnect.iam.gserviceaccount.com",
                ],
              },
            ],
            etag: "etag-99",
            version: 3,
          });
          return Promise.resolve();
        });

        await run.setInvokerUpdate(
          "project",
          "service",
          ["service-123@gcp-sa-firebasedataconnect.iam.gserviceaccount.com"],
          client,
        );
        expect(apiPostStub).to.be.calledOnce;
      });

      it("should preserve HTTP status code and original error on getIamPolicy and setIamPolicy errors", async () => {
        const rawGetErr = new FirebaseError("Too Many Requests", {
          status: 429,
          context: { response: { statusCode: 429 } },
        });
        apiGetStub.onFirstCall().rejects(rawGetErr);
        const getErr = (await expect(
          run.setInvokerUpdate(
            "project",
            "service",
            ["service-123@gcp-sa-firebasedataconnect.iam.gserviceaccount.com"],
            client,
          ),
        ).to.be.rejectedWith(
          FirebaseError,
          "Failed to get the IAM Policy on the Service service",
        )) as FirebaseError;
        expect(getErr.status).to.equal(429);
        expect(getErr.original).to.equal(rawGetErr);

        apiGetStub.onSecondCall().resolves({ body: {} });
        const rawSetErr = new FirebaseError(
          "Service account service-123@gcp-sa-firebasedataconnect.iam.gserviceaccount.com does not exist.",
          { status: 400, context: { response: { statusCode: 400 } } },
        );
        apiPostStub.onFirstCall().rejects(rawSetErr);
        const setErr = (await expect(
          run.setInvokerUpdate(
            "project",
            "service",
            ["service-123@gcp-sa-firebasedataconnect.iam.gserviceaccount.com"],
            client,
          ),
        ).to.be.rejectedWith(
          FirebaseError,
          "Failed to set the IAM Policy on the Service service",
        )) as FirebaseError;
        expect(setErr.status).to.equal(400);
        expect(setErr.original).to.equal(rawSetErr);
      });
    });
  });

  describe("updateService", () => {
    let service: run.Service;
    let serviceIsResolved: sinon.SinonStub;
    let replaceService: sinon.SinonStub;
    let getService: sinon.SinonStub;

    beforeEach(() => {
      serviceIsResolved = sinon
        .stub(run, "serviceIsResolved")
        .throws(new Error("Unexpected serviceIsResolved call"));
      replaceService = sinon
        .stub(run, "replaceService")
        .throws(new Error("Unexpected replaceService call"));
      getService = sinon.stub(run, "getService").throws(new Error("Unexpected getService call"));

      service = {
        apiVersion: "serving.knative.dev/v1",
        kind: "Service",
        metadata: {
          name: "service",
          namespace: "project",
        },
        spec: {
          template: {
            metadata: {
              name: "service",
              namespace: "project",
            },
            spec: {
              containerConcurrency: 1,
              containers: [
                {
                  image: "image",
                  ports: [
                    {
                      name: "main",
                      containerPort: 8080,
                    },
                  ],
                  env: {},
                  resources: {
                    limits: {
                      memory: "256M",
                      cpu: "0.1667",
                    },
                  },
                },
              ],
            },
          },
          traffic: [],
        },
      };
    });

    afterEach(() => {
      serviceIsResolved.restore();
      getService.restore();
      replaceService.restore();
    });

    it("handles noops immediately", async () => {
      replaceService.resolves(service);
      getService.resolves(service);
      serviceIsResolved.returns(true);
      await run.updateService("name", service);

      expect(replaceService).to.have.been.calledOnce;
      expect(serviceIsResolved).to.have.been.calledOnce;
      expect(getService).to.not.have.been.called;
    });

    it("loops on ready status", async () => {
      replaceService.resolves(service);
      getService.resolves(service);
      serviceIsResolved.onFirstCall().returns(false);
      serviceIsResolved.onSecondCall().returns(true);
      await run.updateService("name", service);

      expect(replaceService).to.have.been.calledOnce;
      expect(serviceIsResolved).to.have.been.calledTwice;
      expect(getService).to.have.been.calledOnce;
    });
  });

  describe("serviceIsResolved", () => {
    let service: run.Service;
    beforeEach(() => {
      service = {
        apiVersion: "serving.knative.dev/v1",
        kind: "Service",
        metadata: {
          name: "service",
          namespace: "project",
          generation: 2,
        },
        spec: {
          template: {
            metadata: {
              name: "service",
              namespace: "project",
            },
            spec: {
              containerConcurrency: 1,
              containers: [
                {
                  image: "image",
                  ports: [
                    {
                      name: "main",
                      containerPort: 8080,
                    },
                  ],
                  env: {},
                  resources: {
                    limits: {
                      memory: "256M",
                      cpu: "0.1667",
                    },
                  },
                },
              ],
            },
          },
          traffic: [],
        },
        status: {
          observedGeneration: 2,
          conditions: [
            {
              status: "True",
              type: "Ready",
              reason: "Testing",
              lastTransitionTime: "",
              message: "",
              severity: "Info",
            },
          ],
          latestCreatedRevisionName: "",
          latestReadyRevisionName: "",
          traffic: [],
          url: "",
          address: {
            url: "",
          },
        },
      };
    });

    it("returns false if the observed generation isn't the metageneration", () => {
      service.status!.observedGeneration = 1;
      service.metadata.generation = 2;
      expect(run.serviceIsResolved(service)).to.be.false;
    });

    it("returns false if the status is not ready", () => {
      service.status!.observedGeneration = 2;
      service.metadata.generation = 2;
      service.status!.conditions[0].status = "Unknown";
      service.status!.conditions[0].type = "Ready";

      expect(run.serviceIsResolved(service)).to.be.false;
    });

    it("throws if we have an failed status", () => {
      service.status!.observedGeneration = 2;
      service.metadata.generation = 2;
      service.status!.conditions[0].status = "False";
      service.status!.conditions[0].type = "Ready";

      expect(() => run.serviceIsResolved(service)).to.throw;
    });

    it("returns true if resolved", () => {
      service.status!.observedGeneration = 2;
      service.metadata.generation = 2;
      service.status!.conditions[0].status = "True";
      service.status!.conditions[0].type = "Ready";

      expect(run.serviceIsResolved(service)).to.be.true;
    });
  });

  describe("listLocations", () => {
    let getStub: sinon.SinonStub;

    beforeEach(() => {
      getStub = sinon.stub(Client.prototype, "get");
    });

    afterEach(() => {
      getStub.restore();
    });

    it("returns location IDs from the Cloud Run API", async () => {
      getStub.resolves({
        body: { locations: [{ locationId: "us-central1" }, { locationId: "europe-west1" }] },
      });

      const locations = await run.listLocations("my-project");
      expect(locations).to.deep.equal(["us-central1", "europe-west1"]);
      expect(getStub).to.have.been.calledOnceWithExactly("/projects/my-project/locations");
    });

    it("returns an empty array when locations is omitted", async () => {
      getStub.resolves({ body: {} });

      expect(await run.listLocations("my-project")).to.deep.equal([]);
    });
  });
});
