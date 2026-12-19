import { expect } from "chai";

import * as optionsHelper from "./optionsHelper";
import { Param, ParamType } from "../types";

describe("optionsHelper", () => {
  const TEST_SELECT_PARAM: Param = {
    param: "SELECT_PARAM",
    label: "A select param",
    type: ParamType.SELECT,
  };
  const TEST_STRING_PARAM: Param = {
    param: "STRING_PARAM",
    label: "A string param",
    type: ParamType.STRING,
  };
  const TEST_MULTISELECT_PARAM: Param = {
    param: "MULTISELECT_PARAM",
    label: "A multiselect param",
    type: ParamType.MULTISELECT,
  };
  const TEST_SECRET_PARAM: Param = {
    param: "SECRET_PARAM",
    label: "A secret param",
    type: ParamType.SECRET,
  };
  const TEST_PARAMS: Param[] = [
    TEST_SELECT_PARAM,
    TEST_STRING_PARAM,
    TEST_MULTISELECT_PARAM,
    TEST_SECRET_PARAM,
  ];
  const TEST_PARAM_VALUES = {
    SELECT_PARAM: "select",
    STRING_PARAM: "string",
    MULTISELECT_PARAM: "multiselect",
    SECRET_PARAM: "projects/test/secrets/mysecret/versionms/latest",
  };

  describe("getNonSecretEnv", () => {
    it("should return only params that are not secret", () => {
      expect(optionsHelper.getNonSecretEnv(TEST_PARAMS, TEST_PARAM_VALUES)).to.deep.equal({
        SELECT_PARAM: "select",
        STRING_PARAM: "string",
        MULTISELECT_PARAM: "multiselect",
      });
    });
  });

  describe("getSecretEnv", () => {
    it("should return only params that are secret", () => {
      expect(optionsHelper.getSecretEnvVars(TEST_PARAMS, TEST_PARAM_VALUES)).to.have.deep.members([
        {
          projectId: "test",
          key: "SECRET_PARAM",
          secret: "mysecret",
          version: "latest",
        },
      ]);
    });
  });
});
