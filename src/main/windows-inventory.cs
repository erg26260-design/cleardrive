using System;
using System.Collections.Generic;
using System.IO;
using System.Text.RegularExpressions;
using Microsoft.Win32;
using System.Web.Script.Serialization;

public static class ClearDriveWindowsInventory
{
    private const string UninstallKey = @"Software\Microsoft\Windows\CurrentVersion\Uninstall";
    private static readonly string[] ApplicationFields = {
        "DisplayName", "Publisher", "DisplayVersion", "InstallDate", "InstallLocation",
        "EstimatedSize", "UninstallString", "DisplayIcon", "SystemComponent", "NoRemove", "WindowsInstaller"
    };

    private static List<object> Drives()
    {
        var result = new List<object>();
        foreach (var drive in DriveInfo.GetDrives())
        {
            try
            {
                var type = drive.DriveType;
                if ((type != DriveType.Fixed && type != DriveType.Removable) || !drive.IsReady) continue;
                result.Add(new {
                    letter = drive.Name.TrimEnd('\\'), size = drive.TotalSize, free = drive.AvailableFreeSpace,
                    filesystem = drive.DriveFormat, label = drive.VolumeLabel, removable = type == DriveType.Removable
                });
            }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
        }
        return result;
    }

    private static List<Dictionary<string, object>> InstalledApps()
    {
        var result = new List<Dictionary<string, object>>();
        bool accessedRegistry = false;
        foreach (var hive in new[] { RegistryHive.LocalMachine, RegistryHive.CurrentUser })
        foreach (var view in new[] { RegistryView.Registry64, RegistryView.Registry32 })
        {
            try
            {
                using (var root = RegistryKey.OpenBaseKey(hive, view))
                using (var uninstall = root.OpenSubKey(UninstallKey))
                {
                    accessedRegistry = true;
                    if (uninstall == null) continue;
                    foreach (string subkey in uninstall.GetSubKeyNames())
                    {
                        try
                        {
                            using (var key = uninstall.OpenSubKey(subkey))
                            {
                                if (key == null || String.IsNullOrWhiteSpace(key.GetValue("DisplayName") as string)) continue;
                                var app = new Dictionary<string, object>();
                                foreach (string field in ApplicationFields) app[field] = key.GetValue(field);
                                app["RegistryHive"] = hive == RegistryHive.LocalMachine ? "HKLM" : "HKCU";
                                app["RegistryView"] = view == RegistryView.Registry64 ? 64 : 32;
                                app["RegistrySubkey"] = subkey;
                                result.Add(app);
                            }
                        }
                        catch (IOException) { }
                        catch (UnauthorizedAccessException) { }
                        catch (System.Security.SecurityException) { }
                    }
                }
            }
            catch (UnauthorizedAccessException) { }
            catch (System.Security.SecurityException) { }
        }
        if (!accessedRegistry) throw new InvalidOperationException("Cannot open the uninstall registry keys.");
        return result;
    }

    internal static IEnumerable<string> InstalledDirectories()
    {
        const RegexOptions uninstallerOptions = RegexOptions.IgnoreCase | RegexOptions.CultureInvariant;
        var directories = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var app in InstalledApps())
        {
            string location = NormalizeInstallDirectory(app["InstallLocation"] as string);
            if (location != null)
            {
                directories.Add(location);
                continue;
            }

            string command = app["UninstallString"] as string;
            if (String.IsNullOrWhiteSpace(command)) continue;
            Match uninstaller = Regex.Match(Environment.ExpandEnvironmentVariables(command.Trim()),
                @"^(?:""([A-Za-z]:\\[^""]+\.exe)""|([A-Za-z]:\\[^\r\n""]+?\.exe)(?=\s|$))",
                uninstallerOptions);
            if (!uninstaller.Success) continue;

            string executable = uninstaller.Groups[1].Success ? uninstaller.Groups[1].Value : uninstaller.Groups[2].Value;
            int separator = executable.LastIndexOf('\\');
            string name = executable.Substring(separator + 1);
            if (!Regex.IsMatch(name, @"^(?:uninst|unins\d*\.|卸载)", uninstallerOptions))
                continue;
            location = NormalizeInstallDirectory(executable.Substring(0, separator));
            if (location != null) directories.Add(location);
        }
        return directories;
    }

    private static string NormalizeInstallDirectory(string value)
    {
        if (String.IsNullOrWhiteSpace(value)) return null;
        value = Environment.ExpandEnvironmentVariables(value.Trim().Trim('"')).Replace('/', '\\');
        if (!Regex.IsMatch(value, @"^[A-Za-z]:\\")) return null;
        try
        {
            value = Path.GetFullPath(value).TrimEnd('\\');
            string name = Path.GetFileName(value);
            if (value.Length <= 2 || name.EndsWith(".exe", StringComparison.OrdinalIgnoreCase))
                return null;

            // Registry entries can refer to shared folders, which can contain unrelated user files.
            if (Regex.IsMatch(name, @"^(?:users|public|downloads?|desktop|documents|my documents|pictures|videos|music|onedrive)$",
                RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)) return null;
            string parent = Path.GetDirectoryName(value);
            return String.Equals(Path.GetFileName(parent), "Users", StringComparison.OrdinalIgnoreCase) ||
                String.Equals(value, Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
                    StringComparison.OrdinalIgnoreCase) ? null : value;
        }
        catch (ArgumentException) { return null; }
        catch (IOException) { return null; }
        catch (NotSupportedException) { return null; }
    }

    public static string Query(string command)
    {
        object result;
        switch (command)
        {
            case "drives": result = Drives(); break;
            case "apps": result = InstalledApps(); break;
            case "installed-directories": result = InstalledDirectories(); break;
            default: throw new ArgumentException("Unknown Windows inventory command.");
        }
        return new JavaScriptSerializer { MaxJsonLength = int.MaxValue }.Serialize(result);
    }
}
