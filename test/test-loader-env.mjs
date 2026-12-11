// Install these settings before jiti/register starts its loader thread. The
// test workers and any processes they spawn also inherit this environment.
// Without interop's cached bindings, tests can patch and restore Node built-ins.
process.env.JITI_INTEROP_DEFAULT = "false";

// The register hook can reuse transforms made with the opposite interop option.
process.env.JITI_FS_CACHE = "false";
