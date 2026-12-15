using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

public static class ClearDriveDiskScan
{
    private const uint DirectoryAttribute = 0x10;
    private const uint ReparsePointAttribute = 0x400;
    private const uint NameSurrogateTag = 0x20000000;
    private const uint InvalidAttributes = 0xffffffff;
    private const uint LargeFetch = 2;
    private const int FileNotFound = 2;
    private const int NoMoreFiles = 18;
    private const int InvalidParameter = 87;
    private static readonly IntPtr InvalidHandle = new IntPtr(-1);
    private static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = int.MaxValue };
    private static Dictionary<string, Folder> folders;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct FindData
    {
        public uint Attributes;
        public System.Runtime.InteropServices.ComTypes.FILETIME CreationTime, LastAccessTime, LastWriteTime;
        public uint SizeHigh, SizeLow, ReparseTag, Reserved;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string Name;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 14)] public string ShortName;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr FindFirstFileExW(string pattern, int infoLevel, out FindData data,
        int searchOperation, IntPtr searchFilter, uint flags);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool FindNextFileW(IntPtr handle, out FindData data);

    [DllImport("kernel32.dll")]
    private static extern bool FindClose(IntPtr handle);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern uint GetFileAttributesW(string path);

    private sealed class Folder
    {
        public readonly string Path, Name;
        public List<Folder> Children;
        public long Bytes, Count, Skipped;
        public bool Readable;

        public Folder(string path, string name)
        {
            Path = path;
            Name = name;
        }
    }

    private static string NativePath(string path)
    {
        return path.StartsWith(@"\\", StringComparison.Ordinal)
            ? @"\\?\UNC\" + path.Substring(2)
            : @"\\?\" + path;
    }

    private static bool ReadEntries(Folder folder, List<object> files)
    {
        string prefix = folder.Path.EndsWith(@"\", StringComparison.Ordinal) ? folder.Path : folder.Path + @"\";
        string pattern = NativePath(prefix) + "*";
        FindData data;
        IntPtr handle = FindFirstFileExW(pattern, 1, out data, 0, IntPtr.Zero, LargeFetch);
        if (handle == InvalidHandle && Marshal.GetLastWin32Error() == InvalidParameter)
            handle = FindFirstFileExW(pattern, 1, out data, 0, IntPtr.Zero, 0);
        if (handle == InvalidHandle)
        {
            int error = Marshal.GetLastWin32Error();
            return error == FileNotFound || error == NoMoreFiles;
        }

        try
        {
            do
            {
                if (data.Name == "." || data.Name == "..") continue;
                if ((data.Attributes & ReparsePointAttribute) != 0 && (data.ReparseTag & NameSurrogateTag) != 0)
                {
                    if (files == null) folder.Skipped++;
                    continue;
                }
                if ((data.Attributes & DirectoryAttribute) != 0)
                {
                    if (files != null) continue;
                    if (folder.Children == null) folder.Children = new List<Folder>();
                    folder.Children.Add(new Folder(prefix + data.Name, data.Name));
                }
                else
                {
                    long size = ((long)data.SizeHigh << 32) | data.SizeLow;
                    if (files != null)
                        files.Add(new { name = data.Name, path = prefix + data.Name, isDir = false, bytes = size, count = 1, skipped = 0 });
                    else
                    {
                        folder.Bytes += size;
                        folder.Count++;
                    }
                }
            } while (FindNextFileW(handle, out data));
            return Marshal.GetLastWin32Error() == NoMoreFiles;
        }
        finally
        {
            FindClose(handle);
        }
    }

    private static void Send(int id, string type, object value)
    {
        Console.WriteLine(Json.Serialize(new { id = id, type = type, value = value }));
    }

    private static Folder Scan(string path, int id)
    {
        folders = null;
        uint attributes = GetFileAttributesW(NativePath(path));
        if (attributes == InvalidAttributes || (attributes & DirectoryAttribute) == 0 ||
            (attributes & ReparsePointAttribute) != 0)
            throw new InvalidOperationException("Cannot access scan root: " + path);

        var root = new Folder(path, path);
        var stopwatch = Stopwatch.StartNew();
        long count = 0, scannedDirs = 0, skipped = 0, lastReport = 0;
        using (var queue = new BlockingCollection<Folder>())
        {
            int pending = 1;
            queue.Add(root);
            var workers = new Task[Math.Min(4, Math.Max(2, Environment.ProcessorCount))];
            for (int i = 0; i < workers.Length; i++)
            {
                workers[i] = Task.Factory.StartNew(() =>
                {
                    foreach (Folder folder in queue.GetConsumingEnumerable())
                    {
                        try
                        {
                            folder.Readable = ReadEntries(folder, null);
                            if (!folder.Readable) folder.Skipped++;
                            Interlocked.Add(ref count, folder.Count);
                            Interlocked.Add(ref skipped, folder.Skipped);
                            Interlocked.Increment(ref scannedDirs);
                            long now = stopwatch.ElapsedMilliseconds;
                            long last = Interlocked.Read(ref lastReport);
                            if (now - last >= 300 && Interlocked.CompareExchange(ref lastReport, now, last) == last)
                            {
                                lock (Json)
                                {
                                    Send(id, "progress", new { path = folder.Path, count = Interlocked.Read(ref count),
                                        scannedDirs = Interlocked.Read(ref scannedDirs), skipped = Interlocked.Read(ref skipped), phase = "scanning" });
                                }
                            }
                            if (folder.Children == null) continue;
                            foreach (Folder child in folder.Children)
                            {
                                Interlocked.Increment(ref pending);
                                queue.Add(child);
                            }
                        }
                        finally
                        {
                            if (Interlocked.Decrement(ref pending) == 0) queue.CompleteAdding();
                        }
                    }
                }, TaskCreationOptions.LongRunning);
            }
            Task.WaitAll(workers);
        }

        if (!root.Readable) throw new InvalidOperationException("Cannot read scan root: " + path);

        // Traversal only records each folder's own files. Aggregate children into parents once.
        var ordered = new List<Folder> { root };
        var index = new Dictionary<string, Folder>(StringComparer.Ordinal);
        for (int i = 0; i < ordered.Count; i++)
        {
            Folder folder = ordered[i];
            index.Add(folder.Path, folder);
            if (folder.Children != null) ordered.AddRange(folder.Children);
        }
        for (int i = ordered.Count - 1; i >= 0; i--)
        {
            Folder folder = ordered[i];
            if (folder.Children == null) continue;
            foreach (Folder child in folder.Children)
            {
                folder.Bytes += child.Bytes;
                folder.Count += child.Count;
                folder.Skipped += child.Skipped;
            }
        }

        folders = index;
        Send(id, "progress", new { path = path, count = root.Count, scannedDirs = ordered.Count, skipped = root.Skipped, phase = "complete" });
        return root;
    }

    private static object ReadDirectory(Folder folder)
    {
        var items = new List<object>();
        if (folder.Children != null)
        {
            foreach (Folder child in folder.Children)
                items.Add(new { name = child.Name, path = child.Path, isDir = true, bytes = child.Bytes, count = child.Count, skipped = child.Skipped });
        }
        if (folder.Readable && !ReadEntries(folder, items))
            throw new InvalidOperationException("Cannot read directory: " + folder.Path);
        return new { path = folder.Path, items = items, bytes = folder.Bytes, count = folder.Count, skipped = folder.Skipped };
    }

    public static void Run()
    {
        string line;
        while ((line = Console.ReadLine()) != null)
        {
            string[] request = line.Split('\t');
            int id = int.Parse(request[0]);
            try
            {
                string path = Encoding.UTF8.GetString(Convert.FromBase64String(request[2]));
                Folder folder;
                if (request[1] == "scan") folder = Scan(path, id);
                else if (folders == null || !folders.TryGetValue(path, out folder))
                    throw new InvalidOperationException("Directory is not in the current scan: " + path);
                Send(id, "result", ReadDirectory(folder));
            }
            catch (Exception error)
            {
                Send(id, "error", error.GetBaseException().Message);
            }
        }
    }
}
