import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";

function isWsl(): boolean {
  if (process.platform !== "linux") {
    return false;
  }
  if (process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP) {
    return true;
  }
  try {
    const version = fs.readFileSync("/proc/version", "utf8");
    return /microsoft/i.test(version);
  } catch {
    return false;
  }
}

function launchDetached(
  cmd: string,
  args: string[],
  onFallback?: () => void,
): void {
  let child: ChildProcess;
  try {
    child = spawn(cmd, args, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
  } catch (err) {
    if (onFallback) {
      onFallback();
      return;
    }
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`Warning: could not open browser (${msg}).`);
    return;
  }

  child.once("error", (err) => {
    if (onFallback) {
      onFallback();
      return;
    }
    console.warn(`Warning: could not open browser (${err.message}).`);
  });
  child.unref();
}

/**
 * Open a local HTTP URL in the default system browser across Windows, macOS, Linux, and WSL.
 */
export function openBrowser(url: string): void {
  if (process.platform === "win32") {
    launchDetached("cmd", ["/c", "start", "", url]);
    return;
  }

  if (process.platform === "darwin") {
    launchDetached("open", [url]);
    return;
  }

  if (isWsl()) {
    launchDetached("wslview", [url], () => {
      launchDetached("cmd.exe", ["/c", "start", "", url]);
    });
    return;
  }

  launchDetached("xdg-open", [url]);
}
