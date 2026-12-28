import { Router, NextFunction, json } from "express";
import * as bodyParser from "body-parser";
import { Emulators } from "../../types";
import {
  CloudStorageObjectAccessControlMetadata,
  CloudStorageObjectMetadata,
  IncomingMetadata,
  StoredFileMetadata,
} from "../metadata";
import { sendFileBytes } from "./shared";
import { EmulatorRegistry } from "../../registry";
import { StorageEmulator } from "../index";
import { EmulatorLogger } from "../../emulatorLogger";
import { GetObjectResponse, ListObjectsResponse } from "../files";
import type { Request, Response } from "express";
import { parseFormDataMultipartRequest, parseObjectUploadMultipartRequest } from "../multipart";
import { Upload, UploadNotActiveError, UploadStatus } from "../upload";
import { ForbiddenError, NotFoundError } from "../errors";
import { reqBodyToBuffer } from "../../shared/request";
import { asyncHandler } from "../../shared/express";
import type { Query } from "express-serve-static-core";

/** Creates Express routes emulating the Google Cloud Storage JSON API. */
export function createCloudEndpoints(
  emulator: Pick<StorageEmulator, "adminStorageLayer" | "uploadService">,
): Router {
  // eslint-disable-next-line new-cap
  const gcloudStorageAPI = Router();
  // Use Admin StorageLayer to ensure Firebase Rules validation is skipped.
  const { adminStorageLayer, uploadService } = emulator;

  const postUploadMiddleware = (req: Request, res: Response, next: NextFunction): void => {
    const uploadType = req.query.uploadType || req.header("X-Goog-Upload-Protocol");
    if (uploadType === "resumable" && !req.query.upload_id) {
      json({ limit: "130mb" })(req, res, next);
      return;
    }
    bodyParser.raw({ type: "*/*", limit: "130mb" })(req, res, next);
  };

  // Debug statements
  if (process.env.STORAGE_EMULATOR_DEBUG) {
    gcloudStorageAPI.use((req, res, next) => {
      console.log("--------------INCOMING GCS REQUEST--------------");
      console.log(`${req.method.toUpperCase()} ${req.path}`);
      console.log("-- query:");
      console.log(JSON.stringify(req.query, undefined, 2));
      console.log("-- headers:");
      console.log(JSON.stringify(req.headers, undefined, 2));
      console.log("-- body:");

      if (req.body instanceof Buffer) {
        console.log(`Buffer of ${req.body.length}`);
      } else if (req.body) {
        console.log(req.body);
      } else {
        console.log("Empty body (could be stream)");
      }

      const resJson = res.json.bind(res);
      res.json = (...args: any[]) => {
        console.log("-- response:");
        args.forEach((data) => console.log(JSON.stringify(data, undefined, 2)));

        return resJson.call(res, ...args);
      };

      const resSendStatus = res.sendStatus.bind(res);
      res.sendStatus = (status) => {
        console.log("-- response status:");
        console.log(status);

        return resSendStatus.call(res, status);
      };

      const resStatus = res.status.bind(res);
      res.status = (status) => {
        console.log("-- response status:");
        console.log(status);

        return resStatus.call(res, status);
      };

      next();
    });
  }

  // Automatically create a bucket for any route which uses a bucket
  gcloudStorageAPI.use(/.*\/b\/(.+?)\/.*/i, (req, res, next) => {
    adminStorageLayer.createBucket(req.params[0]);
    next();
  });

  gcloudStorageAPI.get(
    "/b",
    asyncHandler(async (req, res) => {
      res.json({
        kind: "storage#buckets",
        items: await adminStorageLayer.listBuckets(),
      });
    }),
  );

  gcloudStorageAPI.get(
    [
      "/b/:bucketId/o/:objectId",
      "/download/storage/v1/b/:bucketId/o/:objectId",
      "/storage/v1/b/:bucketId/o/:objectId",
    ],
    asyncHandler(async (req, res) => {
      let getObjectResponse: GetObjectResponse;
      try {
        getObjectResponse = await adminStorageLayer.getObject({
          bucketId: req.params.bucketId,
          decodedObjectId: req.params.objectId,
        });
      } catch (err) {
        if (err instanceof NotFoundError) {
          return sendObjectNotFound(req, res);
        }
        if (err instanceof ForbiddenError) {
          return res.sendStatus(403);
        }
        throw err;
      }

      if (req.query.alt === "media") {
        return sendFileBytes(getObjectResponse.metadata, getObjectResponse.data, req, res);
      }
      return res.json(new CloudStorageObjectMetadata(getObjectResponse.metadata));
    }),
  );

  gcloudStorageAPI.patch(
    "/b/:bucketId/o/:objectId",
    json({ limit: "130mb" }),
    asyncHandler(async (req, res) => {
      let updatedMetadata: StoredFileMetadata;
      try {
        updatedMetadata = await adminStorageLayer.updateObjectMetadata({
          bucketId: req.params.bucketId,
          decodedObjectId: req.params.objectId,
          metadata: req.body as IncomingMetadata,
        });
      } catch (err) {
        if (err instanceof NotFoundError) {
          return sendObjectNotFound(req, res);
        }
        if (err instanceof ForbiddenError) {
          return res.sendStatus(403);
        }
        throw err;
      }
      return res.json(new CloudStorageObjectMetadata(updatedMetadata));
    }),
  );

  gcloudStorageAPI.get(
    ["/b/:bucketId/o", "/storage/v1/b/:bucketId/o"],
    asyncHandler(async (req, res) => {
      let listResponse: ListObjectsResponse;
      // TODO validate that all query params are single strings and are not repeated.
      try {
        listResponse = await adminStorageLayer.listObjects({
          bucketId: req.params.bucketId,
          prefix: req.query.prefix ? req.query.prefix.toString() : "",
          delimiter: req.query.delimiter ? req.query.delimiter.toString() : "",
          pageToken: req.query.pageToken ? req.query.pageToken.toString() : undefined,
          maxResults: req.query.maxResults ? +req.query.maxResults.toString() : undefined,
          authorization: req.header("authorization"),
        });
      } catch (err) {
        if (err instanceof ForbiddenError) {
          return res.sendStatus(403);
        }
        throw err;
      }
      return res.status(200).json({
        kind: "storage#objects",
        nextPageToken: listResponse.nextPageToken,
        prefixes: listResponse.prefixes,
        items: listResponse.items?.map((item) => new CloudStorageObjectMetadata(item)),
      });
    }),
  );

  gcloudStorageAPI.delete(
    ["/b/:bucketId/o/:objectId", "/storage/v1/b/:bucketId/o/:objectId"],
    asyncHandler(async (req, res) => {
      try {
        await adminStorageLayer.deleteObject({
          bucketId: req.params.bucketId,
          decodedObjectId: req.params.objectId,
        });
      } catch (err) {
        if (err instanceof NotFoundError) {
          return sendObjectNotFound(req, res);
        }
        if (err instanceof ForbiddenError) {
          return res.sendStatus(403);
        }
        throw err;
      }
      return res.sendStatus(204);
    }),
  );

  const handleResumableUploadChunk = async (req: Request, res: Response): Promise<void> => {
    if (!req.query.upload_id) {
      res.sendStatus(400);
      return;
    }

    const uploadId = req.query.upload_id.toString();
    const contentRange = parseContentRange(req.header("content-range"));
    if (contentRange === "invalid") {
      res.sendStatus(400);
      return;
    }

    let upload: Upload;
    try {
      upload = uploadService.getResumableUpload(uploadId);
    } catch (err) {
      if (err instanceof NotFoundError) {
        res.sendStatus(404);
        return;
      }
      throw err;
    }

    // A completed upload answers any further request (typically a retry or status
    // check after a lost response) with the metadata produced when it finished.
    if (upload.status === UploadStatus.FINISHED) {
      if (upload.responseMetadata) {
        res.json(upload.responseMetadata);
        return;
      }
      res.sendStatus(upload.prevResponseCode ?? 404);
      return;
    }
    if (upload.status !== UploadStatus.ACTIVE) {
      res.sendStatus(400);
      return;
    }

    let data = await reqBodyToBuffer(req);
    if (contentRange) {
      if (contentRange.start === undefined) {
        // "bytes */total", "bytes */*", or the empty-upload "bytes 0--1/0" marker.
        if (data.byteLength > 0) {
          res.sendStatus(400);
          return;
        }
      } else {
        const start = contentRange.start;
        if (contentRange.end !== undefined && contentRange.end - start + 1 !== data.byteLength) {
          res.sendStatus(400);
          return;
        }
        if (start > upload.size) {
          res.sendStatus(400);
          return;
        }
        // Skip any bytes already received (e.g. a chunk resent after a lost response).
        data = data.subarray(upload.size - start);
      }
    }

    if (contentRange?.total !== undefined && upload.size + data.byteLength > contentRange.total) {
      res.sendStatus(400);
      return;
    }

    try {
      if (data.byteLength > 0) {
        upload = uploadService.continueResumableUpload(uploadId, data);
      }
    } catch (err) {
      if (err instanceof UploadNotActiveError) {
        res.sendStatus(400);
        return;
      }
      throw err;
    }

    if (contentRange) {
      const { hasRange, end, total } = contentRange;
      if (total !== undefined) {
        if (upload.size > total) {
          res.sendStatus(400);
          return;
        }
        if (upload.size < total) {
          sendResumeIncomplete(req, res, upload.size);
          return;
        }
      } else if (!hasRange || end !== undefined) {
        // Chunked uploads with unknown total ("bytes start-end/*") and status
        // checks ("bytes */*") continue until the final chunk specifies total.
        // Streaming single-PUT uploads ("bytes start-*/*") finalize on EOF.
        sendResumeIncomplete(req, res, upload.size);
        return;
      }
    }

    try {
      upload = uploadService.finalizeResumableUpload(uploadId);
    } catch (err) {
      if (err instanceof UploadNotActiveError) {
        res.sendStatus(400);
        return;
      }
      throw err;
    }

    let metadata: StoredFileMetadata;
    try {
      metadata = await adminStorageLayer.uploadObject(upload);
    } catch (err) {
      if (err instanceof ForbiddenError) {
        uploadService.setResponseCode(uploadId, 403);
        res.sendStatus(403);
        return;
      }
      throw err;
    }
    const responseMetadata = new CloudStorageObjectMetadata(metadata);
    uploadService.setResponseMetadata(uploadId, responseMetadata);
    res.json(responseMetadata);
  };

  gcloudStorageAPI.put(
    "/upload/storage/v1/b/:bucketId/o",
    bodyParser.raw({ type: "*/*", limit: "130mb" }),
    asyncHandler(handleResumableUploadChunk),
  );

  gcloudStorageAPI.post(
    "/b/:bucketId/o/:objectId/acl",
    json({ limit: "130mb" }),
    asyncHandler(async (req, res) => {
      EmulatorLogger.forEmulator(Emulators.STORAGE).log(
        "WARN_ONCE",
        "Cloud Storage ACLs are not supported in the Storage Emulator. All related methods will succeed, but have no effect.",
      );
      let getObjectResponse: GetObjectResponse;
      try {
        getObjectResponse = await adminStorageLayer.getObject({
          bucketId: req.params.bucketId,
          decodedObjectId: req.params.objectId,
        });
      } catch (err) {
        if (err instanceof NotFoundError) {
          return sendObjectNotFound(req, res);
        }
        if (err instanceof ForbiddenError) {
          return res.sendStatus(403);
        }
        throw err;
      }
      const { metadata } = getObjectResponse;
      // We do an empty update to step metageneration forward;
      metadata.update({});
      const selfLink = EmulatorRegistry.url(Emulators.STORAGE);
      selfLink.pathname = `/storage/v1/b/${metadata.bucket}/o/${encodeURIComponent(
        metadata.name,
      )}/acl/allUsers`;
      return res.json({
        kind: "storage#objectAccessControl",
        object: metadata.name,
        id: `${req.params.bucketId}/${metadata.name}/${metadata.generation}/allUsers`,
        selfLink: selfLink.toString(),
        bucket: metadata.bucket,
        entity: req.body.entity,
        role: req.body.role,
        etag: "someEtag",
        generation: metadata.generation.toString(),
      } as CloudStorageObjectAccessControlMetadata);
    }),
  );

  gcloudStorageAPI.post(
    "/upload/storage/v1/b/:bucketId/o",
    postUploadMiddleware,
    asyncHandler(async (req, res) => {
      if (req.query.upload_id) {
        await handleResumableUploadChunk(req, res);
        return;
      }

      const uploadType = req.query.uploadType || req.header("X-Goog-Upload-Protocol");

      // Resumable upload protocol.
      if (uploadType === "resumable") {
        const name = getIncomingFileNameFromRequest(req.query, req.body);
        if (name === undefined) {
          res.sendStatus(400);
          return;
        }
        const contentType = req.header("x-upload-content-type");
        const upload = uploadService.startResumableUpload({
          bucketId: req.params.bucketId,
          objectId: name,
          metadata: { contentType, ...req.body },
          authorization: req.header("authorization"),
        });

        const uploadUrl = EmulatorRegistry.url(Emulators.STORAGE, req);
        uploadUrl.pathname = `/upload/storage/v1/b/${req.params.bucketId}/o`;
        uploadUrl.searchParams.set("name", name);
        uploadUrl.searchParams.set("uploadType", "resumable");
        uploadUrl.searchParams.set("upload_id", upload.id);
        return res.header("location", uploadUrl.toString()).sendStatus(200);
      }

      async function finalizeOneShotUpload(upload: Upload) {
        let metadata: StoredFileMetadata;
        try {
          metadata = await adminStorageLayer.uploadObject(upload);
        } catch (err) {
          if (err instanceof ForbiddenError) {
            return res.sendStatus(403);
          }
          throw err;
        }
        return res.status(200).json(new CloudStorageObjectMetadata(metadata));
      }

      // Multipart upload protocol.
      if (uploadType === "multipart") {
        const contentTypeHeader = req.header("content-type") || req.header("x-upload-content-type");
        const contentType = req.header("x-upload-content-type");
        if (!contentTypeHeader) {
          return res.sendStatus(400);
        }
        let metadataRaw: string;
        let dataRaw: Buffer;
        try {
          ({ metadataRaw, dataRaw } = parseObjectUploadMultipartRequest(
            contentTypeHeader,
            await reqBodyToBuffer(req),
          ));
        } catch (err) {
          if (err instanceof Error) {
            return res.status(400).json({
              error: {
                code: 400,
                message: err.message,
              },
            });
          }
          throw err;
        }

        const name = getIncomingFileNameFromRequest(req.query, JSON.parse(metadataRaw));
        if (name === undefined) {
          res.sendStatus(400);
          return;
        }
        const upload = uploadService.multipartUpload({
          bucketId: req.params.bucketId,
          objectId: name,
          metadata: { contentType, ...JSON.parse(metadataRaw) },
          dataRaw: dataRaw,
          authorization: req.header("authorization"),
        });
        return await finalizeOneShotUpload(upload);
      }

      // Default to media (data-only) upload protocol.
      const name = req.query.name;
      if (!name) {
        res.sendStatus(400);
      }

      const upload = uploadService.mediaUpload({
        bucketId: req.params.bucketId,
        objectId: name!.toString(),
        dataRaw: await reqBodyToBuffer(req),
        contentType: req.header("content-type"),
        authorization: req.header("authorization"),
      });
      return await finalizeOneShotUpload(upload);
    }),
  );

  gcloudStorageAPI.get(
    "/:bucketId/:objectId(**)",
    asyncHandler(async (req, res) => {
      let getObjectResponse: GetObjectResponse;
      try {
        getObjectResponse = await adminStorageLayer.getObject({
          bucketId: req.params.bucketId,
          decodedObjectId: req.params.objectId,
        });
      } catch (err) {
        if (err instanceof NotFoundError) {
          return sendObjectNotFound(req, res);
        }
        if (err instanceof ForbiddenError) {
          return res.sendStatus(403);
        }
        throw err;
      }
      return sendFileBytes(getObjectResponse.metadata, getObjectResponse.data, req, res);
    }),
  );

  gcloudStorageAPI.post(
    "/:bucketId",
    (req, res, next) => {
      adminStorageLayer.createBucket(req.params.bucketId);
      next();
    },
    asyncHandler(async (req, res) => {
      const contentTypeHeader = req.header("content-type");
      if (!contentTypeHeader?.includes("multipart/form-data")) {
        return res.status(400).send("Content-Type must be multipart/form-data");
      }

      try {
        const bodyBuffer = await reqBodyToBuffer(req);

        const formData = parseFormDataMultipartRequest(contentTypeHeader, bodyBuffer);

        const keyPart = formData.find((p) => p.name === "key");
        const filePart = formData.find((p) => p.type === "file");

        if (keyPart?.type !== "field" || filePart?.type !== "file") {
          return res.status(400).send("Missing 'key' or file.");
        }

        const metadata: IncomingMetadata = {
          contentType: filePart.contentType,
          metadata: {},
        };

        const HEADER_MAP: Record<string, keyof IncomingMetadata> = {
          "content-type": "contentType",
          "cache-control": "cacheControl",
          "content-disposition": "contentDisposition",
          "content-encoding": "contentEncoding",
          "content-language": "contentLanguage",
        };
        for (const part of formData) {
          if (part.type === "file" || part.name === "key") continue;
          const key = part.name.toLowerCase();
          if (key.startsWith("x-goog-meta-")) {
            metadata.metadata![key.substring(12)] = part.value;
          } else if (HEADER_MAP[key]) {
            (metadata[HEADER_MAP[key]] as string) = part.value.trim();
          }
        }

        const upload = uploadService.multipartUpload({
          bucketId: req.params.bucketId,
          objectId: keyPart.value,
          dataRaw: filePart.data,
          metadata: metadata,
          authorization: req.header("authorization"),
        });

        await adminStorageLayer.uploadObject(upload);
        return res.sendStatus(204);
      } catch (err) {
        if (err instanceof ForbiddenError) {
          return res.sendStatus(403);
        }
        if (err instanceof NotFoundError) {
          return res.sendStatus(404);
        }
        if (err instanceof Error) {
          return res.status(400).send(err.message);
        }
        throw err;
      }
    }),
  );

  gcloudStorageAPI.post(
    "/b/:bucketId/o/:objectId/:method(rewriteTo|copyTo)/b/:destBucketId/o/:destObjectId",
    json({ limit: "130mb" }),
    (req, res, next) => {
      if (req.params.method === "rewriteTo" && req.query.rewriteToken) {
        // Don't yet support multi-request copying
        return next();
      }
      let metadata: StoredFileMetadata;
      try {
        metadata = adminStorageLayer.copyObject({
          sourceBucket: req.params.bucketId,
          sourceObject: req.params.objectId,
          destinationBucket: req.params.destBucketId,
          destinationObject: req.params.destObjectId,
          incomingMetadata: req.body,
          // TODO(tonyjhuang): Until we have a way of validating OAuth tokens passed by
          // the GCS sdk or gcloud tool, we must assume all requests have valid admin creds.
          // authorization: req.header("authorization")
          authorization: "Bearer owner",
        });
      } catch (err) {
        if (err instanceof NotFoundError) {
          return sendObjectNotFound(req, res);
        }
        if (err instanceof ForbiddenError) {
          return res.sendStatus(403);
        }
        throw err;
      }

      const resource = new CloudStorageObjectMetadata(metadata);

      res.status(200);
      if (req.params.method === "copyTo") {
        // See https://cloud.google.com/storage/docs/json_api/v1/objects/copy#response
        return res.json(resource);
      } else if (req.params.method === "rewriteTo") {
        // See https://cloud.google.com/storage/docs/json_api/v1/objects/rewrite#response
        return res.json({
          kind: "storage#rewriteResponse",
          totalBytesRewritten: String(metadata.size),
          objectSize: String(metadata.size),
          done: true,
          resource,
        });
      } else {
        return next();
      }
    },
  );

  gcloudStorageAPI.all("/**", (req, res) => {
    if (process.env.STORAGE_EMULATOR_DEBUG) {
      console.table(req.headers);
      console.log(req.method, req.url);
      res.status(501).json("endpoint not implemented");
    } else {
      res.sendStatus(501);
    }
  });

  return gcloudStorageAPI;
}

/** Sends 404 matching API */
function sendObjectNotFound(req: Request, res: Response): void {
  res.status(404);
  const message = `No such object: ${req.params.bucketId}/${req.params.objectId}`;
  if (req.method === "GET" && req.query.alt === "media") {
    res.send(message);
  } else {
    res.json({
      error: {
        code: 404,
        message,
        errors: [
          {
            message,
            domain: "global",
            reason: "notFound",
          },
        ],
      },
    });
  }
}

function getIncomingFileNameFromRequest(
  query: Query,
  metadata: IncomingMetadata,
): string | undefined {
  const name = query?.name?.toString() || metadata?.name;
  return name?.startsWith("/") ? name.slice(1) : name;
}

const CONTENT_RANGE_PATTERN = /^bytes (?:\*|(\d+)-(\*|\d+))\/(\*|\d+)$/;

/** A parsed resumable upload Content-Range header. */
export interface ContentRange {
  /** Whether a byte range (as opposed to "bytes *\/...") was specified. */
  hasRange: boolean;
  /** First byte of the chunk, set whenever hasRange is true. */
  start?: number;
  /** Last byte of the chunk (inclusive), or undefined when "*" is used. */
  end?: number;
  /** Total object size, or undefined while it is not yet known ("/*"). */
  total?: number;
}

/**
 * Parses the Content-Range header of a resumable upload chunk, e.g.
 * "bytes 0-262143/*", "bytes 262144-786431/786432", "bytes 0-*\/786432", or "bytes *\/786432".
 * Also normalizes the exact "bytes 0--1/0" header emitted by `@google-cloud/storage`
 * for empty chunked resumable uploads to `{ hasRange: false, total: 0 }`.
 * Returns undefined when the header is absent and "invalid" when it is malformed.
 */
export function parseContentRange(
  header: string | undefined,
): ContentRange | "invalid" | undefined {
  if (header === undefined) {
    return undefined;
  }
  const trimmed = header.trim();
  // @google-cloud/storage with chunkSize set computes end = 0 + 0 - 1 for empty
  // uploads and sends "bytes 0--1/0". Match only that exact marker so other
  // negative ranges remain rejected.
  if (trimmed === "bytes 0--1/0") {
    return { hasRange: false, total: 0 };
  }
  const match = CONTENT_RANGE_PATTERN.exec(trimmed);
  if (!match) {
    return "invalid";
  }
  const range: ContentRange = {
    hasRange: match[1] !== undefined,
  };
  if (match[1] !== undefined) {
    const start = Number(match[1]);
    if (!Number.isSafeInteger(start)) {
      return "invalid";
    }
    range.start = start;
    if (match[2] !== "*") {
      const end = Number(match[2]);
      if (!Number.isSafeInteger(end) || end < start) {
        return "invalid";
      }
      range.end = end;
    }
  }
  if (match[3] !== "*") {
    const total = Number(match[3]);
    if (!Number.isSafeInteger(total)) {
      return "invalid";
    }
    range.total = total;
    if (range.end !== undefined && range.end >= total) {
      return "invalid";
    }
    if (range.start !== undefined && range.start > total) {
      return "invalid";
    }
  }
  return range;
}

function sendResumeIncomplete(req: Request, res: Response, bytesReceived: number): void {
  if (bytesReceived > 0) {
    res.header("Range", `bytes=0-${bytesReceived - 1}`);
  }
  if (req.header("x-guploader-no-308")?.toLowerCase() === "yes") {
    res.header("X-HTTP-Status-Code-Override", "308");
    res.status(200).end();
    return;
  }
  res.sendStatus(308);
}
