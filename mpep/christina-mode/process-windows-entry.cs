using System;
using System.Globalization;

// Keep the supervisor source independently loadable by resident PowerShell callers.
// Only the locally compiled console application includes this entry point.
internal static class ChristinaSupervisorEntry {
    static string Take(string field) {
        string name = "MPEP_CHRISTINA_JOB_" + field;
        string value = Environment.GetEnvironmentVariable(name);
        if (String.IsNullOrEmpty(value)) throw new ArgumentException(field);
        Environment.SetEnvironmentVariable(name, null);
        return value;
    }

    static int Main(string[] args) {
        try {
            if (args.Length != 3) return 2;
            int pid = Int32.Parse(args[1], CultureInfo.InvariantCulture);
            if (args[0] == "query") {
                MpepChristinaJobV2.PrintExitCode(pid, UInt32.Parse(args[2], CultureInfo.InvariantCulture));
                return 0;
            }
            if (args[0] != "supervise") return 2;
            long start = Int64.Parse(args[2], CultureInfo.InvariantCulture);

            // CreateProcess inherits the environment. Never pass the native receipts
            // or the diagnostic signing key to the writer. The scan key, in contrast,
            // is shared with the writer, which consumes it before starting children.
            int drain = Int32.Parse(Take("DRAIN_CODE"), CultureInfo.InvariantCulture);
            int clean = Int32.Parse(Take("CLEAN_CODE"), CultureInfo.InvariantCulture);
            string key = Take("EXIT_KEY");
            string dir = Take("DIR"), app = Take("APP"), line = Take("LINE");
            Environment.SetEnvironmentVariable("MPEP_CHRISTINA_JOB_SOURCE", null);
            Environment.SetEnvironmentVariable("MPEP_CHRISTINA_PROCESS_SCOPE", "win32:" + dir);
            string scan = Environment.GetEnvironmentVariable("MPEP_CHRISTINA_NATIVE_SCAN_KEY");
            if (String.IsNullOrEmpty(scan)) return 2;
            return MpepChristinaJobV2.Run(pid, start, dir, app, line, drain, clean, key, scan);
        } catch (Exception error) {
            // Never manufacture a drain receipt or write diagnostics to RPC stdout.
            Console.Error.WriteLine("Windows christina supervisor failed: {0}", error.GetType().Name);
            return 2;
        }
    }
}
