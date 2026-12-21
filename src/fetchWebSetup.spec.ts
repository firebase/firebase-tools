import { expect } from "chai";
import nock from "./test/helpers/nock";
import * as sinon from "sinon";

import { configstore } from "./configstore";
import { fetchWebSetup, getCachedWebSetup } from "./fetchWebSetup";
import { firebaseApiOrigin, hostingApiOrigin } from "./api";
import { FirebaseError } from "./error";

describe("fetchWebSetup module", () => {
  afterEach(() => {
    expect(nock.isDone()).to.be.true;
  });

  describe("fetchWebSetup", () => {
    let configSetStub: sinon.SinonStub;

    beforeEach(() => {
      sinon.stub(configstore, "get");
      configSetStub = sinon.stub(configstore, "set").returns();
    });

    afterEach(() => {
      sinon.restore();
    });

    it("should fetch the web app config", async () => {
      const projectId = "foo";
      nock(firebaseApiOrigin())
        .get(`/v1beta1/projects/${projectId}/webApps/-/config`)
        .reply(200, { some: "config" });

      const config = await fetchWebSetup({ project: projectId });

      expect(config).to.deep.equal({ some: "config" });
    });

    it("should store the fetched config", async () => {
      const projectId = "projectId";
      nock(firebaseApiOrigin())
        .get(`/v1beta1/projects/${projectId}/webApps/-/config`)
        .reply(200, { projectId, some: "config" });

      await fetchWebSetup({ project: projectId });

      expect(configSetStub).to.have.been.calledOnceWith("webconfig", {
        [projectId]: {
          projectId,
          some: "config",
        },
      });
      expect(nock.isDone()).to.be.true;
    });

    it("should throw an error if the request fails", async () => {
      const projectId = "foo";
      nock(firebaseApiOrigin())
        .get(`/v1beta1/projects/${projectId}/webApps/-/config`)
        .reply(404, { error: "Not Found" });

      await expect(fetchWebSetup({ project: projectId })).to.eventually.be.rejectedWith(
        FirebaseError,
        "Not Found",
      );
    });

    it("should return a fake config for a demo project id", async () => {
      const projectId = "demo-project-1234";
      await expect(fetchWebSetup({ project: projectId })).to.eventually.deep.equal({
        projectId: "demo-project-1234",
        databaseURL: "https://demo-project-1234.firebaseio.com",
        storageBucket: "demo-project-1234.appspot.com",
        apiKey: "fake-api-key",
        authDomain: "demo-project-1234.firebaseapp.com",
      });
    });

    it("should use appId from the default hosting site when linked", async () => {
      const projectId = "foo";
      const appId = "1:123:web:defaultapp";
      nock(hostingApiOrigin())
        .get(`/v1beta1/projects/${projectId}/sites`)
        .reply(200, {
          sites: [
            {
              name: `projects/${projectId}/sites/${projectId}`,
              type: "DEFAULT_SITE",
              appId,
            },
          ],
        });
      nock(firebaseApiOrigin())
        .get(`/v1beta1/projects/${projectId}/webApps/${appId}/config`)
        .reply(200, { projectId, apiKey: "key" });

      const config = await fetchWebSetup({ project: projectId });

      expect(config).to.deep.equal({ projectId, appId, apiKey: "key" });
    });

    it("should use appId from the specified hosting site instead of default site", async () => {
      const projectId = "foo";
      const customSite = "custom-site";
      const defaultAppId = "1:123:web:defaultapp";
      const customAppId = "1:123:web:customapp";
      nock(hostingApiOrigin())
        .get(`/v1beta1/projects/${projectId}/sites`)
        .reply(200, {
          sites: [
            {
              name: `projects/${projectId}/sites/${projectId}`,
              type: "DEFAULT_SITE",
              appId: defaultAppId,
            },
            {
              name: `projects/${projectId}/sites/${customSite}`,
              type: "USER_SITE",
              appId: customAppId,
            },
          ],
        });
      nock(firebaseApiOrigin())
        .get(`/v1beta1/projects/${projectId}/webApps/${customAppId}/config`)
        .reply(200, { projectId, appId: customAppId, apiKey: "custom-key" });

      const config = await fetchWebSetup({ project: projectId, site: customSite });

      expect(config).to.deep.equal({ projectId, appId: customAppId, apiKey: "custom-key" });
    });

    it("should fall back to the sole web app when hosting site has no linked appId", async () => {
      const projectId = "foo";
      const appId = "1:123:web:onlyapp";
      nock(hostingApiOrigin())
        .get(`/v1beta1/projects/${projectId}/sites`)
        .reply(200, {
          sites: [
            {
              name: `projects/${projectId}/sites/${projectId}`,
              type: "DEFAULT_SITE",
            },
          ],
        });
      nock(firebaseApiOrigin())
        .get(`/v1beta1/projects/${projectId}/webApps`)
        .query({ pageSize: 100 })
        .reply(200, {
          apps: [{ appId, displayName: "Web App" }],
        });
      nock(firebaseApiOrigin())
        .get(`/v1beta1/projects/${projectId}/webApps/${appId}/config`)
        .reply(200, { projectId, apiKey: "sole-key" });

      const config = await fetchWebSetup({ project: projectId });

      expect(config).to.deep.equal({ projectId, appId, apiKey: "sole-key" });
    });

    it("should fall back to the sole web app when sites response omits sites array", async () => {
      const projectId = "foo";
      const appId = "1:123:web:onlyapp";
      nock(hostingApiOrigin()).get(`/v1beta1/projects/${projectId}/sites`).reply(200, {});
      nock(firebaseApiOrigin())
        .get(`/v1beta1/projects/${projectId}/webApps`)
        .query({ pageSize: 100 })
        .reply(200, {
          apps: [{ appId, displayName: "Web App" }],
        });
      nock(firebaseApiOrigin())
        .get(`/v1beta1/projects/${projectId}/webApps/${appId}/config`)
        .reply(200, { projectId, appId, apiKey: "sole-key" });

      const config = await fetchWebSetup({ project: projectId });

      expect(config).to.deep.equal({ projectId, appId, apiKey: "sole-key" });
    });

    it("should fall back to '-' when hosting site is unlinked and multiple web apps exist", async () => {
      const projectId = "foo";
      nock(hostingApiOrigin())
        .get(`/v1beta1/projects/${projectId}/sites`)
        .reply(200, { sites: [] });
      nock(firebaseApiOrigin())
        .get(`/v1beta1/projects/${projectId}/webApps`)
        .query({ pageSize: 100 })
        .reply(200, {
          apps: [
            { appId: "1:123:web:first", displayName: "First" },
            { appId: "1:123:web:second", displayName: "Second" },
          ],
        });
      nock(firebaseApiOrigin())
        .get(`/v1beta1/projects/${projectId}/webApps/-/config`)
        .reply(200, { projectId, apiKey: "project-key" });

      const config = await fetchWebSetup({ project: projectId });

      expect(config).to.deep.equal({ projectId, apiKey: "project-key" });
    });
  });

  describe("getCachedWebSetup", () => {
    let configGetStub: sinon.SinonStub;

    beforeEach(() => {
      sinon.stub(configstore, "set").returns();
      configGetStub = sinon.stub(configstore, "get");
    });

    afterEach(() => {
      sinon.restore();
    });

    it("should return no config if none is cached", () => {
      configGetStub.returns(undefined);

      const config = getCachedWebSetup({ project: "foo" });

      expect(config).to.be.undefined;
    });

    it("should return a stored config", () => {
      const projectId = "projectId";
      configGetStub.returns({ [projectId]: { project: projectId, some: "config" } });

      const config = getCachedWebSetup({ project: projectId });

      expect(config).to.be.deep.equal({ project: projectId, some: "config" });
    });
  });
});
