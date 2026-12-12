// Unknown paths run every job; recognized packages pull in their dependents.
// scripts/check-changed.ts shares these decisions so local checks match CI.
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "../..");

const INERT = [
  /^docs\//,
  /^\.(agents|cursor|vscode|devcontainer|macroscope|repos)\//,
  /^[^/]+\.md$/,
  /^LICENSE$/,
  /^\.github\/fork-features\.yml$/,
  /^\.github\/workflows\/provider-canary\.yml$/,
];

// Shared test setup and vendored mobile dependencies affect every package.
const RUNS_EVERYTHING = [
  /^packages\/shared\/src\/(HostProcess|testing\/(longTempDir|compileCache|providerEnv))\.ts$/,
  /^apps\/mobile\/deps\//,
];

// Includes cross-package reads absent from package.json dependencies.
const EXTRA_OWNERS = [
  // Vite configs and tsconfigs of these apps import scripts/lib directly.
  [/^scripts\/lib\//, ["@t3tools/desktop", "@t3tools/mobile", "@t3tools/web", "@styal/cli"]],
  // scripts/build-desktop-artifact.ts reads the GNOME extension manifest.
  [/^apps\/desktop\/gnome-extension\//, ["@t3tools/scripts"]],
  [/^native\/browser-secret\//, ["@t3tools/desktop"]],
  [/^native\/kde-snap-shot\//, ["@t3tools/desktop"]],
  [/^native\/libghostty-vt\//, ["@t3tools/web"]],
  // apps/server/src/cloud/ConnectReachability.test.ts checks the guide's headings.
  [/^docs\/user\/t3-connect-troubleshooting\.md$/, ["@styal/cli"]],
];
const RUST = /^native\/(resource-monitor|kde-snap-shot|hyprland-snap-shot)\//;

// These tests read other packages without declaring dependencies.
const TEST_ONLY_DEPS = {
  // Evals import the server's source to test its real model-facing text.
  "@t3tools/evals": ["@styal/cli"],
  "@t3tools/provider-pi": ["@t3tools/client-runtime"],
  "@t3tools/scripts": [
    "@t3tools/desktop",
    "@t3tools/mobile",
    "@t3tools/web",
    "@styal/cli",
    "@t3tools/provider-cursor",
  ],
};
// These tests load the server's source; its native dependencies crash worker threads on exit.
const SERVER_SOURCE_TESTS = new Set(["@t3tools/evals"]);
// The server bundles the web build without importing it.
const BUILD_ONLY_DEPS = { "@styal/cli": ["@t3tools/web"] };

const MOBILE_NATIVE =
  /^apps\/mobile\/.*\.(swift|kt|kts)$|^apps\/mobile\/(\.swiftlint\.yml|detekt\.yml|\.editorconfig|Brewfile)$|^scripts\/mobile-native-static-check\.ts$|^package\.json$|^\.github\/workflows\/ci\.yml$|^\.github\/scripts\/ci-changes\.cjs$|^\.github\/actions\/ci-changes\//;

const OWN_TEST_JOB = new Set(["@styal/cli", "@t3tools/web", "@t3tools/monorepo"]);

function readWorkspace() {
  const patterns = [];
  let inPackages = false;
  for (const line of fs.readFileSync(path.join(root, "pnpm-workspace.yaml"), "utf8").split("\n")) {
    if (/^\S/.test(line)) inPackages = line.startsWith("packages:");
    const entry = inPackages && line.match(/^\s+-\s+["']?([^"'\s]+)/);
    if (entry) patterns.push(entry[1]);
  }

  const dirs = patterns.flatMap((pattern) => {
    if (!pattern.endsWith("/*")) return [pattern];
    const parent = pattern.slice(0, -2);
    return fs.readdirSync(path.join(root, parent)).map((name) => `${parent}/${name}`);
  });

  const packages = [];
  for (const dir of dirs) {
    const manifestPath = path.join(root, dir, "package.json");
    if (!fs.existsSync(manifestPath)) continue;
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const deps = {
      ...manifest.dependencies,
      ...manifest.devDependencies,
      ...manifest.peerDependencies,
    };
    packages.push({
      name: manifest.name,
      dir,
      hasTest: Boolean(manifest.scripts?.test),
      deps: Object.keys(deps).filter(
        (dep) =>
          String(deps[dep]).startsWith("workspace:") &&
          !BUILD_ONLY_DEPS[manifest.name]?.includes(dep),
      ),
    });
  }
  return packages;
}

// [] means inert; null means unknown and requires every job.
function ownersOf(file, packages) {
  const extra = EXTRA_OWNERS.flatMap(([pattern, names]) => (pattern.test(file) ? names : []));
  if (INERT.some((pattern) => pattern.test(file))) return extra;
  // A manifest can change dependencies or versions other packages read.
  if (path.posix.basename(file) === "package.json") return null;
  if (RUNS_EVERYTHING.some((pattern) => pattern.test(file))) return null;
  // scripts/build-desktop-artifact.test.ts reads the crates' sources.
  if (RUST.test(file)) return ["@t3tools/scripts", ...extra];

  const owner = packages
    .filter((pkg) => file.startsWith(`${pkg.dir}/`))
    .sort((a, b) => b.dir.length - a.dir.length)[0];
  if (owner) return [owner.name, ...extra];
  return extra.length > 0 ? extra : null;
}

function decide(files, packages, full) {
  const all = new Set(packages.map((pkg) => pkg.name));
  let affected = new Set();
  let everything = full || files === null;
  let rust = false;

  for (const file of files ?? []) {
    if (RUST.test(file)) rust = true;
    const owners = ownersOf(file, packages);
    if (owners === null) {
      everything = true;
      console.error(`Runs everything: ${file}`);
    } else {
      for (const owner of owners) affected.add(owner);
    }
  }

  // Release smoke reads scripts/ itself, not what the scripts tests read.
  let scriptsChanged = everything;
  if (everything) {
    affected = all;
  } else {
    let grew = true;
    while (grew) {
      grew = false;
      for (const pkg of packages) {
        if (!affected.has(pkg.name) && pkg.deps.some((dep) => affected.has(dep))) {
          affected.add(pkg.name);
          grew = true;
        }
      }
    }
    scriptsChanged = affected.has("@t3tools/scripts");
    for (const [name, deps] of Object.entries(TEST_ONLY_DEPS)) {
      if (deps.some((dep) => affected.has(dep))) affected.add(name);
    }
  }

  const tested = packages.filter(
    (pkg) => pkg.hasTest && !OWN_TEST_JOB.has(pkg.name) && affected.has(pkg.name),
  );
  const has = (name) => affected.has(name);
  const other = tested.filter(
    (pkg) => !["@t3tools/desktop", "@t3tools/mobile", "@t3tools/client-runtime"].includes(pkg.name),
  );
  const forked = other.filter((pkg) => SERVER_SOURCE_TESTS.has(pkg.name));
  const threaded = other.filter((pkg) => !SERVER_SOURCE_TESTS.has(pkg.name));
  const web1 = has("@t3tools/web") || has("@t3tools/client-runtime");
  const web2 = has("@t3tools/web") || everything || rust;
  const web3 = has("@t3tools/web");
  const clients = has("@t3tools/desktop") || has("@t3tools/mobile");
  // E2E boots the server and built web client without workspace dependencies.
  const e2e = has("@t3tools/e2e") || has("@styal/cli") || has("@t3tools/web");
  const suites = [
    web1 && { suite: "Web 1/3", shard: "1/3", filters: "--filter './packages/client-runtime'" },
    web2 && { suite: "Web 2/3", shard: "2/3", native: true },
    web3 && { suite: "Web 3/3", shard: "3/3" },
    clients && { suite: "Clients", filters: "--filter './apps/desktop' --filter './apps/mobile'" },
    e2e && { suite: "E2E", e2e: true },
    other.length > 0 && {
      suite: "Other",
      // A full run keeps the remainder open-ended so new workspaces are tested too.
      filters: everything
        ? [
            "./apps/*",
            "./infra/*",
            "./packages/*",
            "./oxlint-plugin-t3code",
            "./scripts",
            "!./apps/server",
            "!./apps/web",
            "!./apps/desktop",
            "!./apps/mobile",
            "!./packages/client-runtime",
          ]
            .map((filter) => `--filter '${filter}'`)
            .join(" ")
        : threaded.map((pkg) => `--filter '${pkg.name}'`).join(" "),
      fork_filters: forked.map((pkg) => `--filter '${pkg.name}'`).join(" "),
    },
  ].filter(Boolean);

  return {
    affected: [...affected].sort(),
    outputs: {
      typecheck: affected.size > 0,
      build: has("@t3tools/desktop") || has("@styal/cli") || has("@t3tools/web"),
      test: tested.length > 0,
      // Empty means every package the Test job covers.
      test_packages: everything ? "" : tested.map((pkg) => pkg.name).join(" "),
      test_web: has("@t3tools/web"),
      test_server: has("@styal/cli"),
      test_device_windows: has("@styal/cli"),
      test_cleanup_windows:
        everything ||
        has("@t3tools/contracts") ||
        has("@t3tools/shared") ||
        files.some((file) =>
          /^(apps\/server\/src\/(worktreeCleanup\/|vcs\/GitVcsDriver|worktreesDirectory\.|serverSettings\.|storageCleanup\.|workspace\/workspaceLease\.|orchestration-v2\/(ThreadSettlementService|ProjectionStore|ProjectStore|ProviderSessionManager)\.|config\.|environment\/ServerEnvironment\.|auth\/ServerSecretStore\.)|packages\/shared\/src\/(PhysicalFileSystem|shell\.|regenerableFilePatterns)|\.github\/(workflows\/fork-ci\.yml|actions\/setup-deps\/|scripts\/ci-changes\.cjs))/.test(
            file,
          ),
        ),
      // Downloads and boots the published stock engine: only for the move, the shared code its
      // containment rests on, and this gate; an unclassified diff runs it.
      test_move_first_boot:
        files === null ||
        files.some((file) =>
          /^(apps\/server\/src\/(moveToT3\/|cli\/moveToT3\.ts|policy\/ManagedPolicy\.ts|persistence\/|bin\.ts)|packages\/shared\/src\/(cliRelease|managedPolicyFile|nodeSqliteClient|Net)\.ts|scripts\/(move-to-t3\/|verify-move-engine-launcher\.mjs)|\.github\/(workflows\/fork-ci\.yml|scripts\/ci-changes\.cjs))/.test(
            file,
          ),
        ),
      // Calibration also imports the web viewport layout directly.
      preview_calibration: has("@t3tools/desktop") || has("@t3tools/web"),
      test_web_1: web1,
      test_web_2: web2,
      test_web_3: web3,
      test_clients: clients,
      test_e2e: e2e,
      test_other: other.length > 0,
      test_workspace: suites.length > 0,
      workspace_matrix: JSON.stringify({ include: suites }),
      rust: everything || rust,
      release_smoke: scriptsChanged,
      mobile_native: files === null || files.some((file) => MOBILE_NATIVE.test(file)),
    },
  };
}

function main() {
  const args = process.argv.slice(2);
  const pathsIndex = args.indexOf("--paths");
  const files =
    pathsIndex === -1
      ? null
      : fs
          .readFileSync(args[pathsIndex + 1], "utf8")
          .split("\n")
          .filter(Boolean);
  const { affected, outputs } = decide(files, readWorkspace(), args.includes("--full"));

  console.error(`Affected packages: ${affected.join(", ") || "none"}`);
  for (const [key, value] of Object.entries(outputs)) console.log(`${key}=${value}`);
}

module.exports = { readWorkspace, decide };

if (require.main === module) main();
