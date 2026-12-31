// The copied cache/clientEnv sources read CRA-style `process.env.*` vars;
// `tools/build.ts` defines them all away at bundle time, so the browser
// host only needs this ambient shape to typecheck.
declare const process: { env: Record<string, string | undefined> };
