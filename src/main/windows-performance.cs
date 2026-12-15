using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Security;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using Microsoft.Win32;

public static class WindowsPerformance
{
    private sealed class ProcessSample
    {
        public int Id;
        public string Name;
        public int? Session;
        public long? StartTicks, CpuTicks, WorkingSet;
    }

    private static T? TryRead<T>(Func<T> read) where T : struct
    {
        try { return read(); }
        catch (Win32Exception) { return null; }
        catch (InvalidOperationException) { return null; }
        catch (NotSupportedException) { return null; }
    }

    private static List<ProcessSample> ReadProcesses()
    {
        var result = new List<ProcessSample>();
        foreach (Process current in Process.GetProcesses())
        {
            using (current)
            {
                if (current.Id == 0) continue;
                try
                {
                    result.Add(new ProcessSample {
                        Id = current.Id,
                        Name = current.ProcessName,
                        Session = TryRead(() => current.SessionId),
                        StartTicks = TryRead(() => current.StartTime.Ticks),
                        CpuTicks = TryRead(() => current.TotalProcessorTime.Ticks),
                        WorkingSet = TryRead(() => current.WorkingSet64),
                    });
                }
                catch (Win32Exception) { }
                catch (InvalidOperationException) { }
            }
        }
        return result;
    }

    public static void WriteProcesses()
    {
        var timer = Stopwatch.StartNew();
        var first = ReadProcesses().ToDictionary(item => item.Id);
        Thread.Sleep(320);
        var second = ReadProcesses();
        var elapsedTicks = timer.Elapsed.Ticks;
        var result = new List<object>();
        foreach (var current in second)
        {
            double? cpu = null;
            ProcessSample previous;
            if (first.TryGetValue(current.Id, out previous) &&
                current.StartTicks.HasValue && previous.StartTicks == current.StartTicks &&
                current.CpuTicks.HasValue && previous.CpuTicks.HasValue)
            {
                var share = (current.CpuTicks.Value - previous.CpuTicks.Value) * 100.0
                    / elapsedTicks / Environment.ProcessorCount;
                cpu = Math.Round(Math.Min(100, Math.Max(0, share)), 1);
            }
            result.Add(new {
                name = current.Name,
                pid = current.Id,
                cpuPct = cpu,
                ramMB = current.WorkingSet.HasValue
                    ? (double?)Math.Round(current.WorkingSet.Value / (1024.0 * 1024), 1) : null,
                system = !current.Session.HasValue || current.Session.Value == 0,
            });
        }
        Console.WriteLine(new JavaScriptSerializer().Serialize(result));
    }

    private const string CurrentVersion = @"Software\Microsoft\Windows\CurrentVersion\";
    private const string StartupApproved = CurrentVersion + @"Explorer\StartupApproved\";

    private sealed class StartupSource
    {
        public RegistryHive Hive;
        public string Location, RegistryPath, ApprovalGroup;
        public string Type { get { return RegistryPath == null ? "folder" : "registry"; } }
    }

    public sealed class StartupApprovalRequest
    {
        public string name { get; set; }
        public string location { get; set; }
        public string type { get; set; }
        public string fileName { get; set; }
        public bool enable { get; set; }
    }

    private sealed class StartupItem
    {
        public string name { get; set; }
        public string command { get; set; }
        public string location { get; set; }
        public string type { get; set; }
        public string fileName { get; set; }
        public bool? enabled { get; set; }
        public bool canDisable { get; set; }
        public bool isSystem { get; set; }
    }

    private static StartupSource RegistryStartupSource(RegistryHive hive, string keyPath, string group)
    {
        return new StartupSource {
            Hive = hive, RegistryPath = keyPath, ApprovalGroup = group,
            Location = (hive == RegistryHive.LocalMachine ? @"HKLM\" : @"HKCU\") + keyPath,
        };
    }

    private static IEnumerable<StartupSource> StartupSources()
    {
        foreach (RegistryHive hive in new[] { RegistryHive.CurrentUser, RegistryHive.LocalMachine })
        {
            yield return RegistryStartupSource(hive, CurrentVersion + "Run", "Run");
            yield return RegistryStartupSource(hive, CurrentVersion + "RunOnce", null);
            var folder = hive == RegistryHive.CurrentUser
                ? Environment.SpecialFolder.Startup : Environment.SpecialFolder.CommonStartup;
            string location = Environment.GetFolderPath(folder, Environment.SpecialFolderOption.DoNotVerify);
            if (!String.IsNullOrEmpty(location))
                yield return new StartupSource { Hive = hive, Location = location, ApprovalGroup = "StartupFolder" };
        }

        if (Environment.Is64BitOperatingSystem)
        {
            const string currentVersion32 = @"Software\WOW6432Node\Microsoft\Windows\CurrentVersion\";
            yield return RegistryStartupSource(RegistryHive.LocalMachine, currentVersion32 + "Run", "Run32");
            yield return RegistryStartupSource(RegistryHive.LocalMachine, currentVersion32 + "RunOnce", null);
        }
    }

    private static RegistryKey OpenStartupHive(RegistryHive hive)
    {
        var view = Environment.Is64BitOperatingSystem ? RegistryView.Registry64 : RegistryView.Default;
        return RegistryKey.OpenBaseKey(hive, view);
    }

    private static bool? DecodeStartupApproval(object raw)
    {
        if (raw == null) return true;
        var data = raw as byte[];
        if (data == null || data.Length < 4) return null;
        switch (BitConverter.ToUInt32(data, 0))
        {
            case 2:
            case 6: return true;
            case 3:
            case 7: return false;
            default: return null;
        }
    }

    private static List<StartupItem> ReadStartupSource(StartupSource source)
    {
        var items = new List<StartupItem>();
        using (RegistryKey root = OpenStartupHive(source.Hive))
        {
            if (source.RegistryPath == null)
            {
                string[] entries;
                try { entries = Directory.GetFiles(source.Location); }
                catch (DirectoryNotFoundException) { return items; }
                foreach (string file in entries)
                {
                    string name = Path.GetFileName(file);
                    if (String.Equals(name, "desktop.ini", StringComparison.OrdinalIgnoreCase)) continue;
                    FileAttributes attributes;
                    try { attributes = File.GetAttributes(file); }
                    catch (FileNotFoundException) { continue; }
                    items.Add(new StartupItem {
                        name = Path.GetFileNameWithoutExtension(file), command = file, fileName = name,
                        isSystem = (attributes & FileAttributes.System) != 0,
                    });
                }
            }
            else
            {
                using (RegistryKey key = root.OpenSubKey(source.RegistryPath))
                {
                    if (key == null) return items;
                    foreach (string name in key.GetValueNames())
                    {
                        var command = key.GetValue(name, null, RegistryValueOptions.DoNotExpandEnvironmentNames) as string;
                        if (String.IsNullOrWhiteSpace(name) || String.IsNullOrWhiteSpace(command)) continue;
                        items.Add(new StartupItem { name = name, command = command });
                    }
                }
            }

            foreach (var item in items)
            {
                item.location = source.Location;
                item.type = source.Type;
                item.enabled = source.ApprovalGroup == null ? true
                    : ReadStartupApproval(root, source.ApprovalGroup, item.fileName ?? item.name);
                item.canDisable = source.ApprovalGroup != null && item.enabled.HasValue && !item.isSystem;
            }
        }
        return items;
    }

    private static bool? ReadStartupApproval(RegistryKey root, string group, string name)
    {
        try
        {
            using (RegistryKey key = root.OpenSubKey(StartupApproved + group))
                return DecodeStartupApproval(key == null ? null : key.GetValue(name));
        }
        catch (UnauthorizedAccessException) { return null; }
        catch (SecurityException) { return null; }
    }

    public static void WriteStartupItems()
    {
        var result = new List<StartupItem>();
        int accessible = 0;
        foreach (var source in StartupSources())
        {
            try
            {
                result.AddRange(ReadStartupSource(source));
                accessible++;
            }
            catch (UnauthorizedAccessException) { }
            catch (SecurityException) { }
            catch (IOException) { }
        }
        if (accessible == 0) throw new UnauthorizedAccessException("Cannot read startup items.");
        Console.WriteLine(new JavaScriptSerializer().Serialize(result));
    }

    private static object UpdateStartupApproval(StartupApprovalRequest request)
    {
        var source = StartupSources().FirstOrDefault(item => item.ApprovalGroup != null &&
            item.Type == request.type && String.Equals(item.Location, request.location, StringComparison.OrdinalIgnoreCase));
        if (source == null) throw new ArgumentException("无法更改此开机启动项。");
        var itemToUpdate = ReadStartupSource(source).FirstOrDefault(item => item.canDisable &&
            String.Equals(item.name, request.name, StringComparison.OrdinalIgnoreCase) &&
            String.Equals(item.fileName, request.fileName, StringComparison.OrdinalIgnoreCase));
        if (itemToUpdate == null) throw new ArgumentException("此开机启动项已不存在或其状态无法更改。");

        using (RegistryKey root = OpenStartupHive(source.Hive))
        using (RegistryKey key = root.CreateSubKey(StartupApproved + source.ApprovalGroup))
        {
            if (key == null) throw new UnauthorizedAccessException();
            string name = itemToUpdate.fileName ?? itemToUpdate.name;
            object raw = key.GetValue(name);
            bool? current = DecodeStartupApproval(raw);
            if (!current.HasValue) throw new ArgumentException("此开机启动项的状态已更改，请刷新列表后重试。");
            if (current.Value != request.enable)
            {
                var priorBytes = raw as byte[];
                byte state = (byte)(priorBytes != null && priorBytes[0] >= 6 ? 6 : 2);
                byte[] data = new byte[12];
                data[0] = request.enable ? state : (byte)(state + 1);
                if (!request.enable) BitConverter.GetBytes(DateTime.UtcNow.ToFileTimeUtc()).CopyTo(data, 4);
                key.SetValue(name, data, RegistryValueKind.Binary);
            }
            bool? saved = DecodeStartupApproval(key.GetValue(name));
            if (saved != request.enable) throw new IOException("无法确认开机启动项的新状态，请刷新列表后重试。");
            return new { success = true, enabled = saved };
        }
    }

    public static string SetStartupApproval(string payload)
    {
        var json = new JavaScriptSerializer();
        try
        {
            var request = json.Deserialize<StartupApprovalRequest>(Encoding.UTF8.GetString(Convert.FromBase64String(payload)));
            return json.Serialize(UpdateStartupApproval(request));
        }
        catch (ArgumentException error) { return json.Serialize(new { success = false, error = error.Message }); }
        catch (IOException error) { return json.Serialize(new { success = false, error = error.Message }); }
        catch (UnauthorizedAccessException) { return json.Serialize(new { success = false, error = "无法更改开机启动项，请检查 Windows 权限。" }); }
        catch (SecurityException) { return json.Serialize(new { success = false, error = "无法更改开机启动项，请检查 Windows 权限。" }); }
    }
}
