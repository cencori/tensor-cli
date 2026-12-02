import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type GithubReleaseSpec,
  installLspServer,
  LSP_CATALOG,
  resolveInstallSpec,
  selectReleaseAsset,
} from "./lsp-install";

let previousDisable: string | undefined;
let previousHome: string | undefined;
const dirs: string[] = [];

beforeEach(async () => {
  previousDisable = process.env.TENSOR_LSP_INSTALL_DISABLE;
  previousHome = process.env.TENSOR_LSP_HOME;
  delete process.env.TENSOR_LSP_INSTALL_DISABLE;
  const dir = await mkdtemp(join(tmpdir(), "tensor-lsp-install-"));
  dirs.push(dir);
  process.env.TENSOR_LSP_HOME = dir;
});

afterEach(async () => {
  if (previousDisable === undefined) delete process.env.TENSOR_LSP_INSTALL_DISABLE;
  else process.env.TENSOR_LSP_INSTALL_DISABLE = previousDisable;
  if (previousHome === undefined) delete process.env.TENSOR_LSP_HOME;
  else process.env.TENSOR_LSP_HOME = previousHome;
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("install spec lookup", () => {
  test("matches server ids, aliases, labels and extensions", () => {
    expect(resolveInstallSpec("rust-analyzer")?.id).toBe("rust");
    expect(resolveInstallSpec("Rust")?.id).toBe("rust");
    expect(resolveInstallSpec("rs")?.id).toBe("rust");
    expect(resolveInstallSpec(".rs")?.id).toBe("rust");
    expect(resolveInstallSpec("ts")?.id).toBe("typescript");
    expect(resolveInstallSpec("javascript")?.id).toBe("typescript");
    expect(resolveInstallSpec("pyright")?.id).toBe("pyright");
    expect(resolveInstallSpec("c++")?.id).toBe("clangd");
    expect(resolveInstallSpec("c#")?.id).toBe("csharp");
    expect(resolveInstallSpec("f#")?.id).toBe("fsharp");
    expect(resolveInstallSpec("yaml")?.id).toBe("yaml");
    expect(resolveInstallSpec(".asm")?.id).toBe("asm");
    expect(resolveInstallSpec("proto")?.id).toBe("buf");
    expect(resolveInstallSpec("dockerfile")?.id).toBe("dockerfile");
    expect(resolveInstallSpec("python lsp")?.id).toBe("pyright");
    expect(resolveInstallSpec("rust lsp server")?.id).toBe("rust");
    expect(resolveInstallSpec("Rust language server")?.id).toBe("rust");
    expect(resolveInstallSpec("install a rust lsp")?.id).toBe("rust");
  });

  test("rejects unknown languages", () => {
    expect(resolveInstallSpec("brainfuck")).toBeNull();
    expect(resolveInstallSpec("")).toBeNull();
  });

  test("every catalog group has at least one candidate with a complete recipe", () => {
    for (const group of LSP_CATALOG) {
      expect(group.candidates.length).toBeGreaterThan(0);
      for (const candidate of group.candidates) {
        expect(candidate.command.length).toBeGreaterThan(0);
        expect(candidate.install.method).toBeDefined();
      }
    }
  });
});

describe("release asset selection", () => {
  const rust: GithubReleaseSpec = {
    repo: "rust-lang/rust-analyzer",
    asset: /rust-analyzer-x86_64-unknown-linux-gnu\.gz$/,
    platformAssets: {
      "linux-x64": /rust-analyzer-x86_64-unknown-linux-gnu\.gz$/,
      "linux-arm64": /rust-analyzer-aarch64-unknown-linux-gnu\.gz$/,
      "darwin-arm64": /rust-analyzer-aarch64-apple-darwin\.gz$/,
      "win32-x64": /rust-analyzer-x86_64-pc-windows-msvc\.zip$/,
    },
  };

  const assets = [
    { name: "rust-analyzer-x86_64-unknown-linux-gnu.gz", browser_download_url: "linux-x64" },
    { name: "rust-analyzer-aarch64-unknown-linux-gnu.gz", browser_download_url: "linux-arm64" },
    { name: "rust-analyzer-aarch64-apple-darwin.gz", browser_download_url: "darwin-arm64" },
    { name: "rust-analyzer-x86_64-unknown-linux-gnu.gz.sha256", browser_download_url: "checksum" },
  ];

  test("picks the asset for the requested platform", () => {
    expect(selectReleaseAsset(assets, rust, "linux-arm64")?.browser_download_url).toBe(
      "linux-arm64",
    );
    expect(selectReleaseAsset(assets, rust, "darwin-arm64")?.browser_download_url).toBe(
      "darwin-arm64",
    );
  });

  test("never selects checksum sidecars", () => {
    expect(selectReleaseAsset(assets, rust, "linux-x64")?.browser_download_url).toBe("linux-x64");
  });

  test("does not install another platform's binary", () => {
    expect(selectReleaseAsset(assets, rust, "win32-x64")).toBeNull();
  });

  test("returns null when nothing matches", () => {
    expect(
      selectReleaseAsset(
        [{ name: "source.tar.gz", browser_download_url: "source" }],
        rust,
        "linux-x64",
      ),
    ).toBeNull();
  });

  test("catalog patterns match published release names", () => {
    const githubFor = (id: string): GithubReleaseSpec => {
      const candidate = LSP_CATALOG.flatMap((group) => group.candidates).find(
        (entry) => entry.id === id,
      );
      if (!candidate?.install.github) throw new Error(`no GitHub recipe for ${id}`);
      return candidate.install.github;
    };

    expect(
      selectReleaseAsset(
        [{ name: "sqls-linux-0.2.48.zip", browser_download_url: "sqls" }],
        githubFor("sqls"),
        "linux-x64",
      )?.name,
    ).toBe("sqls-linux-0.2.48.zip");

    expect(
      selectReleaseAsset(
        [
          { name: "tinymist-darwin-arm64.tar.gz.sha256", browser_download_url: "sum" },
          { name: "tinymist-darwin-arm64", browser_download_url: "tinymist" },
        ],
        githubFor("tinymist"),
        "darwin-arm64",
      )?.name,
    ).toBe("tinymist-darwin-arm64");

    expect(
      selectReleaseAsset(
        [
          {
            name: "verible-v0.0-4298-g085eef05-linux-static-x86_64.tar.gz",
            browser_download_url: "linux",
          },
          { name: "verible-v0.0-4298-g085eef05-macOS.tar.gz", browser_download_url: "mac" },
        ],
        githubFor("verible"),
        "darwin-x64",
      )?.name,
    ).toBe("verible-v0.0-4298-g085eef05-macOS.tar.gz");
  });
});

describe("manual fallbacks", () => {
  test("manual recipes return instructions and never run anything", async () => {
    const result = await installLspServer({ query: "swift" });
    expect(result.status).toBe("manual");
    expect(result.ok).toBe(false);
    expect(result.instructions).toContain("Swift");
    expect(result.message.startsWith("LSP install needs manual steps")).toBe(true);
  });

  test("TENSOR_LSP_INSTALL_DISABLE turns managed recipes into manual", async () => {
    process.env.TENSOR_LSP_INSTALL_DISABLE = "1";
    const result = await installLspServer({ query: "yaml" });
    expect(result.status).toBe("manual");
    expect(result.message).toContain("disabled");
    expect(result.instructions).toContain("yaml-language-server");
  });

  test("unknown languages are reported as unsupported", async () => {
    const result = await installLspServer({ query: "brainfuck" });
    expect(result.status).toBe("unsupported");
    expect(result.ok).toBe(false);
    expect(result.message).toContain("Supported servers");
  });

  test("an already-installed server is not reinstalled", async () => {
    const home = dirs[0] ?? "";
    const previous = process.env.PATH;
    process.env.PATH = `${process.env.PATH ?? ""}${process.env.PATH ? ":" : ""}${join(home, "bin")}`;
    try {
      await mkdir(join(home, "bin"), { recursive: true });
      await writeFile(join(home, "bin", "rust-analyzer"), "#!/bin/sh\n");
      await chmod(join(home, "bin", "rust-analyzer"), 0o755);
      const result = await installLspServer({ query: "rust" });
      expect(result.status).toBe("already-installed");
    } finally {
      if (previous === undefined) delete process.env.PATH;
      else process.env.PATH = previous;
    }
  });
});
