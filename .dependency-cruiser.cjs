/**
 * Dependency-boundary and circular-dependency guardrails.
 *
 * Dependency direction (allowed):
 *   contracts  <-  domain  <-  application  <-  infrastructure / presentation
 *
 * Forbidden:
 *   - any circular dependency;
 *   - the contracts package importing implementation packages;
 *   - application services importing concrete infrastructure directly.
 */
/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: "no-circular",
      severity: "error",
      comment: "Circular dependencies are forbidden.",
      from: {},
      to: { circular: true },
    },
    {
      name: "contracts-no-implementation-deps",
      severity: "error",
      comment:
        "The contracts package is the shared boundary and must not depend on any implementation package.",
      from: { path: "packages/contracts" },
      to: {
        path: "packages/(broker-core|broker-transport-unix|persistence-sqlite|pi-extension|runtime|cmux|personas|artifacts)",
      },
    },
    {
      name: "application-no-infrastructure-deps",
      severity: "warn",
      comment:
        "Application services depend on interfaces, not concrete infrastructure. Wire implementations in the composition root only.",
      from: { path: "packages/broker-core/src/application" },
      to: { path: "packages/broker-core/src/infrastructure" },
    },
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: "tsconfig.json" },
    prefix: ["@contracts", "@broker-core", "@broker"],
    exclude: { path: "\\.test\\.ts$" },
    reporterOptions: {
      dot: { collapsePattern: "node_modules" },
    },
  },
};
