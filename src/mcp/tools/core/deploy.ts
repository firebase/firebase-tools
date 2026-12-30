import { z } from "zod";
import { tool } from "../../tool";
import {
  deploy as coreDeploy,
  DeployOptions,
  TARGETS,
  VALID_DEPLOY_TARGETS,
} from "../../../deploy";
import { checkValidTargetFilters } from "../../../checkValidTargetFilters";
import { FirebaseError, getErrMsg } from "../../../error";
import * as experiments from "../../../experiments";
import { filterTargets } from "../../../filterTargets";
import { errNoDefaultSite } from "../../../getDefaultHostingSite";
import { ensureApiEnabled } from "../../../hosting/api";
import { requireHostingSite } from "../../../requireHostingSite";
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
          `Comma-separated list of services to deploy (some targets support colon filters, e.g. 'firestore:rules'). Valid targets are: ${VALID_DEPLOY_TARGETS.join(", ")}.`,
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
    const normalizedOnly = only
      ? only
          .split(",")
          .map((p) => p.trim())
          .filter(Boolean)
          .join(",")
      : "";
    if (only && !normalizedOnly) {
      throw new FirebaseError(
        "`only` does not contain any deploy targets. Omit it to deploy everything in firebase.json, " +
          `or pass one or more of: ${VALID_DEPLOY_TARGETS.join(", ")}.`,
        { exit: 1 },
      );
    }

    const baseOptions = await ctx.host.resolveOptions();

    const baseDeployOptions = {
      ...baseOptions,
      only: normalizedOnly,
      except: "",
      project: ctx.projectId,
      projectId: ctx.projectId,
      rc: ctx.rc,
      config: ctx.config,
      nonInteractive: true,
    };

    const typedOptions = baseDeployOptions as unknown as DeployOptions;
    await checkValidTargetFilters(typedOptions);
    const targets = filterTargets(typedOptions, [...VALID_DEPLOY_TARGETS]);
    if (targets.includes("run")) {
      experiments.assertEnabled("directcloudrun", "deploy Cloud Run services");
    }

    const jobId = Date.now().toString();
    jobTracker.createJob(jobId);

    const options = {
      ...baseDeployOptions,
      filteredTargets: targets,
      onProgress: (progress: { phase: string; targets?: string[] }) => {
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
      },
    };

    // Run in background
    void (async () => {
      try {
        if (targets.includes("hosting")) {
          await ensureApiEnabled(ctx.projectId);
          try {
            await requireHostingSite(options);
          } catch (err: unknown) {
            const isPermissionError =
              err instanceof FirebaseError &&
              err.original instanceof FirebaseError &&
              err.original.status === 403;
            if (isPermissionError) {
              throw err;
            }
            if (err === errNoDefaultSite) {
              throw new FirebaseError(
                "Unable to deploy to Hosting as there is no Hosting site. Use `firebase hosting:sites:create` to create a site.",
                { exit: 1 },
              );
            }
            jobTracker.addLog(
              jobId,
              `Could not look up the default Hosting site: ${getErrMsg(err)}`,
            );
          }
        }
        const res = await coreDeploy(
          targets as (keyof typeof TARGETS)[],
          options as unknown as DeployOptions,
        );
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
