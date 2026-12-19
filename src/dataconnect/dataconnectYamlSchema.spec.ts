import { Ajv } from "ajv";
import { expect } from "chai";
import * as fs from "fs-extra";
import * as path from "path";

import type { DataConnectYaml } from "./types";

describe("schema/dataconnect-yaml.json", () => {
  const schema = fs.readJsonSync(path.resolve(__dirname, "../../schema/dataconnect-yaml.json"));
  const validate = new Ajv({ strictTypes: false }).compile(schema);
  const service = {
    specVersion: "v1",
    serviceId: "test-service",
    location: "us-central1",
    connectorDirs: ["./example"],
  };
  const primary = {
    source: "./schema",
    datasource: {
      postgresql: { database: "test-db", schema: "app", cloudSql: { instanceId: "test-instance" } },
    },
  };
  const httpGraphql = { uri: "https://example.com/graphql", timeout: "10s" };
  const resolver = { id: "resolver", source: "./resolver", datasource: { httpGraphql } };

  it("accepts schemas with PostgreSQL and HTTP GraphQL datasources", () => {
    const config: DataConnectYaml = { ...service, schemas: [primary, resolver] };
    expect(validate(config), JSON.stringify(validate.errors)).to.be.true;
  });

  it("accepts the legacy singular schema", () => {
    const config: DataConnectYaml = { ...service, schema: primary };
    expect(validate(config), JSON.stringify(validate.errors)).to.be.true;
  });

  it("rejects an HTTP GraphQL datasource without a URI", () => {
    const datasource = { httpGraphql: { timeout: httpGraphql.timeout } };
    expect(validate({ ...service, schemas: [primary, { ...resolver, datasource }] })).to.be.false;
    expect(validate.errors?.[0]?.keyword).to.equal("required");
  });

  it("rejects PostgreSQL and HTTP GraphQL in the same datasource", () => {
    const datasource = { ...primary.datasource, httpGraphql };
    expect(validate({ ...service, schemas: [{ ...primary, datasource }] })).to.be.false;
    expect(validate.errors?.[0]?.keyword).to.equal("maxProperties");
  });

  it("rejects unknown HTTP GraphQL properties", () => {
    const datasource = { httpGraphql: { ...httpGraphql, timout: "5s" } };
    expect(validate({ ...service, schemas: [primary, { ...resolver, datasource }] })).to.be.false;
    expect(validate.errors?.[0]).to.include({
      instancePath: "/schemas/1/datasource/httpGraphql",
      keyword: "additionalProperties",
    });
  });
});
