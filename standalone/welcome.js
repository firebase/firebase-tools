const spawn = require("child_process").spawn;
const fork = require("child_process").fork;
const readline = require("readline");

const chalk = require("chalk");
const banner = `   ######## #### ########  ######## ########     ###     ######  ########  ##
   ##        ##  ##     ## ##       ##     ##  ##   ##  ##       ##        ##
   ######    ##  ########  ######   ########  #########  ######  ######    ##
   ##        ##  ##    ##  ##       ##     ## ##     ##       ## ##       
   ##       #### ##     ## ######## ########  ##     ##  ######  ########  ##
 `;
const firebaseExeArgs = process.argv.slice(2);
let firebase_bin;

function getTerminalColumns() {
  return process.stdout.columns || 80;
}

function formatExitReason(code, signal) {
  return signal
    ? `terminated by signal ${signal}`
    : `exited with code ${code}`;
}

function formatStderrSuffix(stderr) {
  const details = stderr.trim();
  return details ? `:\n${details}` : ".";
}

function spawnFirepit(extraArgs, options = {}) {
  const [exe, ...baseArgs] = firebaseExeArgs.length
    ? firebaseExeArgs
    : [process.execPath];
  const env = { ...process.env, ...options.env };
  if (baseArgs.length === 0) {
    // Prevent @yao-pkg/pkg from injecting PKG_EXECPATH=process.execPath when
    // spawning the packaged binary directly, which otherwise treats --tool:*
    // flags as JavaScript filenames and exits with empty stdout.
    env.PKG_EXECPATH = "";
  }
  return spawn(exe, [...baseArgs, ...extraArgs], {
    ...options,
    env
  });
}

(async () => {
  const columns = getTerminalColumns();
  const line = new Array(columns)
    .fill(undefined)
    .map(() => "#")
    .join("");
  const thin_line = new Array(columns)
    .fill(undefined)
    .map(() => "-")
    .join("");
  console.log(line);
  console.log("");
  console.log("     Welcome to...");
  console.log(chalk.yellow(banner));
  console.log("");
  console.log(line);
  console.log("");
  const setupOk = await CheckFirebaseTools();
  if (!setupOk) {
    process.exit(1);
    return;
  }
  console.log("");
  const loginCheckOk = await CheckIsLoggedIn();
  if (!loginCheckOk) {
    process.exit(1);
    return;
  }
  console.log("");
  console.log(
    `${chalk.green("+")} You can now use the 'firebase' or 'npm' commands!`
  );
  console.log(
    `${chalk.blue("~")} For more help see https://firebase.google.com/docs/cli/`
  );
  console.log("");
  console.log(thin_line);
  process.exit();
})();

async function CheckFirebaseTools() {
  console.log(
    `${chalk.cyan("~")} Let's make sure your Firebase CLI is ready...`
  );
  const setupCheck = await GetFirebaseToolsBins();
  if (!setupCheck.ok) {
    return false;
  }
  firebase_bin = setupCheck.bin;

  if (firebase_bin) {
    console.log(
      `${chalk.green("+")} Looks like ${chalk.green("your CLI is set up")}!`
    );
    return true;
  }

  console.log(
    `${chalk.cyan("~")} Looks like ${chalk.yellow(
      "your CLI needs to be set up"
    )}.\n`
  );
  console.log(`${chalk.cyan("~")} This may take a moment`);
  process.stdout.write(`${chalk.green("+")} Setting up environment...`);

  return new Promise(resolve => {
    const install = spawnFirepit(["--tool:force-setup"]);
    let settled = false;
    const maxLineLength = Math.max(1, getTerminalColumns() - 5);

    install.on("error", err => {
      if (settled) return;
      settled = true;
      console.error(
        `\n${chalk.red("!")} Failed to set up Firebase CLI: ${err.message}`
      );
      resolve(false);
    });

    install.stderr.on("data", buf => {
      readline.clearLine(process.stdout, 2);
      readline.cursorTo(process.stdout, 2, null);
      const line = (
        buf
          .toString()
          .split("\n")
          .filter(l => l)
          .slice(-1)[0] || ""
      )
        .trim()
        .slice(0, maxLineLength);
      process.stdout.write(line);
    });

    install.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      readline.clearLine(process.stdout, 0);
      readline.cursorTo(process.stdout, 0, null);
      if (signal || code !== 0) {
        console.error(
          `${chalk.red("!")} Firebase CLI setup ${formatExitReason(
            code,
            signal
          )}.`
        );
        resolve(false);
        return;
      }
      process.stdout.write(
        `${chalk.green("+")} Alright, ${chalk.green("your CLI is set up")}!\n`
      );
      resolve(true);
    });
  });
}

async function GetFirebaseToolsBins() {
  return new Promise(resolve => {
    const checkSpawn = spawnFirepit(["--tool:setup-check"]);
    let checkSpawnData = "";
    let checkSpawnStderr = "";
    let settled = false;

    checkSpawn.on("error", err => {
      if (settled) return;
      settled = true;
      console.error(
        `${chalk.red("!")} Failed to check Firebase CLI setup: ${err.message}`
      );
      resolve({ ok: false });
    });

    checkSpawn.stdout.on("data", buf => {
      checkSpawnData += buf;
    });

    checkSpawn.stderr.on("data", buf => {
      checkSpawnStderr += buf;
    });

    checkSpawn.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      const suffix = formatStderrSuffix(checkSpawnStderr);
      if (signal || code !== 0) {
        console.error(
          `${chalk.red(
            "!"
          )} Failed to verify Firebase CLI setup (${formatExitReason(
            code,
            signal
          )})${suffix}`
        );
        resolve({ ok: false });
        return;
      }

      let parsed;
      try {
        parsed = JSON.parse(checkSpawnData);
      } catch (err) {
        console.error(
          `${chalk.red(
            "!"
          )} Failed to parse Firebase CLI setup check output${suffix}`
        );
        resolve({ ok: false });
        return;
      }

      if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.bins)) {
        console.error(
          `${chalk.red(
            "!"
          )} Unexpected Firebase CLI setup check output: missing bins array${suffix}`
        );
        resolve({ ok: false });
        return;
      }

      if (parsed.bins.length === 0) {
        resolve({ ok: true, bin: undefined });
        return;
      }

      const firstBin = parsed.bins[0];
      if (typeof firstBin !== "string" || !firstBin.trim()) {
        console.error(
          `${chalk.red(
            "!"
          )} Unexpected Firebase CLI setup check output: invalid binary path${suffix}`
        );
        resolve({ ok: false });
        return;
      }

      resolve({ ok: true, bin: firstBin });
    });
  });
}

async function CheckIsLoggedIn() {
  if (!firebase_bin) {
    const setupCheck = await GetFirebaseToolsBins();
    if (!setupCheck.ok) {
      return false;
    }
    firebase_bin = setupCheck.bin;
  }
  if (!firebase_bin) {
    console.error(
      `${chalk.red("!")} Could not locate Firebase CLI binary after setup.`
    );
    return false;
  }
  return new Promise(resolve => {
    const finish = SimpleSpinner(
      `${chalk.cyan("~")} Checking your Firebase credentials`
    );
    const listSpawn = fork(firebase_bin, ["projects:list", "--json"], {
      silent: true
    });
    let listSpawnData = "";
    let listSpawnStderr = "";
    let settled = false;

    listSpawn.on("error", err => {
      if (settled) return;
      settled = true;
      finish("", "");
      console.error(
        `${chalk.red("!")} Failed to check Firebase credentials: ${err.message}`
      );
      resolve(false);
    });

    listSpawn.stdout.on("data", buf => {
      listSpawnData += buf;
    });

    listSpawn.stderr.on("data", buf => {
      listSpawnStderr += buf;
    });

    listSpawn.on("close", (code, signal) => {
      if (settled) return;
      let parsed;
      try {
        parsed = JSON.parse(listSpawnData);
      } catch (err) {
        parsed = undefined;
      }

      const hasValidStatus =
        !signal &&
        parsed &&
        typeof parsed === "object" &&
        (parsed.status === "success" || parsed.status === "error");
      if (!hasValidStatus || (parsed.status === "success" && code !== 0)) {
        settled = true;
        finish("", "");
        console.error(
          `${chalk.red(
            "!"
          )} Failed to check Firebase credentials (${formatExitReason(
            code,
            signal
          )})${formatStderrSuffix(listSpawnStderr)}`
        );
        resolve(false);
        return;
      }

      const isLoggedIn = parsed.status === "success";
      if (!isLoggedIn) {
        finish(
          "🚫",
          `${chalk.cyan(
            "~"
          )} Looks like you're not authenticated. ${chalk.yellow(
            "Let's log in"
          )}!\n`
        );
      } else {
        finish("", "");
      }

      const login = fork(firebase_bin, ["login"], { stdio: "inherit" });
      login.on("error", err => {
        if (settled) return;
        settled = true;
        console.error(
          `${chalk.red("!")} Failed to launch login: ${err.message}`
        );
        resolve(false);
      });
      login.on("exit", (loginCode, loginSignal) => {
        if (settled) return;
        settled = true;
        if (loginSignal || loginCode !== 0) {
          console.error(
            `${chalk.red("!")} Firebase login ${formatExitReason(
              loginCode,
              loginSignal
            )}.`
          );
          resolve(false);
          return;
        }
        resolve(true);
      });
    });
  });
}

function SimpleSpinner(message) {
  const icons = ["[/]", "[-]", "[\\]", "[-]", "[|]"];
  let index = 0;

  const cancel = setInterval(() => {
    readline.clearLine(process.stdout, 0);
    readline.cursorTo(process.stdout, 0, null);
    process.stdout.write(message + chalk.white(icons[index]));

    index++;
    index %= icons.length;
  }, 300);

  return (_, final_message) => {
    clearInterval(cancel);
    readline.clearLine(process.stdout, 0);
    readline.cursorTo(process.stdout, 0, null);
    process.stdout.write(final_message);
  };
}
