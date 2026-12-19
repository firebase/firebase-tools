import * as backend from "../backend";
import * as iam from "../../../gcp/iam";
import * as events from "../../../functions/events";
import * as build from "../build";
import { AuthBlockingService } from "./auth";
import {
  obtainStorageBindings,
  ensureStorageTriggerRegion,
  getDefaultRegion as ensureStorageDefaultRegion,
} from "./storage";
import { ensureFirebaseAlertsTriggerRegion } from "./firebaseAlerts";
import {
  ensureDatabaseTriggerRegion,
  getDefaultRegion as ensureDatabaseDefaultRegion,
} from "./database";
import { ensureRemoteConfigTriggerRegion } from "./remoteConfig";
import { ensureTestLabTriggerRegion } from "./testLab";
import {
  ensureFirestoreTriggerRegion,
  getDefaultRegion as ensureFirestoreDefaultRegion,
} from "./firestore";
import {
  ensureDataConnectTriggerRegion,
  getDefaultRegion as ensureDataConnectDefaultRegion,
} from "./dataconnect";
import { AILogicService } from "./ailogic";
import { ensureAuthEventarcTriggerRegion } from "./authEventarc";

/** A standard void No Op */
export const noop = (): Promise<void> => Promise.resolve();

/** A synchronous No Op, for hooks such as validateTrigger that return void */
export const syncNoop = (): void => undefined;

/** A No Op that's useful for Services that don't have specific bindings but should still try to set default bindings */
export const noopProjectBindings = (): Promise<Array<iam.Binding>> => Promise.resolve([]);

/** The default region for global triggers. */
export const DEFAULT_GLOBAL_TRIGGER_REGION = "us-east1";

/** The fallback region to deploy new functions from. */
export const FALLBACK_DEPLOYMENT_REGION = "us-central1";

/** A name of a service */
export type Name =
  | "noop"
  | "pubsub"
  | "storage"
  | "firebasealerts"
  | "authblocking"
  | "database"
  | "remoteconfig"
  | "testlab"
  | "firestore"
  | "dataconnect"
  | "ailogic"
  | "autheventarc"
  | "eventarc";

/** A service interface for the underlying GCP event services */
export interface Service {
  readonly name: Name;
  readonly api: string;

  // dispatch functions
  requiredProjectBindings?: (projectNumber: string) => Promise<Array<iam.Binding>>;
  ensureTriggerRegion: (ep: backend.Endpoint & backend.EventTriggered) => Promise<void>;
  validateTrigger: (ep: backend.Endpoint, want: backend.Backend) => void;
  registerTrigger: (ep: backend.Endpoint) => Promise<void>;
  unregisterTrigger: (ep: backend.Endpoint) => Promise<void>;

  getDefaultRegion: (endpoint: build.Endpoint) => Promise<string>;
}

/** A noop service object, useful for v1 events */
const noOpService: Service = {
  name: "noop",
  api: "",
  ensureTriggerRegion: noop,
  validateTrigger: syncNoop,
  registerTrigger: noop,
  unregisterTrigger: noop,
  getDefaultRegion: () => Promise.resolve(FALLBACK_DEPLOYMENT_REGION),
};

/** A pubsub service object */
const pubSubService: Service = {
  name: "pubsub",
  api: "pubsub.googleapis.com",
  requiredProjectBindings: noopProjectBindings,
  ensureTriggerRegion: noop,
  validateTrigger: syncNoop,
  registerTrigger: noop,
  unregisterTrigger: noop,
  getDefaultRegion: () => Promise.resolve(DEFAULT_GLOBAL_TRIGGER_REGION),
};

/** A storage service object */
const storageService: Service = {
  name: "storage",
  api: "storage.googleapis.com",
  requiredProjectBindings: obtainStorageBindings,
  ensureTriggerRegion: ensureStorageTriggerRegion,
  validateTrigger: syncNoop,
  registerTrigger: noop,
  unregisterTrigger: noop,
  getDefaultRegion: ensureStorageDefaultRegion,
};

/** A firebase alerts service object */
const firebaseAlertsService: Service = {
  name: "firebasealerts",
  api: "firebasealerts.googleapis.com",
  requiredProjectBindings: noopProjectBindings,
  ensureTriggerRegion: ensureFirebaseAlertsTriggerRegion,
  validateTrigger: syncNoop,
  registerTrigger: noop,
  unregisterTrigger: noop,
  getDefaultRegion: () => Promise.resolve(DEFAULT_GLOBAL_TRIGGER_REGION),
};

/** A auth blocking service object */
const authBlockingService = new AuthBlockingService();
const aiLogicService = new AILogicService();

/** A database service object */
const databaseService: Service = {
  name: "database",
  api: "firebasedatabase.googleapis.com",
  requiredProjectBindings: noopProjectBindings,
  ensureTriggerRegion: ensureDatabaseTriggerRegion,
  validateTrigger: syncNoop,
  registerTrigger: noop,
  unregisterTrigger: noop,
  getDefaultRegion: ensureDatabaseDefaultRegion,
};

/** A remote config service object */
const remoteConfigService: Service = {
  name: "remoteconfig",
  api: "firebaseremoteconfig.googleapis.com",
  requiredProjectBindings: noopProjectBindings,
  ensureTriggerRegion: ensureRemoteConfigTriggerRegion,
  validateTrigger: syncNoop,
  registerTrigger: noop,
  unregisterTrigger: noop,
  getDefaultRegion: () => Promise.resolve(DEFAULT_GLOBAL_TRIGGER_REGION),
};

/** A test lab service object */
const testLabService: Service = {
  name: "testlab",
  api: "testing.googleapis.com",
  requiredProjectBindings: noopProjectBindings,
  ensureTriggerRegion: ensureTestLabTriggerRegion,
  validateTrigger: syncNoop,
  registerTrigger: noop,
  unregisterTrigger: noop,
  getDefaultRegion: () => Promise.resolve(DEFAULT_GLOBAL_TRIGGER_REGION),
};

/** A firestore service object */
const firestoreService: Service = {
  name: "firestore",
  api: "firestore.googleapis.com",
  requiredProjectBindings: noopProjectBindings,
  ensureTriggerRegion: ensureFirestoreTriggerRegion,
  validateTrigger: syncNoop,
  registerTrigger: noop,
  unregisterTrigger: noop,
  getDefaultRegion: ensureFirestoreDefaultRegion,
};

/** A Firebase SQL Connect service object */
const dataconnectService: Service = {
  name: "dataconnect",
  api: "firebasedataconnect.googleapis.com",
  requiredProjectBindings: noopProjectBindings,
  ensureTriggerRegion: ensureDataConnectTriggerRegion,
  validateTrigger: syncNoop,
  registerTrigger: noop,
  unregisterTrigger: noop,
  getDefaultRegion: ensureDataConnectDefaultRegion,
};

/** A Firebase Auth Eventarc service object */
const authEventarcService: Service = {
  name: "autheventarc",
  api: "eventarc.googleapis.com",
  requiredProjectBindings: noopProjectBindings,
  ensureTriggerRegion: ensureAuthEventarcTriggerRegion,
  validateTrigger: syncNoop,
  registerTrigger: noop,
  unregisterTrigger: noop,
  getDefaultRegion: () => Promise.resolve(DEFAULT_GLOBAL_TRIGGER_REGION),
};

/** A generic Eventarc service object for custom event triggers */
const eventarcService: Service = {
  name: "eventarc",
  api: "eventarc.googleapis.com",
  requiredProjectBindings: noopProjectBindings,
  ensureTriggerRegion: noop,
  validateTrigger: syncNoop,
  registerTrigger: noop,
  unregisterTrigger: noop,
  getDefaultRegion: () => Promise.resolve(FALLBACK_DEPLOYMENT_REGION),
};

/** Mapping from event type string to service object */
// TODO: See if there's a way to deduplicate these consts while still ensuring type safety and exhaustion
const EVENT_SERVICE_MAPPING: Record<events.Event, Service> = {
  "google.cloud.pubsub.topic.v1.messagePublished": pubSubService,
  "google.cloud.storage.object.v1.finalized": storageService,
  "google.cloud.storage.object.v1.archived": storageService,
  "google.cloud.storage.object.v1.deleted": storageService,
  "google.cloud.storage.object.v1.metadataUpdated": storageService,
  "google.firebase.firebasealerts.alerts.v1.published": firebaseAlertsService,
  "providers/cloud.auth/eventTypes/user.beforeCreate": authBlockingService,
  "providers/cloud.auth/eventTypes/user.beforeSignIn": authBlockingService,
  "providers/cloud.auth/eventTypes/user.beforeSendEmail": authBlockingService,
  "providers/cloud.auth/eventTypes/user.beforeSendSms": authBlockingService,
  "google.firebase.database.ref.v1.written": databaseService,
  "google.firebase.database.ref.v1.created": databaseService,
  "google.firebase.database.ref.v1.updated": databaseService,
  "google.firebase.database.ref.v1.deleted": databaseService,
  "google.firebase.remoteconfig.remoteConfig.v1.updated": remoteConfigService,
  "google.firebase.testlab.testMatrix.v1.completed": testLabService,
  "google.cloud.firestore.document.v1.written": firestoreService,
  "google.cloud.firestore.document.v1.created": firestoreService,
  "google.cloud.firestore.document.v1.updated": firestoreService,
  "google.cloud.firestore.document.v1.deleted": firestoreService,
  "google.cloud.firestore.document.v1.written.withAuthContext": firestoreService,
  "google.cloud.firestore.document.v1.created.withAuthContext": firestoreService,
  "google.cloud.firestore.document.v1.updated.withAuthContext": firestoreService,
  "google.cloud.firestore.document.v1.deleted.withAuthContext": firestoreService,
  "google.firebase.dataconnect.connector.v1.mutationExecuted": dataconnectService,
  "google.firebase.ailogic.v1.beforeGenerate": aiLogicService,
  "google.firebase.ailogic.v1.afterGenerate": aiLogicService,
  "google.firebase.auth.user.v2.created": authEventarcService,
  "google.firebase.auth.user.v2.deleted": authEventarcService,
};

export function serviceForEndpoint(endpoint: backend.Endpoint | build.Endpoint): Service {
  let eventType: string | undefined;
  if ("eventTrigger" in endpoint && endpoint.eventTrigger?.eventType) {
    eventType = endpoint.eventTrigger.eventType;
  } else if ("blockingTrigger" in endpoint && endpoint.blockingTrigger?.eventType) {
    eventType = endpoint.blockingTrigger.eventType;
  }

  if (eventType && Object.prototype.hasOwnProperty.call(EVENT_SERVICE_MAPPING, eventType)) {
    return EVENT_SERVICE_MAPPING[eventType as events.Event];
  }

  if (
    "eventTrigger" in endpoint &&
    endpoint.eventTrigger &&
    (endpoint.eventTrigger.channel || endpoint.platform !== "gcfv1")
  ) {
    return eventarcService;
  }

  return noOpService;
}
