import { expect } from "chai";

import * as changelog from "./change-log";

describe("changelog", () => {
  describe("parseChangelog", () => {
    const testCases: {
      description: string;
      in: string;
      want: Record<string, string>;
    }[] = [
      {
        description: "should split changelog by version",
        in: "## Version 0.1.0\nNotes\n## Version 0.1.1\nNew notes",
        want: {
          "0.1.0": "Notes",
          "0.1.1": "New notes",
        },
      },
      {
        description: "should ignore text not in a version",
        in: "Some random words\n## Version 0.1.0\nNotes\n## Version 0.1.1\nNew notes",
        want: {
          "0.1.0": "Notes",
          "0.1.1": "New notes",
        },
      },
      {
        description: "should handle prerelease versions",
        in: "Some random words\n## Version 0.1.0-rc.1\nNotes\n## Version 0.1.1-release-candidate.1.2\nNew notes",
        want: {
          "0.1.0-rc.1": "Notes",
          "0.1.1-release-candidate.1.2": "New notes",
        },
      },
      {
        description: "should handle higher version number",
        in: "Some random words\n## Version 10.1.0-rc.1\nNotes\n## Version 10.1.1-release-candidate.1.2\nNew notes",
        want: {
          "10.1.0-rc.1": "Notes",
          "10.1.1-release-candidate.1.2": "New notes",
        },
      },
    ];
    for (const testCase of testCases) {
      it(testCase.description, () => {
        const got = changelog.parseChangelog(testCase.in);

        expect(got).to.deep.equal(testCase.want);
      });
    }
  });
});
