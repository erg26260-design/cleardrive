using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Web.Script.Serialization;
using Microsoft.Win32;

internal static class ClearDriveAppMaintenance
{
    [DllImport("msi.dll", CharSet = CharSet.Unicode)]
    private static extern int MsiQueryProductState(string product);

    public sealed class Request
    {
        public string action { get; set; }
        public string path { get; set; }
        public string arguments { get; set; }
        public string hive { get; set; }
        public int view { get; set; }
        public string fingerprint { get; set; }
    }

    public static string Run(string[] args)
    {
        var json = new JavaScriptSerializer();
        var request = json.Deserialize<Request>(Encoding.UTF8.GetString(Convert.FromBase64String(args[1])));
        object result;
        switch (request.action)
        {
            case "uninstall": result = Launch(request.path, request.arguments); break;
            case "msi-state": result = new { unregistered = MsiQueryProductState(request.path) == -1 }; break;
            case "directory-inspect": result = InspectDirectory(request.path); break;
            case "directory-delete": result = DeleteDirectory(request.path, request.fingerprint); break;
            case "registry-inspect": result = InspectRegistry(request); break;
            case "registry-delete": result = DeleteRegistry(request); break;
            default: throw new ArgumentException("Unknown application maintenance operation.");
        }
        return json.Serialize(result);
    }

    private static object Launch(string file, string arguments)
    {
        using (var process = Process.Start(new ProcessStartInfo(file, arguments) {
            UseShellExecute = false, WorkingDirectory = Path.GetDirectoryName(file),
            RedirectStandardOutput = true, RedirectStandardError = true
        }))
        {
            process.BeginOutputReadLine();
            process.BeginErrorReadLine();
            // A detached child may keep the redirected pipes open after the registered uninstaller exits.
            process.WaitForExit(Int32.MaxValue);
            return new { exitCode = process.ExitCode };
        }
    }

    private static FileAttributes? ReadAttributes(string path)
    {
        try { return File.GetAttributes(path); }
        catch (FileNotFoundException) { return null; }
        catch (DirectoryNotFoundException) { return null; }
    }

    private static bool IsPhysicalDirectory(string path)
    {
        string fullPath = Path.GetFullPath(path);
        string root = Path.GetPathRoot(fullPath);
        if (root.Length != 3 || fullPath.Length <= root.Length) return false;
        for (string current = fullPath; current.Length > root.Length; current = Path.GetDirectoryName(current))
        {
            FileAttributes? attributes = ReadAttributes(current);
            if (!attributes.HasValue || (attributes.Value & (FileAttributes.Directory | FileAttributes.ReparsePoint))
                != FileAttributes.Directory) return false;
        }
        return true;
    }

    private static object InspectDirectory(string path)
    {
        FileAttributes? attributes = ReadAttributes(path);
        if (!attributes.HasValue) return new { exists = false, safe = false };
        bool safe = IsPhysicalDirectory(path);
        return new { exists = true, safe = safe, fingerprint = safe ? DirectoryFingerprint(path) : null };
    }

    private static string DirectoryFingerprint(string path)
    {
        return Directory.GetCreationTimeUtc(path).Ticks.ToString(System.Globalization.CultureInfo.InvariantCulture);
    }

    private static object DeleteDirectory(string path, string fingerprint)
    {
        if (!ReadAttributes(path).HasValue) return new { removed = false };
        if (!IsPhysicalDirectory(path) || DirectoryFingerprint(path) != fingerprint)
            throw new IOException("目录已重定向或在检查后发生了变化。");

        // Check descendants before deleting anything, including reparse points created by cloud providers.
        var directories = new Stack<string>();
        directories.Push(path);
        while (directories.Count > 0)
        {
            foreach (string entry in Directory.EnumerateFileSystemEntries(directories.Pop()))
            {
                FileAttributes? attributes = ReadAttributes(entry);
                if (!attributes.HasValue) continue;
                if ((attributes.Value & FileAttributes.ReparsePoint) != 0)
                    throw new IOException("目录内含链接或重定向路径：" + entry);
                if ((attributes.Value & FileAttributes.Directory) != 0) directories.Push(entry);
            }
        }

        if (!IsPhysicalDirectory(path) || DirectoryFingerprint(path) != fingerprint)
            throw new IOException("目录在检查期间发生了变化。");
        Directory.Delete(path, true);
        return new { removed = true };
    }

    private static RegistryKey OpenRegistry(Request request)
    {
        if ((request.hive != "HKCU" && request.hive != "HKLM") || (request.view != 64 && request.view != 32) ||
            !request.path.StartsWith(@"Software\", StringComparison.OrdinalIgnoreCase))
            throw new ArgumentException("Invalid registry location.");
        return RegistryKey.OpenBaseKey(request.hive == "HKLM" ? RegistryHive.LocalMachine : RegistryHive.CurrentUser,
            request.view == 64 ? RegistryView.Registry64 : RegistryView.Registry32);
    }

    private static object InspectRegistry(Request request)
    {
        using (var root = OpenRegistry(request))
        using (var key = root.OpenSubKey(request.path))
        {
            if (key == null) return null;
            return new {
                fingerprint = Fingerprint(key),
                value = key.GetValue("", null, RegistryValueOptions.DoNotExpandEnvironmentNames) as string,
                name = key.GetValue("DisplayName", null, RegistryValueOptions.DoNotExpandEnvironmentNames) as string,
                publisher = key.GetValue("Publisher", null, RegistryValueOptions.DoNotExpandEnvironmentNames) as string,
            };
        }
    }

    private static object DeleteRegistry(Request request)
    {
        using (var root = OpenRegistry(request))
        {
            using (var key = root.OpenSubKey(request.path))
            {
                if (key == null) return new { removed = false };
                if (Fingerprint(key) != request.fingerprint) throw new IOException("注册表项在检查后发生了变化。");
            }
            root.DeleteSubKeyTree(request.path, false);
            return new { removed = true };
        }
    }

    private static string Fingerprint(RegistryKey key)
    {
        using (var hash = SHA256.Create())
        using (var stream = new CryptoStream(Stream.Null, hash, CryptoStreamMode.Write))
        using (var writer = new BinaryWriter(stream, Encoding.UTF8))
        {
            int budget = 5000;
            HashKey(writer, key, ref budget, 0);
            writer.Flush();
            stream.FlushFinalBlock();
            return Convert.ToBase64String(hash.Hash);
        }
    }

    private static void HashKey(BinaryWriter writer, RegistryKey key, ref int budget, int depth)
    {
        if (--budget < 0 || depth > 32) throw new IOException("注册表项包含过多数据，无法验证。");
        string[] names = key.GetValueNames();
        Array.Sort(names, StringComparer.OrdinalIgnoreCase);
        writer.Write(names.Length);
        foreach (string name in names)
        {
            if (--budget < 0) throw new IOException("注册表项包含过多数据，无法验证。");
            writer.Write(name);
            writer.Write((int)key.GetValueKind(name));
            object value = key.GetValue(name, null, RegistryValueOptions.DoNotExpandEnvironmentNames);
            var bytes = value as byte[];
            var strings = value as string[];
            if (bytes != null) {
                writer.Write(bytes.Length);
                writer.Write(bytes);
            }
            else if (strings != null) {
                writer.Write(strings.Length);
                foreach (string item in strings) writer.Write(item);
            }
            else writer.Write(Convert.ToString(value, System.Globalization.CultureInfo.InvariantCulture) ?? "");
        }
        string[] subkeys = key.GetSubKeyNames();
        Array.Sort(subkeys, StringComparer.OrdinalIgnoreCase);
        writer.Write(subkeys.Length);
        foreach (string name in subkeys)
        {
            writer.Write(name);
            using (var child = key.OpenSubKey(name))
            {
                if (child == null) throw new IOException("注册表项在检查期间发生了变化。");
                HashKey(writer, child, ref budget, depth + 1);
            }
        }
    }
}
