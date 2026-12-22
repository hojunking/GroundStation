# Called only by queryUsage. Never activate the desktop or fall back to the interactive one.
$ErrorActionPreference = 'Stop'
try {
    Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.IO.Pipes;
using System.Text;
using System.Runtime.InteropServices;
using System.Threading.Tasks;

public static class AgyDesktop {
    [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
    struct Startup {
        public int size;
        public string reserved, desktop, title;
        public int x,y,width,height,cols,rows,fill,flags;
        public short show,reservedSize;
        public IntPtr reservedData,input,output,error;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct Child { public IntPtr process,thread; public int pid,tid; }
    [StructLayout(LayoutKind.Sequential)]
    struct BasicLimits {
        public long processTime,jobTime;
        public int flags;
        public UIntPtr minWorkingSet,maxWorkingSet;
        public int active;
        public UIntPtr affinity;
        public int priority,scheduling;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct ExtendedLimits {
        public BasicLimits basic;
        public ulong reads,writes,other,readBytes,writeBytes,otherBytes;
        public UIntPtr processMemory,jobMemory,peakProcess,peakJob;
    }
    const string Kernel="kernel32.dll";
    [DllImport("user32.dll",CharSet=CharSet.Unicode)]
    static extern IntPtr CreateDesktop(string name,string device,IntPtr mode,int flags,int access,IntPtr sa);
    [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
    [DllImport(Kernel)] static extern IntPtr CreateJobObject(IntPtr sa,string name);
    [DllImport(Kernel)] static extern bool SetInformationJobObject(IntPtr job,int kind,ref ExtendedLimits info,int size);
    [DllImport(Kernel)] static extern bool SetInformationJobObject(IntPtr job,int kind,ref uint flags,int size);
    [DllImport(Kernel)] static extern bool AssignProcessToJobObject(IntPtr job,IntPtr process);
    [DllImport(Kernel,CharSet=CharSet.Unicode)]
    static extern bool CreateProcess(string exe,StringBuilder args,IntPtr ps,IntPtr ts,bool inherit,
                                     int flags,IntPtr env,string cwd,ref Startup si,out Child child);
    [DllImport(Kernel)] static extern uint ResumeThread(IntPtr thread);
    [DllImport(Kernel)] static extern uint WaitForSingleObject(IntPtr process,uint ms);
    [DllImport(Kernel)] static extern bool GetExitCodeProcess(IntPtr process,out uint code);
    [DllImport(Kernel)] static extern bool TerminateProcess(IntPtr process,uint code);
    [DllImport(Kernel)] static extern bool CloseHandle(IntPtr handle);

    public static string Query(string node,string exe,string cwd) {
        if (!Path.IsPathRooted(node) || !Path.IsPathRooted(exe) || exe.Contains("\"") ||
            !exe.EndsWith(".exe",StringComparison.OrdinalIgnoreCase)) return "ERROR:EINVAL";
        string name="GroundStation"+Guid.NewGuid().ToString("N");
        IntPtr desk=IntPtr.Zero,job=IntPtr.Zero;
        Child child=new Child();
        bool assigned=false;
        using (var pipe=new AnonymousPipeServerStream(PipeDirection.In,HandleInheritability.Inheritable))
        using (var reader=new StreamReader(pipe,Encoding.UTF8)) {
            try {
                desk=CreateDesktop(name,null,IntPtr.Zero,0,0xf01ff,IntPtr.Zero);
                job=CreateJobObject(IntPtr.Zero,null);
                var limits=new ExtendedLimits();
                limits.basic.flags=0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
                if (desk==IntPtr.Zero || job==IntPtr.Zero ||
                    !SetInformationJobObject(job,9,ref limits,Marshal.SizeOf(limits))) return "ERROR:Desktop";
                // JobObjectBasicUIRestrictions: disallow switching desktops and using
                // window handles belonging to processes outside this query's job.
                uint ui=0x40 | 0x01; // JOB_OBJECT_UILIMIT_DESKTOP | JOB_OBJECT_UILIMIT_HANDLES
                if (!SetInformationJobObject(job,4,ref ui,sizeof(uint))) return "ERROR:Job";

                var si=new Startup();
                si.size=Marshal.SizeOf(si);
                si.desktop="WinSta0\\"+name;
                si.flags=0x101; // STARTF_USESHOWWINDOW (SW_HIDE) | STARTF_USESTDHANDLES
                si.output=pipe.ClientSafePipeHandle.DangerousGetHandle();
                const string entry="import('./lib/agy-usage.mjs').then(m=>m.desktopUsage(process.argv[1]))";
                var args=new StringBuilder("\""+node+"\" -e \""+entry+"\" -- \""+exe+"\"");
                // CREATE_NO_WINDOW | CREATE_SUSPENDED: no descendants before job assignment.
                if (!CreateProcess(node,args,IntPtr.Zero,IntPtr.Zero,true,0x08000004,
                                   IntPtr.Zero,cwd,ref si,out child)) return "ERROR:CreateProcess";
                assigned=AssignProcessToJobObject(job,child.process);
                if (!assigned || ResumeThread(child.thread)==uint.MaxValue) return "ERROR:Job";
                pipe.DisposeLocalCopyOfClientHandle();
                var output=Task.Run(()=>reader.ReadToEnd());
                if (WaitForSingleObject(child.process,22000)!=0) return "ERROR:ETIMEDOUT";
                uint code;
                if (!GetExitCodeProcess(child.process,out code) || code!=0) return "ERROR:Child";
                CloseHandle(job); // Release any inherited pipe writers before waiting for EOF.
                job=IntPtr.Zero;
                if (!output.Wait(1500)) return "ERROR:ETIMEDOUT";
                return output.Result;
            } finally {
                if (!assigned && child.process!=IntPtr.Zero) TerminateProcess(child.process,1);
                if (job!=IntPtr.Zero) CloseHandle(job);
                if (child.thread!=IntPtr.Zero) CloseHandle(child.thread);
                if (child.process!=IntPtr.Zero) CloseHandle(child.process);
                if (desk!=IntPtr.Zero) CloseDesktop(desk);
            }
        }
    }
}
'@
    [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
    [Console]::Write([AgyDesktop]::Query($env:GS_NODE_EXE,$env:GS_AGY_EXE,$PWD.Path))
} catch {
    [Console]::Write('ERROR:Desktop')
}
