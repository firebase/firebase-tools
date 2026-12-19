import { expect } from "chai";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { FirebaseError } from "../error";
import { HubExport } from "./hubExport";

describe("HubExport", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-export-test-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe("readMetadata", () => {
    it("returns undefined when firebase-export-metadata.json does not exist", () => {
      expect(HubExport.readMetadata(tmpDir)).to.be.undefined;
    });

    it("returns parsed metadata when firebase-export-metadata.json is valid", () => {
      const expected = {
        version: "16.0.0",
        firestore: {
          version: "1.19.0",
          path: "firestore_export",
          metadata_file: "firestore_export/firestore_export.overall_export_metadata",
        },
      };
      fs.writeFileSync(path.join(tmpDir, HubExport.METADATA_FILE_NAME), JSON.stringify(expected));

      expect(HubExport.readMetadata(tmpDir)).to.deep.equal(expected);
    });

    it("throws a FirebaseError when firebase-export-metadata.json is empty", () => {
      const metadataPath = path.join(tmpDir, HubExport.METADATA_FILE_NAME);
      fs.writeFileSync(metadataPath, "");

      expect(() => HubExport.readMetadata(tmpDir)).to.throw(
        FirebaseError,
        `Export metadata file ${metadataPath} is empty`,
      );
    });

    it("throws a FirebaseError when firebase-export-metadata.json contains only whitespace", () => {
      const metadataPath = path.join(tmpDir, HubExport.METADATA_FILE_NAME);
      fs.writeFileSync(metadataPath, "   \n\t ");

      expect(() => HubExport.readMetadata(tmpDir)).to.throw(
        FirebaseError,
        `Export metadata file ${metadataPath} is empty`,
      );
    });

    it("throws a FirebaseError with original error when firebase-export-metadata.json is invalid JSON", () => {
      const metadataPath = path.join(tmpDir, HubExport.METADATA_FILE_NAME);
      fs.writeFileSync(metadataPath, "{invalid json");

      let caught: unknown;
      try {
        HubExport.readMetadata(tmpDir);
      } catch (err: unknown) {
        caught = err;
      }

      expect(caught).to.be.instanceOf(FirebaseError);
      const fbErr = caught as FirebaseError;
      expect(fbErr.message).to.include(`Unable to parse export metadata file ${metadataPath}`);
      expect(fbErr.exit).to.equal(1);
      expect(fbErr.original).to.be.instanceOf(SyntaxError);
    });

    for (const raw of ["null", "[]", '"string"', "123", "true"]) {
      it(`throws a FirebaseError when firebase-export-metadata.json contains non-object JSON (${raw})`, () => {
        const metadataPath = path.join(tmpDir, HubExport.METADATA_FILE_NAME);
        fs.writeFileSync(metadataPath, raw);

        expect(() => HubExport.readMetadata(tmpDir)).to.throw(
          FirebaseError,
          `Invalid export metadata file ${metadataPath}: expected a JSON object`,
        );
      });
    }
  });
});
