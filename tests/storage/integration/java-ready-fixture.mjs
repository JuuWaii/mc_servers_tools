// 可管理的 Java READY fixture：不是 Minecraft，只用于测试 product 的 console/save/flush 协议。
// 启动后打印 READY/Done 行，并从 stdin 读取命令，按 mode 输出（可模拟确认、聊天假阳性、不确认）。
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { testDir } from '../helpers.mjs';

const SOURCE = `import java.io.*;
public class ReadyFixture {
  public static void main(String[] args) throws Exception {
    String mode = args.length > 0 ? args[0] : "normal";
    if (mode.equals("vanilla-1.20.4")) {
      System.out.println("[12:34:56] [Server thread/INFO]: Starting minecraft server version 1.20.4 (fixture, not real MC)");
      System.out.println("[12:34:56] [Server thread/INFO]: Done (0.123s)! For help, type \\"help\\"");
    } else {
      System.out.println("[Server thread/INFO]: Starting minecraft server version 1.21.4 (fixture, not real MC)");
      System.out.println("[Server thread/INFO]: Done (0.123s)! For help, type \\"help\\"");
    }
    System.out.flush();
    BufferedReader in = new BufferedReader(new InputStreamReader(System.in));
    String line;
    while ((line = in.readLine()) != null) {
      String cmd = line.trim();
      if (cmd.startsWith("function mc001:hot_backup_")) {
        System.out.println("[Server thread/INFO]: Unknown function " + cmd.substring(9));
      } else if (cmd.equals("save-off")) {
        if (!mode.equals("no-save-off")) {
          System.out.println(mode.equals("vanilla-1.20.4")
            ? "[12:34:56] [Server thread/INFO]: Automatic saving is now disabled"
            : "[Server thread/INFO]: Automatic saving is now disabled");
        }
      } else if (cmd.equals("save-all flush")) {
        if (mode.equals("false-positive")) System.out.println("[Server thread/INFO]: <Steve> Saved the game");
        else if (mode.equals("generic-saved")) System.out.println("[Server thread/INFO]: Saved");
        else if (mode.equals("wrong-thread")) System.out.println("[Async Chat Thread - #0/INFO]: Saved the game");
        else if (mode.equals("timestamped")) System.out.println("[12:34:56] [Server thread/INFO]: Saved the game");
        else if (mode.equals("paper-format")) System.out.println("[12:34:56 INFO]: Saved the game");
        else if (mode.equals("vanilla-1.20.4")) System.out.println("[12:34:56] [Server thread/INFO]: Saved the game");
        else if (!mode.equals("ignore-flush")) System.out.println("[Server thread/INFO]: Saved the game");
      } else if (cmd.equals("save-on")) {
        System.out.println(mode.equals("no-save-on") ? "[Server thread/INFO]: save-on reached fixture" : mode.equals("vanilla-1.20.4")
          ? "[12:34:56] [Server thread/INFO]: Automatic saving is now enabled"
          : "[Server thread/INFO]: Automatic saving is now enabled");
      } else if (cmd.equals("stop")) {
        break;
      }
      System.out.flush();
    }
  }
}
`;

let compiled = null;

export async function ensureJavaFixtureCompiled() {
  if (compiled) return compiled;
  const dir = testDir('java-ready-fixture');
  const src = path.join(dir, 'ReadyFixture.java');
  const classes = path.join(dir, 'classes');
  fs.mkdirSync(classes, { recursive: true });
  fs.writeFileSync(src, SOURCE);
  const out = spawn('javac', ['-d', classes, src], { stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  out.stderr.on('data', (c) => (err += c));
  const code = await new Promise((resolve) => out.once('exit', resolve));
  if (code !== 0) throw new Error(`javac failed: ${err.slice(0, 500)}`);
  compiled = { dir, classes };
  return compiled;
}

export function procStartText(pid) {
  try {
    return execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8' }).trim() || null;
  } catch {
    return null;
  }
}

/** 启动 Java READY fixture；返回 child/lines/ready/stop。 */
export async function startJavaReadyFixture(mode = 'normal') {
  const { classes } = await ensureJavaFixtureCompiled();
  const child = spawn('java', ['-cp', classes, 'ReadyFixture', mode], { stdio: ['pipe', 'pipe', 'pipe'] });
  const lines = [];
  let buffer = '';
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`java fixture not ready; lines=${lines.slice(-5).join(' | ')}`)), 15000);
    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const parts = buffer.split(/\r?\n/);
      buffer = parts.pop() ?? '';
      for (const line of parts) {
        lines.push(line);
        if (/Done \(/.test(line)) {
          clearTimeout(timer);
          resolve(line);
        }
      }
    });
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      if (code !== 0 && lines.length === 0) reject(new Error(`java fixture exited ${code}`));
    });
  });
  return {
    child,
    lines,
    ready,
    async stop() {
      try {
        child.stdin.write('stop\n');
      } catch {
        /* ignore */
      }
      const exited = new Promise((resolve) => child.once('exit', resolve));
      const timed = await Promise.race([exited, new Promise((resolve) => setTimeout(() => resolve(null), 2000))]);
      if (!timed) {
        try {
          child.kill('SIGKILL');
        } catch {
          /* ignore */
        }
      }
    },
  };
}
