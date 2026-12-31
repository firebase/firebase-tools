import { expect } from "chai";
import * as sinon from "sinon";
import { query_collection } from "./query_collection";
import * as firestore from "../../../gcp/firestore";
import { StructuredQuery } from "../../../gcp/firestore";
import { McpContext } from "../../types";
import { mcpError } from "../../util";

describe("query_collection tool", () => {
  const projectId = "test-project";
  let queryCollectionStub: sinon.SinonStub;

  beforeEach(() => {
    queryCollectionStub = sinon.stub(firestore, "queryCollection").resolves({
      documents: [],
    });
  });

  afterEach(() => {
    sinon.restore();
  });

  function firstFilterValue(call: number): unknown {
    const query = queryCollectionStub.getCall(call).args[1] as StructuredQuery;
    return query.where?.compositeFilter?.filters[0].fieldFilter?.value;
  }

  it("declares boolean_value as a boolean in the input schema", () => {
    const inputSchema = query_collection.mcp.inputSchema as {
      properties: {
        filters: {
          items: {
            properties: {
              compare_value: { properties: { boolean_value: { type?: string } } };
            };
          };
        };
      };
    };
    const booleanSchema =
      inputSchema.properties.filters.items.properties.compare_value.properties.boolean_value;
    expect(booleanSchema.type).to.equal("boolean");
  });

  it("sends boolean_value filters as a Firestore booleanValue", async () => {
    await query_collection.fn(
      {
        collection_path: "users",
        use_emulator: false,
        filters: [
          {
            field: "active",
            op: "EQUAL",
            compare_value: { boolean_value: true },
          },
        ],
      },
      { projectId } as McpContext,
    );

    await query_collection.fn(
      {
        collection_path: "users",
        use_emulator: false,
        filters: [
          {
            field: "active",
            op: "EQUAL",
            compare_value: { boolean_value: false },
          },
        ],
      },
      { projectId } as McpContext,
    );

    expect(queryCollectionStub).to.have.been.calledTwice;
    expect(firstFilterValue(0)).to.deep.equal({ booleanValue: true });
    expect(firstFilterValue(1)).to.deep.equal({ booleanValue: false });
  });

  it("keeps string_value filters as a Firestore stringValue", async () => {
    await query_collection.fn(
      {
        collection_path: "users",
        use_emulator: false,
        filters: [
          {
            field: "active",
            op: "EQUAL",
            compare_value: { string_value: "true" },
          },
        ],
      },
      { projectId } as McpContext,
    );

    expect(firstFilterValue(0)).to.deep.equal({ stringValue: "true" });
  });

  it("returns an error for a filter with more than one compare_value", async () => {
    const result = await query_collection.fn(
      {
        collection_path: "users",
        use_emulator: false,
        filters: [
          {
            field: "active",
            op: "EQUAL",
            compare_value: { boolean_value: true, string_value: "true" },
          },
        ],
      },
      { projectId } as McpContext,
    );

    expect(result).to.deep.equal(
      mcpError("One and only one value may be specified per filters object."),
    );
    expect(queryCollectionStub).to.not.have.been.called;
  });

  it("returns an error for a filter with an empty compare_value", async () => {
    const result = await query_collection.fn(
      {
        collection_path: "users",
        use_emulator: false,
        filters: [
          {
            field: "active",
            op: "EQUAL",
            compare_value: {},
          },
        ],
      },
      { projectId } as McpContext,
    );

    expect(result).to.deep.equal(
      mcpError("One and only one value may be specified per filters object."),
    );
    expect(queryCollectionStub).to.not.have.been.called;
  });
});
