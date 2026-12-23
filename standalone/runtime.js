/*
  -------------------------------------
  Introduction: Runtime Scripts
  -------------------------------------

  These functions are not invoked in the main firepit runtime
  but are written to the filesystem (via Function.toString())
  and then invoked from platform-specific .bat or .sh scripts

  Each of these scripts is designed to mimic a specific command
  which the Firebase CLI shells out to. It takes the same arguments
  and routes them to the correct place based on what the
  top-level command is.
 */

/*
  -------------------------------------
  "node" Command
  -------------------------------------

  This function, when placed into a script with the function
  wrapper will take a command like "node ./script.js --foo'
  and correctly spawn "./script.js" while preserving the
  "--foo" argument.
*/
exports.Script_NodeJS = function() {
  const execArgv = [];
  let script = "";
  const scriptArgv = [];

  /*
  When invoked, this script is passed arguments like...
     node {optional node args starting with --} script {args to the script}
  We loop through the args to split them properly for when we call.fork()
   */
  process.argv.slice(2).forEach((arg) => {
    if (!script) {
      if (arg.startsWith("--")) {
        execArgv.push(arg);
      } else {
        script = arg;
      }
    } else {
      scriptArgv.push(arg);
    }
  });

  require("child_process")
    .fork(script, scriptArgv, {
      env: process.env,
      cwd: process.cwd(),
      stdio: "inherit",
      execArgv
    })
    .on("exit", code => {
      process.exit(code);
    });
};

/*
  -------------------------------------
  "sh" Command
  -------------------------------------

  This function, when placed into a script with the function
  wrapper replicates the behavior of the system shell.

  The main change is that it adds locations onto the
  environment's PATH so it can locate our other shimmed
  tools. It finds references to "node" and ensures that
  they be redirected back into Firepit as well.
*/
exports.Script_ShellJS = async function() {
  const path = require("path");
  const child_process = require("child_process");
  const isWin = process.platform === "win32";
  const args = process.argv.slice(2);

  appendToPath(isWin, [
    __dirname,
    path.join(process.cwd(), "node_modules/.bin")
  ]);

  let index;
  if ((index = args.indexOf("-c")) !== -1) {
    args.splice(index, 1);
  }

  args[0] = args[0].replace(process.execPath, "node");
  
  // Helper function to detect if command needs shell processing
  function needsShellProcessing(cmd) {
    // Check for shell operators
    const shellOperators = [/&&/, /\|\|/, /\|/, /;/, /</, />/, /\$/];
    for (const op of shellOperators) {
      if (op.test(cmd)) {
        return true;
      }
    }
    
    // Check for quotes (indicating shell syntax that might need special handling)
    const quoteRegex = /["'].*["']/;
    if (quoteRegex.test(cmd)) {
      return true;
    }
    
    // Check for node -e or node --eval
    if (/node\s+(-e|--eval)\s/.test(cmd)) {
      return true;
    }
    
    // Check for escaped spaces or other shell escape sequences
    if (/\\\s/.test(cmd)) {
      return true;
    }
    
    return false;
  }
  
  // Parse command more intelligently
  const command = args[0];
  const needsShell = needsShellProcessing(command);
  
  let cmd;
  if (needsShell) {
    // For commands that need shell processing, use shell: true
    // This handles &&, quotes, node -e, etc.
    cmd = child_process.spawn(command, {
      env: process.env,
      cwd: process.cwd(),
      stdio: "inherit",
      shell: true
    });
  } else {
    // For simple commands without shell operators, use the existing logic
    // but with improved parsing to handle quotes
    const parts = [];
    let currentPart = "";
    let inQuotes = false;
    let quoteChar = "";
    
    for (let i = 0; i < command.length; i++) {
      const char = command[i];
      
      if ((char === '"' || char === "'") && !inQuotes) {
        inQuotes = true;
        quoteChar = char;
        currentPart += char;
      } else if (char === quoteChar && inQuotes) {
        inQuotes = false;
        currentPart += char;
      } else if (char === " " && !inQuotes) {
        if (currentPart) {
          parts.push(currentPart);
          currentPart = "";
        }
      } else {
        currentPart += char;
      }
    }
    
    if (currentPart) {
      parts.push(currentPart);
    }
    
    if (parts.length === 0) {
      // No command provided
      process.exit(0);
    }
    
    const cmdRuntime = parts[0];
    const cmdScript = parts.length > 1 ? parts[1] : "";
    const otherArgs = parts.length > 2 ? parts.slice(2) : [];

    if (cmdRuntime === "node") {
      let scriptPath = cmdScript;
      if (scriptPath && [".", "/"].indexOf(scriptPath[0]) === -1) {
        scriptPath = await getSafeCrossPlatformPath(
          isWin,
          path.join(process.cwd(), scriptPath)
        );
      }

      cmd = child_process.fork(scriptPath, otherArgs, {
        env: process.env,
        cwd: process.cwd(),
        stdio: "inherit"
      });
    } else {
      cmd = child_process.spawn(cmdRuntime, [cmdScript, ...otherArgs], {
        env: process.env,
        cwd: process.cwd(),
        stdio: "inherit",
        shell: false
      });
    }
  }

  cmd.on("exit", code => {
    process.exit(code);
  });
};