import { z } from "zod";
import { tool } from "../../tool";
import {
  deploy as coreDeploy,
  DeployOptions,
  TARGETS,
  VALID_DEPLOY_TARGETS,
} from "../../../deploy";
import { filterTargets } from "../../../filterTargets";
import { checkValidTargetFilters } from "../../../checkValidTargetFilters";
import { requireHostingSite } from "../../../requireHostingSite";
import { errNoDefaultSite } from "../../../getDefaultHostingSite";
import { FirebaseError } from "../../../error";
import * as experiments from "../../../experiments";
import { bold } from "colorette";
import { toContent } from "../../util";
import { jobTracker } from "../../util/jobs";

export const deploy = tool(
  "core",
  {
    name: "deploy",
    description:
      "Deploy resources to your Firebase project, based on the contents of firebase.json.",
    humanReadableDescription:
      "Deploy Firebase services and resources configured in firebase.json to your project.",
    inputSchema: z.object({
      only: z
        .string()
        .optional()
        .describe(
          `Comma-separated list of services to deploy. Valid targets are: ${VALID_DEPLOY_TARGETS.join(", ")}.`,
        ),
    }),
    annotations: {
      title: "Deploy Firebase Services",
      readOnlyHint: false,
    },
    _meta: {
      requiresAuth: true,
      requiresProject: true,
      ui: {
        resourceUri: "ui://core/deploy/mcp-app.html",
      },
    },
  },
  async ({ only }, ctx) => {
    const baseOptions = await ctx.host.resolveOptions();

    const options = {
      ...baseOptions,
      only: only ?? "",
      except: "",
      filteredTargets: [] as string[],
      project: ctx.projectId,
      projectId: ctx.projectId,
      rc: ctx.rc,
      config: ctx.config,
      nonInteractive: true,
    } as unknown as DeployOptions;

    // Run the same target resolution and validation as `firebase deploy` so a
    // call fails here instead of starting a job that deploys nothing.
    const targets = filterTargets(options, [...VALID_DEPLOY_TARGETS]);
    if (targets.includes("run")) {
      experiments.assertEnabled("directcloudrun", "deploy Cloud Run services");
    }
    await checkValidTargetFilters(options);
    if (targets.includes("hosting")) {
      try {
        await requireHostingSite(options);
      } catch (err: unknown) {
        if (
          err === errNoDefaultSite ||
          (err instanceof Error && err.message === errNoDefaultSite.message)
        ) {
          throw new FirebaseError(
            `Unable to deploy to Hosting as there is no Hosting site. Use ${bold(
              "firebase hosting:sites:create",
            )} to create a site.`,
          );
        }
        throw err;
      }
    }
    options.filteredTargets = targets;

    const jobId = Date.now().toString();
    jobTracker.createJob(jobId);

    options.onProgress = (progress: { phase: string; targets?: string[] }) => {
      type DeployPhase = "predeploy" | "prepare" | "deploy" | "release" | "postdeploy";
      const phaseNumbers: Record<DeployPhase, number> = {
        predeploy: 10,
        prepare: 30,
        deploy: 60,
        release: 80,
        postdeploy: 100,
      };
      const percentage = phaseNumbers[progress.phase as DeployPhase] || 0;
      jobTracker.updateJob(jobId, { progress: percentage });
      jobTracker.addLog(
        jobId,
        `Deploy [${progress.phase}]: Complete for targets ${(progress.targets || []).join(",")}`,
      );
    };

    // Run in background
    void (async () => {
      try {
        const res = await coreDeploy(targets as (keyof typeof TARGETS)[], options);
        jobTracker.updateJob(jobId, { status: "success", progress: 100, result: res });
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        jobTracker.updateJob(jobId, { status: "failed", error: message });
      }
    })();

    const contentRes = toContent(
      `Deployment started with Job ID: ${jobId}. Use deploy_status tool to track.`,
    );
    return {
      ...contentRes,
      structuredContent: { jobId, message: "Deployment started" },
    };
  },
);
