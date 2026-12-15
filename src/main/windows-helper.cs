using System;
using System.Text;

public static class ClearDriveWindowsHelper
{
    public static int Main(string[] args)
    {
        Console.InputEncoding = new UTF8Encoding(false);
        Console.OutputEncoding = new UTF8Encoding(false);
        try
        {
            if (args.Length == 0) return 2;
            switch (args[0])
            {
                case "disk": ClearDriveDiskScan.Run(); break;
                case "file-search": return ClearDriveSearch.Run(args);
                case "scan-files": return ClearDriveFileInventory.Run(args);
                case "processes": WindowsPerformance.WriteProcesses(); break;
                case "startup-items": WindowsPerformance.WriteStartupItems(); break;
                case "startup-approval": Console.WriteLine(WindowsPerformance.SetStartupApproval(args[1])); break;
                case "app-maintenance": Console.WriteLine(ClearDriveAppMaintenance.Run(args)); break;
                default: Console.WriteLine(ClearDriveWindowsInventory.Query(args[0])); break;
            }
            return 0;
        }
        catch (Exception error)
        {
            Console.Error.WriteLine(error.Message);
            return 1;
        }
    }
}
