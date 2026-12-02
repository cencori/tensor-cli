/**
 * Tensor-managed language-server installation.
 *
 * The agent can call the `lsp_install` tool with a language name or server id.
 * Tensor then installs a known server itself, into its own directories:
 *
 *   ~/.tensor/lsp/bin            downloaded release binaries / symlinks
 *   ~/.tensor/lsp/npm            npm packages (`node_modules/.bin`)
 *   ~/.tensor/lsp/servers/<id>   unpacked release archives
 *
 * Three rules keep this safe:
 *   1. Only curated recipes from this file can run. The model supplies a
 *      language/server name, never a command.
 *   2. Tensor never runs `sudo`, `su`, `doas`, an interactive installer, or a
 *      system package manager. Those recipes are `manual`: the user gets the
 *      exact command to run and a recheck.
 *   3. Every command is spawned directly (no shell) with prompts disabled.
 *
 * `TENSOR_LSP_INSTALL_DISABLE=1` turns every managed install into manual
 * instructions, mirroring OpenCode's `OPENCODE_DISABLE_LSP_DOWNLOAD`.
 */

import {
  accessSync,
  chmodSync,
  existsSync,
  constants as fsConstants,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { copyFile, mkdir, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { gunzipSync } from "node:zlib";

// ---------------------------------------------------------------------------
// Catalog types
// ---------------------------------------------------------------------------

export type LspInstallMethod = "npm" | "github" | "command" | "manual";

export type PlatformKey =
  | "linux-x64"
  | "linux-arm64"
  | "darwin-x64"
  | "darwin-arm64"
  | "win32-x64"
  | "win32-arm64";

export type GithubReleaseSpec = {
  /** `owner/repo`. */
  repo: string;
  /** Default matcher for release asset names. */
  asset: RegExp;
  /** Platform-specific matcher, keyed by `platformKey()`. */
  platformAssets?: Partial<Record<PlatformKey, RegExp>>;
  /** Entry point relative to the unpacked archive. Falls back to a recursive basename search. */
  binary?: string;
  /** Executable name in `~/.tensor/lsp/bin` (defaults to `command[0]`). */
  binName?: string;
};

export type LspInstallSpec = {
  method: LspInstallMethod;
  /** npm packages installed under `~/.tensor/lsp/npm`. */
  packages?: string[];
  /** Managed GitHub release download. */
  github?: GithubReleaseSpec;
  /** Non-interactive, user-level command. Never contains sudo. */
  command?: string[];
  /** User-level command to try when `command` (or a GitHub download) fails. */
  fallbackCommand?: string[];
  /** Commands that must already exist before `command` can run. */
  requires?: string[];
  /** Commands that must already exist before `fallbackCommand` can run. */
  fallbackRequires?: string[];
  /** Shown when Tensor cannot install automatically. */
  instructions?: string;
  /** Extra context shown after a successful install. */
  note?: string;
};

export type LspCatalogCandidate = {
  id: string;
  command: string[];
  install: LspInstallSpec;
};

export type LspCatalogGroup = {
  label: string;
  languageId: string;
  extensions: string[];
  candidates: LspCatalogCandidate[];
};

const npm = (packages: string[], note?: string): LspInstallSpec => ({
  method: "npm",
  packages,
  note,
});

const command = (
  argv: string[],
  requires: string[],
  instructions?: string,
  fallbackCommand?: string[],
  fallbackRequires?: string[],
): LspInstallSpec => ({
  method: "command",
  command: argv,
  requires,
  instructions,
  fallbackCommand,
  fallbackRequires,
});

const manual = (instructions: string): LspInstallSpec => ({ method: "manual", instructions });

// ---------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------

/**
 * Every language Tensor can detect a server for. Installing one only ever
 * touches `~/.tensor/lsp` (or the user's normal toolchain bin dirs); nothing
 * here needs root.
 */
export const LSP_CATALOG: LspCatalogGroup[] = [
  {
    label: "TypeScript/JavaScript",
    languageId: "typescript",
    extensions: [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"],
    candidates: [
      {
        id: "typescript",
        command: ["typescript-language-server", "--stdio"],
        install: npm(
          ["typescript-language-server", "typescript"],
          "TypeScript and JavaScript share one server.",
        ),
      },
      {
        id: "biome",
        command: ["biome", "lsp-proxy"],
        install: npm(["@biomejs/biome"], "Biome also formats and lints JS/TS, JSON and CSS."),
      },
      {
        id: "deno",
        command: ["deno", "lsp"],
        install: manual(
          "Install Deno from https://deno.com (or `curl -fsSL https://deno.land/install.sh | sh`). Tensor will use `deno lsp` once it is on PATH.",
        ),
      },
    ],
  },
  {
    label: "Rust",
    languageId: "rust",
    extensions: [".rs"],
    candidates: [
      {
        id: "rust",
        command: ["rust-analyzer"],
        install: {
          method: "github",
          github: {
            repo: "rust-lang/rust-analyzer",
            asset: /rust-analyzer-x86_64-unknown-linux-gnu\.gz$/,
            platformAssets: {
              "linux-x64": /rust-analyzer-x86_64-unknown-linux-gnu\.gz$/,
              "linux-arm64": /rust-analyzer-aarch64-unknown-linux-gnu\.gz$/,
              "darwin-x64": /rust-analyzer-x86_64-apple-darwin\.gz$/,
              "darwin-arm64": /rust-analyzer-aarch64-apple-darwin\.gz$/,
              "win32-x64": /rust-analyzer-x86_64-pc-windows-msvc\.zip$/,
            },
            binName: "rust-analyzer",
          },
          fallbackCommand: ["rustup", "component", "add", "rust-analyzer"],
          fallbackRequires: ["rustup"],
          note: "The prebuilt server needs no Rust toolchain for syntax and symbols; diagnostics need `cargo`.",
        },
      },
    ],
  },
  {
    label: "Go",
    languageId: "go",
    extensions: [".go"],
    candidates: [
      {
        id: "go",
        command: ["gopls"],
        install: command(
          ["go", "install", "golang.org/x/tools/gopls@latest"],
          ["go"],
          "Install Go from https://go.dev/dl, then run `go install golang.org/x/tools/gopls@latest`.",
        ),
      },
    ],
  },
  {
    label: "Python",
    languageId: "python",
    extensions: [".py", ".pyi"],
    candidates: [
      {
        id: "pyright",
        command: ["pyright-langserver", "--stdio"],
        install: npm(["pyright"]),
      },
      {
        id: "basedpyright",
        command: ["basedpyright-langserver", "--stdio"],
        install: npm(["basedpyright"]),
      },
      {
        id: "pylsp",
        command: ["pylsp"],
        install: command(
          ["python3", "-m", "pip", "install", "--user", "python-lsp-server"],
          ["python3"],
          "Install Python 3, then run `python3 -m pip install --user python-lsp-server`. Prefer `pipx install python-lsp-server` when available.",
        ),
      },
    ],
  },
  {
    label: "C/C++/Objective-C",
    languageId: "c",
    extensions: [".c", ".h", ".cc", ".cpp", ".cxx", ".hpp", ".hh", ".hxx", ".m", ".mm"],
    candidates: [
      {
        id: "clangd",
        command: ["clangd"],
        install: {
          method: "github",
          github: {
            repo: "clangd/clangd",
            asset: /clangd-linux-[\d.]+\.zip$/,
            platformAssets: {
              "linux-x64": /clangd-linux-[\d.]+\.zip$/,
              "linux-arm64": /clangd-linux-[\d.]+\.zip$/,
              "darwin-x64": /clangd-mac-[\d.]+\.zip$/,
              "darwin-arm64": /clangd-mac-[\d.]+\.zip$/,
              "win32-x64": /clangd-windows-[\d.]+\.zip$/,
            },
            binary: "clangd",
            binName: "clangd",
          },
          note: "Managed clangd works without a system compiler; build diagnostics need the project's own compiler flags.",
        },
      },
    ],
  },
  {
    label: "JSON",
    languageId: "json",
    extensions: [".json", ".jsonc"],
    candidates: [
      {
        id: "json",
        command: ["vscode-json-language-server", "--stdio"],
        install: npm(["vscode-langservers-extracted"]),
      },
      { id: "biome", command: ["biome", "lsp-proxy"], install: npm(["@biomejs/biome"]) },
    ],
  },
  {
    label: "CSS",
    languageId: "css",
    extensions: [".css", ".scss", ".less"],
    candidates: [
      {
        id: "css",
        command: ["vscode-css-language-server", "--stdio"],
        install: npm(["vscode-langservers-extracted"]),
      },
      {
        id: "tailwind",
        command: ["tailwindcss-language-server", "--stdio"],
        install: npm(["@tailwindcss/language-server"]),
      },
      { id: "biome", command: ["biome", "lsp-proxy"], install: npm(["@biomejs/biome"]) },
    ],
  },
  {
    label: "HTML",
    languageId: "html",
    extensions: [".html", ".htm"],
    candidates: [
      {
        id: "html",
        command: ["vscode-html-language-server", "--stdio"],
        install: npm(["vscode-langservers-extracted"]),
      },
    ],
  },
  {
    label: "Dockerfile",
    languageId: "dockerfile",
    extensions: [".dockerfile"],
    candidates: [
      {
        id: "dockerfile",
        command: ["dockerfile-language-server-nodejs", "--stdio"],
        install: npm(["dockerfile-language-server-nodejs"]),
      },
    ],
  },
  {
    label: "YAML",
    languageId: "yaml",
    extensions: [".yaml", ".yml"],
    candidates: [
      {
        id: "yaml",
        command: ["yaml-language-server", "--stdio"],
        install: npm(["yaml-language-server"]),
      },
    ],
  },
  {
    label: "Shell",
    languageId: "shellscript",
    extensions: [".sh", ".bash", ".zsh", ".ksh"],
    candidates: [
      {
        id: "shell",
        command: ["bash-language-server", "start"],
        install: npm(["bash-language-server"]),
      },
    ],
  },
  {
    label: "Lua",
    languageId: "lua",
    extensions: [".lua"],
    candidates: [
      {
        id: "lua",
        command: ["lua-language-server"],
        install: {
          method: "github",
          github: {
            repo: "LuaLS/lua-language-server",
            asset: /lua-language-server-[\d.]+-linux-x64\.tar\.gz$/,
            platformAssets: {
              "linux-x64": /lua-language-server-[\d.]+-linux-x64\.tar\.gz$/,
              "linux-arm64": /lua-language-server-[\d.]+-linux-arm64\.tar\.gz$/,
              "darwin-x64": /lua-language-server-[\d.]+-darwin-x64\.tar\.gz$/,
              "darwin-arm64": /lua-language-server-[\d.]+-darwin-arm64\.tar\.gz$/,
              "win32-x64": /lua-language-server-[\d.]+-win64\.zip$/,
            },
            binary: "bin/lua-language-server",
            binName: "lua-language-server",
          },
        },
      },
    ],
  },
  {
    label: "TOML",
    languageId: "toml",
    extensions: [".toml"],
    candidates: [
      {
        id: "toml",
        command: ["taplo", "lsp", "stdio"],
        install: npm(["@taplo/cli"]),
      },
    ],
  },
  {
    label: "Markdown",
    languageId: "markdown",
    extensions: [".md", ".mdx", ".markdown"],
    candidates: [
      {
        id: "marksman",
        command: ["marksman", "server"],
        install: {
          method: "github",
          github: {
            repo: "artempyanykh/marksman",
            asset: /marksman-linux-x64$/,
            platformAssets: {
              "linux-x64": /marksman-linux-x64$/,
              "linux-arm64": /marksman-linux-arm64$/,
              "darwin-x64": /marksman-macos$/,
              "darwin-arm64": /marksman-macos$/,
              "win32-x64": /marksman\.exe$/,
            },
            binName: "marksman",
          },
        },
      },
    ],
  },
  {
    label: "Java",
    languageId: "java",
    extensions: [".java"],
    candidates: [
      {
        id: "jdtls",
        command: ["jdtls"],
        install: command(
          ["brew", "install", "jdtls"],
          ["brew", "java"],
          "Install a JDK 21+ and JDT LS yourself: `brew install jdtls` on macOS, or download the latest milestone from https://download.eclipse.org/jdtls/milestones/. Tensor never runs sudo.",
        ),
      },
    ],
  },
  {
    label: "Kotlin",
    languageId: "kotlin",
    extensions: [".kt", ".kts"],
    candidates: [
      {
        id: "kotlin",
        command: ["kotlin-language-server"],
        install: {
          method: "github",
          github: {
            repo: "fwcd/kotlin-language-server",
            asset: /server\.zip$/,
            binary: "bin/kotlin-language-server",
            binName: "kotlin-language-server",
          },
          requires: ["java"],
          instructions:
            "Install a JDK 17+ first (`sudo apt install openjdk-17-jdk`, `brew install openjdk@17`, or https://adoptium.net). Tensor never runs sudo.",
        },
      },
    ],
  },
  {
    label: "Scala",
    languageId: "scala",
    extensions: [".scala", ".sbt"],
    candidates: [
      {
        id: "metals",
        command: ["metals"],
        install: command(
          ["cs", "install", "metals"],
          ["cs"],
          "Install coursier (https://get-coursier.io), then run `cs install metals`. Metals also needs a JDK.",
        ),
      },
    ],
  },
  {
    label: "C#",
    languageId: "csharp",
    extensions: [".cs", ".csx"],
    candidates: [
      {
        id: "csharp",
        command: ["csharp-ls"],
        install: command(
          ["dotnet", "tool", "install", "--global", "csharp-ls"],
          ["dotnet"],
          "Install the .NET SDK from https://dotnet.microsoft.com/download, then run `dotnet tool install --global csharp-ls`.",
        ),
      },
    ],
  },
  {
    label: "F#",
    languageId: "fsharp",
    extensions: [".fs", ".fsi", ".fsx"],
    candidates: [
      {
        id: "fsharp",
        command: ["fsautocomplete"],
        install: command(
          ["dotnet", "tool", "install", "--global", "fsautocomplete"],
          ["dotnet"],
          "Install the .NET SDK from https://dotnet.microsoft.com/download, then run `dotnet tool install --global fsautocomplete`.",
        ),
      },
    ],
  },
  {
    label: "Ruby",
    languageId: "ruby",
    extensions: [".rb", ".rake"],
    candidates: [
      {
        id: "solargraph",
        command: ["solargraph", "stdio"],
        install: command(
          ["gem", "install", "--user-install", "solargraph"],
          ["gem"],
          "Install Ruby, then run `gem install --user-install solargraph`.",
        ),
      },
    ],
  },
  {
    label: "PHP",
    languageId: "php",
    extensions: [".php"],
    candidates: [
      {
        id: "intelephense",
        command: ["intelephense", "--stdio"],
        install: npm(["intelephense"]),
      },
    ],
  },
  {
    label: "Terraform",
    languageId: "terraform",
    extensions: [".tf", ".tfvars"],
    candidates: [
      {
        id: "terraform",
        command: ["terraform-ls", "serve"],
        install: command(
          ["go", "install", "github.com/hashicorp/terraform-ls@latest"],
          ["go"],
          "Install Go from https://go.dev/dl and run `go install github.com/hashicorp/terraform-ls@latest`, or install HashiCorp's terraform-ls package for your OS.",
          ["brew", "install", "hashicorp/tap/terraform-ls"],
          ["brew"],
        ),
      },
    ],
  },
  {
    label: "Nix",
    languageId: "nix",
    extensions: [".nix"],
    candidates: [
      {
        id: "nil",
        command: ["nil"],
        install: command(
          ["nix", "profile", "install", "nixpkgs#nil"],
          ["nix"],
          "Install Nix from https://nixos.org/download, or build nil with `cargo install --git https://github.com/oxalica/nil nil`. Tensor never runs sudo.",
          ["cargo", "install", "--git", "https://github.com/oxalica/nil", "nil"],
          ["cargo"],
        ),
      },
    ],
  },
  {
    label: "SQL",
    languageId: "sql",
    extensions: [".sql"],
    candidates: [
      {
        id: "sqls",
        command: ["sqls"],
        install: {
          method: "github",
          github: {
            repo: "sqls-server/sqls",
            asset: /sqls-linux-[\d.]+\.zip$/,
            platformAssets: {
              "linux-x64": /sqls-linux-[\d.]+\.zip$/,
              "linux-arm64": /sqls-linux-[\d.]+\.zip$/,
              "darwin-x64": /sqls-darwin-[\d.]+\.zip$/,
              "darwin-arm64": /sqls-darwin-[\d.]+\.zip$/,
              "win32-x64": /sqls-windows-[\d.]+\.zip$/,
            },
            binName: "sqls",
          },
        },
      },
    ],
  },
  {
    label: "Vue",
    languageId: "vue",
    extensions: [".vue"],
    candidates: [
      {
        id: "vue",
        command: ["vue-language-server", "--stdio"],
        install: npm(["@vue/language-server", "typescript"]),
      },
    ],
  },
  {
    label: "Svelte",
    languageId: "svelte",
    extensions: [".svelte"],
    candidates: [
      {
        id: "svelte",
        command: ["svelteserver", "--stdio"],
        install: npm(["svelte-language-server", "typescript"]),
      },
    ],
  },
  {
    label: "Astro",
    languageId: "astro",
    extensions: [".astro"],
    candidates: [
      {
        id: "astro",
        command: ["astro-ls", "--stdio"],
        install: npm(["@astrojs/language-server", "typescript"]),
      },
    ],
  },
  {
    label: "Zig",
    languageId: "zig",
    extensions: [".zig"],
    candidates: [
      {
        id: "zls",
        command: ["zls"],
        install: {
          method: "github",
          github: {
            repo: "zigtools/zls",
            asset: /zls-.*linux.*x86_64.*\.tar\.(?:xz|gz)$/i,
            platformAssets: {
              "linux-x64": /zls-.*linux.*x86_64.*\.tar\.(?:xz|gz)$/i,
              "linux-arm64": /zls-.*linux.*aarch64.*\.tar\.(?:xz|gz)$/i,
              "darwin-x64": /zls-.*macos.*x86_64.*\.tar\.(?:xz|gz)$/i,
              "darwin-arm64": /zls-.*macos.*aarch64.*\.tar\.(?:xz|gz)$/i,
              "win32-x64": /zls-.*windows.*x86_64.*\.zip$/i,
            },
            binName: "zls",
          },
          note: "zls needs the Zig compiler on PATH to understand the project.",
        },
      },
    ],
  },
  {
    label: "Elixir",
    languageId: "elixir",
    extensions: [".ex", ".exs"],
    candidates: [
      {
        id: "elixir",
        command: ["language_server.sh"],
        install: {
          method: "github",
          github: {
            repo: "elixir-lsp/elixir-ls",
            asset: /elixir-ls-.*\.zip$/,
            binary: "language_server.sh",
            binName: "language_server.sh",
          },
          requires: ["elixir", "erl"],
          instructions: "Install Elixir/Erlang first (https://elixir-lang.org/install.html).",
        },
      },
    ],
  },
  {
    label: "Haskell",
    languageId: "haskell",
    extensions: [".hs", ".lhs"],
    candidates: [
      {
        id: "haskell",
        command: ["haskell-language-server-wrapper", "--lsp"],
        install: command(
          ["ghcup", "install", "hls"],
          ["ghcup"],
          "Install GHCup (https://www.haskell.org/ghcup), then run `ghcup install hls`.",
        ),
      },
    ],
  },
  {
    label: "OCaml",
    languageId: "ocaml",
    extensions: [".ml", ".mli"],
    candidates: [
      {
        id: "ocaml",
        command: ["ocamllsp"],
        install: command(
          ["opam", "install", "-y", "ocaml-lsp-server"],
          ["opam"],
          "Install opam (https://opam.ocaml.org), then run `opam install -y ocaml-lsp-server`.",
        ),
      },
    ],
  },
  {
    label: "R",
    languageId: "r",
    extensions: [".r", ".rmd"],
    candidates: [
      {
        id: "r",
        command: ["R", "--slave", "-e", "languageserver::run()"],
        install: command(
          [
            "Rscript",
            "-e",
            'install.packages("languageserver", repos="https://cloud.r-project.org")',
          ],
          ["Rscript"],
          "Install R from https://cran.r-project.org, then run `Rscript -e 'install.packages(\"languageserver\")'`.",
        ),
      },
    ],
  },
  {
    label: "Dart",
    languageId: "dart",
    extensions: [".dart"],
    candidates: [
      {
        id: "dart",
        command: ["dart", "language-server"],
        install: manual(
          "Install the Dart SDK or Flutter from https://dart.dev/get-dart; `dart language-server` ships with it.",
        ),
      },
    ],
  },
  {
    label: "Swift",
    languageId: "swift",
    extensions: [".swift"],
    candidates: [
      {
        id: "swift",
        command: ["sourcekit-lsp"],
        install: manual(
          "Install the Swift toolchain (https://swift.org/download) or Xcode; `sourcekit-lsp` ships with it.",
        ),
      },
    ],
  },
  {
    label: "Perl",
    languageId: "perl",
    extensions: [".pl", ".pm"],
    candidates: [
      {
        id: "perl",
        command: ["perl", "-MPerl::LanguageServer", "-e", "Perl::LanguageServer::run()"],
        install: command(
          ["cpanm", "--notest", "Perl::LanguageServer"],
          ["cpanm"],
          "Install cpanminus, then run `cpanm --notest Perl::LanguageServer`.",
        ),
      },
    ],
  },
  {
    label: "CMake",
    languageId: "cmake",
    extensions: [".cmake"],
    candidates: [
      {
        id: "cmake",
        command: ["cmake-language-server"],
        install: command(
          ["pipx", "install", "cmake-language-server"],
          ["pipx"],
          "Install pipx (https://pipx.pypa.io), then run `pipx install cmake-language-server`.",
          ["python3", "-m", "pip", "install", "--user", "cmake-language-server"],
          ["python3"],
        ),
      },
    ],
  },
  {
    label: "Fortran",
    languageId: "fortran",
    extensions: [".f", ".f90", ".f95", ".f03", ".for"],
    candidates: [
      {
        id: "fortran",
        command: ["fortls"],
        install: command(
          ["pipx", "install", "fortls"],
          ["pipx"],
          "Install pipx (https://pipx.pypa.io), then run `pipx install fortls`.",
          ["python3", "-m", "pip", "install", "--user", "fortls"],
          ["python3"],
        ),
      },
    ],
  },
  {
    label: "VHDL",
    languageId: "vhdl",
    extensions: [".vhd", ".vhdl"],
    candidates: [
      {
        id: "vhdl",
        command: ["vhdl_ls"],
        install: command(
          ["pipx", "install", "vhdl_ls"],
          ["pipx"],
          "Install pipx (https://pipx.pypa.io), then run `pipx install vhdl_ls`.",
          ["python3", "-m", "pip", "install", "--user", "vhdl_ls"],
          ["python3"],
        ),
      },
    ],
  },
  {
    label: "Verilog/SystemVerilog",
    languageId: "verilog",
    extensions: [".v", ".sv", ".svh", ".vh"],
    candidates: [
      {
        id: "verible",
        command: ["verible-verilog-ls"],
        install: {
          method: "github",
          github: {
            repo: "chipsalliance/verible",
            asset: /verible-.*linux-static-x86_64\.tar\.gz$/,
            platformAssets: {
              "linux-x64": /verible-.*linux-static-x86_64\.tar\.gz$/,
              "linux-arm64": /verible-.*linux-static-arm64\.tar\.gz$/,
              "darwin-x64": /verible-.*macOS\.tar\.gz$/,
              "darwin-arm64": /verible-.*macOS\.tar\.gz$/,
              "win32-x64": /verible-.*win64\.zip$/,
            },
            binary: "verible-verilog-ls",
            binName: "verible-verilog-ls",
          },
        },
      },
    ],
  },
  {
    label: "Assembly",
    languageId: "asm",
    extensions: [".asm", ".s", ".sx"],
    candidates: [
      {
        id: "asm",
        command: ["asm-lsp"],
        install: npm(["asm-lsp"]),
      },
    ],
  },
  {
    label: "Haxe",
    languageId: "haxe",
    extensions: [".hx"],
    candidates: [
      {
        id: "haxe",
        command: ["haxe-language-server"],
        install: npm(["haxe-language-server"]),
      },
    ],
  },
  {
    label: "Solidity",
    languageId: "solidity",
    extensions: [".sol"],
    candidates: [
      {
        id: "solidity",
        command: ["nomicfoundation-solidity-language-server", "--stdio"],
        install: npm(["@nomicfoundation/solidity-language-server"]),
      },
    ],
  },
  {
    label: "Elm",
    languageId: "elm",
    extensions: [".elm"],
    candidates: [
      {
        id: "elm",
        command: ["elm-language-server"],
        install: npm(["@elm-tooling/elm-language-server"]),
      },
    ],
  },
  {
    label: "PureScript",
    languageId: "purescript",
    extensions: [".purs"],
    candidates: [
      {
        id: "purescript",
        command: ["purescript-language-server", "--stdio"],
        install: npm(["purescript-language-server"]),
      },
    ],
  },
  {
    label: "Vimscript",
    languageId: "vim",
    extensions: [".vim"],
    candidates: [
      {
        id: "vim",
        command: ["vim-language-server", "--stdio"],
        install: npm(["vim-language-server"]),
      },
    ],
  },
  {
    label: "GraphQL",
    languageId: "graphql",
    extensions: [".graphql", ".gql"],
    candidates: [
      {
        id: "graphql",
        command: ["graphql-lsp", "server", "--method", "stream"],
        install: npm(["graphql-language-service-cli"]),
      },
    ],
  },
  {
    label: "Prisma",
    languageId: "prisma",
    extensions: [".prisma"],
    candidates: [
      {
        id: "prisma",
        command: ["prisma-language-server", "--stdio"],
        install: npm(["@prisma/language-server"]),
      },
    ],
  },
  {
    label: "Emmet",
    languageId: "html",
    extensions: [".emmet"],
    candidates: [
      {
        id: "emmet",
        command: ["emmet-language-server", "--stdio"],
        install: npm(["@olrtg/emmet-language-server"]),
      },
    ],
  },
  {
    label: "Clojure",
    languageId: "clojure",
    extensions: [".clj", ".cljs", ".cljc", ".edn"],
    candidates: [
      {
        id: "clojure",
        command: ["clojure-lsp"],
        install: {
          method: "github",
          github: {
            repo: "clojure-lsp/clojure-lsp",
            asset: /clojure-lsp-native-linux-amd64\.zip$/,
            platformAssets: {
              "linux-x64": /clojure-lsp-native-linux-amd64\.zip$/,
              "linux-arm64": /clojure-lsp-native-linux-aarch64\.zip$/,
              "darwin-x64": /clojure-lsp-native-macos-amd64\.zip$/,
              "darwin-arm64": /clojure-lsp-native-macos-aarch64\.zip$/,
              "win32-x64": /clojure-lsp-native-windows-amd64\.zip$/,
            },
            binName: "clojure-lsp",
          },
          note: "The native binary still needs a JVM for some project features.",
        },
      },
    ],
  },
  {
    label: "XML",
    languageId: "xml",
    extensions: [".xml", ".xsl", ".xsd", ".svg"],
    candidates: [
      {
        id: "lemminx",
        command: ["lemminx"],
        install: command(
          ["brew", "install", "lemminx"],
          ["brew", "java"],
          "Install a JDK and LemMinX yourself: `brew install lemminx`, or download it from https://github.com/eclipse-lemminx/lemminx. Tensor never runs sudo.",
        ),
      },
    ],
  },
  {
    label: "LaTeX",
    languageId: "latex",
    extensions: [".tex", ".bib"],
    candidates: [
      {
        id: "texlab",
        command: ["texlab"],
        install: {
          method: "github",
          github: {
            repo: "latex-lsp/texlab",
            asset: /texlab-x86_64-linux\.tar\.gz$/,
            platformAssets: {
              "linux-x64": /texlab-x86_64-linux\.tar\.gz$/,
              "linux-arm64": /texlab-aarch64-linux\.tar\.gz$/,
              "darwin-x64": /texlab-x86_64-macos\.tar\.gz$/,
              "darwin-arm64": /texlab-aarch64-macos\.tar\.gz$/,
              "win32-x64": /texlab-x86_64-windows\.zip$/,
            },
            binName: "texlab",
          },
        },
      },
    ],
  },
  {
    label: "Typst",
    languageId: "typst",
    extensions: [".typ"],
    candidates: [
      {
        id: "tinymist",
        command: ["tinymist", "lsp"],
        install: {
          method: "github",
          github: {
            repo: "Myriad-Dreamin/tinymist",
            asset: /tinymist-.*linux.*x64.*\.(?:tar\.gz|gz)$/i,
            platformAssets: {
              "linux-x64": /tinymist-x86_64-unknown-linux-gnu\.tar\.gz$/,
              "linux-arm64": /tinymist-aarch64-unknown-linux-gnu\.tar\.gz$/,
              "darwin-x64": /tinymist-darwin-x64$/,
              "darwin-arm64": /tinymist-darwin-arm64$/,
              "win32-x64": /tinymist-x86_64-pc-windows-msvc\.zip$/,
            },
            binName: "tinymist",
          },
        },
      },
    ],
  },
  {
    label: "Racket",
    languageId: "racket",
    extensions: [".rkt"],
    candidates: [
      {
        id: "racket",
        command: ["racket-langserver"],
        install: command(
          ["raco", "pkg", "install", "--auto", "racket-langserver"],
          ["raco"],
          "Install Racket (https://racket-lang.org), then run `raco pkg install --auto racket-langserver`.",
        ),
      },
    ],
  },
  {
    label: "Crystal",
    languageId: "crystal",
    extensions: [".cr"],
    candidates: [
      {
        id: "crystal",
        command: ["crystalline"],
        install: {
          method: "github",
          github: {
            repo: "elbywan/crystalline",
            asset: /crystalline_x86_64-unknown-linux-musl\.gz$/,
            platformAssets: {
              "linux-x64": /crystalline_x86_64-unknown-linux-musl\.gz$/,
              "darwin-arm64": /crystalline_arm64-apple-darwin\.gz$/,
            },
            binName: "crystalline",
          },
          note: "Crystalline needs the Crystal compiler on PATH to type-check the project.",
        },
      },
    ],
  },
  {
    label: "Nim",
    languageId: "nim",
    extensions: [".nim", ".nims"],
    candidates: [
      {
        id: "nim",
        command: ["nimlangserver"],
        install: {
          method: "github",
          github: {
            repo: "nim-lang/langserver",
            asset: /nimlangserver-.*linux.*x64.*\.(?:tar\.gz|zip)$/i,
            platformAssets: {
              "linux-x64": /nimlangserver-.*linux.*(?:x64|amd64).*\.(?:tar\.gz|zip)$/i,
              "linux-arm64": /nimlangserver-.*linux.*(?:arm64|aarch64).*\.(?:tar\.gz|zip)$/i,
              "darwin-x64": /nimlangserver-.*macos.*amd64.*\.(?:tar\.gz|zip)$/i,
              "darwin-arm64": /nimlangserver-.*macos.*(?:arm64|aarch64).*\.(?:tar\.gz|zip)$/i,
              "win32-x64": /nimlangserver-.*windows.*(?:x64|amd64).*\.zip$/i,
            },
            binName: "nimlangserver",
          },
          note: "The server needs the Nim compiler and nimble for project-wide analysis.",
        },
      },
    ],
  },
  {
    label: "Protobuf",
    languageId: "protobuf",
    extensions: [".proto"],
    candidates: [
      {
        id: "buf",
        command: ["buf", "beta", "lsp"],
        install: {
          method: "github",
          github: {
            repo: "bufbuild/buf",
            asset: /buf-Linux-x86_64$/,
            platformAssets: {
              "linux-x64": /buf-Linux-x86_64$/,
              "linux-arm64": /buf-Linux-aarch64$/,
              "darwin-x64": /buf-Darwin-x86_64$/,
              "darwin-arm64": /buf-Darwin-arm64$/,
              "win32-x64": /buf-Windows-x86_64\.exe$/,
            },
            binName: "buf",
          },
          note: "On newer Buf releases the subcommand may be `buf lsp`; set TENSOR_LSP_COMMAND if yours differs.",
        },
      },
    ],
  },
];

// ---------------------------------------------------------------------------
// Paths and command lookup
// ---------------------------------------------------------------------------

export const lspHome = (): string =>
  (process.env.TENSOR_LSP_HOME ?? "").trim() || join(homedir(), ".tensor", "lsp");

export const managedLspBinDir = (): string => join(lspHome(), "bin");

const gemBinDirs = (home: string): string[] => {
  const roots = [join(home, ".gem", "ruby"), join(home, ".local", "share", "gem", "ruby")];
  const dirs: string[] = [];
  for (const root of roots) {
    try {
      for (const version of readdirSync(root)) dirs.push(join(root, version, "bin"));
    } catch {
      // No Ruby user gems here.
    }
  }
  return dirs;
};

/**
 * Directories Tensor-managed or user-level installers write to. Prepended to
 * the LSP child PATH and checked during detection.
 */
export const managedLspBinDirs = (): string[] => {
  const home = homedir();
  return [
    managedLspBinDir(),
    join(lspHome(), "npm", "node_modules", ".bin"),
    join(home, ".local", "bin"),
    join(home, ".cargo", "bin"),
    join(home, ".bun", "bin"),
    join(home, ".deno", "bin"),
    join(home, ".dotnet", "tools"),
    join(home, ".ghcup", "bin"),
    join(home, ".nix-profile", "bin"),
    join(home, ".local", "state", "nix", "profile", "bin"),
    join(home, ".opam", "default", "bin"),
    ...gemBinDirs(home),
  ];
};

const isExecutable = (path: string): boolean => {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/** Same lookup rules the LSP client uses: explicit path, Bun.which, managed dirs, PATH. */
export const commandOnPath = (name: string, root?: string): boolean => {
  if (!name) return false;
  if (name.includes("/") || name.includes("\\")) return isExecutable(name);

  const bun = (globalThis as { Bun?: { which?: (value: string) => string | null } }).Bun;
  if (bun?.which?.(name)) return true;

  const dirs = [
    ...(root ? [join(root, "node_modules", ".bin")] : []),
    join(process.cwd(), "node_modules", ".bin"),
    ...managedLspBinDirs(),
  ];
  for (const dir of dirs) {
    if (isExecutable(join(dir, name))) return true;
  }
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (dir && isExecutable(join(dir, name))) return true;
  }
  return false;
};

export const serverCommandAvailable = (spec: LspCatalogCandidate, root?: string): boolean =>
  commandOnPath(spec.command[0] ?? "", root);

// ---------------------------------------------------------------------------
// Spec lookup
// ---------------------------------------------------------------------------

const normalizeQuery = (value: string): string => {
  let normalized = value
    .trim()
    .toLowerCase()
    .replace(/^[.*]+/, "")
    .replace(/^(?:please\s+)?(?:install|add|setup|set\s+up)\s+(?:a|an|the)?\s*/, "")
    .replace(/\s+language\s+server$/, "")
    .trim();
  while (/\s+(?:lsp|server|language)$/.test(normalized)) {
    normalized = normalized.replace(/\s+(?:lsp|server|language)$/, "").trim();
  }
  return normalized;
};

const ALIASES: Record<string, string> = {
  ts: "typescript",
  js: "typescript",
  javascript: "typescript",
  tsx: "typescript",
  jsx: "typescript",
  rust: "rust",
  rustlang: "rust",
  rs: "rust",
  golang: "go",
  py: "python",
  python3: "python",
  cpp: "clangd",
  "c++": "clangd",
  cxx: "clangd",
  objc: "clangd",
  "objective-c": "clangd",
  yml: "yaml",
  sh: "shell",
  bash: "shell",
  zsh: "shell",
  md: "markdown",
  markdown: "marksman",
  kt: "kotlin",
  kts: "kotlin",
  cs: "csharp",
  "c#": "csharp",
  dotnet: "csharp",
  fs: "fsharp",
  "f#": "fsharp",
  rb: "ruby",
  tf: "terraform",
  tfvars: "terraform",
  "terraform-ls": "terraform",
  clj: "clojure",
  cljs: "clojure",
  ex: "elixir",
  exs: "elixir",
  hs: "haskell",
  ml: "ocaml",
  mli: "ocaml",
  f90: "fortran",
  vhd: "vhdl",
  sv: "verilog",
  systemverilog: "verilog",
  verilog: "verible",
  asm: "asm",
  assembly: "asm",
  sol: "solidity",
  purs: "purescript",
  rkt: "racket",
  cr: "crystal",
  nim: "nim",
  tex: "latex",
  bib: "latex",
  typ: "typst",
  proto: "buf",
  protobuf: "buf",
  text: "plaintext",
};

/**
 * Find the catalog recipe for a language name, extension, group label or
 * server id. Returns null when Tensor has no curated recipe.
 */
export function resolveInstallSpec(query: string): LspCatalogCandidate | null {
  const normalized = normalizeQuery(query);
  if (!normalized) return null;

  const alias = ALIASES[normalized] ?? normalized;
  const candidates = LSP_CATALOG.flatMap((group) =>
    group.candidates.map((candidate) => ({ group, candidate })),
  );

  const byId = candidates.find(
    ({ candidate }) =>
      candidate.id.toLowerCase() === alias || candidate.command[0]?.toLowerCase() === alias,
  );
  if (byId) return byId.candidate;

  const byLabel = LSP_CATALOG.find(
    (group) => group.languageId.toLowerCase() === alias || group.label.toLowerCase() === alias,
  );
  if (byLabel?.candidates[0]) return byLabel.candidates[0];

  const ext = alias.startsWith(".") ? alias : `.${alias}`;
  const byExtension = LSP_CATALOG.find((group) =>
    group.extensions.some((value) => value.toLowerCase() === ext),
  );
  if (byExtension) return byExtension.candidates[0] ?? null;

  return (
    candidates.find(({ candidate }) => candidate.id.toLowerCase().includes(alias))?.candidate ??
    null
  );
}

// ---------------------------------------------------------------------------
// Install result
// ---------------------------------------------------------------------------

export type LspInstallStatus =
  | "installed"
  | "already-installed"
  | "manual"
  | "failed"
  | "unsupported";

export type LspInstallResult = {
  ok: boolean;
  status: LspInstallStatus;
  /** Catalog id, when the query matched one. */
  id: string | null;
  label: string;
  /** Model-readable summary. */
  message: string;
  command: string[];
  instructions?: string;
  /** Directory or executable Tensor wrote, when applicable. */
  location?: string;
};

const disabled = (): boolean => {
  const raw = (process.env.TENSOR_LSP_INSTALL_DISABLE ?? "").trim().toLowerCase();
  return raw !== "" && raw !== "0" && raw !== "false" && raw !== "off" && raw !== "no";
};

const manualInstructions = (spec: LspCatalogCandidate): string => {
  const install = spec.install;
  if (install.instructions) return install.instructions;
  if (install.method === "npm" && install.packages?.length) {
    return `Run \`npm install -g ${install.packages.join(" ")}\` in your terminal. Tensor never runs sudo.`;
  }
  if (install.method === "github" && install.github) {
    return `Download a release from https://github.com/${install.github.repo}/releases in your browser.`;
  }
  if (install.method === "command" && install.command) {
    return `Run \`${install.command.join(" ")}\` in your terminal.`;
  }
  return `Install \`${spec.command.join(" ")}\` with your normal package manager.`;
};

const manualResult = (
  spec: LspCatalogCandidate,
  reason: string,
  location?: string,
): LspInstallResult => ({
  ok: false,
  status: "manual",
  id: spec.id,
  label: spec.id,
  message: `LSP install needs manual steps for ${spec.id}: ${reason} ${manualInstructions(spec)} After installing, re-run the lsp tool or call lsp_install again to recheck.`,
  command: spec.command,
  instructions: manualInstructions(spec),
  location,
});

// ---------------------------------------------------------------------------
// Process helpers
// ---------------------------------------------------------------------------

type CommandResult = { code: number; output: string };

const INSTALL_TIMEOUT_MS = 10 * 60_000;
const OUTPUT_CAP = 20_000;

const nonInteractiveEnv = (): Record<string, string> => ({
  ...(process.env as Record<string, string>),
  CI: "1",
  NONINTERACTIVE: "1",
  GIT_TERMINAL_PROMPT: "0",
  npm_config_yes: "true",
  npm_config_audit: "false",
  npm_config_fund: "false",
  npm_config_loglevel: "error",
  HOMEBREW_NO_AUTO_UPDATE: "1",
  DEBIAN_FRONTEND: "noninteractive",
  PAGER: "cat",
});

const runCommand = async (argv: string[], cwd: string): Promise<CommandResult> => {
  if (argv.length === 0) return { code: 1, output: "empty command" };
  const proc = Bun.spawn(argv, {
    cwd,
    env: nonInteractiveEnv(),
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });
  let killed = false;
  const timer = setTimeout(() => {
    killed = true;
    try {
      proc.kill();
    } catch {}
  }, INSTALL_TIMEOUT_MS);

  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout as ReadableStream<Uint8Array>).text(),
      new Response(proc.stderr as ReadableStream<Uint8Array>).text(),
      proc.exited,
    ]);
    const output = [stdout, stderr].filter(Boolean).join("\n").trim().slice(0, OUTPUT_CAP);
    return {
      code: killed ? 124 : code,
      output: killed ? `${output}\n(install timed out)` : output,
    };
  } finally {
    clearTimeout(timer);
  }
};

const firstLine = (value: string): string =>
  value
    .split("\n")
    .map((line) => line.trim())
    .find(Boolean) ?? "";

// ---------------------------------------------------------------------------
// npm / command / GitHub strategies
// ---------------------------------------------------------------------------

const npmBinDir = (): string => join(lspHome(), "npm", "node_modules", ".bin");

const installWithNpm = async (spec: LspCatalogCandidate): Promise<LspInstallResult> => {
  const packages = spec.install.packages ?? [];
  if (packages.length === 0) return manualResult(spec, "No npm package is configured.");

  const dir = join(lspHome(), "npm");
  await mkdir(dir, { recursive: true });
  // A package.json keeps npm/bun from walking up into an unrelated project.
  const manifest = join(dir, "package.json");
  if (!existsSync(manifest)) {
    await writeFile(
      manifest,
      `${JSON.stringify({ name: "tensor-lsp", private: true }, null, 2)}\n`,
    );
  }

  const npmArgs = [
    "install",
    "--prefix",
    dir,
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    "--yes",
    ...packages,
  ];

  let result: CommandResult;
  if (commandOnPath("npm")) {
    result = await runCommand(["npm", ...npmArgs], dir);
  } else if (commandOnPath("bun")) {
    result = await runCommand(["bun", "add", "--cwd", dir, ...packages], dir);
  } else {
    return manualResult(
      spec,
      "Tensor needs npm or bun to install this server and neither is on PATH.",
      npmBinDir(),
    );
  }

  if (result.code !== 0) {
    return {
      ok: false,
      status: "failed",
      id: spec.id,
      label: spec.id,
      message: `LSP install failed for ${spec.id}: ${firstLine(result.output) || `exit code ${result.code}`}. ${manualInstructions(spec)}`,
      command: spec.command,
      instructions: manualInstructions(spec),
    };
  }

  const available = serverCommandAvailable(spec);
  return {
    ok: available,
    status: available ? "installed" : "failed",
    id: spec.id,
    label: spec.id,
    message: available
      ? `Installed ${spec.id} into ${npmBinDir()} (${spec.command.join(" ")}).`
      : `LSP install failed for ${spec.id}: npm packages were installed, but its binary was not found in ${npmBinDir()}.`,
    command: spec.command,
    location: npmBinDir(),
  };
};

const forbiddenCommand = (argv: string[]): string | null => {
  const first = (argv[0] ?? "").toLowerCase();
  if (
    [
      "sudo",
      "su",
      "doas",
      "pkexec",
      "apt",
      "apt-get",
      "dnf",
      "yum",
      "pacman",
      "zypper",
      "apk",
    ].includes(first)
  ) {
    return first;
  }
  if (argv.some((part) => part.toLowerCase() === "sudo")) return "sudo";
  return null;
};

const installWithCommand = async (spec: LspCatalogCandidate): Promise<LspInstallResult> => {
  const install = spec.install;
  const fallbackReady =
    Boolean(install.fallbackCommand?.length) &&
    (install.fallbackRequires ?? []).every((name) => commandOnPath(name));

  let missing = (install.requires ?? []).filter((name) => !commandOnPath(name));
  let argv = install.command ?? [];
  if (missing.length > 0 && fallbackReady && install.fallbackCommand) {
    // The preferred toolchain is absent; use the declared fallback instead of
    // dropping straight to manual instructions.
    argv = install.fallbackCommand;
    missing = (install.fallbackRequires ?? []).filter((name) => !commandOnPath(name));
  }
  if (missing.length > 0) {
    return manualResult(
      spec,
      `Tensor cannot install ${spec.id} because ${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} not installed.`,
    );
  }

  const bad = forbiddenCommand(argv);
  if (bad) {
    return manualResult(
      spec,
      `Tensor never runs ${bad} or a system package manager. Install ${spec.id} yourself.`,
    );
  }

  let result = await runCommand(argv, process.cwd());
  if (
    result.code !== 0 &&
    install.fallbackCommand &&
    argv.join("\u0000") !== install.fallbackCommand.join("\u0000") &&
    (install.fallbackRequires ?? []).every((name) => commandOnPath(name))
  ) {
    const fallbackBad = forbiddenCommand(install.fallbackCommand);
    if (!fallbackBad) result = await runCommand(install.fallbackCommand, process.cwd());
  }

  if (result.code !== 0) {
    return {
      ok: false,
      status: "failed",
      id: spec.id,
      label: spec.id,
      message: `LSP install failed for ${spec.id}: ${firstLine(result.output) || `exit code ${result.code}`}. ${manualInstructions(spec)}`,
      command: spec.command,
      instructions: manualInstructions(spec),
    };
  }

  const available = serverCommandAvailable(spec);
  return {
    ok: available,
    status: available ? "installed" : "failed",
    id: spec.id,
    label: spec.id,
    message: available
      ? `Installed ${spec.id} (${spec.command.join(" ")}).`
      : `LSP install failed for ${spec.id}: the installer finished, but ${spec.command[0]} is still not on PATH. Add the toolchain bin directory to PATH or use TENSOR_LSP_COMMAND.`,
    command: spec.command,
    instructions: available ? undefined : manualInstructions(spec),
  };
};

// ---------------------------------------------------------------------------
// GitHub release strategy
// ---------------------------------------------------------------------------

export const platformKey = (
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): PlatformKey => {
  if (platform === "win32") return arch === "arm64" ? "win32-arm64" : "win32-x64";
  if (platform === "darwin") return arch === "arm64" ? "darwin-arm64" : "darwin-x64";
  return arch === "arm64" ? "linux-arm64" : "linux-x64";
};

export type ReleaseAsset = { name: string; browser_download_url: string; size?: number };

const isChecksum = (name: string): boolean => /\.(?:sha256|sha512|sig|asc|txt|json)$/i.test(name);

/** Pick the release asset for this platform. Exported for tests. */
export function selectReleaseAsset(
  assets: readonly ReleaseAsset[],
  spec: GithubReleaseSpec,
  platform: PlatformKey = platformKey(),
): ReleaseAsset | null {
  const matcher = spec.platformAssets?.[platform] ?? spec.asset;
  return (
    assets.filter((asset) => !isChecksum(asset.name)).find((asset) => matcher.test(asset.name)) ??
    null
  );
}

const githubHeaders = (): Record<string, string> => {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "tensor-lsp-installer",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  const token = (process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? "").trim();
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
};

const downloadFile = async (url: string, destination: string): Promise<void> => {
  const response = await fetch(url, {
    headers: githubHeaders(),
    redirect: "follow",
    signal: AbortSignal.timeout(INSTALL_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`download failed (${response.status} ${response.statusText})`);
  }
  await writeFile(destination, Buffer.from(await response.arrayBuffer()));
};

const findFileNamed = (dir: string, name: string, depth = 0): string | null => {
  if (depth > 8) return null;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return null;
  }
  for (const entry of entries) {
    const full = join(dir, entry);
    let stat: ReturnType<typeof statSync>;
    try {
      stat = statSync(full);
    } catch {
      continue;
    }
    if (stat.isFile() && (entry === name || entry === `${name}.exe`)) return full;
  }
  for (const entry of entries) {
    const full = join(dir, entry);
    try {
      if (statSync(full).isDirectory()) {
        const found = findFileNamed(full, name, depth + 1);
        if (found) return found;
      }
    } catch {}
  }
  return null;
};

const unpack = async (archive: string, destination: string, outputName: string): Promise<void> => {
  const lower = archive.toLowerCase();
  if (lower.endsWith(".zip")) {
    const result = await runCommand(["unzip", "-q", "-o", archive, "-d", destination], destination);
    if (result.code !== 0) throw new Error(`unzip failed: ${firstLine(result.output)}`);
    return;
  }
  if (
    lower.endsWith(".tar.gz") ||
    lower.endsWith(".tgz") ||
    lower.endsWith(".tar.xz") ||
    lower.endsWith(".tar.bz2")
  ) {
    const result = await runCommand(["tar", "-xf", archive, "-C", destination], destination);
    if (result.code !== 0) throw new Error(`tar failed: ${firstLine(result.output)}`);
    return;
  }
  if (lower.endsWith(".gz")) {
    await writeFile(join(destination, outputName), gunzipSync(readFileSync(archive)));
    return;
  }
  // Raw binary published without an archive.
  await copyFile(archive, join(destination, outputName));
};

const installWithGithub = async (spec: LspCatalogCandidate): Promise<LspInstallResult> => {
  const github = spec.install.github;
  if (!github) return manualResult(spec, "No GitHub release is configured.");

  const missing = (spec.install.requires ?? []).filter((name) => !commandOnPath(name));
  if (missing.length > 0) {
    return manualResult(
      spec,
      `Tensor cannot run ${spec.id} because ${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} not installed.`,
    );
  }

  const work = join(lspHome(), "servers", spec.id);
  const downloads = join(lspHome(), "downloads");
  await mkdir(work, { recursive: true });
  await mkdir(downloads, { recursive: true });

  let asset: ReleaseAsset;
  try {
    const response = await fetch(`https://api.github.com/repos/${github.repo}/releases/latest`, {
      headers: githubHeaders(),
      redirect: "follow",
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) {
      throw new Error(`GitHub API returned ${response.status} ${response.statusText}`);
    }
    const body = (await response.json()) as { assets?: ReleaseAsset[] };
    const selected = selectReleaseAsset(body.assets ?? [], github);
    if (!selected) {
      throw new Error(`no ${platformKey()} release asset matched in ${github.repo}`);
    }
    asset = selected;
  } catch (error) {
    return {
      ok: false,
      status: "manual",
      id: spec.id,
      label: spec.id,
      message: `LSP install needs manual steps for ${spec.id}: Tensor could not download it (${error instanceof Error ? error.message : String(error)}). ${manualInstructions(spec)}`,
      command: spec.command,
      instructions: manualInstructions(spec),
    };
  }

  const archive = join(downloads, asset.name);
  const binName = github.binName ?? spec.command[0] ?? spec.id;
  try {
    await downloadFile(asset.browser_download_url, archive);
    rmSync(work, { recursive: true, force: true });
    await mkdir(work, { recursive: true });
    await unpack(archive, work, binName);
  } catch (error) {
    return {
      ok: false,
      status: "failed",
      id: spec.id,
      label: spec.id,
      message: `LSP install failed for ${spec.id}: ${error instanceof Error ? error.message : String(error)}. ${manualInstructions(spec)}`,
      command: spec.command,
      instructions: manualInstructions(spec),
    };
  }

  let executable = github.binary ? join(work, github.binary) : findFileNamed(work, binName);
  if (!executable || !existsSync(executable)) {
    executable = findFileNamed(work, binName);
  }
  if (!executable) {
    return {
      ok: false,
      status: "failed",
      id: spec.id,
      label: spec.id,
      message: `LSP install failed for ${spec.id}: downloaded it, but could not find ${binName} in the archive. ${manualInstructions(spec)}`,
      command: spec.command,
      instructions: manualInstructions(spec),
    };
  }

  chmodSync(executable, 0o755);
  const link = join(managedLspBinDir(), binName);
  await mkdir(managedLspBinDir(), { recursive: true });
  try {
    rmSync(link, { force: true });
    await symlink(executable, link);
  } catch {
    await copyFile(executable, link);
    chmodSync(link, 0o755);
  }

  const available = serverCommandAvailable(spec);
  return {
    ok: available,
    status: available ? "installed" : "failed",
    id: spec.id,
    label: spec.id,
    message: available
      ? `Installed ${spec.id} from ${github.repo} into ${managedLspBinDir()}.${spec.install.note ? ` ${spec.install.note}` : ""}`
      : `LSP install failed for ${spec.id}: installed it to ${link}, but the command is not executable.`,
    command: spec.command,
    location: link,
  };
};

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export type InstallLspOptions = {
  query: string;
  /** Workspace root, used to spot project-local servers. */
  root?: string;
};

/**
 * Install a language server Tensor knows about. Never uses sudo, never prompts,
 * and never runs a command supplied by the model.
 */
export async function installLspServer(options: InstallLspOptions): Promise<LspInstallResult> {
  const query = options.query.trim();
  const spec = resolveInstallSpec(query);
  if (!spec) {
    return {
      ok: false,
      status: "unsupported",
      id: null,
      label: query || "unknown",
      message:
        `LSP install unsupported: no managed installer is configured for "${query || "(empty)"}". ` +
        `Supported servers: ${LSP_CATALOG.flatMap((group) => group.candidates.map((candidate) => candidate.id)).join(", ")}.`,
      command: [],
    };
  }

  if (serverCommandAvailable(spec, options.root)) {
    return {
      ok: true,
      status: "already-installed",
      id: spec.id,
      label: spec.id,
      message: `${spec.id} is already installed (${spec.command.join(" ")}).`,
      command: spec.command,
    };
  }

  const install = spec.install;
  if (install.method === "manual") {
    return manualResult(spec, `${spec.id} must be installed with its own toolchain.`);
  }

  if (disabled()) {
    return manualResult(spec, "Managed LSP installation is disabled (TENSOR_LSP_INSTALL_DISABLE).");
  }

  try {
    switch (install.method) {
      case "npm":
        return await installWithNpm(spec);
      case "command":
        return await installWithCommand(spec);
      case "github": {
        const downloaded = await installWithGithub(spec);
        if (downloaded.ok) return downloaded;
        const fallback = install.fallbackCommand?.length
          ? {
              ...spec,
              install: {
                ...install,
                method: "command" as const,
                command: install.fallbackCommand,
                requires: install.fallbackRequires,
              },
            }
          : null;
        if (fallback && (install.fallbackRequires ?? []).every((name) => commandOnPath(name))) {
          return await installWithCommand(fallback);
        }
        return downloaded;
      }
      default:
        return manualResult(spec, "No install strategy is configured.");
    }
  } catch (error) {
    return {
      ok: false,
      status: "failed",
      id: spec.id,
      label: spec.id,
      message: `LSP install failed for ${spec.id}: ${error instanceof Error ? error.message : String(error)}. ${manualInstructions(spec)}`,
      command: spec.command,
      instructions: manualInstructions(spec),
    };
  }
}

/** Every catalog candidate id, for prompts and error messages. */
export const installableLspIds = (): string[] =>
  LSP_CATALOG.flatMap((group) => group.candidates.map((candidate) => candidate.id));

/** Human labels shown by the picker, one per catalog group. */
export const installableLspLabels = (): string[] => LSP_CATALOG.map((group) => group.label);
