// The program `gh` of a trial. A program is needed, because the helper starts
// `gh` without a shell, and it must take every argument for its own: a copy of
// Node.js would read an option that comes first. So this one reads none, and
// hands all of them, as they are written, to `gh.mjs` next to it. Made for each
// run by the compiler that Windows brings (see `makeTools` in world.mjs).

using System;
using System.Diagnostics;
using System.IO;

static class Gh {
  static int Main() {
    string line = Environment.CommandLine;
    // The name of this program ends at its quote, or at the first space.
    int end = line.StartsWith("\"") ? line.IndexOf('"', 1) + 1 : line.IndexOfAny(new[] { ' ', '\t' });
    string given = end <= 0 ? "" : line.Substring(end);
    string script = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "gh.mjs");
    // A reviewer may not look at the folders above.
    var start = new ProcessStartInfo("node.exe", "--preserve-symlinks --preserve-symlinks-main \"" + script + "\"" + given) { UseShellExecute = false };
    // What is loaded into the other programs of a trial is not for this one.
    start.EnvironmentVariables.Remove("NODE_OPTIONS");
    using (Process node = Process.Start(start)) {
      node.WaitForExit();
      return node.ExitCode;
    }
  }
}
