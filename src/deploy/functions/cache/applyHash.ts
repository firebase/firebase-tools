import { Backend, allEndpoints } from "../backend";
import * as args from "../args";
import {
  getEndpointHash,
  getEndpointSpecHash,
  getEnvironmentVariablesHash,
  getSecretsHash,
} from "./hash";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const pkg = require("../../../../package.json");

/**
 *
 * Updates all the CodeBase {@link Backend}, applying a hash to each of their {@link Endpoint}.
 */
export function applyBackendHashToBackends(
  wantBackends: Record<string, Backend>,
  context: args.Context,
): void {
  for (const [codebase, wantBackend] of Object.entries(wantBackends)) {
    const source = context?.sources?.[codebase]; // populated earlier in prepare flow
    const envHash = getEnvironmentVariablesHash(wantBackend);
    applyBackendHashToEndpoints(
      wantBackend,
      envHash,
      source?.functionsSourceV1Hash,
      source?.functionsSourceV2Hash,
    );
  }
}

/**
 * Updates {@link Backend}, applying a unique hash to each {@link Endpoint}.
 */
function applyBackendHashToEndpoints(
  wantBackend: Backend,
  envHash: string,
  sourceV1Hash?: string,
  sourceV2Hash?: string,
): void {
  for (const endpoint of allEndpoints(wantBackend)) {
    const secretsHash = getSecretsHash(endpoint);
    const isV2 = endpoint.platform === "gcfv2" || endpoint.platform === "run";
    const sourceHash = isV2 ? sourceV2Hash : sourceV1Hash;
    const specHash =
      endpoint.platform === "run" ? getEndpointSpecHash(endpoint, pkg.version) : undefined;
    endpoint.hash = getEndpointHash(sourceHash, envHash, secretsHash, specHash);
  }
}
