import * as chai from "chai";
import * as chaiAsPromised from "chai-as-promised";

import {
  validateEventFilters,
  filterToUrlSearchParams,
  EventFilter,
  FilterExpressionSchema,
} from "./filters";
import { FirebaseError } from "../error";

chai.use(chaiAsPromised);
const expect = chai.expect;

describe("filters", () => {
  describe("filterToUrlSearchParams", () => {
    it("should map browserFilterDisplayNames to filter.browser.display_names", () => {
      const filter: EventFilter = {
        browserFilterDisplayNames: ["Chrome (123)", "Safari"],
      };
      const params = filterToUrlSearchParams(filter);
      expect(params.getAll("filter.browser.display_names")).to.deep.equal([
        "Chrome (123)",
        "Safari",
      ]);
    });
  });

  describe("validateEventFilters", () => {
    it("should not throw for undefined filter", () => {
      expect(() => validateEventFilters(undefined)).to.not.throw();
    });

    it("should not throw for empty filter", () => {
      expect(() => validateEventFilters({} as EventFilter)).to.not.throw();
    });

    describe("deviceDisplayNames validation", () => {
      it("should not throw for valid device display name format", () => {
        const filter: EventFilter = {
          deviceDisplayNames: [
            "Samsung (Galaxy S21)",
            "Google (Pixel 6)",
            "Apple (iPhone 13)",
            "Apple (iPhone16,2)",
          ],
        };
        expect(() => validateEventFilters(filter)).to.not.throw();
      });

      it("should throw for invalid device display name without parentheses", () => {
        const filter: EventFilter = {
          deviceDisplayNames: ["Samsung Galaxy S21"],
        };
        expect(() => validateEventFilters(filter)).to.throw(
          FirebaseError,
          "deviceDisplayNames must match pattern 'manufacturer (device)'",
        );
      });

      it("should throw for invalid device display name with missing manufacturer", () => {
        const filter: EventFilter = {
          deviceDisplayNames: ["(Galaxy S21)"],
        };
        expect(() => validateEventFilters(filter)).to.throw(
          FirebaseError,
          "deviceDisplayNames must match pattern 'manufacturer (device)'",
        );
      });

      it("should throw for invalid device display name with empty parentheses", () => {
        const filter: EventFilter = {
          deviceDisplayNames: ["Samsung ()"],
        };
        expect(() => validateEventFilters(filter)).to.throw(
          FirebaseError,
          "deviceDisplayNames must match pattern 'manufacturer (device)'",
        );
      });

      it("should throw when any device display name is invalid", () => {
        const filter: EventFilter = {
          deviceDisplayNames: ["Samsung (Galaxy S21)", "InvalidFormat", "Google (Pixel 6)"],
        };
        expect(() => validateEventFilters(filter)).to.throw(
          FirebaseError,
          "deviceDisplayNames must match pattern 'manufacturer (device)'",
        );
      });
    });

    describe("operatingSystemDisplayNames validation", () => {
      it("should not throw for valid OS display name format", () => {
        const filter: EventFilter = {
          operatingSystemDisplayNames: ["iOS (15.0)", "Android (12)", "Windows (11)"],
        };
        expect(() => validateEventFilters(filter)).to.not.throw();
      });

      it("should throw for invalid OS display name without parentheses", () => {
        const filter: EventFilter = {
          operatingSystemDisplayNames: ["iOS 15.0"],
        };
        expect(() => validateEventFilters(filter)).to.throw(
          FirebaseError,
          "operatingSystemDisplayNames must match pattern 'os (version)'",
        );
      });

      it("should throw for invalid OS display name with empty parentheses", () => {
        const filter: EventFilter = {
          operatingSystemDisplayNames: ["iOS ()"],
        };
        expect(() => validateEventFilters(filter)).to.throw(
          FirebaseError,
          "operatingSystemDisplayNames must match pattern 'os (version)'",
        );
      });
    });

    describe("versionDisplayNames validation", () => {
      it("should not throw for valid version display name format", () => {
        const filter: EventFilter = {
          versionDisplayNames: ["1.0.0 (100)", "2.1.3 (213)", "3.0.0-beta (300)"],
        };
        expect(() => validateEventFilters(filter)).to.not.throw();
      });

      it("should throw for invalid version display name without parentheses", () => {
        const filter: EventFilter = {
          versionDisplayNames: ["1.0.0 build 100"],
        };
        expect(() => validateEventFilters(filter)).to.throw(
          FirebaseError,
          "versionDisplayNames must match pattern 'version (build)'",
        );
      });

      it("should throw for invalid version display name with missing version", () => {
        const filter: EventFilter = {
          versionDisplayNames: ["(100)"],
        };
        expect(() => validateEventFilters(filter)).to.throw(
          FirebaseError,
          "versionDisplayNames must match pattern 'version (build)'",
        );
      });

      it("should throw when any version display name is invalid", () => {
        const filter: EventFilter = {
          versionDisplayNames: ["1.0.0 (100)", "InvalidFormat", "2.0.0 (200)"],
        };
        expect(() => validateEventFilters(filter)).to.throw(
          FirebaseError,
          "versionDisplayNames must match pattern 'version (build)'",
        );
      });

      it("should include example and topVersions hint in mobile versionDisplayNames error", () => {
        const androidAppId = "1:1234567890:android:abcdef1234567890";
        const filter: EventFilter = {
          versionDisplayNames: ["2.4.0"],
        };
        expect(() => validateEventFilters(filter, androidAppId)).to.throw(
          FirebaseError,
          "versionDisplayNames must match pattern 'version (build)' (e.g., \"2.4.0 (240)\"). Use the displayName values returned by the topVersions report.",
        );
      });

      it("should allow plain version strings without build numbers for web apps", () => {
        const webAppId = "1:1234567890:web:abcdef1234567890";
        const filter: EventFilter = {
          versionDisplayNames: ["2.4.0", "2.4.1-rc.1"],
        };
        expect(() => validateEventFilters(filter, webAppId)).to.not.throw();
      });
    });

    describe("FilterExpressionSchema", () => {
      it("should accept optional AIP-160 filter expression strings", () => {
        expect(FilterExpressionSchema.parse(undefined)).to.be.undefined;
        expect(FilterExpressionSchema.parse('custom_keys.env = "prod"')).to.equal(
          'custom_keys.env = "prod"',
        );
      });
    });

    describe("intervalStartTime validation", () => {
      it("should not throw for intervalStartTime within 90 days", () => {
        const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
        const filter: EventFilter = {
          intervalStartTime: thirtyDaysAgo,
        };
        expect(() => validateEventFilters(filter)).to.not.throw();
      });

      it("should not throw for intervalStartTime exactly 89 days ago", () => {
        const eightyNineDaysAgo = new Date(Date.now() - 89 * 24 * 60 * 60 * 1000).toISOString();
        const filter: EventFilter = {
          intervalStartTime: eightyNineDaysAgo,
        };
        expect(() => validateEventFilters(filter)).to.not.throw();
      });

      it("should throw for intervalStartTime more than 90 days in the past", () => {
        const ninetyOneDaysAgo = new Date(Date.now() - 91 * 24 * 60 * 60 * 1000).toISOString();
        const filter: EventFilter = {
          intervalStartTime: ninetyOneDaysAgo,
        };
        expect(() => validateEventFilters(filter)).to.throw(
          FirebaseError,
          "intervalStartTime must be less than 90 days in the past",
        );
      });

      it("should throw for intervalStartTime 100 days in the past", () => {
        const hundredDaysAgo = new Date(Date.now() - 100 * 24 * 60 * 60 * 1000).toISOString();
        const filter: EventFilter = {
          intervalStartTime: hundredDaysAgo,
        };
        expect(() => validateEventFilters(filter)).to.throw(
          FirebaseError,
          "intervalStartTime must be less than 90 days in the past",
        );
      });
    });
  });
});
