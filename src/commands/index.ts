import { CLIClient } from "../command";
import * as experiments from "../experiments";

type CommandRunner = ((...args: any[]) => Promise<any>) & { load: () => void };

/**
 * Loads all commands for our parser.
 */
export function load(client: CLIClient): CLIClient {
  function loadCommand(name: string): CommandRunner {
    const load = () => {
      const { command: cmd } = require(`./${name}`);
      cmd.register(client);
      return cmd.runner();
    };

    const runner = (async (...args: any[]) => {
      const run = load();
      return run(...args);
    }) as CommandRunner;

    // Store the load function on the runner so we can trigger it without running.
    runner.load = () => {
      require(`./${name}`).command.register(client);
    };

    return runner;
  }

  const t0 = process.hrtime.bigint();

  client.appcheck = {};
  client.appcheck.debugtokens = {};
  client.appcheck.debugtokens.create = loadCommand("appcheck-debugtokens-create");
  client.appcheck.debugtokens.list = loadCommand("appcheck-debugtokens-list");
  client.appcheck.debugtokens.prune = loadCommand("appcheck-debugtokens-prune");
  client.appcheck.debugtokens.delete = loadCommand("appcheck-debugtokens-delete");
  client.appcheck.services = {};
  client.appcheck.services.list = loadCommand("appcheck-services-list");
  client.appcheck.services.get = loadCommand("appcheck-services-get");
  client.appcheck.services.set = loadCommand("appcheck-services-set");
  client.appcheck.providers = {};
  client.appcheck.providers.list = loadCommand("appcheck-providers-list");
  client.appcheck.providers.get = loadCommand("appcheck-providers-get");
  client.appcheck.providers.set = loadCommand("appcheck-providers-set");
  client.appcheck.apps = {};
  client.appcheck.apps.list = loadCommand("appcheck-apps-list");
  client.appdistribution = {};
  client.appdistribution.distribute = loadCommand("appdistribution-distribute");
  client.appdistribution.testers = {};
  client.appdistribution.testers.list = loadCommand("appdistribution-testers-list");
  client.appdistribution.testers.add = loadCommand("appdistribution-testers-add");
  client.appdistribution.testers.remove = loadCommand("appdistribution-testers-remove");
  client.appdistribution.groups = {};
  client.appdistribution.groups.list = loadCommand("appdistribution-groups-list");
  client.appdistribution.groups.create = loadCommand("appdistribution-groups-create");
  client.appdistribution.groups.delete = loadCommand("appdistribution-groups-delete");
  client.appdistribution.group = client.appdistribution.groups;
  client.appdistribution.testCases = {};
  client.appdistribution.testCases.export = loadCommand("appdistribution-testcases-export");
  client.appdistribution.testCases.import = loadCommand("appdistribution-testcases-import");
  client.apptesting = {};
  client.apptesting.execute = loadCommand("apptesting");
  if (experiments.isEnabled("apptesting")) {
    client.apptesting.wata = loadCommand("apptesting-wata");
  }
  client.apps = {};
  client.apps.create = loadCommand("apps-create");
  client.apps.list = loadCommand("apps-list");
  client.apps.init = loadCommand("apps-init");
  client.apps.sdkconfig = loadCommand("apps-sdkconfig");
  client.apps.android = {};
  client.apps.android.sha = {};
  client.apps.android.sha.list = loadCommand("apps-android-sha-list");
  client.apps.android.sha.create = loadCommand("apps-android-sha-create");
  client.apps.android.sha.delete = loadCommand("apps-android-sha-delete");
  client.auth = {};
  client.auth.export = loadCommand("auth-export");
  client.auth.import = loadCommand("auth-import");
  client.crashlytics = {};
  client.crashlytics.setup = loadCommand("crashlytics-setup");
  client.crashlytics.symbols = {};
  client.crashlytics.symbols.upload = loadCommand("crashlytics-symbols-upload");
  client.crashlytics.mappingfile = {};
  client.crashlytics.mappingfile.generateid = loadCommand("crashlytics-mappingfile-generateid");
  client.crashlytics.mappingfile.upload = loadCommand("crashlytics-mappingfile-upload");
  client.crashlytics.sourcemap = {};
  client.crashlytics.sourcemap.upload = loadCommand("crashlytics-sourcemap-upload");
  client.crashlytics.heapdumps = {};
  client.crashlytics.heapdumps.enable = loadCommand("crashlytics-heapdumps-enable");
  client.crashlytics.heapdumps.disable = loadCommand("crashlytics-heapdumps-disable");
  client.crashlytics.heapdumps.status = loadCommand("crashlytics-heapdumps-status");
  client.crashlytics.issues = {};
  client.crashlytics.issues.get = loadCommand("crashlytics-issues-get");
  if (experiments.isEnabled("crashlyticswritecli")) {
    client.crashlytics.issues.update = loadCommand("crashlytics-issues-update");
    client.crashlytics.notes = {};
    client.crashlytics.notes.list = loadCommand("crashlytics-notes-list");
    client.crashlytics.notes.create = loadCommand("crashlytics-notes-create");
    client.crashlytics.notes.delete = loadCommand("crashlytics-notes-delete");
  }
  client.crashlytics.events = {};
  client.crashlytics.events.list = loadCommand("crashlytics-events-list");
  client.crashlytics.events.get = loadCommand("crashlytics-events-get");
  client.crashlytics.reports = {};
  client.crashlytics.reports.list = loadCommand("crashlytics-reports-list");
  client.crashlytics.reports.get = loadCommand("crashlytics-reports-get");
  client.database = {};
  client.database.get = loadCommand("database-get");
  client.database.import = loadCommand("database-import");
  client.database.instances = {};
  client.database.instances.create = loadCommand("database-instances-create");
  client.database.instances.list = loadCommand("database-instances-list");
  client.database.profile = loadCommand("database-profile");
  client.database.push = loadCommand("database-push");
  client.database.remove = loadCommand("database-remove");
  if (experiments.isEnabled("rtdbrules")) {
    client.database.rules = {};
    client.database.rules.get = loadCommand("database-rules-get");
    client.database.rules.list = loadCommand("database-rules-list");
    client.database.rules.stage = loadCommand("database-rules-stage");
    client.database.rules.canary = loadCommand("database-rules-canary");
    client.database.rules.release = loadCommand("database-rules-release");
  }
  client.database.set = loadCommand("database-set");
  client.database.settings = {};
  client.database.settings.get = loadCommand("database-settings-get");
  client.database.settings.set = loadCommand("database-settings-set");
  client.database.update = loadCommand("database-update");
  client.deploy = loadCommand("deploy");
  client.developerknowledge = {};
  client.developerknowledge.answer = loadCommand("developerknowledge-answer");
  client.developerknowledge.documents = {};
  client.developerknowledge.documents.get = loadCommand("developerknowledge-documents-get");
  client.developerknowledge.documents.search = loadCommand("developerknowledge-documents-search");
  client.emulators = {};
  client.emulators.exec = loadCommand("emulators-exec");
  client.emulators.export = loadCommand("emulators-export");
  client.emulators.start = loadCommand("emulators-start");
  client.experiments = {};
  client.experiments.list = loadCommand("experiments-list");
  client.experiments.describe = loadCommand("experiments-describe");
  client.experiments.enable = loadCommand("experiments-enable");
  client.experiments.disable = loadCommand("experiments-disable");
  client.ext = loadCommand("ext");
  client.ext.configure = loadCommand("ext-configure");
  client.ext.info = loadCommand("ext-info");
  client.ext.export = loadCommand("ext-export");
  client.ext.install = loadCommand("ext-install");
  client.ext.list = loadCommand("ext-list");
  client.ext.uninstall = loadCommand("ext-uninstall");
  client.ext.update = loadCommand("ext-update");
  if (experiments.isEnabled("extMigrationFeatures")) {
    client.ext.migrate = loadCommand("ext-migrate");
  }
  client.ext.sdk = {};
  client.ext.sdk.install = loadCommand("ext-sdk-install");
  client.ext.dev = {};
  client.ext.dev.init = loadCommand("ext-dev-init");
  client.ext.dev.list = loadCommand("ext-dev-list");
  client.ext.dev.register = loadCommand("ext-dev-register");
  client.ext.dev.deprecate = loadCommand("ext-dev-deprecate");
  client.ext.dev.undeprecate = loadCommand("ext-dev-undeprecate");
  client.ext.dev.upload = loadCommand("ext-dev-upload");
  client.ext.dev.usage = loadCommand("ext-dev-usage");
  client.firestore = {};
  client.firestore.delete = loadCommand("firestore-delete");
  client.firestore.bulkDelete = loadCommand("firestore-bulkdelete");
  client.firestore.indexes = loadCommand("firestore-indexes-list");
  client.firestore.locations = loadCommand("firestore-locations");
  client.firestore.operations = {};
  client.firestore.operations.cancel = loadCommand("firestore-operations-cancel");
  client.firestore.operations.describe = loadCommand("firestore-operations-describe");
  client.firestore.operations.list = loadCommand("firestore-operations-list");
  client.firestore.databases = {};
  client.firestore.databases.list = loadCommand("firestore-databases-list");
  client.firestore.databases.get = loadCommand("firestore-databases-get");
  client.firestore.databases.create = loadCommand("firestore-databases-create");
  client.firestore.databases.update = loadCommand("firestore-databases-update");
  client.firestore.databases.delete = loadCommand("firestore-databases-delete");
  client.firestore.databases.restore = loadCommand("firestore-databases-restore");
  client.firestore.databases.clone = loadCommand("firestore-databases-clone");
  client.firestore.backups = {};
  client.firestore.backups.schedules = {};
  client.firestore.backups.list = loadCommand("firestore-backups-list");
  client.firestore.backups.get = loadCommand("firestore-backups-get");
  client.firestore.backups.delete = loadCommand("firestore-backups-delete");
  client.firestore.backups.schedules.list = loadCommand("firestore-backups-schedules-list");
  client.firestore.backups.schedules.create = loadCommand("firestore-backups-schedules-create");
  client.firestore.backups.schedules.update = loadCommand("firestore-backups-schedules-update");
  client.firestore.backups.schedules.delete = loadCommand("firestore-backups-schedules-delete");
  client.functions = {};
  client.functions.config = {};
  client.functions.config.clone = loadCommand("functions-config-clone");
  client.functions.config.export = loadCommand("functions-config-export");
  client.functions.config.get = loadCommand("functions-config-get");
  client.functions.config.set = loadCommand("functions-config-set");
  client.functions.config.unset = loadCommand("functions-config-unset");
  client.functions.delete = loadCommand("functions-delete");
  if (experiments.isEnabled("functionsiac")) {
    client.functions.export = loadCommand("functions-export");
  }
  client.functions.log = loadCommand("functions-log");
  client.functions.shell = loadCommand("functions-shell");
  client.functions.list = loadCommand("functions-list");
  client.functions.lifecycle = {};
  client.functions.lifecycle.list = loadCommand("functions-lifecycle-list");
  client.functions.lifecycle.run = loadCommand("functions-lifecycle-run");
  if (experiments.isEnabled("deletegcfartifacts")) {
    client.functions.deletegcfartifacts = loadCommand("functions-deletegcfartifacts");
  }
  client.functions.secrets = {};
  client.functions.secrets.access = loadCommand("functions-secrets-access");
  client.functions.secrets.destroy = loadCommand("functions-secrets-destroy");
  client.functions.secrets.get = loadCommand("functions-secrets-get");
  client.functions.secrets.describe = loadCommand("functions-secrets-describe");
  client.functions.secrets.prune = loadCommand("functions-secrets-prune");
  client.functions.secrets.set = loadCommand("functions-secrets-set");
  client.functions.artifacts = {};
  client.functions.artifacts.setpolicy = loadCommand("functions-artifacts-setpolicy");
  if (experiments.isEnabled("kits")) {
    client.functions.kits = {};
    client.functions.kits.install = loadCommand("functions-kits-install");
    client.functions.kits.uninstall = loadCommand("functions-kits-uninstall");
    client.functions.kits.list = loadCommand("functions-kits-list");
  }
  client.help = loadCommand("help");
  client.hosting = {};
  client.hosting.channel = {};
  client.hosting.channel.create = loadCommand("hosting-channel-create");
  client.hosting.channel.delete = loadCommand("hosting-channel-delete");
  client.hosting.channel.deploy = loadCommand("hosting-channel-deploy");
  client.hosting.channel.list = loadCommand("hosting-channel-list");
  client.hosting.channel.open = loadCommand("hosting-channel-open");
  client.hosting.clone = loadCommand("hosting-clone");
  client.hosting.disable = loadCommand("hosting-disable");
  client.hosting.sites = {};
  client.hosting.sites.create = loadCommand("hosting-sites-create");
  client.hosting.sites.delete = loadCommand("hosting-sites-delete");
  client.hosting.sites.get = loadCommand("hosting-sites-get");
  client.hosting.sites.list = loadCommand("hosting-sites-list");
  client.init = loadCommand("init");
  if (experiments.isEnabled("internaltesting")) {
    client.internaltesting = {};
    client.internaltesting.frameworks = {};
    client.internaltesting.frameworks.compose = loadCommand("internaltesting-frameworks-compose");
    client.internaltesting.functions = {};
    client.internaltesting.functions.discover = loadCommand("internaltesting-functions-discover");
  }
  if (experiments.isEnabled("apphosting")) {
    client.apphosting = {};
    client.apphosting.backends = {};
    client.apphosting.backends.list = loadCommand("apphosting-backends-list");
    client.apphosting.backends.create = loadCommand("apphosting-backends-create");
    client.apphosting.backends.get = loadCommand("apphosting-backends-get");
    client.apphosting.backends.delete = loadCommand("apphosting-backends-delete");
    client.apphosting.secrets = {};
    client.apphosting.secrets.set = loadCommand("apphosting-secrets-set");
    client.apphosting.secrets.revokeaccess = loadCommand("apphosting-secrets-revokeaccess");
    client.apphosting.secrets.grantaccess = loadCommand("apphosting-secrets-grantaccess");
    client.apphosting.secrets.describe = loadCommand("apphosting-secrets-describe");
    client.apphosting.secrets.access = loadCommand("apphosting-secrets-access");
    client.apphosting.rollouts = {};
    client.apphosting.rollouts.create = loadCommand("apphosting-rollouts-create");
    client.apphosting.config = {};
    if (experiments.isEnabled("internaltesting")) {
      client.apphosting.builds = {};
      client.apphosting.builds.get = loadCommand("apphosting-builds-get");
      client.apphosting.builds.create = loadCommand("apphosting-builds-create");
      client.apphosting.repos = {};
      client.apphosting.repos.create = loadCommand("apphosting-repos-create");
      client.apphosting.rollouts.list = loadCommand("apphosting-rollouts-list");
    }
  }
  client.ailogic = {};
  client.ailogic.providers = {};
  client.ailogic.providers.enable = loadCommand("ailogic-providers-enable");
  client.ailogic.providers.disable = loadCommand("ailogic-providers-disable");
  client.ailogic.providers.list = loadCommand("ailogic-providers-list");
  client.ailogic.config = {};
  client.ailogic.config.get = loadCommand("ailogic-config-get");
  client.ailogic.config.set = loadCommand("ailogic-config-set");
  client.ailogic.templates = {};
  client.ailogic.templates.list = loadCommand("ailogic-templates-list");
  client.ailogic.templates.get = loadCommand("ailogic-templates-get");
  client.ailogic.templates.delete = loadCommand("ailogic-templates-delete");
  client.ailogic.templates.lock = loadCommand("ailogic-templates-lock");
  client.ailogic.templates.unlock = loadCommand("ailogic-templates-unlock");

  client.login = loadCommand("login");
  client.login.add = loadCommand("login-add");
  client.login.ci = loadCommand("login-ci");
  client.login.list = loadCommand("login-list");
  client.login.use = loadCommand("login-use");
  client.logout = loadCommand("logout");
  if (experiments.isEnabled("mcp")) {
    client.mcp = loadCommand("mcp");
  }
  client.open = loadCommand("open");
  client.projects = {};
  client.projects.addfirebase = loadCommand("projects-addfirebase");
  client.projects.create = loadCommand("projects-create");
  client.projects.list = loadCommand("projects-list");
  client.remoteconfig = {};
  client.remoteconfig.get = loadCommand("remoteconfig-get");
  client.remoteconfig.rollback = loadCommand("remoteconfig-rollback");
  client.remoteconfig.versions = {};
  client.remoteconfig.versions.list = loadCommand("remoteconfig-versions-list");
  client.remoteconfig.rollouts = {};
  client.remoteconfig.rollouts.get = loadCommand("remoteconfig-rollouts-get");
  client.remoteconfig.rollouts.list = loadCommand("remoteconfig-rollouts-list");
  client.remoteconfig.rollouts.delete = loadCommand("remoteconfig-rollouts-delete");
  client.remoteconfig.experiments = {};
  client.remoteconfig.experiments.get = loadCommand("remoteconfig-experiments-get");
  client.remoteconfig.experiments.list = loadCommand("remoteconfig-experiments-list");
  client.remoteconfig.experiments.delete = loadCommand("remoteconfig-experiments-delete");
  if (experiments.isEnabled("directcloudrun")) {
    client.run = {};
    client.run.services = {};
    client.run.services.get = loadCommand("run-services-get");
    client.run.services.list = loadCommand("run-services-list");
    client.run.services.update = loadCommand("run-services-update");
  }
  client.serve = loadCommand("serve");
  client.skills = {};
  client.skills.add = loadCommand("skills-add");
  client.skills.update = loadCommand("skills-update");
  client.skills.delete = loadCommand("skills-delete");
  client.setup = {};
  client.setup.emulators = {};
  client.setup.emulators.database = loadCommand("setup-emulators-database");
  client.setup.emulators.firestore = loadCommand("setup-emulators-firestore");
  client.setup.emulators.pubsub = loadCommand("setup-emulators-pubsub");
  client.setup.emulators.storage = loadCommand("setup-emulators-storage");
  client.setup.emulators.ui = loadCommand("setup-emulators-ui");
  client.dataconnect = {};
  client.setup.emulators.dataconnect = loadCommand("setup-emulators-dataconnect");
  client.dataconnect.execute = loadCommand("dataconnect-execute");
  client.dataconnect.services = {};
  client.dataconnect.services.list = loadCommand("dataconnect-services-list");
  client.dataconnect.sql = {};
  client.dataconnect.sql.diff = loadCommand("dataconnect-sql-diff");
  client.dataconnect.sql.setup = loadCommand("dataconnect-sql-setup");
  client.dataconnect.sql.migrate = loadCommand("dataconnect-sql-migrate");
  client.dataconnect.sql.grant = loadCommand("dataconnect-sql-grant");
  client.dataconnect.sql.shell = loadCommand("dataconnect-sql-shell");
  client.dataconnect.compile = loadCommand("dataconnect-compile");
  client.dataconnect.sdk = {};
  client.dataconnect.sdk.generate = loadCommand("dataconnect-sdk-generate");
  client.studio = {};
  client.studio.export = loadCommand("studio-export");
  client.target = loadCommand("target");
  client.target.apply = loadCommand("target-apply");
  client.target.clear = loadCommand("target-clear");
  client.target.remove = loadCommand("target-remove");
  client.use = loadCommand("use");

  const t1 = process.hrtime.bigint();
  const diffMS = (t1 - t0) / BigInt(1e6);
  if (diffMS > 100) {
    // NOTE: logger.debug doesn't work since it's not loaded yet. Comment out below to debug.
    // console.error(`Loading all commands took ${diffMS}ms`);
  }

  return client;
}
