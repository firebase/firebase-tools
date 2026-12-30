import { expect } from "chai";
import { FirebaseError } from "../error";
import {
  cloudSqlInstanceNotFoundError,
  getIncompatibleSchemaError,
  getInvalidConnectors,
  serviceNotFoundError,
} from "./errors";

describe("errors", () => {
  describe("serviceNotFoundError", () => {
    it("should format a friendly 404 error with deploy hint for a valid service resource name", () => {
      const original = new FirebaseError("HTTP Error: 404, Resource not found", { status: 404 });
      const err = serviceNotFoundError(
        "projects/my-proj/locations/us-central1/services/my-svc",
        original,
      );

      expect(err).to.be.instanceOf(FirebaseError);
      expect(err.status).to.equal(404);
      expect(err.original).to.equal(original);
      expect(err.message).to.include(
        "SQL Connect service 'my-svc' (location 'us-central1') in project 'my-proj' was not found.",
      );
      expect(err.message).to.include("firebase deploy --only dataconnect:my-svc");
    });

    it("should fall back gracefully when serviceName cannot be parsed", () => {
      const err = serviceNotFoundError("my-raw-service");

      expect(err.status).to.equal(404);
      expect(err.original).to.be.undefined;
      expect(err.message).to.include("SQL Connect service 'my-raw-service' was not found.");
      expect(err.message).to.include("firebase deploy --only dataconnect");
    });
  });

  describe("cloudSqlInstanceNotFoundError", () => {
    it("should format a friendly 404 error with service-scoped deploy hint", () => {
      const original = new FirebaseError("HTTP Error: 404, instance not found", { status: 404 });
      const err = cloudSqlInstanceNotFoundError({
        instanceId: "my-instance",
        projectId: "my-proj",
        serviceName: "projects/my-proj/locations/us-central1/services/my-svc",
        original,
      });

      expect(err).to.be.instanceOf(FirebaseError);
      expect(err.status).to.equal(404);
      expect(err.original).to.equal(original);
      expect(err.message).to.include(
        "Cloud SQL instance 'my-instance' was not found in project 'my-proj'.",
      );
      expect(err.message).to.include("firebase deploy --only dataconnect:my-svc");
    });

    it("should omit service filter from deploy hint when serviceName is omitted", () => {
      const err = cloudSqlInstanceNotFoundError({
        instanceId: "my-instance",
        projectId: "my-proj",
      });

      expect(err.status).to.equal(404);
      expect(err.message).to.include("firebase deploy --only dataconnect'");
    });
  });
  describe("getIncompatibleSchemaError", () => {
    it("should return undefined if no incompatible schema error", () => {
      const err = {
        context: {
          body: {
            error: {
              details: [{ "@type": "some.other.Error" }],
            },
          },
        },
      };
      expect(getIncompatibleSchemaError(err)).to.be.undefined;
    });

    it("should extract violation type from precondition failure", () => {
      const err = {
        context: {
          body: {
            error: {
              details: [
                {
                  "@type": "type.googleapis.com/google.rpc.PreconditionFailure",
                  violations: [{ type: "INCOMPATIBLE_SCHEMA" }],
                },
                { "@type": "IncompatibleSqlSchemaError" },
              ],
            },
          },
        },
      };
      const result = getIncompatibleSchemaError(err);
      expect(result).to.not.be.undefined;
      expect(result?.violationType).to.equal("INCOMPATIBLE_SCHEMA");
    });
  });

  describe("getInvalidConnectors", () => {
    it("should return an empty array if no invalid connectors", () => {
      const err = {
        context: {
          body: {
            error: {
              details: [{ "@type": "some.other.Error" }],
            },
          },
        },
      };
      expect(getInvalidConnectors(err)).to.be.empty;
    });

    it("should extract invalid connectors from precondition failure", () => {
      const err = {
        context: {
          body: {
            error: {
              details: [
                {
                  "@type": "type.googleapis.com/google.rpc.PreconditionFailure",
                  violations: [
                    { type: "INCOMPATIBLE_CONNECTOR", subject: "users" },
                    { type: "INCOMPATIBLE_CONNECTOR", subject: "posts" },
                  ],
                },
              ],
            },
          },
        },
      };
      const result = getInvalidConnectors(err);
      expect(result).to.deep.equal(["users", "posts"]);
    });
  });
});
