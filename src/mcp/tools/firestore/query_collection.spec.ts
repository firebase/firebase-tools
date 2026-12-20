import { expect } from "chai";
import * as sinon from "sinon";
import { query_collection } from "./query_collection";
import * as firestore from "../../../gcp/firestore";
import { McpContext } from "../../types";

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

  it("accepts a boolean boolean_value in the input schema", () => {
    const filterProps = query_collection.mcp.inputSchema.properties.filters.items.properties;
    const schema = JSON.stringify(filterProps.compare_value.properties.boolean_value);
    expect(schema).to.include('"boolean"');
    expect(schema).to.include('"true"');
  });

  it("sends boolean filters as a Firestore booleanValue", async () => {
    await query_collection.fn(
      {
        collection_path: "users",
        use_emulator: false,
        filters: [
          {
            field: "active",
            op: "EQUAL",
            compare_value: { boolean_value: "true" },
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
    expect(
      queryCollectionStub.firstCall.args[1].where.compositeFilter.filters[0].fieldFilter.value,
    ).to.deep.equal({ booleanValue: true });
    expect(
      queryCollectionStub.secondCall.args[1].where.compositeFilter.filters[0].fieldFilter.value,
    ).to.deep.equal({ booleanValue: false });
  });

  it("rejects a filter with more than one compare_value", async () => {
    let thrown: unknown;
    try {
      await query_collection.fn(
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
    } catch (e) {
      thrown = e;
    }

    expect(thrown).to.deep.equal({
      isError: true,
      content: [
        {
          type: "text",
          text: "Error: One and only one value may be specified per filters object.",
        },
      ],
    });
    expect(queryCollectionStub).to.not.have.been.called;
  });
});
