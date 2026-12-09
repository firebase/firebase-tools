import { expect } from "chai";

import {
  AI_LOGIC_ENFORCEMENT_DATE,
  AI_LOGIC_MANDATORY_DATE,
  confirmationForModeChange,
  isMandatoryFrom,
} from "./services";

describe("appcheck services confirmation", () => {
  describe("confirmationForModeChange", () => {
    it("asks before enforcing a normal service", () => {
      const q = confirmationForModeChange(
        "firestore.googleapis.com",
        "firestore",
        "UNENFORCED",
        "ENFORCED",
      );
      expect(q).to.match(/Cloud Firestore/);
      expect(q).to.match(/will reject requests/);
    });

    it("does not ask when relaxing a normal service", () => {
      expect(
        confirmationForModeChange(
          "firestore.googleapis.com",
          "firestore",
          "ENFORCED",
          "UNENFORCED",
        ),
      ).to.be.null;
      expect(confirmationForModeChange("firestore.googleapis.com", "firestore", "ENFORCED", "OFF"))
        .to.be.null;
    });

    it("asks when relaxing AI Logic, which is enforced by default", () => {
      const q = confirmationForModeChange(
        "firebaseml.googleapis.com",
        "ailogic",
        "ENFORCED",
        "UNENFORCED",
      );
      expect(q).to.match(/Firebase AI Logic is enforced by default/);
      expect(q).to.match(/Setting baseline protection to unenforced/);
      expect(q).to.match(/mitigate Gemini API abuse/);
      expect(q).to.not.include("ailogic");
    });

    it("does not ask when enforcing AI Logic", () => {
      expect(
        confirmationForModeChange("firebaseml.googleapis.com", "ailogic", "UNENFORCED", "ENFORCED"),
      ).to.be.null;
    });

    it("does not ask when the mode is unchanged", () => {
      expect(
        confirmationForModeChange("firestore.googleapis.com", "firestore", "ENFORCED", "ENFORCED"),
      ).to.be.null;
    });

    it("warns that AI Logic enforcement becomes mandatory, with both official dates", () => {
      // Firebase auto-enforces App Check for Firebase AI Logic from November 2, 2026
      // and it can no longer be unenforced starting January 21, 2027.
      for (const mode of ["OFF", "UNENFORCED"] as const) {
        const q = confirmationForModeChange(
          "firebaseml.googleapis.com",
          "ailogic",
          "ENFORCED",
          mode,
        );
        expect(q).to.include(
          `Starting ${AI_LOGIC_ENFORCEMENT_DATE}, Firebase will automatically enforce App Check for ` +
            `all Gemini API requests via Firebase AI Logic, and starting ${AI_LOGIC_MANDATORY_DATE}, ` +
            `App Check cannot be unenforced for Firebase AI Logic.`,
        );
        expect(q).to.not.match(/un-enforced/);
      }
    });

    it("does not put the AI Logic deadline in front of other services", () => {
      const q = confirmationForModeChange(
        "firestore.googleapis.com",
        "firestore",
        "UNENFORCED",
        "ENFORCED",
      );
      expect(q).to.not.include(AI_LOGIC_ENFORCEMENT_DATE);
      expect(q).to.not.include(AI_LOGIC_MANDATORY_DATE);
    });
  });

  describe("isMandatoryFrom", () => {
    it("knows which service the deadline applies to", () => {
      expect(isMandatoryFrom("firebaseml.googleapis.com")).to.be.true;
      expect(isMandatoryFrom("firestore.googleapis.com")).to.be.false;
    });
  });
});
