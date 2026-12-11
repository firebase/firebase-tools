import { expect } from "chai";
import * as mockfs from "mock-fs";
import * as os from "os";
import * as path from "path";
import nock from "../../../test/helpers/nock";
import { isCrashlyticsAvailable } from "./availability";
import { McpContext } from "../../types";
import { Config } from "../../../config";
import { FirebaseMcpServer } from "../..";
import { RC } from "../../../rc";

describe("isCrashlyticsAvailable", () => {
  const host = new FirebaseMcpServer({});

  afterEach(() => {
    mockfs.restore();
    nock.cleanAll();
  });

  const mockContext = (projectDir: string): McpContext => ({
    projectId: "test-project",
    accountEmail: null,
    config: {
      projectDir: projectDir,
    } as Config,
    host,
    rc: {} as RC,
    firebaseCliCommand: "firebase",
    isBillingEnabled: false,
  });

  it("should return true for an Android project with Crashlytics in build.gradle", async () => {
    mockfs({
      "/test-dir": {
        android: {
          "build.gradle":
            "dependencies { implementation 'com.google.firebase:firebase-crashlytics' }",
          src: { main: {} },
        },
      },
    });

    const result = await isCrashlyticsAvailable(mockContext("/test-dir"));

    expect(result).to.be.true;
  });

  it("should return true for an Android project with Crashlytics in build.gradle.kts", async () => {
    mockfs({
      "/test-dir": {
        android: {
          "build.gradle.kts":
            'dependencies { implementation("com.google.firebase:firebase-crashlytics") }',
          src: { main: {} },
        },
      },
    });

    const result = await isCrashlyticsAvailable(mockContext("/test-dir"));

    expect(result).to.be.true;
  });

  it("should return true for an Android project with Crashlytics plugin alias", async () => {
    mockfs({
      "/test-dir": {
        android: {
          "build.gradle.kts": "plugins { alias(libs.plugins.firebase.crashlytics) }",
          src: { main: {} },
        },
      },
    });

    const result = await isCrashlyticsAvailable(mockContext("/test-dir"));

    expect(result).to.be.true;
  });

  it("should return true for an Android project with Crashlytics ktx dependency", async () => {
    mockfs({
      "/test-dir": {
        android: {
          "build.gradle.kts": "dependencies { implementation(libs.firebase.crashlytics.ktx) }",
          src: { main: {} },
        },
      },
    });

    const result = await isCrashlyticsAvailable(mockContext("/test-dir"));

    expect(result).to.be.true;
  });

  it("should return true for an Android project with 'apply plugin' syntax", async () => {
    mockfs({
      "/test-dir": {
        android: {
          "build.gradle": "apply plugin: 'com.google.firebase.crashlytics'",
          src: { main: {} },
        },
      },
    });

    const result = await isCrashlyticsAvailable(mockContext("/test-dir"));

    expect(result).to.be.true;
  });

  it("should return true for an Android project with plugins block ID", async () => {
    mockfs({
      "/test-dir": {
        android: {
          "build.gradle": "plugins { id 'com.google.firebase.crashlytics' }",
          src: { main: {} },
        },
      },
    });

    const result = await isCrashlyticsAvailable(mockContext("/test-dir"));

    expect(result).to.be.true;
  });

  it("should return true for an Android project with buildscript dependency", async () => {
    mockfs({
      "/test-dir": {
        android: {
          "build.gradle":
            "buildscript { dependencies { classpath 'com.google.firebase:firebase-crashlytics-gradle:2.9.1' } }",
          src: { main: {} },
        },
      },
    });

    const result = await isCrashlyticsAvailable(mockContext("/test-dir"));

    expect(result).to.be.true;
  });

  it("should return false for an Android project without Crashlytics", async () => {
    mockfs({
      "/test-dir": {
        android: {
          "build.gradle": "dependencies { }",
          src: { main: {} },
        },
      },
    });

    const result = await isCrashlyticsAvailable(mockContext("/test-dir"));

    expect(result).to.be.false;
  });

  it("should return true for an iOS project with Firebase/Crashlytics in Podfile", async () => {
    mockfs({
      "/test-dir": {
        ios: {
          Podfile: "pod 'Firebase/Crashlytics'",
          "Project.xcodeproj": {},
        },
      },
    });

    const result = await isCrashlyticsAvailable(mockContext("/test-dir"));

    expect(result).to.be.true;
  });

  it("should return true for an iOS project with FirebaseCrashlytics in Podfile", async () => {
    mockfs({
      "/test-dir": {
        ios: {
          Podfile: "pod 'FirebaseCrashlytics'",
          "Project.xcodeproj": {},
        },
      },
    });

    const result = await isCrashlyticsAvailable(mockContext("/test-dir"));

    expect(result).to.be.true;
  });

  it("should return true for an iOS project with Crashlytics in Package.swift", async () => {
    mockfs({
      "/test-dir": {
        ios: {
          "Package.swift": '.product(name: "FirebaseCrashlytics", package: "Firebase"),',
          "Project.xcodeproj": {},
        },
      },
    });

    const result = await isCrashlyticsAvailable(mockContext("/test-dir"));

    expect(result).to.be.true;
  });

  it("should return true for an iOS project with Crashlytics in Cartfile", async () => {
    mockfs({
      "/test-dir": {
        ios: {
          Cartfile: 'github "firebase/firebase-ios-sdk/Crashlytics"',
          "Project.xcodeproj": {},
        },
      },
    });

    const result = await isCrashlyticsAvailable(mockContext("/test-dir"));

    expect(result).to.be.true;
  });

  it("should return true for an iOS project with Crashlytics binary in Cartfile", async () => {
    mockfs({
      "/test-dir": {
        ios: {
          Cartfile:
            'binary "https://dl.google.com/firebase/ios/carthage/FirebaseCrashlyticsBinary.json"\ngithub "firebase/firebase-ios-sdk/Crashlytics"',
          "Project.xcodeproj": {},
        },
      },
    });

    const result = await isCrashlyticsAvailable(mockContext("/test-dir"));

    expect(result).to.be.true;
  });

  it("should return false for an iOS project without Crashlytics", async () => {
    mockfs({
      "/test-dir": {
        ios: {
          Podfile: "pod 'Firebase/Core'",
          "Project.xcodeproj": {},
        },
      },
    });

    const result = await isCrashlyticsAvailable(mockContext("/test-dir"));

    expect(result).to.be.false;
  });

  it("should return true for an iOS project with Crashlytics in project.pbxproj", async () => {
    mockfs({
      "/test-dir": {
        ios: {
          "Project.xcodeproj": {
            "project.pbxproj":
              "/* Begin PBXBuildFile section */  /* FirebaseCore in Frameworks */ = {isa = PBXBuildFile; /* FirebaseCore */; }; /* FirebaseCrashlytics in Frameworks */ = {isa = PBXBuildFile; /* FirebaseCrashlytics */; }; /* End PBXBuildFile section */",
          },
        },
      },
    });

    const result = await isCrashlyticsAvailable(mockContext("/test-dir"));

    expect(result).to.be.true;
  });

  it("should return true for a Flutter project with Crashlytics in pubspec.yaml", async () => {
    mockfs({
      "/test-dir": {
        "pubspec.yaml": "dependencies:\n  firebase_crashlytics: ^2.0.0",
        ios: { "Runner.xcodeproj": {} },
        android: { src: { main: {} } },
      },
    });

    const result = await isCrashlyticsAvailable(mockContext("/test-dir"));

    expect(result).to.be.true;
  });

  it("should return true for a Flutter project with Crashlytics in pubspec.lock", async () => {
    mockfs({
      "/test-dir": {
        "pubspec.yaml": "dependencies:\n  shared_core: ^1.0.0",
        "pubspec.lock": "packages:\n  firebase_crashlytics:\n    version: 3.0.0",
        ios: { "Runner.xcodeproj": {} },
        android: { src: { main: {} } },
      },
    });

    const result = await isCrashlyticsAvailable(mockContext("/test-dir"));

    expect(result).to.be.true;
  });

  it("should return false for a Flutter project without Crashlytics", async () => {
    mockfs({
      "/test-dir": {
        "pubspec.yaml": "dependencies:\n  firebase_core: ^1.0.0",
        ios: { "Runner.xcodeproj": {} },
        android: { src: { main: {} } },
      },
    });

    const result = await isCrashlyticsAvailable(mockContext("/test-dir"));

    expect(result).to.be.false;
  });

  it("should return true for a Unity project with Crashlytics in Packages/manifest.json", async () => {
    mockfs({
      "/test-dir": {
        ProjectSettings: { "ProjectVersion.txt": "m_EditorVersion: 2022.3.10f1" },
        Packages: {
          "manifest.json": JSON.stringify({
            dependencies: {
              "com.google.firebase.app": "12.4.0",
              "com.google.firebase.crashlytics": "12.4.0",
            },
          }),
        },
      },
    });

    const result = await isCrashlyticsAvailable(mockContext("/test-dir"));

    expect(result).to.be.true;
  });

  it("should return true for a Unity project with CrashlyticsDependencies.xml", async () => {
    mockfs({
      "/test-dir": {
        ProjectSettings: { "ProjectVersion.txt": "m_EditorVersion: 2022.3.10f1" },
        Assets: {
          Firebase: {
            Editor: {
              "CrashlyticsDependencies.xml": "<dependencies></dependencies>",
            },
          },
        },
      },
    });

    const result = await isCrashlyticsAvailable(mockContext("/test-dir"));

    expect(result).to.be.true;
  });

  it("should return true for a Unity project with Firebase.Crashlytics.dll", async () => {
    mockfs({
      "/test-dir": {
        ProjectSettings: { "ProjectVersion.txt": "m_EditorVersion: 2022.3.10f1" },
        Assets: {
          Firebase: {
            Plugins: {
              iOS: {
                "Firebase.Crashlytics.dll": "binary",
              },
            },
          },
        },
      },
    });

    const result = await isCrashlyticsAvailable(mockContext("/test-dir"));

    expect(result).to.be.true;
  });

  it("should return true for a Unity project with Crashlytics in mainTemplate.gradle", async () => {
    mockfs({
      "/test-dir": {
        ProjectSettings: { "ProjectVersion.txt": "m_EditorVersion: 2022.3.10f1" },
        Assets: {
          Plugins: {
            Android: {
              "mainTemplate.gradle":
                "dependencies { implementation 'com.google.firebase:firebase-crashlytics:18.6.0' }",
            },
          },
        },
      },
    });

    const result = await isCrashlyticsAvailable(mockContext("/test-dir"));

    expect(result).to.be.true;
  });

  it("should return true for a Unity project with Crashlytics in mainTemplate.gradle.kts", async () => {
    mockfs({
      "/test-dir": {
        ProjectSettings: { "ProjectVersion.txt": "m_EditorVersion: 2022.3.10f1" },
        Assets: {
          Plugins: {
            Android: {
              "mainTemplate.gradle.kts":
                'dependencies { implementation("com.google.firebase:firebase-crashlytics:18.6.0") }',
            },
          },
        },
      },
    });

    const result = await isCrashlyticsAvailable(mockContext("/test-dir"));

    expect(result).to.be.true;
  });

  it("should return false for a Unity project without Crashlytics", async () => {
    mockfs({
      "/test-dir": {
        ProjectSettings: { "ProjectVersion.txt": "m_EditorVersion: 2022.3.10f1" },
        Packages: {
          "manifest.json": JSON.stringify({
            dependencies: {
              "com.google.firebase.app": "12.4.0",
            },
          }),
        },
        Assets: {},
      },
    });

    const result = await isCrashlyticsAvailable(mockContext("/test-dir"));

    expect(result).to.be.false;
  });

  it("should return false for a project with no mobile platforms", async () => {
    mockfs({
      "/test-dir": {
        "package.json": '{ "name": "web-app" }',
        "index.html": "<html></html>",
      },
    });

    const result = await isCrashlyticsAvailable(mockContext("/test-dir"));

    expect(result).to.be.false;
  });

  it("should return true for a Web project with matching telemetry config and app ID", async () => {
    mockfs({
      "/test-dir": {
        "package.json": JSON.stringify({}),
        "firebase.js": 'const firebaseConfig = { appId: "1:12345:web:67890" };',
      },
    });

    nock("https://firebasetelemetryadmin.googleapis.com")
      .get("/v1alpha/projects/test-project/locations/global/configs")
      .reply(200, {
        configs: [
          {
            name: "projects/test-project/locations/global/configs/1:12345:web:67890",
            appId: "1:12345:web:67890",
          },
        ],
      });

    const result = await isCrashlyticsAvailable(mockContext("/test-dir"));

    expect(result).to.be.true;
    expect(nock.isDone()).to.be.true;
  });

  it("should return false for a Web project with non-matching telemetry config app ID", async () => {
    mockfs({
      "/test-dir": {
        "package.json": JSON.stringify({}),
        "firebase.js": 'const firebaseConfig = { appId: "1:12345:web:67890" };',
      },
    });

    nock("https://firebasetelemetryadmin.googleapis.com")
      .get("/v1alpha/projects/test-project/locations/global/configs")
      .reply(200, {
        configs: [
          {
            name: "projects/test-project/locations/global/configs/1:99999:web:00000",
            appId: "1:99999:web:00000",
          },
        ],
      });

    const result = await isCrashlyticsAvailable(mockContext("/test-dir"));

    expect(result).to.be.false;
    expect(nock.isDone()).to.be.true;
  });

  it("should return false for a Web project with no telemetry configs", async () => {
    mockfs({
      "/test-dir": {
        "package.json": JSON.stringify({}),
      },
    });

    nock("https://firebasetelemetryadmin.googleapis.com")
      .get("/v1alpha/projects/test-project/locations/global/configs")
      .reply(200, { configs: [] });

    const result = await isCrashlyticsAvailable(mockContext("/test-dir"));

    expect(result).to.be.false;
    expect(nock.isDone()).to.be.true;
  });

  it("should return false for a Web project when ListConfigs endpoint returns 404", async () => {
    mockfs({
      "/test-dir": {
        "package.json": JSON.stringify({}),
      },
    });

    nock("https://firebasetelemetryadmin.googleapis.com")
      .get("/v1alpha/projects/test-project/locations/global/configs")
      .reply(404, { error: { message: "Not found" } });

    const result = await isCrashlyticsAvailable(mockContext("/test-dir"));

    expect(result).to.be.false;
    expect(nock.isDone()).to.be.true;
  });

  it("should return true if any platform uses crashlytics in a multi-platform project", async () => {
    mockfs({
      "/test-dir": {
        android: {
          "build.gradle":
            "dependencies { implementation 'com.google.firebase:firebase-crashlytics' }",
          src: { main: {} },
        },
        ios: {
          Podfile: "pod 'Firebase/Core'",
          "Project.xcodeproj": {},
        },
      },
    });

    const result = await isCrashlyticsAvailable(mockContext("/test-dir"));

    expect(result).to.be.true;
  });

  for (const [label, dir] of [
    ["the home directory", os.homedir()],
    ["the filesystem root", path.parse(os.homedir()).root],
  ]) {
    it(`should not scan ${label} even when it holds a Crashlytics app`, async () => {
      mockfs({
        [path.join(os.homedir(), "code", "android")]: {
          "build.gradle":
            "dependencies { implementation 'com.google.firebase:firebase-crashlytics' }",
          src: { main: {} },
        },
      });

      const result = await isCrashlyticsAvailable(mockContext(dir));

      expect(result).to.be.false;
    });
  }
});
