import { z } from "zod";
import { tool } from "../../tool";
import { toContent } from "../../util";
import { DEFAULT_RULES_FILENAME as DEFAULT_DATABASE_RULES_FILE } from "../../../init/features/database";
import { DEFAULT_RULES_FILE as DEFAULT_FIRESTORE_RULES_FILE } from "../../../init/features/firestore/rules";
import { DEFAULT_INDEXES_FILE as DEFAULT_FIRESTORE_INDEXES_FILE } from "../../../init/features/firestore/indexes";
import { DEFAULT_RULES_FILE as DEFAULT_STORAGE_RULES_FILE } from "../../../init/features/storage";
import { actuate, Setup, SetupInfo } from "../../../init/index";
import { freeTrialTermsLink } from "../../../dataconnect/freeTrial";
import { FirebaseError } from "../../../error";
import {
  parseAppId,
  validateProjectNumberMatch,
  validateAppExists,
} from "../../../init/features/ailogic/utils";
import { getFirebaseProject } from "../../../management/projects";
import { FDC_DEFAULT_REGION } from "../../../init/features/dataconnect";

export const init = tool(
  "core",
  {
    name: "init",
    description:
      "Use this to initialize selected Firebase services in the workspace (Cloud Firestore database, Firebase SQL Connect, Firebase Realtime Database, Firebase AI Logic). All services are optional; specify only the products you want to set up. " +
      "You can initialize new features into an existing project directory, but re-initializing an existing feature may overwrite configuration. " +
      "To deploy the initialized features, run the `firebase deploy` command after `firebase_init` tool.",
    humanReadableDescription:
      "Initialize and configure Firebase services in your local project workspace.",
    inputSchema: z.object({
      features: z.object({
        database: z
          .object({
            rules_filename: z
              .string()
              .optional()
              .default(DEFAULT_DATABASE_RULES_FILE)
              .describe("The file to use for Realtime Database Security Rules."),
            rules: z
              .string()
              .optional()
              .describe(
                "The security rules to use for Realtime Database Security Rules. Existing rules files are preserved unless rules are explicitly provided.",
              ),
          })
          .optional()
          .describe(
            "Provide this object to initialize Firebase Realtime Database in this project directory.",
          ),
        firestore: z
          .object({
            database_id: z
              .string()
              .optional()
              .default("(default)")
              .describe("The database ID to use for Firestore."),
            location_id: z
              .string()
              .optional()
              .default("nam5")
              .describe("The Google Cloud region ID to set up the Firestore database."),
            rules_filename: z
              .string()
              .optional()
              .default(DEFAULT_FIRESTORE_RULES_FILE)
              .describe("The file to use for Firestore Security Rules."),
            rules: z
              .string()
              .optional()
              .describe(
                "The security rules to use for Firestore Security Rules. Defaults to open rules that expire in 30 days when creating a new file; existing rules files are preserved unless rules are explicitly provided.",
              ),
          })
          .optional()
          .describe("Provide this object to initialize Cloud Firestore in this project directory."),
        dataconnect: z
          .object({
            service_id: z
              .string()
              .optional()
              .describe(
                "The Firebase SQL Connect service ID to initialize. Default to match the current folder name.",
              ),
            location_id: z
              .string()
              .optional()
              .default(FDC_DEFAULT_REGION)
              .describe("The Google Cloud region ID to set up the Firebase SQL Connect service."),
            cloudsql_instance_id: z
              .string()
              .optional()
              .describe(
                "The Cloud SQL instance ID to use in the Firebase SQL Connect service. By default, use <serviceId>-fdc. " +
                  "\nSet `provision_cloudsql` to true to start Cloud SQL provisioning.",
              ),
            cloudsql_database: z
              .string()
              .optional()
              .default("fdcdb")
              .describe("The Postgres database ID to use in the Firebase SQL Connect service."),
            provision_cloudsql: z
              .boolean()
              .optional()
              .default(false)
              .describe(
                "If true, provision the Cloud SQL instance if `cloudsql_instance_id` does not exist already. " +
                  `\nThe first Cloud SQL instance in the project will use the SQL Connect no-cost trial. See its terms of service: ${freeTrialTermsLink()}.`,
              ),
          })
          .optional()
          .describe(
            "Provide this object to initialize Firebase SQL Connect with Cloud SQL Postgres in this project directory.\n" +
              "It installs SQL Connect Generated SDKs in all detected apps in the folder.",
          ),
        storage: z
          .object({
            rules_filename: z
              .string()
              .optional()
              .default(DEFAULT_STORAGE_RULES_FILE)
              .describe("The file to use for Firebase Storage Security Rules."),
            rules: z
              .string()
              .optional()
              .describe(
                "The security rules to use for Firebase Storage Security Rules. Defaults to closed rules that deny all access when creating a new file; existing rules files are preserved unless rules are explicitly provided.",
              ),
          })
          .optional()
          .describe(
            "Provide this object to initialize Firebase Storage in this project directory.",
          ),
        ailogic: z
          .object({
            app_id: z
              .string()
              .describe(
                "Firebase app ID (format: 1:PROJECT_NUMBER:PLATFORM:APP_ID). Must be an existing app in your Firebase project.",
              ),
          })
          .optional()
          .describe("Enable Firebase AI Logic feature for existing app"),
        hosting: z
          .object({
            site_id: z
              .string()
              .optional()
              .describe(
                "The ID of the hosting site to configure. If omitted and there is a default hosting site, that will be used.",
              ),
            public_directory: z
              .string()
              .optional()
              .default("public")
              .describe(
                "The directory containing public files that will be served. If using a build tool, this likely should be the output directory of that tool.",
              ),
            single_page_app: z
              .boolean()
              .optional()
              .default(false)
              .describe("Configure as a single-page app."),
          })
          .optional()
          .describe(
            "Provide this object to initialize Firebase Hosting in this project directory.",
          ),
        auth: z
          .object({
            providers: z.object({
              emailPassword: z
                .boolean()
                .optional()
                .describe("Enable Email/Password authentication."),
              anonymous: z.boolean().optional().describe("Enable Anonymous authentication."),
              googleSignIn: z
                .object({
                  oAuthBrandDisplayName: z
                    .string()
                    .describe("The display name for the OAuth brand."),
                  supportEmail: z.string().describe("The support email for the OAuth brand."),
                })
                .optional()
                .describe("Configure Google Sign-In."),
            }),
          })
          .optional()
          .describe("Provide this object to initialize Firebase Authentication."),
      }),
    }),
    annotations: {
      title: "Initialize Firebase Products",
      readOnlyHint: false,
      idempotentHint: true,
    },
    _meta: {
      requiresProject: false, // Can start from scratch.
      requiresAuth: false, // Will throw error if the specific feature needs it.
      ui: {
        resourceUri: "ui://core/init/mcp-app.html",
      },
    },
  },
  async ({ features }, { projectId, config, rc }) => {
    const featuresList: string[] = [];
    const featureInfo: SetupInfo = {};
    if (features.database) {
      const existingDatabase = !Array.isArray(config?.src?.database)
        ? config?.src?.database
        : undefined;
      const rulesFilename =
        features.database.rules_filename || existingDatabase?.rules || DEFAULT_DATABASE_RULES_FILE;
      const hasExplicitRules = Boolean(features.database.rules?.trim());
      featuresList.push("database");
      featureInfo.database = {
        rulesFilename,
        rules: features.database.rules || "",
        writeRules: hasExplicitRules || !config.projectFileExists(rulesFilename),
      };
    }
    if (features.firestore) {
      const existingFirestore = !Array.isArray(config?.src?.firestore)
        ? config?.src?.firestore
        : undefined;
      const rulesFilename =
        features.firestore.rules_filename ||
        existingFirestore?.rules ||
        DEFAULT_FIRESTORE_RULES_FILE;
      const indexesFilename = existingFirestore?.indexes || DEFAULT_FIRESTORE_INDEXES_FILE;
      const hasExplicitRules = Boolean(features.firestore.rules?.trim());
      featuresList.push("firestore");
      featureInfo.firestore = {
        databaseId: features.firestore.database_id,
        locationId: features.firestore.location_id,
        rulesFilename,
        rules: features.firestore.rules || "",
        writeRules: hasExplicitRules || !config.projectFileExists(rulesFilename),
        indexesFilename,
        indexes: "",
        writeIndexes: !config.projectFileExists(indexesFilename),
      };
    }
    if (features.storage) {
      const existingStorage = !Array.isArray(config?.src?.storage)
        ? config?.src?.storage
        : undefined;
      const rulesFilename =
        features.storage.rules_filename || existingStorage?.rules || DEFAULT_STORAGE_RULES_FILE;
      const hasExplicitRules = Boolean(features.storage.rules?.trim());
      featuresList.push("storage");
      featureInfo.storage = {
        rulesFilename,
        rules: features.storage.rules || "",
        writeRules: hasExplicitRules || !config.projectFileExists(rulesFilename),
      };
    }
    if (features.dataconnect) {
      featuresList.push("dataconnect");
      featureInfo.dataconnectSource = "mcp_init";
      featureInfo.dataconnect = {
        flow: "",
        appDescription: "",
        serviceId: features.dataconnect.service_id || "",
        locationId: features.dataconnect.location_id || "",
        cloudSqlInstanceId: features.dataconnect.cloudsql_instance_id || "",
        cloudSqlDatabase: features.dataconnect.cloudsql_database || "",
        shouldProvisionCSQL: !!features.dataconnect.provision_cloudsql,
      };
      featureInfo.dataconnectSdk = {
        // Add FDC generated SDKs to all apps detected.
        apps: [],
      };
    }
    if (features.ailogic) {
      // AI Logic requires a project
      if (!projectId) {
        throw new FirebaseError(
          "AI Logic feature requires a Firebase project. Please specify a project ID.",
          { exit: 1 },
        );
      }

      // Validate AI Logic app for MCP flow
      const appInfo = parseAppId(features.ailogic.app_id);
      const projectInfo = await getFirebaseProject(projectId);
      validateProjectNumberMatch(appInfo, projectInfo);
      const appData = await validateAppExists(appInfo, projectId);

      featuresList.push("ailogic");
      featureInfo.ailogic = {
        appId: features.ailogic.app_id,
        displayName: appData.displayName,
      };
    }
    if (features.hosting) {
      featuresList.push("hosting");
      featureInfo.hosting = {
        newSiteId: features.hosting.site_id,
        public: features.hosting.public_directory,
        spa: features.hosting.single_page_app,
      };
    }
    if (features.auth) {
      featuresList.push("auth");
      featureInfo.auth = {
        providers: {
          anonymous: features.auth.providers.anonymous,
          emailPassword: features.auth.providers.emailPassword,
          googleSignIn: features.auth.providers.googleSignIn,
        },
      };
    }
    const setup: Setup = {
      config: config?.src,
      rcfile: rc?.data,
      projectId: projectId,
      features: [...featuresList],
      featureInfo: featureInfo,
      instructions: [],
    };
    // Set force to true to avoid prompting the user for confirmation.
    await actuate(setup, config, { force: true });
    config.writeProjectFile("firebase.json", setup.config);
    config.writeProjectFile(".firebaserc", setup.rcfile);

    if (featureInfo.dataconnectSdk && !featureInfo.dataconnectSdk.apps.length) {
      setup.instructions.push(
        `No app is found in the current folder. We recommend you create an app (web, ios, android) first, then re-run the 'firebase_init' MCP tool with the same input without app_description to add SQL Connect SDKs to your apps.
  Consider popular commands like 'npx create-react-app my-app', 'npx create-next-app my-app', 'flutter create my-app', etc`,
      );
    }
    return toContent(
      `Successfully setup those features: ${featuresList.join(", ")}

To get started:

- ${setup.instructions.join("\n\n- ")}
`,
    );
  },
);
