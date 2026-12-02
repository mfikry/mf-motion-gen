import { spawnSync } from "node:child_process";
import net from "node:net";

export class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.eventHandlers = new Map();
  }

  async connect(timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`CDP WebSocket connect timeout after ${timeoutMs}ms: ${this.wsUrl}`));
      }, timeoutMs);

      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;

      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve();
      });

      ws.addEventListener("error", (err) => {
        clearTimeout(timer);
        reject(new Error(`CDP WebSocket error: ${err?.message || String(err)}`));
      });

      ws.addEventListener("close", () => {
        for (const [id, entry] of this.pending.entries()) {
          clearTimeout(entry.timer);
          entry.reject(new Error(`CDP WebSocket closed before response for id=${id} (${entry.method})`));
        }
        this.pending.clear();
      });

      ws.addEventListener("message", (event) => {
        const msg = JSON.parse(typeof event.data === "string" ? event.data : event.data.toString("utf8"));
        if (msg.id !== undefined) {
          const entry = this.pending.get(msg.id);
          if (!entry) return;
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) {
            const err = new Error(`CDP ${entry.method} failed (${msg.error.code}): ${msg.error.message}`);
            err.cdpError = msg.error;
            entry.reject(err);
          } else {
            entry.resolve(msg.result || {});
          }
        } else if (msg.method) {
          const list = this.eventHandlers.get(msg.method);
          if (list) {
            for (const fn of list) {
              try {
                fn(msg.params || {}, msg.sessionId);
              } catch {
                // ignore listener throw
              }
            }
          }
        }
      });
    });
  }

  on(method, fn) {
    if (!this.eventHandlers.has(method)) this.eventHandlers.set(method, []);
    this.eventHandlers.get(method).push(fn);
  }

  waitForEvent(method, predicate = () => true, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for CDP event ${method} after ${timeoutMs}ms`));
      }, timeoutMs);
      const handler = (params, sessionId) => {
        if (predicate(params, sessionId)) {
          clearTimeout(timer);
          const list = this.eventHandlers.get(method) || [];
          this.eventHandlers.set(method, list.filter((x) => x !== handler));
          resolve({ params, sessionId });
        }
      };
      this.on(method, handler);
    });
  }

  send(method, params = {}, sessionId = undefined, timeoutMs = 15000) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`CDP socket not open for ${method}`));
    }
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout after ${timeoutMs}ms waiting for ${method}`));
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer, method });
      this.ws.send(JSON.stringify(payload));
    });
  }

  close() {
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
    }
  }
}

export async function waitForCdpEndpoint(port, timeoutMs = 15000) {
  const start = Date.now();
  const url = `http://127.0.0.1:${port}/json/version`;
  let lastErr = null;
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) {
        return await res.json();
      }
      lastErr = new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for CDP /json/version on 127.0.0.1:${port}: ${lastErr?.message}`);
}

export function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

export function inspectPortBindingAndCmdline(port, pid) {
  const psScript = `
    $tcp = Get-NetTCPConnection -LocalPort ${Number(port)} -ErrorAction SilentlyContinue | Select-Object LocalAddress, LocalPort, State, OwningProcess;
    $proc = Get-CimInstance Win32_Process -Filter "ProcessId = ${Number(pid)}" -ErrorAction SilentlyContinue | Select-Object ProcessId, Name, CommandLine;
    $children = Get-CimInstance Win32_Process -Filter "ParentProcessId = ${Number(pid)}" -ErrorAction SilentlyContinue | Select-Object ProcessId, Name, CommandLine;
    @{ tcp = @($tcp); proc = $proc; children = @($children) } | ConvertTo-Json -Depth 4 -Compress
  `;
  const res = spawnSync("powershell", ["-NoProfile", "-Command", psScript], { encoding: "utf8" });
  let parsed = null;
  try {
    parsed = JSON.parse((res.stdout || "").trim() || "{}");
  } catch {
    parsed = { rawStdout: res.stdout, rawStderr: res.stderr };
  }
  const tcpList = Array.isArray(parsed?.tcp) ? parsed.tcp : [];
  const strictlyLoopback = tcpList.length > 0 && tcpList.every((entry) => entry.LocalAddress === "127.0.0.1");
  return {
    strictlyLoopback,
    tcpBindings: tcpList,
    mainProcess: parsed?.proc || null,
    childProcesses: parsed?.children || [],
    exitCode: res.status,
  };
}

export async function verifyPortClosed(port, timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      await fetch(`http://127.0.0.1:${port}/json/version`);
      await new Promise((r) => setTimeout(r, 150));
    } catch (err) {
      const msg = `${err?.cause?.code || ""} ${err?.message || ""}`;
      if (msg.includes("ECONNREFUSED") || msg.includes("fetch failed")) {
        return { closed: true, code: err?.cause?.code || "ECONNREFUSED" };
      }
    }
  }
  return { closed: false, code: "STILL_LISTENING" };
}
