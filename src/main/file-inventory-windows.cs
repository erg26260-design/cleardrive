using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using Microsoft.Win32.SafeHandles;

public static class ClearDriveFileInventory
{
    private const uint Directory = 0x10;
    private const uint ReparsePoint = 0x400;
    private const uint NameSurrogate = 0x20000000;
    private const uint Offline = 0x1000;
    private const uint RecallOnOpen = 0x40000;
    private const uint RecallOnDataAccess = 0x400000;
    private const uint CloudPlaceholder = Offline | RecallOnOpen | RecallOnDataAccess;
    private const uint LargeFetch = 2;
    private const int FileNotFound = 2;
    private const int NoMoreFiles = 18;
    private const int InvalidParameter = 87;
    private const long UnixEpochInFileTime = 116444736000000000L;
    private const int SampleLength = 8192;
    private static readonly IntPtr InvalidHandle = new IntPtr(-1);
    private static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = int.MaxValue };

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

    [StructLayout(LayoutKind.Sequential)]
    private struct FileInformation
    {
        public uint Attributes;
        public System.Runtime.InteropServices.ComTypes.FILETIME CreationTime, LastAccessTime, LastWriteTime;
        public uint VolumeSerial, SizeHigh, SizeLow, NumberOfLinks, IndexHigh, IndexLow;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle CreateFileW(string path, uint access, uint sharing, IntPtr security,
        uint openExisting, uint flags, IntPtr template);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetFileInformationByHandle(SafeFileHandle handle, out FileInformation information);

    private sealed class Folder
    {
        public readonly string Path;
        public readonly bool IsRoot;

        public Folder(string path, bool isRoot)
        {
            Path = path;
            IsRoot = isRoot;
        }
    }

    private sealed class DuplicateScanFilter
    {
        private readonly HashSet<string> extensions, excludedNames, excludedDriveNames, excludedPaths;

        public DuplicateScanFilter()
        {
            using (var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream("ClearDrive.DuplicateScanPolicy"))
            using (var reader = new StreamReader(stream))
            {
                var policy = Json.Deserialize<Dictionary<string, string[]>>(reader.ReadToEnd());
                extensions = Names(policy["extensions"]);
                excludedNames = Names(policy["excludedDirectoryNames"]);
                excludedDriveNames = Names(policy["excludedDriveDirectories"]);
                excludedPaths = Names(policy["systemDirectoryVariables"]
                    .Select(Environment.GetEnvironmentVariable)
                    .Where(path => !String.IsNullOrEmpty(path))
                    .Select(path => path.TrimEnd('\\')));
            }

            try
            {
                excludedPaths.UnionWith(ClearDriveWindowsInventory.InstalledDirectories());
            }
            catch (IOException) { }
            catch (InvalidOperationException) { }
            catch (UnauthorizedAccessException) { }
            catch (System.Security.SecurityException) { }
        }

        private static HashSet<string> Names(IEnumerable<string> names)
        {
            return new HashSet<string>(names, StringComparer.OrdinalIgnoreCase);
        }

        public bool IncludesFile(string name)
        {
            int dot = name.LastIndexOf('.');
            return dot > 0 && extensions.Contains(name.Substring(dot));
        }

        public bool ExcludesFolder(string folder, string name, bool directlyOnDrive)
        {
            return excludedNames.Contains(name) || (directlyOnDrive && excludedDriveNames.Contains(name)) ||
                excludedPaths.Contains(folder);
        }

        public bool ExcludesRoot(string path)
        {
            string folder = path.TrimEnd('\\');
            int rootLength = Path.GetPathRoot(path).TrimEnd('\\').Length;
            while (folder.Length > rootLength)
            {
                int separator = folder.LastIndexOf('\\');
                if (ExcludesFolder(folder, folder.Substring(separator + 1), separator == 2 && folder[1] == ':'))
                    return true;
                folder = folder.Substring(0, separator);
            }
            return false;
        }
    }

    private struct FileEntry
    {
        public readonly string Directory, Name;
        public readonly long Size, LastWrite;
        public long Modified { get { return (LastWrite - UnixEpochInFileTime) / 10000; } }

        public FileEntry(string directory, FindData data, long size)
        {
            Directory = directory;
            Name = data.Name;
            Size = size;
            LastWrite = FileTime(data.LastWriteTime);
        }

        public string FullPath { get { return Path.Combine(Directory, Name); } }
    }

    private sealed class SizeBucket
    {
        public FileEntry First;
        public List<FileEntry> Rest;

        public void Add(FileEntry entry)
        {
            lock (this)
            {
                if (First.Name == null)
                {
                    First = entry;
                    return;
                }
                if (Rest == null) Rest = new List<FileEntry>();
                Rest.Add(entry);
            }
        }
    }

    private static string NativePath(string path)
    {
        return path.StartsWith(@"\\", StringComparison.Ordinal)
            ? @"\\?\UNC\" + path.Substring(2)
            : @"\\?\" + path;
    }

    private static long FileTime(System.Runtime.InteropServices.ComTypes.FILETIME date)
    {
        return ((long)date.dwHighDateTime << 32) | (uint)date.dwLowDateTime;
    }

    private static bool ReadFolder(Folder folder, DuplicateScanFilter filter, long minimumSize,
        Action<Folder> addFolder, Action<FileEntry> addFile, out int scanned, out int skipped)
    {
        scanned = 0;
        skipped = 0;
        if (folder.IsRoot)
        {
            uint attributes = GetFileAttributesW(NativePath(folder.Path));
            if (attributes == uint.MaxValue || (attributes & Directory) == 0 || (attributes & ReparsePoint) != 0)
                return false;
            if (filter != null)
            {
                if (filter.ExcludesRoot(folder.Path)) return true;
                if ((attributes & CloudPlaceholder) != 0)
                {
                    skipped++;
                    return true;
                }
            }
        }
        string prefix = folder.Path.EndsWith(@"\", StringComparison.Ordinal) ? folder.Path : folder.Path + @"\";
        bool directlyOnDrive = prefix.Length == 3 && prefix[1] == ':';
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
                if ((data.Attributes & ReparsePoint) != 0 && (data.ReparseTag & NameSurrogate) != 0)
                {
                    skipped++;
                    continue;
                }
                if ((data.Attributes & Directory) != 0)
                {
                    string child = prefix + data.Name;
                    if (filter != null && filter.ExcludesFolder(child, data.Name, directlyOnDrive)) continue;
                    if (filter != null && (data.Attributes & CloudPlaceholder) != 0)
                        skipped++;
                    else
                        addFolder(new Folder(child, false));
                    continue;
                }
                if (filter != null && !filter.IncludesFile(data.Name)) continue;
                scanned++;
                if (filter != null && (data.Attributes & CloudPlaceholder) != 0)
                {
                    // Reading a cloud placeholder can download content during a whole-drive scan.
                    skipped++;
                    continue;
                }
                long size = ((long)data.SizeHigh << 32) | data.SizeLow;
                if (size >= minimumSize)
                    addFile(new FileEntry(folder.Path, data, size));
            } while (FindNextFileW(handle, out data));
            return Marshal.GetLastWin32Error() == NoMoreFiles;
        }
        finally
        {
            FindClose(handle);
        }
    }

    private static void Write(object value)
    {
        lock (Json)
            Console.WriteLine(Json.Serialize(value));
    }

    private sealed class HashedFile
    {
        public readonly FileEntry File;
        public readonly string Hash, Identity;

        public HashedFile(FileEntry file, string hash, string identity)
        {
            File = file;
            Hash = hash;
            Identity = identity;
        }
    }

    private static bool TryReadInfo(SafeFileHandle handle, FileEntry expected, out FileInformation info)
    {
        if (!GetFileInformationByHandle(handle, out info)) return false;
        return (info.Attributes & (Directory | ReparsePoint | CloudPlaceholder)) == 0 &&
            (((long)info.SizeHigh << 32) | info.SizeLow) == expected.Size &&
            FileTime(info.LastWriteTime) == expected.LastWrite;
    }

    private static void ReadExact(Stream stream, byte[] buffer, int offset, int count)
    {
        while (count > 0)
        {
            int received = stream.Read(buffer, offset, count);
            if (received == 0) throw new EndOfStreamException();
            offset += received;
            count -= received;
        }
    }

    private static HashedFile HashFile(FileEntry file, SHA256 sha, byte[] buffer, bool sample)
    {
        const uint genericRead = 0x80000000;
        const uint shareReadWriteDelete = 7;
        const uint openExisting = 3;
        const uint openReparsePoint = 0x200000;
        try
        {
            using (SafeFileHandle handle = CreateFileW(NativePath(file.FullPath), genericRead, shareReadWriteDelete,
                IntPtr.Zero, openExisting, openReparsePoint, IntPtr.Zero))
            {
                FileInformation info;
                if (handle.IsInvalid || !TryReadInfo(handle, file, out info)) return null;
                string identity = info.NumberOfLinks > 1 && (info.IndexHigh != 0 || info.IndexLow != 0)
                    ? info.VolumeSerial.ToString("x") + ":" + info.IndexHigh.ToString("x8") + info.IndexLow.ToString("x8")
                    : null;
                using (var stream = new FileStream(handle, FileAccess.Read, sample ? SampleLength : 262144))
                {
                    byte[] hash;
                    if (sample)
                    {
                        long span = file.Size - SampleLength;
                        ReadExact(stream, buffer, 0, SampleLength);
                        stream.Position = span / 2;
                        ReadExact(stream, buffer, SampleLength, SampleLength);
                        stream.Position = span;
                        ReadExact(stream, buffer, SampleLength * 2, SampleLength);
                        hash = sha.ComputeHash(buffer);
                    }
                    else if (file.Size <= buffer.Length)
                    {
                        ReadExact(stream, buffer, 0, (int)file.Size);
                        hash = sha.ComputeHash(buffer, 0, (int)file.Size);
                    }
                    else
                    {
                        hash = sha.ComputeHash(stream);
                        if (stream.Position != file.Size) return null;
                    }
                    if (!TryReadInfo(handle, file, out info)) return null;
                    return new HashedFile(file, BitConverter.ToString(hash).Replace("-", "").ToLowerInvariant(), identity);
                }
            }
        }
        catch (IOException) { return null; }
        catch (UnauthorizedAccessException) { return null; }
    }

    private sealed class WorkerBuffers : IDisposable
    {
        public readonly SHA256 Sha = new SHA256CryptoServiceProvider();
        public readonly byte[] Buffer = new byte[SampleLength * 3];

        public void Dispose() { Sha.Dispose(); }
    }

    private static Dictionary<string, List<HashedFile>> GroupByContent(IEnumerable<HashedFile> files)
    {
        var groups = new Dictionary<string, List<HashedFile>>();
        foreach (HashedFile file in files)
        {
            if (file == null) continue;
            List<HashedFile> group;
            if (!groups.TryGetValue(file.Hash, out group))
            {
                group = new List<HashedFile>();
                groups.Add(file.Hash, group);
            }
            group.Add(file);
        }
        return groups;
    }

    private static IEnumerable<List<HashedFile>> DistinctGroups(Dictionary<string, List<HashedFile>> groups)
    {
        foreach (List<HashedFile> group in groups.Values)
        {
            if (group.Count < 2) continue;
            var linked = new HashSet<string>();
            var distinct = group.Where(file => file.Identity == null || linked.Add(file.Identity)).ToList();
            if (distinct.Count > 1) yield return distinct;
        }
    }

    private static void WriteGroup(List<HashedFile> group)
    {
        Write(new
        {
            type = "group", hash = group[0].Hash, sizeBytes = group[0].File.Size,
            files = group.Select(file => new object[] { file.File.Directory, file.File.Name, file.File.Size, file.File.Modified }),
        });
    }

    private static void ConfirmDuplicates(IEnumerable<SizeBucket> buckets, long scannedFiles, ref long skipped)
    {
        var candidates = buckets.Where(bucket => bucket.Rest != null).ToList();
        var samples = new ConcurrentQueue<List<HashedFile>>();
        var options = new ParallelOptions { MaxDegreeOfParallelism = 8 };
        long skippedHashes = skipped;
        long total = candidates.Sum(bucket => (long)bucket.Rest.Count + 1);
        long processed = 0, lastUpdate = 0;
        var clock = Stopwatch.StartNew();
        Action<string, int, int, bool> progress = (phase, from, to, force) =>
        {
            long now = clock.ElapsedMilliseconds, last = Interlocked.Read(ref lastUpdate);
            if (!force && (now - last < 300 || Interlocked.CompareExchange(ref lastUpdate, now, last) != last)) return;
            long completed = Interlocked.Read(ref processed);
            Write(new { type = "progress", phase = phase, scannedFiles = scannedFiles, skipped = Interlocked.Read(ref skippedHashes),
                checkedFiles = completed, totalFiles = total, pct = from + (to - from) * completed / Math.Max(total, 1) });
        };

        progress("sampling", 40, 72, true);
        Parallel.ForEach(candidates, options, () => new WorkerBuffers(), (bucket, loop, buffers) =>
        {
            bool sample = bucket.First.Size > buffers.Buffer.Length;
            var hashed = new List<HashedFile>(bucket.Rest.Count + 1);
            foreach (FileEntry file in Enumerable.Repeat(bucket.First, 1).Concat(bucket.Rest))
            {
                HashedFile result = HashFile(file, buffers.Sha, buffers.Buffer, sample);
                if (result == null) Interlocked.Increment(ref skippedHashes);
                else hashed.Add(result);
                Interlocked.Increment(ref processed);
                progress("sampling", 40, 72, false);
            }
            foreach (List<HashedFile> group in DistinctGroups(GroupByContent(hashed)))
            {
                if (sample) samples.Enqueue(group);
                else WriteGroup(group);
            }
            return buffers;
        }, buffers => buffers.Dispose());
        candidates.Clear();

        total = samples.Sum(group => (long)group.Count);
        processed = 0;
        progress("hashing", 72, 99, true);
        Parallel.ForEach(samples, options, () => new WorkerBuffers(), (group, loop, buffers) =>
        {
            var hashed = new List<HashedFile>(group.Count);
            foreach (HashedFile candidate in group)
            {
                HashedFile result = HashFile(candidate.File, buffers.Sha, buffers.Buffer, false);
                if (result == null) Interlocked.Increment(ref skippedHashes);
                else hashed.Add(result);
                Interlocked.Increment(ref processed);
                progress("hashing", 72, 99, false);
            }
            foreach (List<HashedFile> matched in DistinctGroups(GroupByContent(hashed))) WriteGroup(matched);
            return buffers;
        }, buffers => buffers.Dispose());
        skipped = skippedHashes;
    }

    public static int Run(string[] arguments)
    {
        long threshold;
        if (arguments.Length < 4 || (arguments[1] != "dup" && arguments[1] != "bigfiles") ||
            !long.TryParse(arguments[2], NumberStyles.None, CultureInfo.InvariantCulture, out threshold))
            return 2;

        Console.OutputEncoding = new UTF8Encoding(false);
        bool duplicateScan = arguments[1] == "dup";
        var duplicateFilter = duplicateScan ? new DuplicateScanFilter() : null;
        long scannedFiles = 0, skipped = 0, lastProgress = 0;
        var failedRoots = new ConcurrentQueue<string>();
        var largeFiles = new ConcurrentQueue<FileEntry>();
        var sizeBuckets = new ConcurrentDictionary<long, SizeBucket>();
        var clock = Stopwatch.StartNew();
        using (var queue = new BlockingCollection<Folder>())
        {
            int pending = arguments.Length - 3;
            for (int i = 3; i < arguments.Length; i++)
                queue.Add(new Folder(arguments[i], true));

            Action<Folder> addFolder = child =>
            {
                Interlocked.Increment(ref pending);
                queue.Add(child);
            };
            Action<FileEntry> addFile;
            if (duplicateScan)
                addFile = file => sizeBuckets.GetOrAdd(file.Size, key => new SizeBucket()).Add(file);
            else
                addFile = file => largeFiles.Enqueue(file);

            var workers = new Task[Math.Min(4, Math.Max(2, Environment.ProcessorCount))];
            for (int i = 0; i < workers.Length; i++)
            {
                workers[i] = Task.Factory.StartNew(() =>
                {
                    foreach (Folder folder in queue.GetConsumingEnumerable())
                    {
                        try
                        {
                            int fileCount, skippedCount;
                            if (!ReadFolder(folder, duplicateFilter, threshold, addFolder, addFile, out fileCount, out skippedCount))
                            {
                                skippedCount++;
                                if (folder.IsRoot) failedRoots.Enqueue(folder.Path);
                            }
                            Interlocked.Add(ref scannedFiles, fileCount);
                            Interlocked.Add(ref skipped, skippedCount);
                            long now = clock.ElapsedMilliseconds;
                            long last = Interlocked.Read(ref lastProgress);
                            if (now - last >= 300 && Interlocked.CompareExchange(ref lastProgress, now, last) == last)
                                Write(new { type = "progress", scannedFiles = Interlocked.Read(ref scannedFiles), skipped = Interlocked.Read(ref skipped) });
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

        Write(new { type = "progress", scannedFiles = scannedFiles, skipped = skipped });
        if (duplicateScan)
        {
            ConfirmDuplicates(sizeBuckets.Values, scannedFiles, ref skipped);
        }
        else
        {
            var rows = new List<object[]>(512);
            foreach (FileEntry file in largeFiles)
            {
                rows.Add(new object[] { file.Directory, file.Name, file.Size, file.Modified });
                if (rows.Count < 512) continue;
                Write(new { type = "files", files = rows });
                rows.Clear();
            }
            if (rows.Count > 0) Write(new { type = "files", files = rows });
        }
        Write(new { type = "done", scannedFiles = scannedFiles, skipped = skipped, failedRoots = failedRoots.ToArray() });
        return 0;
    }
}
