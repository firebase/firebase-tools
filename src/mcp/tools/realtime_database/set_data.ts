import { z } from "zod";
import { tool } from "../../tool";
import { mcpError, toContent } from "../../util";
import * as url from "node:url";
import { stringToStream } from "../../../utils";
import { Client } from "../../../apiv2";
import { getErrMsg } from "../../../error";
import { getDefaultDatabaseRequestUrl } from "./default_database_url";

export const set_data = tool(
  "database",
  {
    name: "set_data",
    description:
      "Use this to write data to the specified location in a Firebase Realtime Database.",
    humanReadableDescription:
      "Write JSON data to a specified path in the Firebase Realtime Database.",
    inputSchema: z.object({
      databaseUrl: z
        .string()
        .optional()
        .describe(
          "connect to the database at url. If omitted, the default database instance of the active project is looked up and used, in whichever region it is. Can point to an emulator URL, including the scheme and port (e.g. http://127.0.0.1:9000)",
        ),
      path: z.string().describe("The path to the data to read. (ex: /my/cool/path)"),
      data: z.string().describe('The JSON to write. (ex: {"alphabet": ["a", "b", "c"]})'),
    }),
    annotations: {
      title: "Set Realtime Database data",
      readOnlyHint: false,
      idempotentHint: true,
    },

    _meta: {
      requiresAuth: false,
      requiresProject: false,
    },
  },
  async ({ path: setPath, databaseUrl, data }, { projectId, host }) => {
    if (!setPath.startsWith("/")) {
      return mcpError(`paths must start with '/' (you passed ''${setPath}')`);
    }

    const dbUrl = databaseUrl
      ? new url.URL(`${databaseUrl}/${setPath}.json`)
      : await getDefaultDatabaseRequestUrl(projectId, setPath);

    const client = new Client({
      urlPrefix: dbUrl.origin,
      auth: true,
    });

    const inStream = stringToStream(data);

    host.logger.debug(`sending write request to path '${setPath}' for url '${dbUrl.toString()}'`);

    try {
      await client.request({
        method: "PUT",
        path: dbUrl.pathname,
        queryParams: databaseUrl ? undefined : dbUrl.searchParams,
        body: inStream,
      });
    } catch (err: unknown) {
      host.logger.debug(getErrMsg(err));
      return mcpError(`Unexpected error while setting data: ${getErrMsg(err)}`);
    }

    return toContent("write successful!");
  },
);
