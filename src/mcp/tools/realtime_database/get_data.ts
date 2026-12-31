import { z } from "zod";
import { tool } from "../../tool";
import { mcpError, toContent } from "../../util";
import * as url from "node:url";
import { Client } from "../../../apiv2";
import { text } from "node:stream/consumers";
import { getDefaultDatabaseRequestUrl } from "./default_database_url";

export const get_data = tool(
  "database",
  {
    name: "get_data",
    description:
      "Use this to retrieve data from the specified location in a Firebase Realtime Database.",
    humanReadableDescription: "Read data from a specified path in the Firebase Realtime Database.",
    inputSchema: z.object({
      databaseUrl: z
        .string()
        .optional()
        .describe(
          "connect to the database at url. If omitted, the default database instance of the active project is looked up and used, in whichever region it is. Can point to an emulator URL, including the scheme and port (e.g. http://127.0.0.1:9000)",
        ),
      path: z.string().describe("The path to the data to read. (ex: /my/cool/path)"),
    }),
    annotations: {
      title: "Get Realtime Database data",
      readOnlyHint: true,
    },

    _meta: {
      // it's possible that a user attempts to query a database that they aren't
      // authed into: we should let the rules evaluate as the author intended.
      // If they have written rules to leave paths public, then having mcp
      // grab their data is perfectly valid.
      requiresAuth: false,
      requiresProject: false,
    },
  },
  async ({ path: getPath, databaseUrl }, { projectId, host }) => {
    if (!getPath.startsWith("/")) {
      return mcpError(`paths must start with '/' (you passed ''${getPath}')`);
    }

    const dbUrl = databaseUrl
      ? new url.URL(`${databaseUrl}/${getPath}.json`)
      : await getDefaultDatabaseRequestUrl(projectId, getPath);

    const client = new Client({
      urlPrefix: dbUrl.origin,
      auth: true,
    });

    host.logger.debug(`sending read request to path '${getPath}' for url '${dbUrl.toString()}'`);

    const res = await client.request<unknown, NodeJS.ReadableStream>({
      method: "GET",
      path: dbUrl.pathname,
      queryParams: databaseUrl ? undefined : dbUrl.searchParams,
      responseType: "stream",
      resolveOnHTTPError: true,
    });

    const content = await text(res.body);
    return toContent(content);
  },
);
