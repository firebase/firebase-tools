import { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { dump } from "js-yaml";
import * as experiments from "../experiments";
import { McpContext, ServerFeature } from "./types";
import {
  apphostingOrigin,
  authManagementOrigin,
  dataconnectOrigin,
  firestoreOrigin,
  messagingApiOrigin,
  functionsOrigin,
  remoteConfigApiOrigin,
  storageOrigin,
  crashlyticsApiOrigin,
  appDistributionOrigin,
  realtimeOrigin,
  developerKnowledgeOrigin,
} from "../api";
import { check } from "../ensureApiEnabled";
import { timeoutFallback } from "../timeout";

/**
 * Resolves the project root directory from the MCP context.
 */
export function getProjectDir(ctx: McpContext): string {
  return (
    ctx.config.projectDir || ctx.host.cachedProjectDir || ctx.host.startupRoot || process.cwd()
  );
}

/**
 * Converts data to a CallToolResult.
 */
export function toContent(
  data: unknown,
  options?: { format?: "json" | "yaml"; contentPrefix?: string; contentSuffix?: string },
): CallToolResult {
  if (typeof data === "string") return { content: [{ type: "text", text: data }] };

  let text = "";
  const format = options?.format || "yaml"; // use YAML because it's a little more prose-like for the LLM to parse
  switch (format) {
    case "json":
      text = JSON.stringify(data);
      break;
    case "yaml":
      text = dump(data);
      break;
  }
  const prefix = options?.contentPrefix || "";
  const suffix = options?.contentSuffix || "";
  const result: CallToolResult = {
    content: [{ type: "text", text: `${prefix}${text}${suffix}` }],
  };
  if (typeof data === "object" && data !== null && !Array.isArray(data)) {
    result.structuredContent = data as Record<string, unknown>;
  }
  return result;
}

/**
 * Conditionally adds MCP App metadata (_meta.ui.resourceUri) to a CallToolResult.
 */
export function applyAppMeta(
  result: CallToolResult,
  resourceUri: string,
): CallToolResult & { _meta?: { ui?: { resourceUri: string } } } {
  if (experiments.isEnabled("mcpapps")) {
    return {
      ...result,
      _meta: {
        ...result._meta,
        ui: {
          resourceUri,
        },
      },
    };
  }
  return result;
}

/**
 * Returns an error message to the user.
 */
export function mcpError(message: Error | string | unknown, code?: string): CallToolResult {
  let errorMessage = "unknown error";
  if (message instanceof Error) {
    errorMessage = message.message;
  }
  if (typeof message === "string") {
    errorMessage = message;
  }
  return {
    isError: true,
    content: [{ type: "text", text: `Error: ${code ? `${code}: ` : ""}${errorMessage}` }],
  };
}

/*
 * Wraps a throwing function with a safe conversion to mcpError.
 */

const SERVER_FEATURE_APIS: Record<ServerFeature, string> = {
  core: "",
  firestore: firestoreOrigin(),
  storage: storageOrigin(),
  dataconnect: dataconnectOrigin(),
  auth: authManagementOrigin(),
  messaging: messagingApiOrigin(),
  functions: functionsOrigin(),
  remoteconfig: remoteConfigApiOrigin(),
  crashlytics: crashlyticsApiOrigin(),
  apptesting: appDistributionOrigin(),
  apphosting: apphostingOrigin(),
  database: realtimeOrigin(),
  developerknowledge: developerKnowledgeOrigin(),
};

const DETECTED_API_FEATURES: Record<ServerFeature, boolean | undefined> = {
  core: undefined,
  firestore: undefined,
  storage: undefined,
  dataconnect: undefined,
  auth: undefined,
  messaging: undefined,
  functions: undefined,
  remoteconfig: undefined,
  crashlytics: undefined,
  apptesting: undefined,
  apphosting: undefined,
  database: undefined,
  developerknowledge: undefined,
};

// List of features for which we want to skip the integration check
const featureSkipServerCheck = new Set<ServerFeature>(["crashlytics"]);

/**
 * Detects whether an MCP feature is active in the current project root. Relies first on
 * `firebase.json` configuration, but falls back to API checks.
 */
export async function checkFeatureActive(
  feature: ServerFeature,
  projectId?: string,
  options?: any,
): Promise<boolean> {
  // TODO(visum) Replace this short term hack with a public API to verify integration
  // before showing tools.
  // If the feature is a part of skip check, feature is active always!
  if (featureSkipServerCheck.has(feature)) return true;
  // if the feature is configured in firebase.json, it's active
  if (feature in (options?.config?.data || {})) return true;

  if (DETECTED_API_FEATURES[feature] !== undefined) return DETECTED_API_FEATURES[feature]!;

  if (projectId) {
    // if the feature's api is active in the project, it's active
    try {
      const isActive = await timeoutFallback(
        check(projectId, SERVER_FEATURE_APIS[feature], "", true),
        true,
        3000,
      );
      DETECTED_API_FEATURES[feature] = isActive;
      return isActive;
    } catch (e) {
      // If the API check fails (e.g. network error), it's safer to assume the feature is active.
      DETECTED_API_FEATURES[feature] = true;
      return true;
    }
  }
  DETECTED_API_FEATURES[feature] = false;
  return false;
}

// Helper function to process a single schema node (could be a property schema, items schema, etc.)
// Returns the cleaned schema, or null if the schema becomes invalid and should be removed according to the rules.
// The isRoot parameter is true only for the top-level schema object.
function deepClean(obj: any, isRootLevel = false): any {
  if (typeof obj !== "object" || obj === null) {
    return obj; // Not a schema object or null, return as is
  }

  // Create a shallow copy to modify
  const cleanedObj = { ...obj };

  // Rule 1: Remove $schema (applies to any level, but typically at root)
  if (Object.prototype.hasOwnProperty.call(cleanedObj, "$schema")) {
    delete cleanedObj.$schema;
  }

  // Remove additionalProperties
  if (Object.prototype.hasOwnProperty.call(cleanedObj, "additionalProperties")) {
    delete cleanedObj.additionalProperties;
  }

  // Rule 2 & 3: Handle 'type' for "array" (only at root) and "null" (always)
  if (Object.prototype.hasOwnProperty.call(cleanedObj, "type")) {
    const currentType = cleanedObj.type;
    if (Array.isArray(currentType)) {
      let filteredTypes = currentType.filter((t: string) => t !== "null");
      if (isRootLevel) {
        filteredTypes = filteredTypes.filter((t: string) => t !== "array");
      }

      if (filteredTypes.length === 0) {
        return null; // Invalid: became typeless or only contained disallowed types
      } else if (filteredTypes.length === 1) {
        cleanedObj.type = filteredTypes[0]; // Simplify to single type
      } else {
        // Convert to anyOf
        delete cleanedObj.type; // Remove the original 'type' array
        cleanedObj.anyOf = filteredTypes
          .map((t: string) => {
            // Each item in anyOf is a schema, so it needs to be an object with a 'type'
            // These sub-schemas are not root level.
            return deepClean({ type: t }, false);
          })
          .filter((subSchema: any) => subSchema !== null); // Filter out any nulls from deepClean

        if (cleanedObj.anyOf.length === 0) {
          return null; // All types in the array led to invalid sub-schemas
        }
        if (cleanedObj.anyOf.length === 1) {
          // If after cleaning, only one valid type remains in anyOf, simplify it
          const singleSchema = cleanedObj.anyOf[0];
          delete cleanedObj.anyOf;
          // Merge the single schema's properties into cleanedObj
          // Most commonly, this will just be setting cleanedObj.type = singleSchema.type
          Object.assign(cleanedObj, singleSchema);
        }
      }
    } else if (typeof currentType === "string") {
      if (currentType === "null") {
        return null; // Invalid: type is "null"
      }
      if (isRootLevel && currentType === "array") {
        return null; // Invalid: top-level type is "array"
      }
      // If not root level, "array" as a string type is allowed.
    }
  }

  // Recursively clean 'properties'
  if (
    Object.prototype.hasOwnProperty.call(cleanedObj, "properties") &&
    typeof cleanedObj.properties === "object" &&
    cleanedObj.properties !== null
  ) {
    const newProperties: Record<string, any> = {};
    for (const key in cleanedObj.properties) {
      if (Object.prototype.hasOwnProperty.call(cleanedObj.properties, key)) {
        // Properties are never root level in this recursive call
        const cleanedPropertySchema = deepClean(cleanedObj.properties[key], false);
        if (cleanedPropertySchema !== null) {
          // Only add valid properties
          newProperties[key] = cleanedPropertySchema;
        }
      }
    }
    if (Object.keys(newProperties).length === 0) {
      delete cleanedObj.properties; // Remove 'properties' key if it becomes empty
    } else {
      cleanedObj.properties = newProperties;
    }
  }

  // Recursively clean 'items'
  if (
    Object.prototype.hasOwnProperty.call(cleanedObj, "items") &&
    typeof cleanedObj.items === "object" &&
    cleanedObj.items !== null
  ) {
    // 'items' schema is never root level in this recursive call
    const cleanedItemsSchema = deepClean(cleanedObj.items, false);
    if (cleanedItemsSchema === null) {
      delete cleanedObj.items; // Items schema became invalid
    } else {
      cleanedObj.items = cleanedItemsSchema;
    }
  }

  // Recursively clean definitions (e.g., in $defs or definitions)
  const defKeywords = ["$defs", "definitions"];
  for (const keyword of defKeywords) {
    if (
      Object.prototype.hasOwnProperty.call(cleanedObj, keyword) &&
      typeof cleanedObj[keyword] === "object" &&
      cleanedObj[keyword] !== null
    ) {
      const newDefs: Record<string, any> = {};
      for (const defKey in cleanedObj[keyword]) {
        if (Object.prototype.hasOwnProperty.call(cleanedObj[keyword], defKey)) {
          // Definitions are never root level in this recursive call
          const cleanedDef = deepClean(cleanedObj[keyword][defKey], false);
          if (cleanedDef !== null) {
            newDefs[defKey] = cleanedDef;
          }
        }
      }
      if (Object.keys(newDefs).length === 0) {
        delete cleanedObj[keyword];
      } else {
        cleanedObj[keyword] = newDefs;
      }
    }
  }

  // Recursively clean schema arrays like anyOf, allOf, oneOf
  const schemaArrayKeywords = ["anyOf", "allOf", "oneOf"];
  for (const keyword of schemaArrayKeywords) {
    if (
      Object.prototype.hasOwnProperty.call(cleanedObj, keyword) &&
      Array.isArray(cleanedObj[keyword])
    ) {
      const newSchemaArray = cleanedObj[keyword]
        // Sub-schemas in anyOf etc. are not root level in this recursive call
        .map((subSchema: any) => deepClean(subSchema, false))
        .filter((subSchema: any) => subSchema !== null); // Filter out invalid subSchemas

      if (newSchemaArray.length === 0) {
        delete cleanedObj[keyword]; // Remove key if array becomes empty
      } else {
        cleanedObj[keyword] = newSchemaArray;
      }
    }
  }
  return cleanedObj;
}

/** Takes a zodToJsonSchema output and cleans it up to be more compatible with LLM limitations. */
export function cleanSchema(schema: Record<string, any>): Record<string, any> {
  // Initial check for top-level array type before deep cleaning
  if (schema && Object.prototype.hasOwnProperty.call(schema, "type")) {
    const topLevelType = schema.type;
    if (topLevelType === "array") {
      return {};
    }
    if (Array.isArray(topLevelType)) {
      const filteredRootTypes = topLevelType.filter((t) => t !== "null" && t !== "array");
      if (filteredRootTypes.length === 0 && topLevelType.includes("array")) {
        // e.g. type: ["array"] or type: ["array", "null"]
        return {};
      }
    }
  }

  const result = deepClean(schema, true); // Pass true for isRootLevel
  return result === null ? {} : result;
}
