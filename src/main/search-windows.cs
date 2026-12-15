using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using Microsoft.Win32.SafeHandles;

public static class ClearDriveSearch
{
    private const uint DirectoryAttribute = 0x10;
    private const uint ReparsePoint = 0x400;
    private const uint NameSurrogate = 0x20000000;
    private const uint Offline = 0x1000;
    private const uint RecallOnOpen = 0x40000;
    private const uint RecallOnDataAccess = 0x400000;
    private const uint EnumUsnData = 0x000900b3;
    private const int LargeFetch = 2;
    private const int BufferSize = 1024 * 1024;
    private const ulong RecordNumberMask = 0x0000ffffffffffffUL;
    private static readonly IntPtr InvalidHandle = new IntPtr(-1);
    private static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = int.MaxValue };
    private static readonly DateTime UnixEpoch = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc);

    [StructLayout(LayoutKind.Sequential)]
    private struct MftEnumData
    {
        public ulong StartFileReference;
        public long LowUsn, HighUsn;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle CreateFileW(string path, uint access, uint sharing, IntPtr security,
        uint creation, uint flags, IntPtr template);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool DeviceIoControl(SafeFileHandle handle, uint controlCode, ref MftEnumData input,
        int inputSize, IntPtr output, int outputSize, out int bytesReturned, IntPtr overlapped);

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
        int searchOperation, IntPtr searchFilter, int flags);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool FindNextFileW(IntPtr handle, out FindData data);

    [DllImport("kernel32.dll")]
    private static extern bool FindClose(IntPtr handle);

    internal struct Entry
    {
        public readonly string Name, Parent;
        public readonly bool IsDirectory;

        public Entry(string name, string parent, bool isDirectory)
        {
            Name = name;
            Parent = parent;
            IsDirectory = isDirectory;
        }
    }

    private struct MftFile
    {
        public readonly string Name;
        public readonly ulong Parent;

        public MftFile(string name, ulong parent)
        {
            Name = name;
            Parent = parent;
        }
    }

    private sealed class MftDirectory
    {
        public readonly string Name;
        public readonly ulong Parent;
        public string Path;
        public bool Resolved;

        public MftDirectory(string name, ulong parent)
        {
            Name = name;
            Parent = parent;
        }
    }

    private sealed class Progress
    {
        public readonly Stopwatch Timer = Stopwatch.StartNew();
        public int Indexed, Skipped;
    }

    private static string DirectoryPath(ulong reference, string root, Dictionary<ulong, MftDirectory> directories, int depth)
    {
        if ((reference & RecordNumberMask) == 5) return root;
        MftDirectory directory;
        if (depth >= 512 || !directories.TryGetValue(reference, out directory)) return null;
        if (!directory.Resolved)
        {
            directory.Resolved = true;
            string parent = DirectoryPath(directory.Parent, root, directories, depth + 1);
            if (parent != null) directory.Path = parent + directory.Name + "\\";
        }
        return directory.Path;
    }

    private static bool ExcludedRootEntry(string name)
    {
        return name.Equals("System Volume Information", StringComparison.OrdinalIgnoreCase) ||
            name.Equals("$Recycle.Bin", StringComparison.OrdinalIgnoreCase);
    }

    private static List<Entry> ReadMft(string root, Progress progress)
    {
        using (SafeFileHandle volume = CreateFileW(@"\\.\" + root.TrimEnd('\\'), 0x80000000, 7, IntPtr.Zero, 3, 0, IntPtr.Zero))
        {
            if (volume.IsInvalid) return null;

            var files = new List<MftFile>();
            var directories = new Dictionary<ulong, MftDirectory>();
            var input = new MftEnumData { HighUsn = long.MaxValue };
            int inputSize = Marshal.SizeOf(typeof(MftEnumData));
            IntPtr buffer = Marshal.AllocHGlobal(BufferSize);
            int reported = 0, excluded = 0;
            bool complete = false;
            try
            {
                int bytes;
                while (DeviceIoControl(volume, EnumUsnData, ref input, inputSize, buffer, BufferSize, out bytes, IntPtr.Zero))
                {
                    if (bytes < 8) return null;
                    ulong nextReference = unchecked((ulong)Marshal.ReadInt64(buffer));
                    if (nextReference <= input.StartFileReference) return null;
                    input.StartFileReference = nextReference;
                    for (int offset = 8; offset < bytes;)
                    {
                        if (bytes - offset < 60) return null;
                        IntPtr record = IntPtr.Add(buffer, offset);
                        int length = Marshal.ReadInt32(record);
                        if (length < 60 || length > bytes - offset || Marshal.ReadInt16(record, 4) != 2) return null;
                        offset += length;

                        ulong reference = unchecked((ulong)Marshal.ReadInt64(record, 8));
                        if ((reference & RecordNumberMask) < 16) continue;
                        ulong parent = unchecked((ulong)Marshal.ReadInt64(record, 16));
                        int nameLength = (ushort)Marshal.ReadInt16(record, 56);
                        int nameOffset = (ushort)Marshal.ReadInt16(record, 58);
                        if (nameLength == 0 || nameLength % 2 != 0 || nameOffset < 60 || nameOffset + nameLength > length)
                            return null;
                        string name = Marshal.PtrToStringUni(IntPtr.Add(record, nameOffset), nameLength / 2);
                        if ((parent & RecordNumberMask) == 5 && ExcludedRootEntry(name))
                        {
                            excluded++;
                            continue;
                        }

                        uint attributes = unchecked((uint)Marshal.ReadInt32(record, 52));
                        if ((attributes & DirectoryAttribute) == 0)
                            files.Add(new MftFile(name, parent));
                        else
                            directories[reference] = new MftDirectory(name, parent);
                    }
                    int indexed = files.Count + directories.Count;
                    Interlocked.Add(ref progress.Indexed, indexed - reported);
                    reported = indexed;
                }
                int failure = Marshal.GetLastWin32Error();
                if (failure != 38 && failure != 18) return null;
                complete = true;
            }
            finally
            {
                Marshal.FreeHGlobal(buffer);
                if (!complete) Interlocked.Add(ref progress.Indexed, -reported);
            }

            var entries = new List<Entry>(reported);
            foreach (MftFile file in files)
            {
                string parent = DirectoryPath(file.Parent, root, directories, 0);
                if (parent != null) entries.Add(new Entry(file.Name, parent, false));
            }
            foreach (MftDirectory directory in directories.Values)
            {
                string parent = DirectoryPath(directory.Parent, root, directories, 0);
                if (parent != null) entries.Add(new Entry(directory.Name, parent, true));
            }
            Interlocked.Add(ref progress.Indexed, entries.Count - reported);
            Interlocked.Add(ref progress.Skipped, reported - entries.Count + excluded);
            return entries;
        }
    }

    private static List<Entry> ReadDirectories(string root, Progress progress)
    {
        var entries = new List<Entry>();
        var folders = new Stack<string>();
        folders.Push(root);
        while (folders.Count > 0)
        {
            string parent = folders.Pop();
            string pattern = @"\\?\" + parent + "*";
            FindData data;
            IntPtr handle = FindFirstFileExW(pattern, 1, out data, 0, IntPtr.Zero, LargeFetch);
            if (handle == InvalidHandle && Marshal.GetLastWin32Error() == 87)
                handle = FindFirstFileExW(pattern, 1, out data, 0, IntPtr.Zero, 0);
            if (handle == InvalidHandle)
            {
                int error = Marshal.GetLastWin32Error();
                if (error != 2 && error != 18) Interlocked.Increment(ref progress.Skipped);
                continue;
            }

            int previousCount = entries.Count;
            try
            {
                do
                {
                    if (data.Name == "." || data.Name == "..") continue;
                    if (parent == root && ExcludedRootEntry(data.Name))
                    {
                        Interlocked.Increment(ref progress.Skipped);
                        continue;
                    }
                    bool isDirectory = (data.Attributes & DirectoryAttribute) != 0;
                    entries.Add(new Entry(data.Name, parent, isDirectory));
                    bool redirects = (data.Attributes & ReparsePoint) != 0 && (data.ReparseTag & NameSurrogate) != 0;
                    if (isDirectory && !redirects && (data.Attributes & (Offline | RecallOnOpen | RecallOnDataAccess)) == 0)
                        folders.Push(parent + data.Name + "\\");
                } while (FindNextFileW(handle, out data));
                if (Marshal.GetLastWin32Error() != 18) Interlocked.Increment(ref progress.Skipped);
            }
            finally
            {
                FindClose(handle);
                Interlocked.Add(ref progress.Indexed, entries.Count - previousCount);
            }
        }
        return entries;
    }

    public sealed class Request
    {
        public int id, limit, offset;
        public string command, query;
    }

    public class Status
    {
        public string state, error;
        public long? updatedAt;
        public long elapsedMs;
        public int indexed, skipped;
    }

    public sealed class Result : Status
    {
        public readonly List<object> items = new List<object>();
        public int limit, offset, total;

        internal void Add(Entry entry)
        {
            if (total >= offset && items.Count < limit)
            {
                string directory = entry.Parent.Length > 3 ? entry.Parent.TrimEnd('\\') : entry.Parent;
                items.Add(new { name = entry.Name, path = entry.Parent + entry.Name,
                    directory = directory, isDirectory = entry.IsDirectory });
            }
            total++;
        }
    }

    private static IEnumerable<string> Words(string query)
    {
        var word = new StringBuilder();
        bool quoted = false;
        foreach (char character in query)
        {
            if (character == '"')
            {
                quoted = !quoted;
                continue;
            }
            if (!quoted && char.IsWhiteSpace(character))
            {
                if (word.Length > 0) yield return word.ToString();
                word.Clear();
            }
            else word.Append(character);
        }
        if (word.Length > 0) yield return word.ToString();
    }

    private sealed class Term
    {
        private readonly string text;
        private readonly string parentSuffix, namePrefix;
        private readonly bool startsWith, endsWith;
        private readonly Regex wildcard;

        public Term(string text, bool byPath)
        {
            this.text = byPath ? text.Replace('/', '\\') : text;
            string literal = this.text.Trim('*');
            if (literal.IndexOfAny(new[] { '*', '?' }) >= 0)
                wildcard = new Regex(@"\A" + Regex.Escape(this.text).Replace(@"\*", ".*").Replace(@"\?", ".") + @"\z",
                    RegexOptions.IgnoreCase | RegexOptions.CultureInvariant, TimeSpan.FromMilliseconds(100));
            else if (literal.Length != this.text.Length)
            {
                startsWith = this.text[0] != '*';
                endsWith = this.text[this.text.Length - 1] != '*';
                this.text = literal;
            }

            int slash = this.text.LastIndexOf('\\');
            if (byPath && slash >= 0)
            {
                parentSuffix = this.text.Substring(0, slash + 1);
                namePrefix = this.text.Substring(slash + 1);
            }
        }

        public bool Matches(string value)
        {
            if (wildcard != null) return wildcard.IsMatch(value);
            if (startsWith) return value.StartsWith(text, StringComparison.OrdinalIgnoreCase);
            if (endsWith) return value.EndsWith(text, StringComparison.OrdinalIgnoreCase);
            return value.IndexOf(text, StringComparison.OrdinalIgnoreCase) >= 0;
        }

        public bool MatchesPath(Entry entry)
        {
            if (wildcard != null) return wildcard.IsMatch(entry.Parent + entry.Name);
            if (startsWith)
            {
                if (text.Length <= entry.Parent.Length) return Matches(entry.Parent);
                return Matches(entry.Parent + entry.Name);
            }
            if (endsWith)
            {
                if (text.Length <= entry.Name.Length) return Matches(entry.Name);
                return Matches(entry.Parent + entry.Name);
            }
            if (parentSuffix == null) return Matches(entry.Parent) || Matches(entry.Name);
            if (namePrefix.Length == 0 || entry.Name.StartsWith(namePrefix, StringComparison.OrdinalIgnoreCase))
                if (entry.Parent.EndsWith(parentSuffix, StringComparison.OrdinalIgnoreCase)) return true;
            return Matches(entry.Parent);
        }
    }

    private sealed class Query
    {
        private readonly List<Term> names = new List<Term>();
        private readonly List<Term> paths = new List<Term>();
        private readonly List<HashSet<string>> extensions = new List<HashSet<string>>();
        private bool filesOnly, foldersOnly;
        public char Drive { get; private set; }

        public Query(string query)
        {
            foreach (string word in Words(query))
            {
                if (word.StartsWith("ext:", StringComparison.OrdinalIgnoreCase))
                {
                    var allowed = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                    foreach (string extension in word.Substring(4).Split(';', ',', '|'))
                    {
                        string value = extension.Trim().TrimStart('*', '.');
                        if (value.Length > 0) allowed.Add("." + value);
                    }
                    extensions.Add(allowed);
                    continue;
                }

                string term = word;
                bool byPath = word.StartsWith("path:", StringComparison.OrdinalIgnoreCase);
                if (byPath) term = word.Substring(5);
                else if (word.StartsWith("file:", StringComparison.OrdinalIgnoreCase))
                {
                    filesOnly = true;
                    term = word.Substring(5);
                }
                else if (word.StartsWith("folder:", StringComparison.OrdinalIgnoreCase))
                {
                    foldersOnly = true;
                    term = word.Substring(7);
                }
                if (term.Length == 0) continue;
                byPath = byPath || term.IndexOf('\\') >= 0 || term.IndexOf('/') >= 0 ||
                    (term.Length == 2 && char.IsLetter(term[0]) && term[1] == ':');
                if (byPath && (term.Length == 2 || (term.Length == 3 && (term[2] == '\\' || term[2] == '/'))) &&
                    term[1] == ':')
                {
                    char drive = char.ToUpperInvariant(term[0]);
                    if (drive >= 'A' && drive <= 'Z')
                    {
                        Drive = Drive == '\0' || Drive == drive ? drive : '?';
                        continue;
                    }
                }
                (byPath ? paths : names).Add(new Term(term, byPath));
            }
        }

        public bool NeedsEntryMatch
        {
            get { return filesOnly || foldersOnly || names.Count > 0 || paths.Count > 0 || extensions.Count > 0; }
        }

        public bool Matches(Entry entry)
        {
            if ((filesOnly && entry.IsDirectory) || (foldersOnly && !entry.IsDirectory)) return false;
            foreach (Term term in names)
                if (!term.Matches(entry.Name)) return false;
            if (extensions.Count > 0)
            {
                if (entry.IsDirectory) return false;
                int dot = entry.Name.LastIndexOf('.');
                if (dot < 0) return false;
                string extension = entry.Name.Substring(dot);
                foreach (HashSet<string> allowed in extensions)
                    if (!allowed.Contains(extension)) return false;
            }
            foreach (Term term in paths)
                if (!term.MatchesPath(entry)) return false;
            return true;
        }
    }

    private sealed class SearchService
    {
        private readonly object gate = new object();
        private List<Entry>[] index;
        private Progress progress;
        private int skipped;
        private long? updatedAt;
        private long elapsedMs;
        private string buildError;

        private void Build(Progress current)
        {
            try
            {
                var drives = new List<DriveInfo>();
                foreach (DriveInfo drive in DriveInfo.GetDrives())
                {
                    try
                    {
                        if ((drive.DriveType == DriveType.Fixed || drive.DriveType == DriveType.Removable) && drive.IsReady)
                            drives.Add(drive);
                    }
                    catch (IOException) { }
                    catch (UnauthorizedAccessException) { }
                }
                if (drives.Count == 0) throw new IOException("没有可读的本地磁盘");

                var next = new List<Entry>[drives.Count];
                Parallel.For(0, drives.Count, new ParallelOptions { MaxDegreeOfParallelism = 4 }, position =>
                {
                    DriveInfo drive = drives[position];
                    string root = drive.Name;
                    List<Entry> entries = null;
                    try
                    {
                        if (drive.DriveFormat.Equals("NTFS", StringComparison.OrdinalIgnoreCase))
                            entries = ReadMft(root, current);
                    }
                    catch (IOException) { }
                    catch (UnauthorizedAccessException) { }
                    next[position] = entries ?? ReadDirectories(root, current);
                });

                lock (gate)
                {
                    index = next;
                    updatedAt = (long)(DateTime.UtcNow - UnixEpoch).TotalMilliseconds;
                    skipped = current.Skipped;
                    elapsedMs = current.Timer.ElapsedMilliseconds;
                    progress = null;
                }
            }
            catch (Exception error)
            {
                lock (gate)
                {
                    buildError = error.GetBaseException().Message;
                    elapsedMs = current.Timer.ElapsedMilliseconds;
                    progress = null;
                }
            }
        }

        private void StartBuild()
        {
            var current = new Progress();
            progress = current;
            buildError = null;
            Task.Factory.StartNew(() => Build(current), TaskCreationOptions.LongRunning);
        }

        private Status GetStatus(Status value)
        {
            value.state = progress != null ? "indexing" : buildError != null ? "error" : index != null ? "ready" : "idle";
            value.updatedAt = updatedAt;
            value.error = buildError;
            value.elapsedMs = progress != null ? progress.Timer.ElapsedMilliseconds : elapsedMs;
            value.indexed = progress != null ? Volatile.Read(ref progress.Indexed) : EntryCount();
            value.skipped = progress != null ? Volatile.Read(ref progress.Skipped) : skipped;
            return value;
        }

        private int EntryCount()
        {
            int count = 0;
            if (index != null)
                foreach (List<Entry> entries in index) count += entries.Count;
            return count;
        }

        public object Run(Request request)
        {
            List<Entry>[] snapshot;
            Result result;
            lock (gate)
            {
                if (progress == null && (request.command == "refresh" || (index == null && buildError == null)))
                    StartBuild();
                if (request.command != "search") return GetStatus(new Status());
                result = new Result { limit = request.limit > 0 ? Math.Min(1000, request.limit) : 300,
                    offset = Math.Max(0, request.offset) };
                GetStatus(result);
                snapshot = index;
            }

            string text = request.query == null ? "" : request.query.Trim();
            if (snapshot == null || text.Length == 0) return result;
            try
            {
                var query = new Query(text);
                foreach (List<Entry> entries in snapshot)
                {
                    if (entries.Count == 0 || (query.Drive != '\0' &&
                        char.ToUpperInvariant(entries[0].Parent[0]) != query.Drive)) continue;
                    if (!query.NeedsEntryMatch)
                    {
                        int originalTotal = result.total;
                        int start = Math.Max(0, result.offset - originalTotal);
                        result.total += start;
                        for (int position = start; position < entries.Count && result.items.Count < result.limit; position++)
                            result.Add(entries[position]);
                        result.total = originalTotal + entries.Count;
                        continue;
                    }
                    foreach (Entry entry in entries)
                        if (query.Matches(entry)) result.Add(entry);
                }
            }
            catch (RegexMatchTimeoutException)
            {
                result.items.Clear();
                result.total = 0;
                result.error = "通配符匹配超时，请缩短搜索条件";
            }
            return result;
        }
    }

    public static int Run(string[] args)
    {
        var service = new SearchService();
        string line;
        while ((line = Console.ReadLine()) != null)
        {
            Request request = Json.Deserialize<Request>(line);
            if (request == null) continue;
            var response = new { id = request.id, value = service.Run(request) };
            Console.WriteLine(Json.Serialize(response));
        }
        return 0;
    }
}
