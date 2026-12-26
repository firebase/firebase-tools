import { z } from "zod";
import { Client } from "../../../apiv2";
import { tool } from "../../tool";
import { mcpError, toContent } from "../../util";
import { getLatestRulesetName, getRulesetContent, listAllReleases } from "../../../gcp/rules";
import { getDefaultDatabaseInstance } from "../../../getDefaultDatabaseInstance";
import { getDatabaseInstanceDetails } from "../../../management/database";
import { streamToString } from "../../../streamUtils";

export const get_security_rules = tool(
  "core",
  {
    name: "get_security_rules",
    description:
      "Use this to retrieve the security rules for a specified Firebase service. " +
      "If there are multiple instances of that service in the product, the rules for the default instance are returned.",
    humanReadableDescription:
      "Retrieve the active security rules for Firestore, Storage, or Realtime Database.",
    inputSchema: z.object({
      type: z.enum(["firestore", "rtdb", "storage"]).describe("The service to get rules for."),
      // TODO: Add a resourceID argument that lets you choose non default buckets/dbs.
    }),
    annotations: {
      title: "Get Firebase Rules",
      readOnlyHint: true,
    },
    _meta: {
      requiresProject: true,
      requiresAuth: true,
    },
  },
  async ({ type }, { projectId }) => {
    if (type === "rtdb") {
      const instance = await getDefaultDatabaseInstance(projectId);
      if (instance === "") {
        return mcpError(`No default RTDB instance found for project ${projectId}`);
      }
      const { databaseUrl } = await getDatabaseInstanceDetails(projectId, instance);
      const client = new Client({ urlPrefix: databaseUrl });
      const response = await client.request<void, NodeJS.ReadableStream>({
        method: "GET",
        path: "/.settings/rules.json",
        responseType: "stream",
        resolveOnHTTPError: true,
      });
      if (response.status !== 200) {
        return mcpError(`Failed to fetch current rules. Code: ${response.status}`);
      }

      const rules = await streamToString(response.body);
      return toContent(rules);
    }

    const serviceInfo = {
      firestore: { productName: "Firestore", releaseName: "cloud.firestore" },
      storage: { productName: "Storage", releaseName: "firebase.storage" },
    };
    const { productName, releaseName } = serviceInfo[type];

    const releases = await listAllReleases(projectId);
    const rulesetName = await getLatestRulesetName(projectId, releaseName, releases);
    if (!rulesetName)
      return mcpError(`No active ${productName} rules were found in project '${projectId}'`);
    const rules = await getRulesetContent(rulesetName);
    return toContent(rules?.[0].content ?? "Ruleset contains no rules files.");
  },
);
