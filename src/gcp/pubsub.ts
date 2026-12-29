import { Client } from "../apiv2";
import { pubsubOrigin } from "../api";
import { FirebaseError } from "../error";
import * as proto from "./proto";

const API_VERSION = "v1";

const client = new Client({
  urlPrefix: pubsubOrigin(),
  auth: true,
  apiVersion: API_VERSION,
});

export type Encoding = "JSON" | "BINARY";

export interface MessageStoragePolicy {
  allowedPersistenceRegions: string[];
}

export interface SchemaSettings {
  schema: string;
  encoding: Encoding;
}

export type ListTopicsResponse = {
  topics: Topic[];
};

export interface Topic {
  name: string;
  labels?: Record<string, string>;
  messageStoragePolicy?: MessageStoragePolicy;
  kmsKeyName?: string;
  schemaSettings?: SchemaSettings;
  messageRetentionDuration?: proto.Duration;
}

/**
 * Creates a Topic resource.
 */
export async function createTopic(topic: Topic): Promise<Topic> {
  const result = await client.put<Topic, Topic>(topic.name, topic);
  return result.body;
}

/**
 * Deletes a Topic resource.
 */
export async function deleteTopic(name: string): Promise<void> {
  await client.delete(name);
}

/**
 * Lists the Topics for a specific project.
 */
export async function listTopics(projectId: string): Promise<ListTopicsResponse> {
  try {
    const res = await client.get<ListTopicsResponse>("/projects/" + projectId + "/topics");
    return res.body;
  } catch (err: any) {
    throw new FirebaseError(`Failed to list pub/sub topics for ${projectId}`, {
      original: err,
      status: err instanceof FirebaseError ? err.status : undefined,
    });
  }
}

// NOTE: We currently don't need or have specFromTopic.
// backend.ExistingBackend infers actual topics by the fact that it sees a function
// with a scheduled annotation. This may not be good enough when we're
// using Run, because we'll have to to query multiple resources (e.g. triggers)
// Were we to get a standalone Topic, we wouldn't have any idea how to set the
// "target service" since that is part of the subscription.
