import * as fs from "node:fs";
import { realpath } from "node:fs/promises";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import path from "node:path";

const close = promisify(fs.close),
  stat = promisify(fs.fstat),
  chmod = promisify(fs.fchmod);
const read = promisify(fs.read),
  write = promisify(fs.write),
  sync = promisify(fs.fsync);
const fail = (code, message) => Object.assign(new Error(message), { code });
let native;

async function bindings() {
  if (!["darwin", "linux"].includes(process.platform))
    throw fail("UNAVAILABLE", "Secure News storage requires macOS or glibc Linux");
  native ??= import("koffi")
    .then(({ default: koffi }) => {
      const libc = koffi.load(
        process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6",
      );
      const wrap = (declaration) => {
        const call = libc.func(declaration);
        return (...args) => {
          const result = call(...args);
          if (result < 0) {
            const number = koffi.errno();
            const code = Object.keys(koffi.os.errno).find(
              (key) => koffi.os.errno[key] === number,
            );
            throw fail(
              code ?? "UNAVAILABLE",
              `Secure storage operation failed (${code ?? number})`,
            );
          }
          return result;
        };
      };
      const open = wrap("int openat(int dirfd, const char *path, int flags, ...)");
      const closeOnExec = process.platform === "darwin" ? 0x1000000 : 0x80000;
      return {
        open: (fd, name, flags, mode) =>
          open(fd, name, flags | closeOnExec, "unsigned int", mode),
        mkdir: wrap("int mkdirat(int dirfd, const char *path, unsigned int mode)"),
        rename: wrap(
          "int renameat(int olddirfd, const char *oldpath, int newdirfd, const char *newpath)",
        ),
        unlink: wrap("int unlinkat(int dirfd, const char *path, int flags)"),
      };
    })
    .catch(() => {
      throw fail(
        "UNAVAILABLE",
        "Secure News storage native support is unavailable; reinstall News dependencies on supported macOS or glibc Linux",
      );
    });
  return native;
}

export function createStorage(vault) {
  let canonical;
  return async function withDirectory(operation) {
    const native = await bindings(),
      handles = [];
    const c = fs.constants;
    const directoryFlags = c.O_RDONLY | c.O_DIRECTORY | c.O_NOFOLLOW | c.O_NONBLOCK;
    const fileFlags = c.O_RDONLY | c.O_NOFOLLOW | c.O_NONBLOCK;
    const child = (name) => {
      if (
        typeof name !== "string" ||
        !/^[a-zA-Z0-9.-]+$/.test(name) ||
        name === "." ||
        name === ".."
      )
        throw fail("INVALID", "Invalid storage filename");
      return name;
    };
    const safeFile = async (fd, max) => {
      const info = await stat(fd);
      if (
        !info.isFile() ||
        info.nlink !== 1 ||
        (info.mode & 0o777) !== 0o600 ||
        info.size > max
      )
        throw fail("INVALID", "Stored data is unsafe");
    };
    try {
      canonical ??= realpath(path.resolve(vault));
      const base = await canonical;
      let fd = await promisify(fs.open)(path.parse(base).root, directoryFlags);
      handles.push(fd);
      for (const segment of base
        .slice(path.parse(base).root.length)
        .split(path.sep)
        .filter(Boolean)) {
        fd = native.open(fd, segment, directoryFlags, 0);
        handles.push(fd);
      }
      for (const segment of [".holi", "news"]) {
        try {
          native.mkdir(fd, segment, 0o700);
        } catch (error) {
          if (error.code !== "EEXIST") throw error;
        }
        fd = native.open(fd, segment, directoryFlags, 0);
        handles.push(fd);
        if (!(await stat(fd)).isDirectory())
          throw fail("UNAVAILABLE", "Unsafe storage directory");
        await chmod(fd, 0o700);
      }
      const anchor = fd;
      const raw = async (name, max) => {
        let file;
        try {
          file = native.open(anchor, child(name), fileFlags, 0);
          await safeFile(file, max);
          const chunks = [];
          let size = 0;
          while (true) {
            const buffer = Buffer.alloc(Math.min(16384, max + 1 - size));
            const { bytesRead } = await read(file, buffer, 0, buffer.length, null);
            if (!bytesRead) break;
            size += bytesRead;
            if (size > max) throw fail("INVALID", "Stored data is too large");
            chunks.push(buffer.subarray(0, bytesRead));
          }
          await safeFile(file, max);
          return Buffer.concat(chunks);
        } catch (error) {
          if (error.code === "ENOENT") return null;
          throw error;
        } finally {
          if (file !== undefined) await close(file);
        }
      };
      return await operation({
        read: raw,
        async replace(name, data, max, beforeRename, beforeCommit) {
          child(name);
          if (data.length > max) throw fail("INVALID", "Stored data is too large");
          const temp = `.${randomUUID()}.local.tmp`;
          let file;
          try {
            file = native.open(
              anchor,
              temp,
              c.O_WRONLY | c.O_CREAT | c.O_EXCL | c.O_NOFOLLOW | c.O_NONBLOCK,
              0o600,
            );
            await chmod(file, 0o600);
            await safeFile(file, max);
            let offset = 0;
            while (offset < data.length) {
              const { bytesWritten } = await write(
                file,
                data,
                offset,
                data.length - offset,
                null,
              );
              if (!bytesWritten)
                throw fail("UNAVAILABLE", "Storage write made no progress");
              offset += bytesWritten;
            }
            await sync(file);
            await safeFile(file, max);
            await close(file);
            file = undefined;
            await raw(name, max);
            await beforeRename?.();
            beforeCommit?.();
            native.rename(anchor, temp, anchor, name);
            await sync(anchor);
          } finally {
            try {
              if (file !== undefined) await close(file);
            } finally {
              try {
                native.unlink(anchor, temp, 0);
              } catch (error) {
                if (error.code !== "ENOENT") throw error;
              }
            }
          }
        },
      });
    } finally {
      const results = await Promise.allSettled(
        handles.reverse().map((fd) => close(fd)),
      );
      const failed = results.find((result) => result.status === "rejected");
      if (failed) throw failed.reason;
    }
  };
}
